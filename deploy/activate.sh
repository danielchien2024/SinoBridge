#!/usr/bin/env bash
# Explicit shadow activation, including upgrades and rollbacks. Never replace data.
set -euo pipefail
release=${1:?Supply an installed commit SHA}
[[ $release =~ ^[0-9a-f]{40}$ && ${2:-} == --shadow && $EUID != 0 ]] || exit 2
base=/opt/sinobridge
app="$base/releases/$release"
sudo test -r /etc/sinobridge/.env
sudo test -x "$app/node/bin/node"
for unit in sinobridge-maintenance.timer sinobridge-maintenance.service sinobridge.service; do
  if [[ -f /etc/systemd/system/$unit ]]; then
    sudo systemctl stop "$unit"
  fi
done
sudo -u sinobridge "$app/node/bin/node" "$app/src/ops/state.ts" check /var/lib/sinobridge
sudo ln -sfn "$app" "$base/next"
sudo mv -Tf "$base/next" "$base/current"
sudo install -m 0644 "$app"/deploy/sinobridge*.service "$app"/deploy/sinobridge*.timer /etc/systemd/system/
sudo install -D -m 0644 "$app/deploy/journal.conf" /etc/systemd/journald@sinobridge.conf.d/limits.conf
sudo systemctl try-restart systemd-journald@sinobridge.service
sudo systemd-analyze verify sinobridge.service sinobridge-maintenance.service sinobridge-maintenance.timer
sudo systemctl daemon-reload
sudo systemctl enable --now sinobridge.service sinobridge-maintenance.timer
