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
SUBDIRS = ("uploads", "isos", "previews", "calib", "data", "logs", "layouts")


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
        presets.append({**item, "family": "dvd", "builtIn": True})
    for item in data.get("cdPresets", []):
        # Normalise the CD preset keys to the shape the UI and disc_geometry() use.
        presets.append({
            "id": item.get("id"), "displayName": item.get("displayName"), "description": item.get("description", ""),
            "family": "cd", "builtIn": True,
            "totalSectors": item.get("sectors"), "usableSectors": item.get("usableSectors", item.get("sectors")),
            "innerRadiusMm": item.get("innerRadiusMm"), "outerRadiusMm": item.get("outerRadiusMm"),
            "velocityMmPerSecond": item.get("linearVelocityMmPerSecond", 1200),
            "pitchLinear": item.get("pitchLinear", 0), "pitchQuadratic": item.get("pitchQuadratic", 0),
            "pitchCubic": item.get("pitchCubic", 0),
        })
    return presets


def user_presets_path() -> Path:
    return CFG.work / "presets.json"


def user_presets() -> list[dict]:
    try:
        presets = json.loads(user_presets_path().read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return []
    for preset in presets:
        preset.setdefault("family", "dvd")
    return presets


def disc_family(body: dict) -> str:
    family = (body.get("family") or "dvd").lower()
    if family not in ("dvd", "cd"):
        raise ApiError(400, "family must be dvd or cd.")
    return family


def disc_geometry(body: dict) -> dict:
    """Validated DVD or CD geometry from a request body (preset-shaped keys)."""
    family = disc_family(body)
    cd = family == "cd"
    total = integer(body.get("totalSectors"), "totalSectors", 1000 if cd else 16, 400_000 if cd else 2_500_000)
    usable_raw = body.get("usableSectors")
    usable = integer(usable_raw, "usableSectors", 16, total) if usable_raw not in (None, "") else total
    if not cd and usable % 16:
        raise ApiError(400, "usableSectors must be a multiple of 16 (one DVD ECC block).")
    inner = num(body.get("innerRadiusMm"), "innerRadiusMm", 20, 30)
    outer = num(body.get("outerRadiusMm"), "outerRadiusMm", 30, 60)
    if outer <= inner:
        raise ApiError(400, "outerRadiusMm must be larger than innerRadiusMm.")
    g = {
        "family": family,
        "totalSectors": total,
        "usableSectors": usable,
        "innerRadiusMm": inner,
        "outerRadiusMm": outer,
        "pitchLinear": num(body.get("pitchLinear", 0), "pitchLinear", -0.5, 0.5),
        "pitchQuadratic": num(body.get("pitchQuadratic", 0), "pitchQuadratic", -0.5, 0.5),
        "pitchCubic": num(body.get("pitchCubic", 0), "pitchCubic", -0.5, 0.5),
    }
    if cd:
        g["velocityMmPerSecond"] = num(body.get("velocityMmPerSecond", 1200), "velocityMmPerSecond", 1000, 1500)
    else:
        g["channelBitLengthNm"] = num(body.get("channelBitLengthNm", 133.3), "channelBitLengthNm", 120, 150)
    return g


def cd_geometry_args(g: dict, measured: bool = False) -> list[str]:
    """cd-generate / cd-preview-* geometry; measured=True adds the actual-* twin (no warp)."""
    args = ["--r0", fmt(g["innerRadiusMm"]), "--r1", fmt(g["outerRadiusMm"]),
            "--sectors", str(g["totalSectors"]), "--usable-sectors", str(g["usableSectors"]),
            "--velocity", fmt(g["velocityMmPerSecond"]),
            "--pitch-linear", fmt(g["pitchLinear"]), "--pitch-quadratic", fmt(g["pitchQuadratic"]),
            "--pitch-cubic", fmt(g["pitchCubic"])]
    if measured:
        args += ["--actual-r0", fmt(g["innerRadiusMm"]), "--actual-r1", fmt(g["outerRadiusMm"]),
                 "--actual-pitch-linear", fmt(g["pitchLinear"]), "--actual-pitch-quadratic", fmt(g["pitchQuadratic"]),
                 "--actual-pitch-cubic", fmt(g["pitchCubic"])]
    return args


def geometry_args(g: dict, prefix: str = "") -> list[str]:
    return [
        f"--{prefix}inner-radius-mm", fmt(g["innerRadiusMm"]),
        f"--{prefix}outer-radius-mm", fmt(g["outerRadiusMm"]),
        f"--{prefix}pitch-linear", fmt(g["pitchLinear"]),
        f"--{prefix}pitch-quadratic", fmt(g["pitchQuadratic"]),
        f"--{prefix}pitch-cubic", fmt(g["pitchCubic"]),
    ]


def tone_args(body: dict, family: str = "dvd") -> list[str]:
    tone = body.get("tone") or {}
    dither = num(tone.get("dither", 0), "tone dither", 0, 1)
    brightness = num(tone.get("brightness", 0), "tone brightness", -64, 64)
    levels = integer(tone.get("levels", 2), "tone levels", 2, 4)
    if levels not in (2, 4) or (family == "dvd" and levels != 2):
        raise ApiError(400, "Tone levels: 2 for DVD; 2 or 4 for CD.")
    if dither == 0 and brightness == 0 and levels == 2:
        return []
    return ["--tone-dither", fmt(dither), "--tone-levels", str(levels), "--tone-brightness", fmt(brightness)]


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
                    if job.kind == "burn":
                        actual = burner.parse_actual_speed(line)
                        if actual is not None:
                            job.meta["actualSpeed"] = actual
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

def output_name(body: dict) -> str:
    out = safe_name(body.get("output"), "output name")
    return re.sub(r"\.(iso|raw)$", "", out, flags=re.IGNORECASE)


def hybrid_args(body: dict, cd: bool) -> list[str]:
    data_dir = inside(CFG.dir("data"), safe_name(body.get("dataDir"), "data folder"))
    if not data_dir.is_dir():
        raise ApiError(404, "Data folder not found under <work>/data.")
    position = body.get("filePosition", "inner")
    if position not in ("inner", "outer"):
        raise ApiError(400, "filePosition must be inner or outer.")
    args = ["--data-dir", str(data_dir), "--file-position", position]
    label = (body.get("volumeLabel") or "").strip()
    if label:
        if not re.fullmatch(r"[A-Za-z0-9_ ]{1,32}", label):
            raise ApiError(400, "volumeLabel: letters, digits, space or _ (max 32).")
        args += ["--volume-label", label.upper() if cd else label]
    return args


def make_generate_job(body: dict) -> Job:
    image = safe_name(body.get("image"), "image")
    image_path = inside(CFG.dir("uploads"), image)
    if not image_path.is_file():
        raise ApiError(404, f"Uploaded image not found: {image}")
    out = output_name(body)
    g = disc_geometry(body)
    cd = g["family"] == "cd"
    mode = body.get("mode", "image")
    if mode not in ("image", "hybrid"):
        raise ApiError(400, "mode must be image or hybrid.")
    # CD picture-only discs are CD-DA audio (.raw, big-endian); CD with files is a Mode 1 ISO.
    target = inside(CFG.dir("isos"), out + (".raw" if cd and mode == "image" else ".iso"))
    for existing in (".iso", ".raw"):
        if inside(CFG.dir("isos"), out + existing).exists():
            raise ApiError(409, f"{out}{existing} already exists; delete it or pick another name.")
    angle = num(body.get("startAngleDeg") or 0, "startAngleDeg", -360, 360)
    readback = inside(CFG.dir("previews"), out + ".readback.png")

    if cd:
        command = [CFG.cli, "cd-generate", "--input", str(image_path), "--output", str(target),
                   *cd_geometry_args(g), "--interleave", "true", "--cue", "false", *tone_args(body, "cd")]
        if angle:
            command += ["--theta0", fmt(angle)]
        if mode == "hybrid":
            command += hybrid_args(body, cd=True)
        preview = [CFG.cli, "cd-preview-track", "--track", str(target), "--output", str(readback),
                   *cd_geometry_args(g)]
    else:
        command = [CFG.cli, "solve", "--image", str(image_path), "--iso-output", str(target),
                   "--total-sectors", str(g["totalSectors"]), "--channel-bit-nm", fmt(g["channelBitLengthNm"]),
                   "--fast-parallelism", "0", *geometry_args(g), *tone_args(body, "dvd")]
        if angle:
            command += ["--start-angle-deg", fmt(angle)]
        if mode == "hybrid":
            command += hybrid_args(body, cd=False)
        else:
            # Without --fill-sectors the engine writes a single 16-sector ECC block.
            command += ["--fill-sectors", str(g["usableSectors"])]
        preview = [CFG.cli, "simulate", "--iso", str(target), "--output", str(readback),
                   "--channel-bit-nm", fmt(g["channelBitLengthNm"]), *geometry_args(g)]

    steps = [("Generate CD image" if cd else "Generate ISO", command)]
    if body.get("readbackPreview", True):
        steps.append(("Simulate read-back", preview))

    def done(job: Job):
        meta = {"family": g["family"], "image": image, "geometry": g, "mode": mode, "created": time.time(),
                "presetId": body.get("presetId"), "tone": body.get("tone") or {}}
        target.with_name(target.name + ".studio.json").write_text(json.dumps(meta, indent=2))
        job.result = {"iso": f"isos/{target.name}", "family": g["family"],
                      "readback": f"previews/{readback.name}" if readback.exists() else None}

    return Job("generate", f"Generate {target.name}", steps, on_done=done, meta={"output": target.name})


def make_projection_job(body: dict) -> Job:
    image = safe_name(body.get("image"), "image")
    image_path = inside(CFG.dir("uploads"), image)
    if not image_path.is_file():
        raise ApiError(404, f"Uploaded image not found: {image}")
    g = disc_geometry(body)
    png = inside(CFG.dir("previews"), f"{Path(image).stem}.projection.{uuid.uuid4().hex[:6]}.png")
    if g["family"] == "cd":
        command = [CFG.cli, "cd-preview-warp", "--input", str(image_path), "--output", str(png),
                   *cd_geometry_args(g, measured=True), *tone_args(body, "cd")]
    else:
        command = [CFG.cli, "calibrate", "--image", str(image_path), "--output", str(png),
                   "--total-sectors", str(g["totalSectors"]), "--fill-sectors", str(g["usableSectors"]),
                   "--channel-bit-nm", fmt(g["channelBitLengthNm"]),
                   *geometry_args(g, "generated-"), *geometry_args(g, "actual-"), *tone_args(body, "dvd")]
    # geometry_args("generated-") emits --generated-pitch-*, which the engine accepts.

    def done(job: Job):
        job.result = {"preview": f"previews/{png.name}"}

    return Job("preview", f"Projection preview of {image}", [("Render preview", command)], on_done=done)


def image_family(path: Path) -> str:
    """CD or DVD for a burnable image: .raw is CD audio; an ISO's family is in its sidecar."""
    if path.suffix.lower() == ".raw":
        return "cd"
    meta = read_json(path.with_name(path.name + ".studio.json")) or {}
    if meta.get("family") in ("cd", "dvd"):
        return meta["family"]
    state = read_json(path.with_name("state.json")) if path.name.startswith("target.") else None
    return (state or {}).get("family", "dvd")


def resolve_image(rel: str) -> Path:
    parts = rel.split("/")
    if len(parts) == 2 and parts[0] == "isos":
        path = inside(CFG.work, "isos", safe_name(parts[1], "image"))
    elif len(parts) == 3 and parts[0] == "calib" and parts[2] in ("target.iso", "target.raw"):
        path = inside(calib_dir(parts[1]), parts[2])
    else:
        raise ApiError(400, "image must be isos/<name>.iso|.raw or calib/<name>/target.iso|.raw")
    if path.suffix.lower() not in (".iso", ".raw") or not path.is_file():
        raise ApiError(404, "Image not found.")
    return path


def make_burn_job(body: dict) -> Job:
    rel = body.get("iso") or ""
    image = resolve_image(rel)
    family = image_family(image)
    device = burner.validate_device(body.get("device") or CFG.device)
    speed = integer(body.get("speed", 4), "speed", 1, 52)
    backend = body.get("backend") or "auto"
    if backend == "auto":
        backend = CFG.backend if family == "dvd" else burner.default_backend("cd", image.suffix.lower() == ".raw")
    dry_run = bool(body.get("dryRun"))
    if JOBS.busy_burning():
        raise ApiError(409, "Another burn is already queued or running.")
    try:
        command = burner.burn_command(backend, device, str(image), speed, dry_run=dry_run, family=family)
    except ValueError as error:
        raise ApiError(400, str(error)) from None
    record: dict = {}

    def precheck(job: Job) -> list[str]:
        info = burner.read_media(device)
        job.log.append(f"media: {info.media_type} | id {info.media_id} | {info.disc_status} | free {info.free_blocks}")
        record.update(media=info.to_dict())
        record["media"].pop("raw", None)
        return burner.check_fit(info, str(image), family)

    def done(job: Job):
        record.update(iso=rel, family=family, speed=speed, actualSpeed=job.meta.get("actualSpeed"),
                      backend=backend, dryRun=dry_run, finished=time.time(),
                      sectors=burner.image_sectors(str(image), family), notes=body.get("notes", ""))
        with open(CFG.dir("logs") / "burns.jsonl", "a", encoding="utf-8") as log:
            log.write(json.dumps(record) + "\n")
        job.result = record

    title = f"{'Test-burn' if dry_run else 'Burn'} {image.name} ({family.upper()}) at {speed}x"
    return Job("burn", title, [("Burn", command)], precheck=precheck, on_done=done,
               meta={"iso": rel, "speed": speed, "dryRun": dry_run, "family": family})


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
    cd = g["family"] == "cd"
    if cd and stage == "coarse" and g["velocityMmPerSecond"] != 1200:
        raise ApiError(400, "The CD coarse target needs the standard 1200 mm/s scanning velocity.")
    folder.mkdir(parents=True)
    request = {
        "kind": g["family"], "innerRadiusMm": g["innerRadiusMm"], "outerRadiusMm": g["outerRadiusMm"],
        "totalSectors": g["totalSectors"], "usableSectors": g["usableSectors"],
        "pitchLinear": g["pitchLinear"], "pitchQuadratic": g["pitchQuadratic"], "pitchCubic": g["pitchCubic"],
        "artwork": stage,
    }
    if cd:
        request["velocityMmPerSecond"] = g["velocityMmPerSecond"]
    else:
        request["channelBitNm"] = g["channelBitLengthNm"]
    target_name = "target.raw" if cd else "target.iso"
    (folder / "target.request.json").write_text(json.dumps(request, indent=2))
    (folder / "state.json").write_text(json.dumps({
        "name": name, "stage": stage, "family": g["family"], "created": time.time(), "startGeometry": g,
        "previous": body.get("previous", ""),
        "mediaId": body.get("mediaId", ""), "notes": body.get("notes", "")}, indent=2))
    command = [CFG.cli, "calib-target", "--input", str(folder / "target.request.json"),
               "--iso-output", str(folder / target_name), "--output", str(folder / "target.result.json")]

    def done(job: Job):
        job.result = {"iso": f"calib/{name}/{target_name}", "family": g["family"]}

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


def pitch_twist(body: dict) -> dict:
    """Degrees each radius turns per ppm change of c1, c2, c3 (engine's own spiral; cached)."""
    g = disc_geometry(body)
    request = {"kind": g["family"], "innerRadiusMm": g["innerRadiusMm"], "outerRadiusMm": g["outerRadiusMm"],
               "totalSectors": g["totalSectors"], "pitchLinear": g["pitchLinear"],
               "pitchQuadratic": g["pitchQuadratic"], "pitchCubic": g["pitchCubic"]}
    if g["family"] == "cd":
        request["velocityMmPerSecond"] = g["velocityMmPerSecond"]
    else:
        request["channelBitNm"] = g["channelBitLengthNm"]
    key = json.dumps(request, sort_keys=True)
    with _TWIST_LOCK:
        if key in _TWIST_CACHE:
            return _TWIST_CACHE[key]
    folder = CFG.work / "tmp"
    folder.mkdir(exist_ok=True)
    stem = folder / f"pitch-twist-{uuid.uuid4().hex}"
    request_path, result_path = stem.with_suffix(".request.json"), stem.with_suffix(".json")
    try:
        request_path.write_text(json.dumps(request))
        result = run_cli_json(["pitch-twist", "--input", str(request_path), "--output", str(result_path)],
                              result_path, timeout=60)
    finally:
        for path in (request_path, result_path):
            path.unlink(missing_ok=True)
    result.pop("cliOutput", None)
    with _TWIST_LOCK:
        if len(_TWIST_CACHE) > 32:
            _TWIST_CACHE.clear()
        _TWIST_CACHE[key] = result
    return result


_TWIST_CACHE: dict[str, dict] = {}
_TWIST_LOCK = threading.Lock()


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


def calib_expected(name: str) -> dict:
    """Guide radii of the six coarse band edges under the session's start geometry (cached)."""
    folder = calib_dir(name)
    cached = read_json(folder / "expected.json")
    if cached and cached.get("expectedEdgesMm"):
        return cached
    record = folder / "target.calibration.json"
    if not record.exists():
        raise ApiError(409, "Generate the calibration target first.")
    (folder / "expected.request.json").write_text(json.dumps({"expectedOnly": True}))
    result_path = folder / "expected.json"
    result_path.unlink(missing_ok=True)
    result = run_cli_json(["calib-coarse", "--session", str(record), "--input", str(folder / "expected.request.json"),
                           "--output", str(result_path)], result_path, timeout=120)
    result.pop("cliOutput", None)
    result_path.write_text(json.dumps(result))
    return result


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
            "hasTarget": ((folder / "target.iso").exists() or (folder / "target.raw").exists())
                         and (folder / "target.calibration.json").exists(),
            "targetImage": next((f"calib/{folder.name}/{p.name}" for p in (folder / "target.iso", folder / "target.raw")
                                 if p.exists()), None),
            "photo": f"calib/{folder.name}/{photo}" if photo else None,
            "editor": read_json(folder / "editor.json"),
            "rectify": read_json(folder / "rectify.result.json"),
            "fit": translate_result(read_json(folder / "fit.result.json") or {}) or None,
            "coarse": translate_result(read_json(folder / "coarse.result.json") or {}) or None,
            "expected": read_json(folder / "expected.json"),
            "target": read_json(folder / "target.result.json"),
        })
    return items


