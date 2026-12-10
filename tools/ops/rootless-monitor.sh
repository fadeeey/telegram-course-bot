#!/bin/sh
# Read-only status check for one rootless Compose project. No logs or container configuration.
set -eu
case "${1:-}" in
  staging|production) project="telegram-$1" ;;
  *) echo 'usage: rootless-monitor.sh staging|production [disk-percent] [inode-percent] [backup-max-age-seconds]' >&2; exit 2 ;;
esac
[ "$#" -le 4 ] || exit 2
disk_limit=${2:-90}
inode_limit=${3:-90}
for limit in "$disk_limit" "$inode_limit"; do
  case "$limit" in ''|*[!0-9]*|0*) echo 'threshold must be an integer from 1 to 100' >&2; exit 2 ;; esac
  [ "$limit" -le 100 ] 2>/dev/null || { echo 'invalid threshold' >&2; exit 2; }
done
uid=$(id -u)
socket="/run/user/$uid/docker.sock"
[ -S "$socket" ] && [ ! -L "$socket" ] && [ "$(stat -c %u "$socket")" = "$uid" ] || { echo 'rootless socket unavailable or not owned by current user' >&2; exit 1; }
unset DOCKER_CONTEXT DOCKER_HOST
host="unix://$socket"
security=$(docker --host "$host" info --format '{{json .SecurityOptions}}' 2>/dev/null) || { echo 'rootless Docker unavailable' >&2; exit 1; }
case "$security" in *'"name=rootless"'*|*'"name=rootless,'*) ;; *) echo 'daemon is not confirmed rootless' >&2; exit 1 ;; esac
ids=$(docker --host "$host" ps -aq --filter "label=com.docker.compose.project=$project" --filter "label=com.docker.compose.service=telegram" 2>/dev/null) || { echo 'container status unavailable' >&2; exit 1; }
[ "$(printf '%s\n' "$ids" | awk 'NF {n++} END {print n+0}')" -eq 1 ] || { echo "$project: expected one bot container" >&2; exit 1; }
failed=0
for id in $ids; do
  case "$id" in *[!0-9a-f]*|'') echo 'invalid container ID' >&2; exit 1 ;; esac
  status=$(docker --host "$host" inspect --format '{{.State.Status}} {{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}}' "$id" 2>/dev/null) || { echo 'container status unavailable' >&2; exit 1; }
  printf '%s %s %s\n' "$project" "$id" "$status"
  [ "$status" = 'running healthy' ] || failed=1
done
for metric in disk inode; do
  if [ "$metric" = disk ]; then usage=$(df -P "$HOME" | awk 'NR==2 {gsub(/%/, "", $5); print $5}'); limit=$disk_limit
  else usage=$(df -Pi "$HOME" | awk 'NR==2 {gsub(/%/, "", $5); print $5}'); limit=$inode_limit; fi
  case "$usage" in ''|*[!0-9]*) echo "$metric usage unavailable" >&2; exit 1 ;; esac
  printf '%s usage=%s%% threshold=%s%%\n' "$metric" "$usage" "$limit"
  [ "$usage" -lt "$limit" ] || failed=1
done
if [ "$#" -eq 4 ]; then
  age=$4
  case "$age" in ''|*[!0-9]*|0*) echo 'invalid backup age threshold' >&2; exit 2 ;; esac
  if ! "$HOME/.local/bin/node" --input-type=module -e '
    import { readFileSync } from "node:fs";
    import { join } from "node:path";
    try {
      const [home, environment, age] = process.argv.slice(1);
      const config = JSON.parse(readFileSync(join(home, ".config/telegram-runtime", environment + ".json"), "utf8"));
      const receipt = JSON.parse(readFileSync(join(config.directory, "backup-receipt.json"), "utf8"));
      const timestamp = Date.parse(receipt.completedAt), elapsed = Date.now() - timestamp;
      if (receipt.version !== 1 || !/^[a-f0-9]{64}$/.test(receipt.snapshotId || "") || !Number.isFinite(timestamp) || elapsed < 0 || elapsed > Number(age) * 1000) process.exit(1);
      console.log("verified backup receipt within threshold");
    } catch { process.exit(1); }
  ' "$HOME" "$1" "$age"; then echo 'backup receipt missing, invalid or stale' >&2; failed=1; fi
fi
exit "$failed"
