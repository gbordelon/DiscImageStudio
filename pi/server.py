#!/usr/bin/env python3
"""Disc Image Studio web front end for a Raspberry Pi burn station.

Standard library only. Serves the single-page UI from ./static and a small JSON API
that runs the cross-platform `disc-image-studio` CLI and dvd+rw-tools as subprocesses.

    python3 server.py --cli ~/dis/disc-image-studio --work ~/dis-work

Security model: meant for a trusted home LAN. Every /api and /files request needs the
access token printed at start-up (stored in <work>/token). Do not expose to the internet.
"""

from __future__ import annotations

import argparse
import collections
import hmac
import http.server
import json
import mimetypes
import os
import re
import secrets
import shutil
import signal
import subprocess
import sys
import threading
import time
import urllib.parse
import uuid
from pathlib import Path

import burner

HERE = Path(__file__).resolve().parent
STATIC = HERE / "static"
NAME_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$")
PERCENT_RE = re.compile(r"(\d{1,3}(?:\.\d+)?)\s*%")
IMAGE_EXT = {".png", ".jpg", ".jpeg", ".bmp", ".gif", ".tga", ".psd", ".hdr"}
MAX_IMAGE_BYTES = 64 * 1024 * 1024
MAX_ISO_BYTES = 9 * 1024 * 1024 * 1024
MAX_JSON_BYTES = 4 * 1024 * 1024
SUBDIRS = ("uploads", "isos", "previews", "calib", "data", "logs")


# --------------------------------------------------------------------------- config

class Config:
    def __init__(self, args: argparse.Namespace):
        self.cli = str(Path(args.cli).expanduser().resolve())
        self.work = Path(args.work).expanduser().resolve()
        self.repo = Path(args.repo).expanduser().resolve() if args.repo else HERE.parent
        self.device = args.device
        self.backend = args.backend
        self.host = args.host
        self.port = args.port
        for sub in SUBDIRS:
            (self.work / sub).mkdir(parents=True, exist_ok=True)
        token_file = self.work / "token"
        if args.token:
            self.token = args.token
        elif token_file.exists():
            self.token = token_file.read_text().strip()
        else:
            self.token = secrets.token_urlsafe(18)
            token_file.write_text(self.token + "\n")
            os.chmod(token_file, 0o600)

    def dir(self, sub: str) -> Path:
        return self.work / sub


CFG: Config  # set in main()


def safe_name(name: str, what: str = "name") -> str:
    name = (name or "").strip()
    if not NAME_RE.match(name) or ".." in name:
        raise ApiError(400, f"Invalid {what}: use letters, digits, '.', '_' or '-' (max 100).")
    return name


def inside(base: Path, *parts: str) -> Path:
    path = base.joinpath(*parts).resolve()
    if path != base and base not in path.parents:
        raise ApiError(400, "Path escapes the work folder.")
    return path


def num(value, what: str, lo: float | None = None, hi: float | None = None) -> float:
    try:
        number = float(value)
    except (TypeError, ValueError):
        raise ApiError(400, f"{what} must be a number.") from None
    if number != number or number in (float("inf"), float("-inf")):
        raise ApiError(400, f"{what} must be finite.")
    if (lo is not None and number < lo) or (hi is not None and number > hi):
        raise ApiError(400, f"{what} must be between {lo} and {hi}.")
    return number


def integer(value, what: str, lo: int | None = None, hi: int | None = None) -> int:
    number = num(value, what, lo, hi)
    if number != int(number):
        raise ApiError(400, f"{what} must be a whole number.")
    return int(number)


def fmt(number: float) -> str:
    return repr(float(number))


class ApiError(Exception):
    def __init__(self, status: int, message: str):
        super().__init__(message)
        self.status = status


# --------------------------------------------------------------------------- engine messages

_EXACT: dict[str, str] = {}
_TEMPLATES: list[tuple[re.Pattern, str]] = []
_PLACEHOLDER = re.compile(r"\{(\d+)(?::[^}]*)?\}")


def load_translations() -> None:
    """zh-CN -> en from the desktop app's localization catalogs (exact and {0}-templated)."""
    folder = CFG.repo / "src" / "DiscImageStudio.App" / "Localization" / "Catalogs"
    for path in sorted(folder.glob("*.json")):
        try:
            catalog = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            continue
        for entry in catalog.values():
            if not isinstance(entry, dict):
                continue
            zh, en = entry.get("zh-CN"), entry.get("en")
            if not isinstance(zh, str) or not isinstance(en, str) or not zh or zh == en:
                continue
            if _PLACEHOLDER.search(zh):
                parts = _PLACEHOLDER.split(zh)
                # split() alternates literal text and placeholder numbers.
                pattern = "".join(re.escape(part) if i % 2 == 0 else f"(?P<p{part}>.+?)"
                                  for i, part in enumerate(parts))
                try:
                    _TEMPLATES.append((re.compile("^" + pattern + "$", re.S), en))
                except re.error:
                    continue
            else:
                _EXACT.setdefault(zh, en)