def read_json(path: Path):
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None


# --------------------------------------------------------------------------- layouts

LAYOUT_GRIDS = {(1, 1), (2, 3), (3, 2), (3, 3)}


def layout_rows(shape: str) -> list[int]:
    """Discs per row for a layout shape: "2x3" style grids or hexagonal "hex-3-4-3"."""
    m = re.fullmatch(r"([1-3])x([1-3])", shape)
    if m:
        rows, cols = int(m.group(1)), int(m.group(2))
        if (rows, cols) not in LAYOUT_GRIDS:
            raise ApiError(400, "Grid layouts are 1x1, 2x3, 3x2 or 3x3.")
        return [cols] * rows
    m = re.fullmatch(r"hex-([1-7](?:-[1-7]){0,6})", shape)
    if not m:
        raise ApiError(400, "Layout must be a grid (2x3, 3x2, 3x3) or hexagonal rows like hex-3-4-3.")
    lengths = [int(n) for n in m.group(1).split("-")]
    if not 2 <= sum(lengths) <= 30:
        raise ApiError(400, "Hexagonal layouts hold 2 to 30 discs.")
    return lengths


def save_layout(body: dict) -> dict:
    """A multi-disc layout: the editor state plus one entry per disc. Pictures and ISOs
    are ordinary uploads/ and isos/ files; this only records how they belong together."""
    name = safe_name(body.get("name"), "layout name")
    shape = str(body.get("shape") or f'{body.get("rows")}x{body.get("cols")}')[:40]
    row_lengths = layout_rows(shape)
    rows, cols = len(row_lengths), max(row_lengths)
    gap = num(body.get("gapMm", 0), "gapMm", 0, 200)
    discs = body.get("discs")
    if not isinstance(discs, list) or len(discs) != sum(row_lengths):
        raise ApiError(400, "discs must list every position of the layout.")
    expected = {f"{'ABCDEFG'[r]}{c + 1}" for r, n in enumerate(row_lengths) for c in range(n)}
    clean = []
    for disc in discs:
        if not isinstance(disc, dict):
            raise ApiError(400, "Each disc must be an object.")
        disc_id = str(disc.get("id", ""))
        if disc_id not in expected:
            raise ApiError(400, f"Disc id {disc_id[:8]!r} does not belong to layout {shape}.")
        expected.discard(disc_id)
        entry = {"id": disc_id, "included": bool(disc.get("included", True)),
                 "xMm": num(disc.get("xMm", 0), "xMm", -2000, 2000), "yMm": num(disc.get("yMm", 0), "yMm", -2000, 2000)}
        for key, folder in (("picture", "uploads"), ("iso", "isos")):
            if disc.get(key):
                entry[key] = safe_name(disc[key], key)
        clean.append(entry)
    layout = {
        "name": name, "shape": shape, "rows": rows, "cols": cols, "gapMm": gap, "saved": time.time(),
        "family": disc_family(body), "image": safe_name(body["image"], "image") if body.get("image") else None,
        "presetId": str(body.get("presetId") or "")[:100],
        "geometry": disc_geometry(body.get("geometry") or {}) if body.get("geometry") else None,
        "tone": body.get("tone") if isinstance(body.get("tone"), dict) else {},
        "editor": body.get("editor") if isinstance(body.get("editor"), dict) else {},
        "discs": clean,
    }
    text = json.dumps(layout, indent=2)
    if len(text) > 256 * 1024:
        raise ApiError(413, "Layout record too large.")
    inside(CFG.dir("layouts"), name + ".json").write_text(text)
    return layout


