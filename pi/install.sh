#!/usr/bin/env bash
# Set up a Raspberry Pi 5 (64-bit Raspberry Pi OS) as a Disc Image Studio burn station.
#
#   cd DiscImageStudio && WORK=/mnt/ssd/dis-work ./pi/install.sh
#
# Steps: apt packages -> .NET 10 SDK (user-local) -> publish the linux-arm64 CLI ->
# check the new calib-* commands -> optional systemd service for the web UI.
set -euo pipefail

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
CLI_DIR="${CLI_DIR:-$HOME/dis}"
WORK="${WORK:-$HOME/dis-work}"
PORT="${PORT:-8080}"
DOTNET_ROOT="${DOTNET_ROOT:-$HOME/.dotnet}"

say() { printf '\n\033[1m== %s\033[0m\n' "$*"; }

if [[ "$(uname -m)" != "aarch64" ]]; then
  echo "This script expects 64-bit Raspberry Pi OS (aarch64); found $(uname -m)." >&2
  exit 1
fi

say "Installing system packages"
sudo apt-get update
sudo apt-get install -y dvd+rw-tools cdrskin wodim eject python3 curl ca-certificates
if ! id -nG "$USER" | grep -qw cdrom; then
  sudo usermod -aG cdrom "$USER"
  echo "Added $USER to the cdrom group (takes effect after logging out and in, or for the service at once)."
fi

say "Installing the .NET 10 SDK into $DOTNET_ROOT"
if ! "$DOTNET_ROOT/dotnet" --list-sdks 2>/dev/null | grep -q '^10\.'; then
  curl -fsSL https://dot.net/v1/dotnet-install.sh -o /tmp/dotnet-install.sh
  bash /tmp/dotnet-install.sh --channel 10.0 --install-dir "$DOTNET_ROOT"
fi
export DOTNET_ROOT PATH="$DOTNET_ROOT:$PATH" DOTNET_CLI_TELEMETRY_OPTOUT=1
dotnet --version

say "Publishing the CLI for linux-arm64 into $CLI_DIR"
# Same flags as .github/workflows/build.yml. Building the whole solution is not
# possible on Linux (WPF projects), so only the CLI project is published.
dotnet publish "$REPO/src/DiscImageStudio.Cli/DiscImageStudio.Cli.csproj" \
  -c Release -r linux-arm64 --self-contained true -o "$CLI_DIR" \
  -p:PublishSingleFile=true -p:IncludeNativeLibrariesForSelfExtract=true

say "Checking the CLI"
"$CLI_DIR/disc-image-studio" --help | tee /tmp/dis-help.txt
grep -q calib-fit /tmp/dis-help.txt || { echo "calib-* commands missing from the build" >&2; exit 1; }

say "Preparing the work folder $WORK"
# Warn when the folder would land on the SD card: 4.4 GB ISOs wear it out quickly.
parent="$WORK"
while [[ ! -e "$parent" ]]; do parent="$(dirname "$parent")"; done
source_dev="$(findmnt -n -o SOURCE -T "$parent" || true)"
mount_point="$(findmnt -n -o TARGET -T "$parent" || true)"
echo "It will live on $source_dev (mounted at $mount_point)."
if [[ "$source_dev" == *mmcblk* ]]; then
  echo "WARNING: that is the SD card. Mount the USB SSD first (for example at /mnt/ssd) and re-run with WORK=/mnt/ssd/dis-work,"
  echo "or answer y to continue on the SD card anyway. Continue? [y/N]"
  read -r answer || answer=n
  [[ "$answer" =~ ^[Yy] ]] || exit 1
fi
if ! mkdir -p "$WORK" 2>/dev/null; then
  # e.g. /mnt/ssd is owned by root: create it with sudo and hand it to this user.
  sudo mkdir -p "$WORK"
  sudo chown "$USER:$(id -gn)" "$WORK"
fi
[[ -w "$WORK" ]] || { echo "$WORK is not writable by $USER" >&2; exit 1; }

say "Optional: run the DVD engine self-test now (a few minutes on a Pi 5)? [y/N]"
read -r answer || answer=n
if [[ "$answer" =~ ^[Yy] ]]; then "$CLI_DIR/disc-image-studio" selftest; fi

say "Optional: install the web UI as a service on port $PORT? [y/N]"
read -r answer || answer=n
if [[ "$answer" =~ ^[Yy] ]]; then
  sudo tee /etc/systemd/system/discimage-web.service >/dev/null <<EOF
[Unit]
Description=Disc Image Studio web UI (Pi burn station)
After=network-online.target
Wants=network-online.target
# Do not start until the drive holding the work folder is mounted; otherwise the
# server would quietly create an empty work folder on the SD card at the same path.
RequiresMountsFor=$WORK

[Service]
User=$USER
SupplementaryGroups=cdrom
WorkingDirectory=$REPO/pi
ExecStart=/usr/bin/python3 $REPO/pi/server.py --cli $CLI_DIR/disc-image-studio --work $WORK --port $PORT
Restart=on-failure
Nice=5
# wodim locks its write buffer in memory; without this it fails with
# "Cannot raise RLIMIT_MEMLOCK limits" / "Cannot get mmap".
LimitMEMLOCK=infinity

[Install]
WantedBy=multi-user.target
EOF
  sudo systemctl daemon-reload
  sudo systemctl enable --now discimage-web.service
  sleep 2
  echo "Service started. Open: http://$(hostname -I | awk '{print $1}'):$PORT/#token=$(cat "$WORK/token")"
else
  echo "Start it by hand with:"
  echo "  python3 $REPO/pi/server.py --cli $CLI_DIR/disc-image-studio --work $WORK --port $PORT"
fi
