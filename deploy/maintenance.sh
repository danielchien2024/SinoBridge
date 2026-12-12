#!/usr/bin/env bash
# Run as the service user in StateDirectory, one job at a time.
set -euo pipefail
umask 077
node=/opt/sinobridge/current/node/bin/node
ops=/opt/sinobridge/current/src/ops
heartbeat=/run/sinobridge/heartbeat
[[ $PWD == /var/lib/sinobridge ]] || exit 1

recent() {
  [[ -f $1 ]] && (( $(date +%s) - $(stat -c %Y "$1") < $2 ))
}

if [[ -e snapshot.ready || -L snapshot.ready ]]; then
  # Only discard the local staging copy. A failed upload keeps a valid snapshot for retry.
  if [[ -L snapshot.ready ]] || ! "$node" "$ops/state.ts" check snapshot.ready >/dev/null; then
    echo '{"event":"backup.invalid"}'
    rm -rf -- snapshot.ready
    exit 1
  fi
  trap 'rm -f snapshot.tar.gz' EXIT
  tar -cf - -C snapshot.ready sinobridge.db wa-session.db budget.db | gzip -1 > snapshot.tar.gz
  "$node" "$ops/cloud.ts" snapshot.tar.gz
  touch -r snapshot.ready/budget.db last-backup
  printf '{"event":"backup.uploaded","bytes":%s}\n' "$(stat -c %s snapshot.tar.gz)"
  rm -rf -- snapshot.ready
fi

free=$(df -Pk . | awk 'NR==2 { print $4 }')
(( free > 2097152 )) || { echo '{"event":"health.low_disk"}'; exit 1; }
recent last-backup 90000 || { echo '{"event":"health.backup_overdue"}'; exit 1; }
recent "$heartbeat" 180 || { echo '{"event":"health.stale"}'; exit 1; }
grep -qx connected "$heartbeat" || { echo '{"event":"health.disconnected"}'; exit 1; }
"$node" "$ops/cloud.ts"
echo '{"event":"health.ok"}'
