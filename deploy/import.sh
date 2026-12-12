#!/usr/bin/env bash
# First installation or recovery into a clean machine only. Never overwrite live state.
set -euo pipefail
release=${1:?Supply release SHA, directory with verified databases and path to .env}
[[ $release =~ ^[0-9a-f]{40}$ && $# == 3 && $EUID != 0 ]] || exit 2
app="/opt/sinobridge/releases/$release"
dir=/var/lib/sinobridge
if systemctl is-active --quiet sinobridge.service || sudo test -e /etc/sinobridge/.env ||
   [[ -n $(sudo ls -A "$dir") ]]; then
  echo 'Existing installation. Refusing to overwrite.' >&2
  exit 1
fi
[[ -s $3 ]] || { echo 'Missing .env' >&2; exit 1; }
"$app/node/bin/node" "$app/src/ops/state.ts" check "$2"
for file in sinobridge.db wa-session.db budget.db; do
  [[ ! -s "$2/$file-wal" && ! -s "$2/$file-journal" ]] || exit 1
done
for file in sinobridge.db wa-session.db budget.db; do
  sudo install -m 0600 -o sinobridge -g sinobridge "$2/$file" "$dir/$file"
done
sudo install -m 0640 -o root -g sinobridge "$3" /etc/sinobridge/.env
echo 'State imported. No service started.'
