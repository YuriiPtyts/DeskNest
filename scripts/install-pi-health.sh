#!/usr/bin/env bash
set -euo pipefail

PROJECT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)"
RUN_USER="$(id -un)"

if [[ "$(uname -s)" != "Linux" || "$RUN_USER" == "root" ]]; then
  printf '%s\n' "Run this script on the Pi as your normal user. It invokes sudo for service installation."
  exit 1
fi

NODE_BIN="$(command -v node)"
FLOCK_BIN="$(command -v flock)"
TEMP_DIR="$(mktemp -d)"
trap 'rm -rf -- "$TEMP_DIR"' EXIT

cat > "$TEMP_DIR/desknest-health.service" <<EOF
[Unit]
Description=DeskNest Pi health alerts
Wants=network-online.target
After=network-online.target desknest.service

[Service]
Type=simple
User=$RUN_USER
SupplementaryGroups=video systemd-journal
WorkingDirectory=$PROJECT_DIR
ExecStart="$FLOCK_BIN" -n /var/lib/desknest-health/monitor.lock "$NODE_BIN" "$PROJECT_DIR/scripts/pi-health.mjs"
Restart=on-failure
RestartSec=10
StateDirectory=desknest-health
StateDirectoryMode=0700
UMask=0077
Nice=10
NoNewPrivileges=true
ProtectSystem=strict
ProtectHome=read-only
PrivateTmp=true
RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6

[Install]
WantedBy=multi-user.target
EOF

sudo install -m 644 "$TEMP_DIR/desknest-health.service" /etc/systemd/system/desknest-health.service
sudo systemctl daemon-reload
sudo systemctl enable desknest-health.service
sudo systemctl restart desknest-health.service

printf '%s\n' "Pi health alerts enabled for every allowlisted Telegram user."
printf '%s\n' "Check: systemctl status desknest-health"
printf '%s\n' "Logs: journalctl -u desknest-health"
