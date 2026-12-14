#!/usr/bin/env bash
set -euo pipefail

PROJECT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)"
RUN_USER="$(id -un)"
NODE_BIN="$(command -v node)"

if [[ "$RUN_USER" == "root" ]]; then
  printf '%s\n' "Run this script as your normal Pi user. It invokes sudo only for system installation."
  exit 1
fi

if ! command -v syncthing >/dev/null 2>&1; then
  sudo apt update
  sudo apt install -y syncthing
fi

TEMP_DIR="$(mktemp -d)"
trap 'rm -rf -- "$TEMP_DIR"' EXIT

cat > "$TEMP_DIR/desknest.service" <<EOF
[Unit]
Description=DeskNest Telegram and calendar server
Wants=network-online.target
After=network-online.target

[Service]
Type=simple
User=$RUN_USER
WorkingDirectory=$PROJECT_DIR
ExecStart="$NODE_BIN" "$PROJECT_DIR/app/server.js"
Restart=on-failure
RestartSec=5

[Install]
WantedBy=multi-user.target
EOF

sudo install -m 644 "$TEMP_DIR/desknest.service" /etc/systemd/system/desknest.service
sudo systemctl daemon-reload
sudo systemctl enable --now "syncthing@$RUN_USER.service"
sudo systemctl enable desknest.service
sudo systemctl restart desknest.service

bash "$PROJECT_DIR/scripts/install-pi-health.sh"

printf '%s\n' "DeskNest and Syncthing services are installed."
printf '%s\n' "Check: systemctl status desknest syncthing@$RUN_USER"