def translate(text: str) -> str:
    """English for an engine message when the catalogs know it; otherwise unchanged."""
    if not text or text.isascii():
        return text
    if text in _EXACT:
        return _EXACT[text]
    for pattern, english in _TEMPLATES:
        match = pattern.match(text)
        if match:
            values = match.groupdict()
            return _PLACEHOLDER.sub(lambda m: values.get("p" + m.group(1), m.group(0)), english)
    # Messages joined from several sentences: translate each line separately.
    if "\n" in text:
        return "\n".join(translate(line) for line in text.split("\n"))
    return text


def translate_result(result: dict) -> dict:
    for key in ("warnings",):
        if isinstance(result.get(key), list):
            result[key] = [translate(str(item)) for item in result[key]]
    for key in ("message", "cliOutput"):
        if isinstance(result.get(key), str):
            result[key] = "\n".join(translate(line) for line in result[key].split("\n"))
    return result


# --------------------------------------------------------------------------- presets

def builtin_presets() -> list[dict]:
    path = CFG.repo / "src" / "DiscImageStudio.Core" / "Presets" / "built-in-disc-presets.json"
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return []
    presets = []
    for item in data.get("dvdPresets", []):
        presets.append({**item, "builtIn": True})
    return presets


def user_presets_path() -> Path:
    return CFG.work / "presets.json"


