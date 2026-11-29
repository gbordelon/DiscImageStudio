"""Optical drive helpers for the Raspberry Pi burn station.

Replaces the Windows IMAPI2 path (src/DiscImageStudio.Burning):
  * dvd+rw-mediainfo  -> DVD identification, blank check, capacity
  * cdrskin -minfo    -> CD identification (ATIP lead-out, manufacturer, status)
  * growisofs         -> disc-at-once DVD write of a finished ISO (DVD default)
  * cdrskin           -> SAO (disc-at-once) CD audio/data writes (CD default), or DVD
  * wodim             -> alternative CD DAO writer (cdrecord fork)

CD audio images are .raw big-endian PCM, which cdrecord, wodim and cdrskin all take
with -audio and WITHOUT -swab. Adding -swab byte-swaps the samples and produces a
doubled ("ghosted") picture (docs/CD_AUDIO_COMPATIBILITY.md).

Every command is run with an argument list, never through a shell.
"""

from __future__ import annotations

import os
import re
import shutil
import subprocess
from dataclasses import asdict, dataclass, field

DVD_SECTOR_BYTES = 2048
CD_DATA_SECTOR_BYTES = 2048
CD_AUDIO_SECTOR_BYTES = 2352


@dataclass
class MediaInfo:
    device: str
    ok: bool
    error: str = ""
    family: str = ""            # "dvd" or "cd"
    drive: str = ""
    media_type: str = ""
    media_id: str = ""
    manufacturer: str = ""
    disc_status: str = ""
    blank: bool = False
    free_blocks: int | None = None
    capacity_blocks: int | None = None
    write_speeds: list[str] = field(default_factory=list)
    raw: str = ""

    def to_dict(self) -> dict:
        return asdict(self)


def tool_status() -> dict:
    """Which external tools are installed."""
    return {name: shutil.which(name) is not None
            for name in ("dvd+rw-mediainfo", "growisofs", "cdrskin", "wodim", "eject")}


def list_drives() -> list[str]:
    drives = []
    for name in sorted(os.listdir("/dev")):
        if re.fullmatch(r"sr\d+", name):
            drives.append("/dev/" + name)
    return drives


def validate_device(device: str) -> str:
    """Only plain /dev/srN optical devices are accepted."""
    if not re.fullmatch(r"/dev/sr\d+", device or ""):
        raise ValueError(f"Not an optical drive device: {device!r}")
    return device


def _first(pattern: str, text: str, flags: int = re.MULTILINE) -> str:
    match = re.search(pattern, text, flags)
    return match.group(1).strip() if match else ""


def _int_or_none(text: str) -> int | None:
    match = re.match(r"\s*(-?\d+)", text or "")
    return int(match.group(1)) if match else None


# --------------------------------------------------------------------------- DVD

def parse_mediainfo(device: str, text: str) -> MediaInfo:
    info = MediaInfo(device=device, ok=True, family="dvd", raw=text)
    info.drive = _first(r"^INQUIRY:\s*(.+)$", text)
    info.media_type = _first(r"^\s*Mounted Media:\s*(.+)$", text)
    info.media_id = _first(r"^\s*Media ID:\s*(.+)$", text)
    info.disc_status = _first(r"^\s*Disc status:\s*(.+)$", text)
    info.blank = info.disc_status.lower().startswith("blank")
    # "Free Blocks:" is reported per track; for a blank DVD-R the invisible track is the disc.
    info.free_blocks = _int_or_none(_first(r"^\s*Free Blocks:\s*(.+)$", text))
    capacity = _first(r"^READ CAPACITY:\s*(.+)$", text)
    match = re.search(r"(\d+)\*2048", capacity)
    info.capacity_blocks = int(match.group(1)) if match else None
    info.write_speeds = re.findall(r"^\s*Write Speed #\d+:\s*(.+)$", text, re.MULTILINE)
    if not info.media_type:
        info.ok = False
        info.error = "No disc detected (no 'Mounted Media' line)."
    elif "CD" in info.media_type.upper() and "DVD" not in info.media_type.upper():
        info.family = "cd"
    return info


