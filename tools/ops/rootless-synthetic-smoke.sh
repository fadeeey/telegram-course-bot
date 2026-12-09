#!/bin/sh
# Synthetic data only. Uses one new volume, local image and temporary local Restic repository.
set -eu
[ "$(uname -s)" = Linux ] && [ "$(id -u)" -gt 0 ] || { echo 'requires non-root Linux' >&2; exit 1; }
: "${ROOTLESS_HELPER_IMAGE:?set a previously verified local image by digest}"
case "$ROOTLESS_HELPER_IMAGE" in *@sha256:*) ;; *) echo 'helper must be pinned by digest' >&2; exit 1 ;; esac
node="$HOME/.local/bin/node"
ops="$HOME/.local/lib/telegram-runtime/tools/ops"
restic="$HOME/.local/bin/restic"
[ -x "$node" ] && [ -f "$ops/snapshot.mjs" ] && [ -x "$restic" ]
unset DOCKER_HOST DOCKER_CONTEXT
runtime="/run/user/$(id -u)"
[ -d "$runtime" ] && [ ! -L "$runtime" ] && [ "$(stat -c %u "$runtime")" = "$(id -u)" ] && [ "$(stat -c %a "$runtime")" = 700 ] || { echo 'untrusted runtime directory' >&2; exit 1; }
[ -S "$runtime/docker.sock" ] && [ ! -L "$runtime/docker.sock" ] && [ "$(stat -c %u "$runtime/docker.sock")" = "$(id -u)" ] || { echo 'untrusted socket' >&2; exit 1; }
socket="unix://$runtime/docker.sock"
docker() { /usr/bin/docker --host "$socket" "$@"; }
security=$(docker info --format '{{json .SecurityOptions}}')
case "$security" in *'"name=rootless"'*|*'"name=rootless,'*) ;; *) echo 'daemon is not confirmed rootless' >&2; exit 1 ;; esac
tmp=$(mktemp -d "${TMPDIR:-/tmp}/rootless-smoke.XXXXXXXX")
volume="telegram-smoke-$(basename "$tmp" | tr '[:upper:]' '[:lower:]' | tr . -)"
id=''
created=''
cleanup() {
  [ -z "$id" ] || docker rm -f "$id" >/dev/null 2>&1 || :
  [ -z "$created" ] || docker volume rm "$volume" >/dev/null 2>&1 || :
  rm -rf "$tmp"
}
trap cleanup EXIT HUP INT TERM
if docker volume inspect "$volume" >/dev/null 2>&1; then echo 'synthetic volume collision' >&2; exit 1; fi
docker volume create --label telegram.synthetic=true "$volume" >/dev/null
created=1
docker run --rm --pull never --network none --read-only --security-opt no-new-privileges=true --cap-drop ALL --cap-add CHOWN --memory 128m --pids-limit 32 --user 0:0 --entrypoint /bin/chown --mount "type=volume,src=$volume,dst=/state" "$ROOTLESS_HELPER_IMAGE" 1000:1000 /state
docker run --rm --pull never --network none --user 1000:1000 --cap-drop ALL --security-opt no-new-privileges=true --memory 256m --pids-limit 64 --entrypoint node --mount "type=volume,src=$volume,dst=/state" "$ROOTLESS_HELPER_IMAGE" -e "const fs=require('fs'); const {DatabaseSync}=require('node:sqlite'); fs.writeFileSync('/state/.runtime.lock',''); fs.writeFileSync('/state/offset.json','{\"offset\":42}'); fs.writeFileSync('/state/marker.txt','synthetic'); const db=new DatabaseSync('/state/course.sqlite'); db.exec('CREATE TABLE marker (value TEXT)'); db.prepare('INSERT INTO marker VALUES (?)').run('synthetic'); db.close();"
[ -z "$(docker ps -q --filter "volume=$volume")" ] || { echo 'synthetic volume has active writer' >&2; exit 1; }
id=$(docker create --pull never --network none --user 1000:1000 --cap-drop ALL --security-opt no-new-privileges=true --memory 256m --pids-limit 64 --entrypoint /usr/bin/flock --mount "type=volume,src=$volume,dst=/state,readonly" --mount "type=bind,src=$ops/rootless-helper.mjs,dst=/helpers/rootless-helper.mjs,readonly" --mount "type=bind,src=$ops/preflight.mjs,dst=/helpers/preflight.mjs,readonly" --mount "type=bind,src=$ops/snapshot.mjs,dst=/helpers/snapshot.mjs,readonly" "$ROOTLESS_HELPER_IMAGE" -n -x /state/.runtime.lock node /helpers/rootless-helper.mjs snapshot)
case "$id" in *[!0-9a-f]*|'') echo 'invalid helper ID' >&2; exit 1 ;; esac
[ "${#id}" = 64 ] || exit 1
docker start -a "$id" >/dev/null
[ "$(docker inspect --format '{{.State.ExitCode}}' "$id")" = 0 ]
mkdir "$tmp/snapshot"
docker cp "$id:/tmp/snapshot/." "$tmp/snapshot"
"$node" "$ops/snapshot-cli.mjs" verify "$tmp/snapshot"
printf '%s\n' 'synthetic-only-password' > "$tmp/password"
chmod 600 "$tmp/password"
"$restic" -r "$tmp/repository" --password-file "$tmp/password" init >/dev/null
"$restic" -r "$tmp/repository" --password-file "$tmp/password" backup "$tmp/snapshot" >/dev/null
mkdir "$tmp/restored"
"$restic" -r "$tmp/repository" --password-file "$tmp/password" restore latest --target "$tmp/restored" >/dev/null
"$node" "$ops/snapshot-cli.mjs" verify "$tmp/restored$tmp/snapshot"
"$node" --input-type=module -e "import { DatabaseSync } from 'node:sqlite'; import { readFileSync } from 'node:fs'; import assert from 'node:assert/strict'; const p=process.argv[1]; const db=new DatabaseSync(p+'/course.sqlite',{readOnly:true}); assert.equal(db.prepare('SELECT value FROM marker').get().value,'synthetic'); db.close(); assert.equal(JSON.parse(readFileSync(p+'/offset.json')).offset,42); assert.equal(readFileSync(p+'/marker.txt','utf8'),'synthetic');" "$tmp/restored$tmp/snapshot"
printf '%s\n' 'Synthetic snapshot, local Restic restore, SQLite and files verified.'