def user_presets() -> list[dict]:
    try:
        return json.loads(user_presets_path().read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return []


def disc_geometry(body: dict) -> dict:
    """Validated DVD geometry from a request body (preset-shaped keys)."""
    total = integer(body.get("totalSectors"), "totalSectors", 16, 2_500_000)
    usable_raw = body.get("usableSectors")
    usable = integer(usable_raw, "usableSectors", 16, total) if usable_raw not in (None, "") else total
    if usable % 16:
        raise ApiError(400, "usableSectors must be a multiple of 16 (one DVD ECC block).")
    inner = num(body.get("innerRadiusMm"), "innerRadiusMm", 20, 30)
    outer = num(body.get("outerRadiusMm"), "outerRadiusMm", 30, 60)
    if outer <= inner:
        raise ApiError(400, "outerRadiusMm must be larger than innerRadiusMm.")
    return {
        "totalSectors": total,
        "usableSectors": usable,
        "innerRadiusMm": inner,
        "outerRadiusMm": outer,
        "channelBitLengthNm": num(body.get("channelBitLengthNm", 133.3), "channelBitLengthNm", 120, 150),
        "pitchLinear": num(body.get("pitchLinear", 0), "pitchLinear", -0.5, 0.5),
        "pitchQuadratic": num(body.get("pitchQuadratic", 0), "pitchQuadratic", -0.5, 0.5),
        "pitchCubic": num(body.get("pitchCubic", 0), "pitchCubic", -0.5, 0.5),
    }


def geometry_args(g: dict, prefix: str = "") -> list[str]:
    return [
        f"--{prefix}inner-radius-mm", fmt(g["innerRadiusMm"]),
        f"--{prefix}outer-radius-mm", fmt(g["outerRadiusMm"]),
        f"--{prefix}pitch-linear", fmt(g["pitchLinear"]),
        f"--{prefix}pitch-quadratic", fmt(g["pitchQuadratic"]),
        f"--{prefix}pitch-cubic", fmt(g["pitchCubic"]),
    ]


def tone_args(body: dict) -> list[str]:
    tone = body.get("tone") or {}
    dither = num(tone.get("dither", 0), "tone dither", 0, 1)
    brightness = num(tone.get("brightness", 0), "tone brightness", -64, 64)
    if dither == 0 and brightness == 0:
        return []
    return ["--tone-dither", fmt(dither), "--tone-levels", "2", "--tone-brightness", fmt(brightness)]


# --------------------------------------------------------------------------- jobs

class Job:
    def __init__(self, kind: str, title: str, steps: list[tuple[str, list[str]]], *,
                 on_done=None, precheck=None, meta: dict | None = None):
        self.id = uuid.uuid4().hex[:12]
        self.kind = kind
        self.title = title
        self.steps = steps
        self.on_done = on_done
        self.precheck = precheck
        self.meta = meta or {}
        self.status = "queued"
        self.step = ""
        self.progress: float | None = None
        self.log: collections.deque[str] = collections.deque(maxlen=600)
        self.created = time.time()
        self.started: float | None = None
        self.ended: float | None = None
        self.error = ""
        self.result: dict = {}
        self.proc: subprocess.Popen | None = None
        self.cancel_requested = False

    def to_dict(self, full: bool = False) -> dict:
        data = {
            "id": self.id, "kind": self.kind, "title": self.title, "status": self.status,
            "step": self.step, "progress": self.progress, "created": self.created,
            "started": self.started, "ended": self.ended, "error": self.error,
            "result": self.result, "meta": self.meta,
        }
        data["log"] = list(self.log) if full else list(self.log)[-8:]
        return data


class JobManager:
    """One worker: the Pi has one drive and limited RAM, so jobs run strictly in order."""

    def __init__(self):
        self.jobs: dict[str, Job] = {}
        self.order: list[str] = []
        self.lock = threading.Lock()
        self.wake = threading.Condition(self.lock)
        threading.Thread(target=self._worker, daemon=True).start()

    def submit(self, job: Job) -> Job:
        with self.wake:
            self.jobs[job.id] = job
            self.order.append(job.id)
            if len(self.order) > 200:
                for old in self.order[:-200]:
                    if self.jobs[old].status not in ("queued", "running"):
                        self.jobs.pop(old, None)
                self.order = [j for j in self.order if j in self.jobs]
            self.wake.notify()
        return job

    def get(self, job_id: str) -> Job:
        job = self.jobs.get(job_id)
        if job is None:
            raise ApiError(404, "No such job.")
        return job

    def list(self) -> list[dict]:
        return [self.jobs[j].to_dict() for j in reversed(self.order) if j in self.jobs]

    def busy_burning(self) -> bool:
        return any(j.kind == "burn" and j.status in ("queued", "running") for j in self.jobs.values())

    def cancel(self, job_id: str) -> None:
        job = self.get(job_id)
        if job.kind == "burn" and job.status == "running":
            raise ApiError(409, "A running burn cannot be cancelled safely; the disc would be lost anyway.")
        job.cancel_requested = True
        if job.status == "queued":
            job.status = "cancelled"
            job.ended = time.time()
        elif job.proc and job.proc.poll() is None:
            job.proc.send_signal(signal.SIGINT)

    def _worker(self):
        while True:
            with self.wake:
                job = None
                while job is None:
                    for job_id in self.order:
                        candidate = self.jobs.get(job_id)
                        if candidate and candidate.status == "queued":
                            job = candidate
                            break
                    if job is None:
                        self.wake.wait()
                job.status = "running"
                job.started = time.time()
            try:
                self._run(job)
            except Exception as error:  # noqa: BLE001 - report every failure to the UI
                job.status = "failed"
                job.error = str(error)
                job.log.append(f"error: {error}")
            finally:
                job.ended = time.time()
                job.proc = None

    def _run(self, job: Job):
        if job.precheck:
            problems = job.precheck(job)
            if problems:
                raise RuntimeError("; ".join(problems))
        for label, command in job.steps:
            if job.cancel_requested:
                job.status = "cancelled"
                return
            job.step = label
            job.progress = None
            job.log.append(f"$ {' '.join(command)}")
            job.proc = subprocess.Popen(command, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                                        text=True, bufsize=1, cwd=str(CFG.work))
            assert job.proc.stdout is not None
            for raw in job.proc.stdout:
                # growisofs redraws progress with carriage returns.
                for line in raw.replace("\r", "\n").splitlines():
                    line = line.rstrip()
                    if not line:
                        continue
                    job.log.append(line)
                    progress = burner.parse_progress(line) if job.kind == "burn" else None
                    if progress is None:
                        match = PERCENT_RE.search(line)
                        progress = float(match.group(1)) if match else None
                    if progress is not None and 0 <= progress <= 100:
                        job.progress = progress
            code = job.proc.wait()
            if job.cancel_requested:
                job.status = "cancelled"
                return
            if code != 0:
                raise RuntimeError(f"{label} failed with exit code {code}")
        if job.on_done:
            job.on_done(job)
        job.status = "done"
        job.progress = 100.0


JOBS: JobManager  # set in main()


# --------------------------------------------------------------------------- job builders

def make_generate_job(body: dict) -> Job:
    image = safe_name(body.get("image"), "image")
    image_path = inside(CFG.dir("uploads"), image)
    if not image_path.is_file():
        raise ApiError(404, f"Uploaded image not found: {image}")
    out = safe_name(body.get("output"), "output name")
    if out.lower().endswith(".iso"):
        out = out[:-4]
    iso = inside(CFG.dir("isos"), out + ".iso")
    if iso.exists():
        raise ApiError(409, f"{iso.name} already exists; delete it or pick another name.")
    g = disc_geometry(body)
    command = [CFG.cli, "solve", "--image", str(image_path), "--iso-output", str(iso),
               "--total-sectors", str(g["totalSectors"]), "--channel-bit-nm", fmt(g["channelBitLengthNm"]),
               "--fast-parallelism", "0", *geometry_args(g), *tone_args(body)]
    if body.get("startAngleDeg") not in (None, "", 0):
        command += ["--start-angle-deg", fmt(num(body["startAngleDeg"], "startAngleDeg", -360, 360))]
    mode = body.get("mode", "image")
    if mode == "hybrid":
        data_dir = inside(CFG.dir("data"), safe_name(body.get("dataDir"), "data folder"))
        if not data_dir.is_dir():
            raise ApiError(404, "Data folder not found under <work>/data.")
        position = body.get("filePosition", "inner")
        if position not in ("inner", "outer"):
            raise ApiError(400, "filePosition must be inner or outer.")
        command += ["--data-dir", str(data_dir), "--file-position", position]
        label = (body.get("volumeLabel") or "").strip()
        if label:
            if not re.fullmatch(r"[A-Za-z0-9_ ]{1,32}", label):
                raise ApiError(400, "volumeLabel: letters, digits, space or _ (max 32).")
            command += ["--volume-label", label]
    elif mode == "image":
        # Without --fill-sectors the engine writes a single 16-sector ECC block.
        command += ["--fill-sectors", str(g["usableSectors"])]
    else:
        raise ApiError(400, "mode must be image or hybrid.")

    readback = inside(CFG.dir("previews"), out + ".readback.png")
    steps = [("Generate ISO", command)]
    if body.get("readbackPreview", True):
        steps.append(("Simulate read-back", [
            CFG.cli, "simulate", "--iso", str(iso), "--output", str(readback),
            "--channel-bit-nm", fmt(g["channelBitLengthNm"]), *geometry_args(g)]))

    def done(job: Job):
        meta = {"image": image, "geometry": g, "mode": mode, "created": time.time(),
                "presetId": body.get("presetId"), "tone": body.get("tone") or {}}
        (iso.with_suffix(".iso.studio.json")).write_text(json.dumps(meta, indent=2))
        job.result = {"iso": f"isos/{iso.name}",
                      "readback": f"previews/{readback.name}" if readback.exists() else None}

    return Job("generate", f"Generate {iso.name}", steps, on_done=done, meta={"output": iso.name})


def make_projection_job(body: dict) -> Job:
    image = safe_name(body.get("image"), "image")
    image_path = inside(CFG.dir("uploads"), image)
    if not image_path.is_file():
        raise ApiError(404, f"Uploaded image not found: {image}")
    g = disc_geometry(body)
    png = inside(CFG.dir("previews"), f"{Path(image).stem}.projection.{uuid.uuid4().hex[:6]}.png")
    command = [CFG.cli, "calibrate", "--image", str(image_path), "--output", str(png),
               "--total-sectors", str(g["totalSectors"]), "--fill-sectors", str(g["usableSectors"]),
               "--channel-bit-nm", fmt(g["channelBitLengthNm"]),
               *geometry_args(g, "generated-"), *geometry_args(g, "actual-"), *tone_args(body)]
    # geometry_args("generated-") emits --generated-pitch-*, which the engine accepts.

    def done(job: Job):
        job.result = {"preview": f"previews/{png.name}"}

    return Job("preview", f"Projection preview of {image}", [("Render preview", command)], on_done=done)


def make_burn_job(body: dict) -> Job:
    rel = body.get("iso") or ""
    parts = rel.split("/")
    if len(parts) == 2 and parts[0] == "isos":
        iso = inside(CFG.work, "isos", safe_name(parts[1], "iso"))
    elif len(parts) == 3 and parts[0] == "calib" and parts[2] == "target.iso":
        iso = inside(calib_dir(parts[1]), "target.iso")
    else:
        raise ApiError(400, "iso must be isos/<name>.iso or calib/<name>/target.iso")
    if iso.suffix.lower() != ".iso" or not iso.is_file():
        raise ApiError(404, "ISO not found.")
    device = burner.validate_device(body.get("device") or CFG.device)
    speed = integer(body.get("speed", 4), "speed", 1, 24)
    backend = body.get("backend") or CFG.backend
    dry_run = bool(body.get("dryRun"))
    if JOBS.busy_burning():
        raise ApiError(409, "Another burn is already queued or running.")
    command = burner.burn_command(backend, device, str(iso), speed, dry_run=dry_run)
    record: dict = {}

    def precheck(job: Job) -> list[str]:
        info = burner.read_media(device)
        job.log.append(f"media: {info.media_type} | id {info.media_id} | {info.disc_status} | free {info.free_blocks}")
        record.update(media=info.to_dict())
        record["media"].pop("raw", None)
        return burner.check_fit(info, str(iso))

    def done(job: Job):
        record.update(iso=rel, speed=speed, backend=backend, dryRun=dry_run, finished=time.time(),
                      sectors=burner.iso_sectors(str(iso)), notes=body.get("notes", ""))
        with open(CFG.dir("logs") / "burns.jsonl", "a", encoding="utf-8") as log:
            log.write(json.dumps(record) + "\n")
        job.result = record

    title = f"{'Test-burn' if dry_run else 'Burn'} {iso.name} at {speed}x"
    return Job("burn", title, [("Burn", command)], precheck=precheck, on_done=done,
               meta={"iso": rel, "speed": speed, "dryRun": dry_run})


# --------------------------------------------------------------------------- calibration

def calib_dir(name: str) -> Path:
    return inside(CFG.dir("calib"), safe_name(name, "calibration name"))


STAGES = {"coarse": "Coarse (wide bands)", "boundary": "Boundary (wavy edge)", "fine": "Fine (crosshair)"}


def make_calib_target_job(body: dict) -> Job:
    name = safe_name(body.get("name"), "calibration name")
    stage = body.get("stage", "fine")
    if stage not in STAGES:
        raise ApiError(400, "stage must be coarse, boundary or fine.")
    folder = calib_dir(name)
    if folder.exists():
        raise ApiError(409, f"Calibration '{name}' already exists.")
    g = disc_geometry(body)
    folder.mkdir(parents=True)
    request = {
        "innerRadiusMm": g["innerRadiusMm"], "outerRadiusMm": g["outerRadiusMm"],
        "totalSectors": g["totalSectors"], "usableSectors": g["usableSectors"],
        "channelBitNm": g["channelBitLengthNm"], "pitchLinear": g["pitchLinear"],
        "pitchQuadratic": g["pitchQuadratic"], "pitchCubic": g["pitchCubic"], "artwork": stage,
    }
    (folder / "target.request.json").write_text(json.dumps(request, indent=2))
    (folder / "state.json").write_text(json.dumps({
        "name": name, "stage": stage, "created": time.time(), "startGeometry": g,
        "previous": body.get("previous", ""),
        "mediaId": body.get("mediaId", ""), "notes": body.get("notes", "")}, indent=2))
    command = [CFG.cli, "calib-target", "--input", str(folder / "target.request.json"),
               "--iso-output", str(folder / "target.iso"), "--output", str(folder / "target.result.json")]

    def done(job: Job):
        job.result = {"iso": f"calib/{name}/target.iso"}

    return Job("calib-target", f"{STAGES[stage]} target '{name}'", [("Generate target", command)],
               on_done=done, meta={"name": name})


def run_cli_json(args: list[str], result_path: Path, timeout: int = 600) -> dict:
    completed = subprocess.run([CFG.cli, *args], capture_output=True, text=True, timeout=timeout,
                               cwd=str(CFG.work), check=False)
    output = (completed.stdout + completed.stderr).strip()
    result: dict = {}
    if result_path.exists():
        try:
            result = json.loads(result_path.read_text(encoding="utf-8"))
        except ValueError:
            result = {}
    if completed.returncode not in (0, 2) or not result:
        message = "\n".join(translate(line.removeprefix("error: ")) for line in output.splitlines())
        raise ApiError(500, message or f"CLI failed with exit code {completed.returncode}")
    result["cliOutput"] = output
    return translate_result(result)


def points_list(value, what: str, limit: int = 20000) -> list[list[float]]:
    if not isinstance(value, list) or len(value) > limit:
        raise ApiError(400, f"{what} must be a list of [x, y] points.")
    points = []
    for item in value:
        if not isinstance(item, (list, tuple)) or len(item) != 2:
            raise ApiError(400, f"{what} must be a list of [x, y] points.")
        points.append([num(item[0], what), num(item[1], what)])
    return points


def calib_rectify(name: str, body: dict) -> dict:
    folder = calib_dir(name)
    request = {
        "outer": points_list(body.get("outer"), "outer", 256),
        "hole": points_list(body.get("hole"), "hole", 256),
        "discRadiusMm": num(body.get("discRadiusMm", 60), "discRadiusMm", 10, 100),
    }
    (folder / "rectify.request.json").write_text(json.dumps(request))
    result_path = folder / "rectify.result.json"
    result_path.unlink(missing_ok=True)
    return run_cli_json(["calib-rectify", "--input", str(folder / "rectify.request.json"),
                         "--output", str(result_path)], result_path, timeout=120)


def calib_fit(name: str, body: dict) -> dict:
    folder = calib_dir(name)
    record = folder / "target.calibration.json"
    if not record.exists():
        raise ApiError(409, "Generate the calibration target first.")
    if body.get("segments") is not None:
        segments = body.get("segments")
        if not isinstance(segments, list) or len(segments) > 64:
            raise ApiError(400, "segments must be a list of at most 64 point lists.")
        request = {"segments": [points_list(seg, "segment", 4000) for seg in segments]}
        if sum(len(seg) for seg in request["segments"]) > 4000:
            raise ApiError(400, "Boundary tracing is limited to 4000 points in total.")
    else:
        request = {"points": points_list(body.get("points"), "points"),
                   "fitPitch": bool(body.get("fitPitch", True)), "autoRange": True}
    (folder / "fit.request.json").write_text(json.dumps(request))
    result_path = folder / "fit.result.json"
    result_path.unlink(missing_ok=True)
    return run_cli_json(["calib-fit", "--session", str(record), "--input", str(folder / "fit.request.json"),
                         "--output", str(result_path)], result_path, timeout=900)


def calib_coarse(name: str, body: dict) -> dict:
    folder = calib_dir(name)
    record = folder / "target.calibration.json"
    if not record.exists():
        raise ApiError(409, "Generate the calibration target first.")
    photo = next((p.name for p in folder.glob("photo.*")), None)
    if photo is None:
        raise ApiError(409, "Upload a photo first.")
    matrix = body.get("discToSourceMatrix9")
    if not isinstance(matrix, list) or len(matrix) != 9:
        raise ApiError(400, "Rectify the photo first.")
    request = {"photo": photo, "discToSourceMatrix9": [num(v, "matrix") for v in matrix],
               "edges": points_list(body.get("edges"), "edges", 6), "physicalRadiusMm": 60}
    if len(request["edges"]) != 6:
        raise ApiError(400, "Mark all six band edges first.")
    (folder / "coarse.request.json").write_text(json.dumps(request))
    result_path = folder / "coarse.result.json"
    result_path.unlink(missing_ok=True)
    return run_cli_json(["calib-coarse", "--session", str(record), "--input", str(folder / "coarse.request.json"),
                         "--output", str(result_path)], result_path, timeout=900)


def calib_list() -> list[dict]:
    items = []
    for folder in sorted(CFG.dir("calib").iterdir()):
        if not folder.is_dir():
            continue
        state = read_json(folder / "state.json") or {}
        photo = next((p.name for p in folder.glob("photo.*")), None)
        items.append({
            "name": folder.name,
            "state": state,
            "hasTarget": (folder / "target.iso").exists() and (folder / "target.calibration.json").exists(),
            "photo": f"calib/{folder.name}/{photo}" if photo else None,
            "editor": read_json(folder / "editor.json"),
            "rectify": read_json(folder / "rectify.result.json"),
            "fit": translate_result(read_json(folder / "fit.result.json") or {}) or None,
            "coarse": translate_result(read_json(folder / "coarse.result.json") or {}) or None,
            "target": read_json(folder / "target.result.json"),
        })
    return items


def read_json(path: Path):
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None


# --------------------------------------------------------------------------- files

def list_files() -> dict:
    def entries(sub: str, pattern: str = "*"):
        out = []
        for path in sorted(CFG.dir(sub).glob(pattern), key=lambda p: p.stat().st_mtime, reverse=True):
            if path.is_file() and not path.name.endswith(".tmp"):
                out.append({"path": f"{sub}/{path.name}", "name": path.name,
                            "size": path.stat().st_size, "mtime": path.stat().st_mtime})
        return out

    return {
        "uploads": entries("uploads"),
        "isos": entries("isos", "*.iso"),
        "previews": entries("previews", "*.png"),
        "data": [p.name for p in sorted(CFG.dir("data").iterdir()) if p.is_dir()],
        "freeBytes": shutil.disk_usage(CFG.work).free,
    }


def delete_file(rel: str) -> None:
    parts = rel.split("/")
    if len(parts) != 2 or parts[0] not in ("uploads", "isos", "previews"):
        raise ApiError(400, "Only uploads/, isos/ and previews/ files can be deleted here.")
    path = inside(CFG.work, parts[0], safe_name(parts[1], "file"))
    if not path.is_file():
        raise ApiError(404, "File not found.")
    path.unlink()
    if parts[0] == "isos":
        for extra in (path.with_name(path.name + ".json"), path.with_name(path.name + ".studio.json")):
            extra.unlink(missing_ok=True)
        stem = path.stem
        for preview in CFG.dir("previews").glob(f"{stem}.readback.png*"):
            preview.unlink(missing_ok=True)


# --------------------------------------------------------------------------- HTTP

class Handler(http.server.BaseHTTPRequestHandler):
    server_version = "DiscImageStudioPi/1.0"
    protocol_version = "HTTP/1.1"

    def log_message(self, fmt_, *args):  # quieter: one line per API call
        if self.path.startswith("/api/") and not self.path.startswith("/api/jobs"):
            sys.stderr.write("%s %s\n" % (self.address_string(), fmt_ % args))

    # -- helpers
    def _send(self, status: int, body: bytes, content_type: str, extra: dict | None = None):
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        for key, value in (extra or {}).items():
            self.send_header(key, value)
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(body)

    def _json(self, data, status: int = 200):
        self._send(status, json.dumps(data).encode(), "application/json")

    def _authorized(self, query: dict) -> bool:
        supplied = self.headers.get("X-Token") or (query.get("token") or [""])[0]
        return hmac.compare_digest(supplied.encode(), CFG.token.encode())

    def _body_json(self) -> dict:
        length = int(self.headers.get("Content-Length") or 0)
        if length > MAX_JSON_BYTES:
            raise ApiError(413, "Request too large.")
        raw = self.rfile.read(length) if length else b"{}"
        try:
            data = json.loads(raw or b"{}")
        except ValueError:
            raise ApiError(400, "Body must be JSON.") from None
        if not isinstance(data, dict):
            raise ApiError(400, "Body must be a JSON object.")
        return data

    def _receive_file(self, target: Path, limit: int) -> int:
        length = int(self.headers.get("Content-Length") or -1)
        if length <= 0:
            raise ApiError(411, "Content-Length is required.")
        if length > limit:
            raise ApiError(413, f"File too large (limit {limit // (1024 * 1024)} MiB).")
        if shutil.disk_usage(CFG.work).free < length + 512 * 1024 * 1024:
            raise ApiError(507, "Not enough free space in the work folder.")
        temporary = target.with_name(target.name + f".{uuid.uuid4().hex[:6]}.tmp")
        remaining = length
        try:
            with open(temporary, "wb") as handle:
                while remaining:
                    chunk = self.rfile.read(min(1024 * 1024, remaining))
                    if not chunk:
                        raise ApiError(400, "Upload ended early.")
                    handle.write(chunk)
                    remaining -= len(chunk)
            os.replace(temporary, target)
        finally:
            if temporary.exists():
                temporary.unlink()
        return length

    def _static(self, path: str):
        rel = "index.html" if path in ("/", "") else path.lstrip("/")
        file = (STATIC / rel).resolve()
        if STATIC not in file.parents or not file.is_file():
            return self._send(404, b"not found", "text/plain")
        ctype = mimetypes.guess_type(file.name)[0] or "application/octet-stream"
        self._send(200, file.read_bytes(), ctype)

    def _serve_work_file(self, rel: str):
        parts = [p for p in rel.split("/") if p]
        if not parts or parts[0] not in ("uploads", "isos", "previews", "calib", "logs"):
            raise ApiError(404, "Not found.")
        file = inside(CFG.work, *[safe_name(p, "path") for p in parts])
        if not file.is_file():
            raise ApiError(404, "Not found.")
        size = file.stat().st_size
        ctype = mimetypes.guess_type(file.name)[0] or "application/octet-stream"
        self.send_response(200)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(size))
        self.send_header("Cache-Control", "no-store")
        if ctype == "application/octet-stream":
            self.send_header("Content-Disposition", f'attachment; filename="{file.name}"')
        self.end_headers()
        if self.command == "HEAD":
            return
        with open(file, "rb") as handle:
            shutil.copyfileobj(handle, self.wfile, 1024 * 1024)

    # -- dispatch
    def do_HEAD(self):
        self.do_GET()

    def do_GET(self):
        self._dispatch("GET")

    def do_POST(self):
        self._dispatch("POST")

    def do_DELETE(self):
        self._dispatch("DELETE")

    def _dispatch(self, method: str):
        url = urllib.parse.urlsplit(self.path)
        query = urllib.parse.parse_qs(url.query)
        path = urllib.parse.unquote(url.path)
        try:
            if not (path.startswith("/api/") or path.startswith("/files/")):
                if method != "GET":
                    raise ApiError(405, "Method not allowed.")
                return self._static(path)
            if not self._authorized(query):
                raise ApiError(401, "Missing or wrong access token.")
            if path.startswith("/files/") and method == "GET":
                return self._serve_work_file(path[len("/files/"):])
            return self._api(method, path[len("/api/"):].strip("/").split("/"), query)
        except ApiError as error:
            self._json({"error": str(error)}, error.status)
        except (ValueError, OSError, subprocess.SubprocessError) as error:
            self._json({"error": str(error)}, 400)
        except Exception as error:  # noqa: BLE001
            self._json({"error": f"internal error: {error}"}, 500)

    def _api(self, method: str, parts: list[str], query: dict):
        head = parts[0] if parts else ""
        if method == "GET" and head == "status":
            return self._json({
                "cli": CFG.cli, "cliFound": os.access(CFG.cli, os.X_OK), "work": str(CFG.work),
                "device": CFG.device, "drives": burner.list_drives(), "backend": CFG.backend,
                "tools": burner.tool_status(), "burning": JOBS.busy_burning(),
            })
        if method == "GET" and head == "presets":
            return self._json({"builtIn": builtin_presets(), "user": user_presets()})
        if method == "POST" and head == "presets":
            body = self._body_json()
            preset = {"id": safe_name(body.get("id"), "preset id"),
                      "displayName": str(body.get("displayName") or body.get("id"))[:80],
                      "description": str(body.get("description") or "")[:400],
                      "mediaId": str(body.get("mediaId") or "")[:80],
                      "burnSpeed": integer(body.get("burnSpeed", 4), "burnSpeed", 1, 24),
                      **disc_geometry(body)}
            presets = [p for p in user_presets() if p.get("id") != preset["id"]] + [preset]
            user_presets_path().write_text(json.dumps(presets, indent=2))
            return self._json(preset)
        if method == "DELETE" and head == "presets" and len(parts) == 2:
            presets = [p for p in user_presets() if p.get("id") != parts[1]]
            user_presets_path().write_text(json.dumps(presets, indent=2))
            return self._json({"ok": True})
        if method == "GET" and head == "files":
            return self._json(list_files())
        if method == "DELETE" and head == "files":
            delete_file("/".join(parts[1:]))
            return self._json({"ok": True})
        if method == "POST" and head == "upload":
            kind = (query.get("kind") or ["image"])[0]
            name = safe_name((query.get("name") or [""])[0], "file name")
            ext = Path(name).suffix.lower()
            if kind == "image" and ext in IMAGE_EXT:
                size = self._receive_file(inside(CFG.dir("uploads"), name), MAX_IMAGE_BYTES)
                return self._json({"path": f"uploads/{name}", "name": name, "size": size})
            if kind == "iso" and ext == ".iso":
                target = inside(CFG.dir("isos"), name)
                if target.exists():
                    raise ApiError(409, "An ISO with that name already exists.")
                size = self._receive_file(target, MAX_ISO_BYTES)
                return self._json({"path": f"isos/{name}", "name": name, "size": size})
            raise ApiError(400, "Unsupported upload kind or extension.")
        if method == "POST" and head == "media":
            device = self._body_json().get("device") or CFG.device
            if JOBS.busy_burning():
                raise ApiError(409, "The drive is busy burning.")
            info = burner.read_media(device).to_dict()
            return self._json(info)
        if method == "POST" and head == "eject":
            device = burner.validate_device(self._body_json().get("device") or CFG.device)
            if JOBS.busy_burning():
                raise ApiError(409, "The drive is busy burning.")
            subprocess.run(burner.eject_command(device), timeout=30, check=False)
            return self._json({"ok": True})
        if head == "jobs":
            if method == "GET" and len(parts) == 1:
                return self._json(JOBS.list())
            if method == "GET" and len(parts) == 2:
                return self._json(JOBS.get(parts[1]).to_dict(full=True))
            if method == "POST" and len(parts) == 3 and parts[2] == "cancel":
                JOBS.cancel(parts[1])
                return self._json({"ok": True})
            if method == "POST" and len(parts) == 1:
                body = self._body_json()
                builders = {"generate": make_generate_job, "preview": make_projection_job,
                            "burn": make_burn_job, "calib-target": make_calib_target_job}
                builder = builders.get(body.get("type"))
                if builder is None:
                    raise ApiError(400, "Unknown job type.")
                return self._json(JOBS.submit(builder(body)).to_dict(), 202)
        if method == "POST" and head == "selftest":
            job = Job("selftest", "DVD engine self-test", [("Self-test", [CFG.cli, "selftest"])])
            return self._json(JOBS.submit(job).to_dict(), 202)
        if head == "calib":
            if method == "GET" and len(parts) == 1:
                return self._json(calib_list())
            if len(parts) == 3 and method == "POST":
                name, action = parts[1], parts[2]
                folder = calib_dir(name)
                if not folder.is_dir():
                    raise ApiError(404, "No such calibration.")
                if action == "photo":
                    ext = Path(safe_name((query.get("name") or ["photo.jpg"])[0], "file name")).suffix.lower()
                    if ext not in (".jpg", ".jpeg", ".png"):
                        raise ApiError(400, "Photo must be JPEG or PNG.")
                    for old in folder.glob("photo.*"):
                        old.unlink()
                    for stale in ("rectify.result.json", "fit.result.json", "coarse.result.json", "editor.json"):
                        (folder / stale).unlink(missing_ok=True)
                    self._receive_file(folder / f"photo{ext}", MAX_IMAGE_BYTES)
                    return self._json({"photo": f"calib/{name}/photo{ext}"})
                if action == "editor":
                    body = self._body_json()
                    (folder / "editor.json").write_text(json.dumps(body))
                    return self._json({"ok": True})
                if action == "rectify":
                    return self._json(calib_rectify(name, self._body_json()))
                if action == "fit":
                    return self._json(calib_fit(name, self._body_json()))
                if action == "coarse":
                    return self._json(calib_coarse(name, self._body_json()))
        raise ApiError(404, "Unknown API route.")