# --------------------------------------------------------------------------- CD

def parse_cdrskin_minfo(device: str, text: str) -> MediaInfo:
    """cdrskin -minfo, e.g.
         Mounted media class:      CD
         Mounted media type:       CD-R
         disk status:              empty
         ATIP start of lead out: 359849 (79:59/74)
         Manufacturer: CMC Magnetics Corporation
    """
    info = MediaInfo(device=device, ok=True, family="cd", raw=text)
    media_class = _first(r"^\s*Mounted media class:\s*(.+)$", text)
    info.media_type = _first(r"^\s*Mounted media type:\s*(.+)$", text) or media_class
    info.drive = _first(r"^\s*Vendor_info\s*:\s*'?(.+?)'?\s*$", text)
    product = _first(r"^\s*Identifikation\s*:\s*'?(.+?)'?\s*$", text)
    if product:
        info.drive = f"{info.drive} {product}".strip()
    info.disc_status = _first(r"^\s*disk status:\s*(.+)$", text, re.MULTILINE | re.IGNORECASE)
    info.blank = info.disc_status.lower().startswith(("empty", "blank"))
    info.manufacturer = _first(r"^\s*Manufacturer:\s*(.+)$", text)
    info.media_id = _first(r"^\s*Product Id:\s*(.+)$", text) or info.manufacturer
    lead_out = _int_or_none(_first(r"ATIP start of lead out:\s*(.+)$", text))
    # Audio LBA 0 starts after the 150-sector pregap, so the lead-out LBA is the
    # number of user sectors a disc-at-once session can hold.
    info.capacity_blocks = lead_out
    info.free_blocks = lead_out if info.blank else None
    if media_class and media_class.upper() != "CD":
        info.family = "dvd" if media_class.upper() in ("DVD", "BD") else info.family
    if not info.media_type:
        info.ok = False
        info.error = "No disc detected (cdrskin printed no media type)."
    return info


_SPEED_X = re.compile(r"(\d+(?:\.\d+)?)\s*x\b", re.IGNORECASE)


def parse_cd_speeds(text: str) -> list[str]:
    """Write speeds from `cdrskin --list_speeds`. The exact line format is not documented,
    so take every "<n>x" on lines that mention a write speed, keeping the L/H guesses."""
    values: list[float] = []
    notes: dict[float, str] = {}
    for line in text.splitlines():
        lower = line.lower()
        if "speed" not in lower or "read" in lower:
            continue
        for match in _SPEED_X.finditer(line):
            value = float(match.group(1))
            if value <= 0:
                continue
            if value not in values:
                values.append(value)
            if re.search(r"write speed\s*L\b", line, re.IGNORECASE):
                notes[value] = " (lowest)"
            elif re.search(r"write speed\s*H\b", line, re.IGNORECASE):
                notes[value] = " (highest)"
    return [f"{value:g}x{notes.get(value, '')}" for value in sorted(values)]


def read_cd_speeds(device: str, timeout: float = 60) -> tuple[list[str], str]:
    try:
        completed = subprocess.run(["cdrskin", f"dev={device}", "--list_speeds"], capture_output=True,
                                   text=True, timeout=timeout, check=False)
    except (subprocess.TimeoutExpired, OSError):
        return [], ""
    text = (completed.stdout or "") + (completed.stderr or "")
    return parse_cd_speeds(text), text


def read_cd_media(device: str, timeout: float = 90) -> MediaInfo:
    if shutil.which("cdrskin") is None:
        return MediaInfo(device=device, ok=False, family="cd",
                         error="cdrskin is not installed (sudo apt install cdrskin); it is needed for CD media.")
    try:
        # No -eject here: it suppresses -minfo output.
        completed = subprocess.run(["cdrskin", f"dev={device}", "-minfo"], capture_output=True, text=True,
                                   timeout=timeout, check=False)
    except subprocess.TimeoutExpired:
        return MediaInfo(device=device, ok=False, family="cd", error="cdrskin -minfo timed out; is the drive powered?")
    text = (completed.stdout or "") + (completed.stderr or "")
    info = parse_cdrskin_minfo(device, text)
    if info.ok:
        info.write_speeds, speed_text = read_cd_speeds(device)
        if speed_text:
            info.raw += "\n--- cdrskin --list_speeds ---\n" + speed_text
    if completed.returncode != 0 and info.ok and not info.media_type:
        info.ok = False
        info.error = text.strip().splitlines()[-1] if text.strip() else f"cdrskin exited with {completed.returncode}"
    return info


