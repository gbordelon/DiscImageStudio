#!/usr/bin/env bash
# Install or update the systemd services for the Pi burn station. Safe to run again at any time:
# files are only rewritten when their content changes, and the services are (re)started at the end.
#
#   ./pi/setup.sh                       # keeps the settings of an existing install
#   WORK=/mnt/art/dis-work ./pi/setup.sh
#
# Services:
#   discimage-web.service    the web UI (port 8080)
#   discimage-admin.service  the admin page (port 8081): git pull, rebuild the CLI, restart the web UI
#
# Also installs:
#   /etc/systemd/journald.conf.d/discimage.conf   keep logs across reboots (capped at 200 MB)
#   /etc/sudoers.d/discimage-admin                lets the admin page restart the services, nothing else
#
# Settings (environment variables; an existing discimage-web.service supplies the defaults):
#   WORK, CLI_DIR, PORT (8080), ADMIN_PORT (8081), DOTNET_ROOT, SERVICE_USER, JOURNAL_PERSIST (1)
set -euo pipefail

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
WEB_UNIT=/etc/systemd/system/discimage-web.service
ADMIN_UNIT=/etc/systemd/system/discimage-admin.service
JOURNAL_CONF=/etc/systemd/journald.conf.d/discimage.conf
SUDOERS=/etc/sudoers.d/discimage-admin

say() { printf '\n\033[1m== %s\033[0m\n' "$*"; }
SUDO=""
[[ $EUID -eq 0 ]] || SUDO="sudo"

SERVICE_USER="${SERVICE_USER:-${SUDO_USER:-$USER}}"
if [[ "$SERVICE_USER" == "root" ]]; then
  echo "Run this as the user that owns the repo (it uses sudo itself), or set SERVICE_USER." >&2
  exit 1
fi
SERVICE_GROUP="$(id -gn "$SERVICE_USER")"
USER_HOME="$(getent passwd "$SERVICE_USER" | cut -d: -f6)"

# Defaults come from an existing web unit, so re-running keeps the work folder, CLI and port.
existing() { [[ -f "$WEB_UNIT" ]] && grep -oP -- "(?<=--$1 )\S+" "$WEB_UNIT" | head -n1 || true; }
WORK="${WORK:-$(existing work)}"; WORK="${WORK:-$USER_HOME/dis-work}"
CLI="$(existing cli)"
CLI_DIR="${CLI_DIR:-${CLI:+$(dirname "$CLI")}}"; CLI_DIR="${CLI_DIR:-$USER_HOME/dis}"
PORT="${PORT:-$(existing port)}"; PORT="${PORT:-8080}"
ADMIN_PORT="${ADMIN_PORT:-8081}"
DOTNET_ROOT="${DOTNET_ROOT:-$USER_HOME/.dotnet}"
JOURNAL_PERSIST="${JOURNAL_PERSIST:-1}"
PYTHON="$(command -v python3)"
SYSTEMCTL="$(command -v systemctl)"

say "Settings"
cat <<EOF
  repo         $REPO
  user         $SERVICE_USER
  work folder  $WORK
  CLI          $CLI_DIR/disc-image-studio
  web UI       port $PORT
  admin page   port $ADMIN_PORT
  .NET         $DOTNET_ROOT
EOF
[[ -x "$CLI_DIR/disc-image-studio" ]] || echo "  note: the CLI is not built yet; run ./pi/install.sh or use the admin page's Rebuild CLI."
[[ -d "$WORK" ]] || echo "  note: $WORK does not exist yet; the web UI starts once its drive is mounted and the folder exists."

changed_units=0
changed_journal=0

# install_file DEST MODE: write stdin to DEST only when the content differs. Returns 0 when written.
install_file() {
  local dest="$1" mode="$2" tmp
  tmp="$(mktemp)"
  cat >"$tmp"
  if [[ -f "$dest" ]] && $SUDO cmp -s "$tmp" "$dest"; then
    rm -f "$tmp"; echo "  unchanged: $dest"; return 1
  fi
  $SUDO install -D -m "$mode" -o root -g root "$tmp" "$dest"
  rm -f "$tmp"; echo "  written:   $dest"; return 0
}

say "systemd units"
install_file "$WEB_UNIT" 0644 <<EOF && changed_units=1 || true
[Unit]
Description=Disc Image Studio web UI (Pi burn station)
After=network-online.target
Wants=network-online.target
# Do not start until the drive holding the work folder is mounted; otherwise the
# server would quietly create an empty work folder on the SD card at the same path.
RequiresMountsFor=$WORK