class Server(http.server.ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--cli", default="~/dis/disc-image-studio", help="path to the disc-image-studio CLI")
    parser.add_argument("--work", default="~/dis-work", help="work folder (use a USB SSD)")
    parser.add_argument("--repo", default=None, help="repo checkout, for built-in presets (default: parent of pi/)")
    parser.add_argument("--device", default="/dev/sr0")
    parser.add_argument("--backend", choices=("growisofs", "cdrskin"), default="growisofs")
    parser.add_argument("--host", default="0.0.0.0")
    parser.add_argument("--port", type=int, default=8080)
    parser.add_argument("--token", default=None, help="access token (default: generated and saved in <work>/token)")
    args = parser.parse_args(argv)

    global CFG, JOBS
    CFG = Config(args)
    JOBS = JobManager()
    load_translations()
    print(f"Loaded {len(_EXACT)} + {len(_TEMPLATES)} engine message translations")
    if not os.access(CFG.cli, os.X_OK):
        print(f"warning: CLI not found or not executable at {CFG.cli}", file=sys.stderr)
    server = Server((CFG.host, CFG.port), Handler)
    print(f"Disc Image Studio (Pi) on http://{CFG.host}:{CFG.port}/  work={CFG.work}")
    print(f"Access token: {CFG.token}  (open http://<pi-address>:{CFG.port}/#token={CFG.token})")
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