# --------------------------------------------------------------------------- either

def read_media(device: str, timeout: float = 60) -> MediaInfo:
    """DVD details from dvd+rw-mediainfo; CD details from cdrskin when the disc is a CD."""
    device = validate_device(device)
    dvd_text = ""
    if shutil.which("dvd+rw-mediainfo") is not None:
        try:
            completed = subprocess.run(["dvd+rw-mediainfo", device], capture_output=True, text=True,
                                       timeout=timeout, check=False)
            dvd_text = (completed.stdout or "") + (completed.stderr or "")
            info = parse_mediainfo(device, dvd_text)
            # Blank media can make READ CAPACITY fail and the tool exit non-zero even though
            # the media lines are valid, so only a missing media type counts as failure.
            if info.ok and info.family == "dvd":
                return info
        except subprocess.TimeoutExpired:
            return MediaInfo(device=device, ok=False, error="dvd+rw-mediainfo timed out; is the drive powered?")
    # dvd+rw-mediainfo reports "non-DVD media" (or nothing useful) for CDs.
    info = read_cd_media(device, timeout=timeout + 30)
    if not info.ok and dvd_text and "non-DVD" not in dvd_text and "CD" not in dvd_text:
        info.error = "No disc detected."
    return info


def image_kind(path: str) -> str:
    """'cd-audio' for .raw, otherwise 'iso'; whether an ISO is CD or DVD comes from its sidecar."""
    return "cd-audio" if path.lower().endswith(".raw") else "iso"


def image_sectors(path: str, family: str) -> int:
    size = os.path.getsize(path)
    unit = CD_AUDIO_SECTOR_BYTES if image_kind(path) == "cd-audio" else (
        CD_DATA_SECTOR_BYTES if family == "cd" else DVD_SECTOR_BYTES)
    if size % unit:
        raise ValueError(f"Image size {size} is not a multiple of {unit} bytes.")
    return size // unit


def iso_sectors(path: str) -> int:
    return image_sectors(path, "dvd")


def check_fit(info: MediaInfo, image_path: str, family: str = "dvd") -> list[str]:
    """Problems that must stop a burn. An empty list means it is safe to start."""
    problems = []
    if not info.ok:
        problems.append(info.error or "Disc could not be read.")
        return problems
    media = info.media_type.upper()
    if family == "cd":
        if info.family != "cd" or not re.search(r"CD-R(W)?\b", media):
            problems.append(f"This is a CD image, but the drive reports '{info.media_type}'. Insert a blank CD-R.")
        if not info.blank:
            problems.append(f"Disc is not blank (status: {info.disc_status or 'unknown'}). CD-R can only be written once.")
    else:
        # DVD-R and DVD+R carry the same sectors (PSN, ID, scrambling, ECC, EFM+), so the engine's
        # pattern applies to both. Double-layer and rewritable discs are left out: the engine models
        # one layer, and RW media behave differently when blank or formatted.
        recordable = info.family == "dvd" and re.search(r"DVD[-+]R\b", media) and "RW" not in media
        if not recordable or "DL" in media or "DOUBLE" in media or "DUAL" in media:
            problems.append(f"Expected a single-layer DVD-R or DVD+R; drive reports '{info.media_type}'.")
        if not info.blank:
            problems.append(f"Disc is not blank (status: {info.disc_status or 'unknown'}). DVD±R can only be written once.")
    if problems:
        return problems
    sectors = image_sectors(image_path, family)
    if info.free_blocks is not None and sectors > info.free_blocks:
        problems.append(f"Image needs {sectors} sectors but the disc holds {info.free_blocks}. "
                        "Lower Usable sectors to the disc's capacity and generate again.")
    return problems