[Service]
User=$SERVICE_USER
Group=$SERVICE_GROUP
SupplementaryGroups=cdrom
WorkingDirectory=$REPO/pi
ExecStart=$PYTHON $REPO/pi/server.py --cli $CLI_DIR/disc-image-studio --work $WORK --port $PORT
Environment=PYTHONUNBUFFERED=1
StandardOutput=journal
StandardError=journal
SyslogIdentifier=discimage-web
Restart=on-failure
RestartSec=3
Nice=5
# wodim locks its write buffer in memory; without this it fails with
# "Cannot raise RLIMIT_MEMLOCK limits" / "Cannot get mmap".
LimitMEMLOCK=infinity

[Install]
WantedBy=multi-user.target
EOF

install_file "$ADMIN_UNIT" 0644 <<EOF && changed_units=1 || true
[Unit]
Description=Disc Image Studio admin page (git pull, rebuild, restart)
After=network-online.target
Wants=network-online.target

[Service]
User=$SERVICE_USER
Group=$SERVICE_GROUP
# systemd-journal: read the web UI's log for the admin page.
SupplementaryGroups=systemd-journal
WorkingDirectory=$REPO/pi
ExecStart=$PYTHON $REPO/pi/admin.py --repo $REPO --work $WORK --cli-dir $CLI_DIR --port $ADMIN_PORT --web-port $PORT --dotnet-root $DOTNET_ROOT --systemctl $SYSTEMCTL
Environment=PYTHONUNBUFFERED=1
Environment=DOTNET_CLI_TELEMETRY_OPTOUT=1
Environment=DOTNET_ROOT=$DOTNET_ROOT
Environment=HOME=$USER_HOME
StandardOutput=journal
StandardError=journal
SyslogIdentifier=discimage-admin
Restart=on-failure
RestartSec=3

[Install]
WantedBy=multi-user.target
EOF

say "journald"
if [[ "$JOURNAL_PERSIST" == "1" ]]; then
  install_file "$JOURNAL_CONF" 0644 <<EOF && changed_journal=1 || true
# Disc Image Studio: keep service logs across reboots, capped so the SD card is not filled.
[Journal]
Storage=persistent
SystemMaxUse=200M
EOF
else
  if [[ -f "$JOURNAL_CONF" ]]; then $SUDO rm -f "$JOURNAL_CONF"; changed_journal=1; echo "  removed:   $JOURNAL_CONF"; fi
fi
if [[ $changed_journal -eq 1 ]]; then
  $SUDO "$SYSTEMCTL" restart systemd-journald
  echo "  restarted systemd-journald"
fi

say "sudo rule for the admin page"
tmp_sudoers="$(mktemp)"
cat >"$tmp_sudoers" <<EOF
# Disc Image Studio admin page: restart its own services, nothing else.
$SERVICE_USER ALL=(root) NOPASSWD: $SYSTEMCTL restart discimage-web.service, $SYSTEMCTL restart --no-block discimage-admin.service
EOF
if $SUDO visudo -cqf "$tmp_sudoers"; then
  install_file "$SUDOERS" 0440 <"$tmp_sudoers" || true
else
  echo "  the generated sudo rule failed validation; not installed" >&2
fi
rm -f "$tmp_sudoers"

say "Starting services"
if [[ $changed_units -eq 1 ]]; then
  $SUDO "$SYSTEMCTL" daemon-reload
  echo "  daemon-reload done"
fi
$SUDO "$SYSTEMCTL" enable discimage-web.service discimage-admin.service >/dev/null 2>&1
for unit in discimage-web.service discimage-admin.service; do
  if $SUDO "$SYSTEMCTL" is-active --quiet "$unit"; then action=restarted; else action=started; fi
  $SUDO "$SYSTEMCTL" restart "$unit"
  echo "  $action $unit"
done
sleep 2
for unit in discimage-web.service discimage-admin.service; do
  printf '  %-26s %s\n' "$unit" "$("$SYSTEMCTL" is-active "$unit" || true)"
done

address="$(hostname -I 2>/dev/null | awk '{print $1}')"
token="$( { $SUDO cat "$WORK/token" 2>/dev/null || $SUDO cat "$USER_HOME/.config/discimage-admin/token" 2>/dev/null; } | head -n1)"
say "Done"
echo "  Web UI:     http://${address:-<pi-address>}:$PORT/${token:+#token=$token}"
echo "  Admin page: http://${address:-<pi-address>}:$ADMIN_PORT/${token:+#token=$token}"
echo "  Logs:       journalctl -u discimage-web -f     journalctl -u discimage-admin -f"
