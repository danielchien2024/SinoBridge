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

recent "$heartbeat" 180 || { echo '{"event":"health.stale"}'; exit 1; }
free=$(df -Pk . | awk 'NR==2 { print $4 }')
(( free > 2097152 )) || { echo '{"event":"health.low_disk"}'; exit 1; }

if ! recent last-backup 86400; then
  if [[ ! -d snapshot.ready ]]; then
    pid=$(systemctl show --value --property=MainPID sinobridge.service)
    (( pid > 1 )) || exit 1
    kill -HUP "$pid"
    for ((i=0; i<180; ++i)); do
      [[ -d snapshot.ready ]] && break
      sleep 1
    done
  fi
  "$node" "$ops/state.ts" check snapshot.ready >/dev/null
  tar -czf snapshot.tar.gz -C snapshot.ready sinobridge.db wa-session.db budget.db
  bytes=$(stat -c %s snapshot.tar.gz)
  (( bytes < 450 * 1024 * 1024 )) || { echo '{"event":"backup.too_large"}'; exit 1; }
  "$node" "$ops/cloud.ts" snapshot.tar.gz
  touch -r snapshot.ready last-backup
  printf '{"event":"backup.uploaded","bytes":%s}\n' "$bytes"
  rm -f snapshot.tar.gz
  rm -f -- snapshot.ready/*.db{,-wal,-shm}
  rmdir snapshot.ready
fi

recent last-backup 86400 || exit 1
recent "$heartbeat" 180 && grep -qx connected "$heartbeat" || { echo '{"event":"health.disconnected"}'; exit 1; }
"$node" "$ops/cloud.ts"
echo '{"event":"health.ok"}'