def default_backend(family: str, audio: bool = False) -> str:
    """growisofs for DVD, cdrskin for CD. wodim stays available when picked by hand, but it
    needs to lock ~12 MB of memory, which an ordinary user cannot do without a raised
    RLIMIT_MEMLOCK (see LimitMEMLOCK in the systemd unit written by install.sh)."""
    return "cdrskin" if family == "cd" else "growisofs"


def burn_command(backend: str, device: str, image_path: str, speed: int, dry_run: bool = False,
                 family: str = "dvd") -> list[str]:
    device = validate_device(device)
    if not isinstance(speed, int) or not 1 <= speed <= 52:
        raise ValueError("Write speed must be an integer 1-52.")
    image_path = os.path.realpath(image_path)
    audio = image_kind(image_path) == "cd-audio"
    if audio and family != "cd":
        raise ValueError(".raw audio images can only go to CD media.")
    if backend in ("", "auto", None):
        backend = default_backend(family, audio)
    if backend == "growisofs":
        if family == "cd":
            raise ValueError("growisofs writes DVDs only; choose cdrskin or wodim for CDs.")
        # -dvd-compat closes the disc; force DAO so the user data starts at a fixed
        # place with no incremental-recording link blocks inside the picture.
        command = ["growisofs", "-dvd-compat", "-use-the-force-luke=dao", f"-speed={speed}"]
        if dry_run:
            command.append("-dry-run")
        command += ["-Z", f"{device}={image_path}"]
        return command
    if backend in ("cdrskin", "wodim"):
        if backend == "wodim" and family != "cd":
            raise ValueError("Use growisofs or cdrskin for DVDs.")
        # One track, disc-at-once, standard 150-sector pregap; never -swab for .raw audio.
        command = [backend, "-v", f"dev={device}", "-sao" if backend == "cdrskin" else "-dao",
                   f"speed={speed}", "-eject"]
        if backend == "cdrskin" and audio:
            # cdrskin 1.5.x predicts an audio session in 2048-byte blocks (bytes / 2048), so a
            # full-length CD-DA track (2352-byte sectors) fails its "does not fit" test even
            # when it fits. check_fit() has already compared the exact 2352-byte sector count
            # with the ATIP capacity before any burn starts, so its -force escape is safe here.
            command.append("-force")
        if dry_run:
            command.append("-dummy")
        command += ["-audio" if audio else "-data", image_path]
        return command
    raise ValueError(f"Unknown burn backend: {backend}")


_GROWISOFS_PROGRESS = re.compile(r"\(\s*([\d.]+)%\)|([\d.]+)%\s+done")
_CDRSKIN_PROGRESS = re.compile(r"(\d+)\s+of\s+(\d+)\s+MB written")


_ACTUAL_SPEED = [
    re.compile(r"at speed\s+(\d+(?:\.\d+)?)", re.IGNORECASE),          # "Starting to write ... at speed 24.0"
    re.compile(r"MB written.*?(\d+(?:\.\d+)?)x\.?\s*$"),              # cdrskin / wodim progress, "... 24.0x."
    re.compile(r"@\s*(\d+(?:\.\d+)?)x"),                                # growisofs, "( 12.3%) @4.0x"
]


def parse_actual_speed(line: str) -> float | None:
    """The write speed a burner reports while writing (what the drive chose)."""
    for pattern in _ACTUAL_SPEED:
        match = pattern.search(line)
        if match:
            value = float(match.group(1))
            if value > 0:
                return value
    return None


def parse_progress(line: str) -> float | None:
    """Return 0-100 from a growisofs, cdrskin or wodim progress line."""
    match = _GROWISOFS_PROGRESS.search(line)
    if match:
        return float(match.group(1) or match.group(2))
    match = _CDRSKIN_PROGRESS.search(line)
    if match and int(match.group(2)) > 0:
        return 100.0 * int(match.group(1)) / int(match.group(2))
    return None


def eject_command(device: str) -> list[str]:
    return ["eject", validate_device(device)]