def list_layouts() -> list[dict]:
    items = []
    for path in sorted(CFG.dir("layouts").glob("*.json"), key=lambda p: p.stat().st_mtime, reverse=True):
        layout = read_json(path)
        if isinstance(layout, dict):
            items.append(layout)
    return items


def burn_history() -> list[dict]:
    """Finished burns from the burn log (newest last), for per-disc 'burned' status."""
    entries = []
    try:
        lines = (CFG.dir("logs") / "burns.jsonl").read_text(encoding="utf-8").splitlines()
    except OSError:
        return entries
    for line in lines[-2000:]:
        try:
            record = json.loads(line)
        except ValueError:
            continue
        entries.append({"iso": record.get("iso"), "finished": record.get("finished"),
                        "dryRun": bool(record.get("dryRun")), "speed": record.get("speed"),
                        "actualSpeed": record.get("actualSpeed")})
    return entries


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
        "isos": [dict(item, family=image_family(CFG.work / item["path"]))
                 for item in entries("isos", "*.iso") + entries("isos", "*.raw")],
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
        for extra in (path.with_name(path.name + ".json"), path.with_name(path.name + ".studio.json"),
                      path.with_suffix(".cue")):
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
            preset = {"id": safe_name(body.get("id"), "preset id"), "family": disc_family(body),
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
        if method == "POST" and head == "pitch-twist":
            return self._json(pitch_twist(self._body_json()))
        if head == "layouts":
            if method == "GET" and len(parts) == 1:
                return self._json(list_layouts())
            if method == "POST" and len(parts) == 1:
                return self._json(save_layout(self._body_json()))
            if method == "DELETE" and len(parts) == 2:
                inside(CFG.dir("layouts"), safe_name(parts[1], "layout name") + ".json").unlink(missing_ok=True)
                return self._json({"ok": True})
        if method == "GET" and head == "burns":
            return self._json(burn_history())
        if method == "GET" and head == "files":
            return self._json(list_files())
        if method == "POST" and head == "files" and parts[1:] == ["delete"]:
            paths = self._body_json().get("paths")
            if not isinstance(paths, list) or not paths or len(paths) > 500:
                raise ApiError(400, "paths must list 1 to 500 files.")
            deleted, failed = [], []
            for rel in paths:
                try:
                    delete_file(str(rel))
                    deleted.append(rel)
                except ApiError as error:
                    failed.append({"path": str(rel)[:200], "error": str(error)})
            return self._json({"deleted": deleted, "failed": failed})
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
            if kind == "iso" and ext in (".iso", ".raw"):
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
                if action == "expected":
                    return self._json(calib_expected(name))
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
    parser.add_argument("--backend", choices=("growisofs", "cdrskin"), default="growisofs",
                        help="DVD writer (CDs always use cdrskin unless wodim is picked in the UI)")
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
