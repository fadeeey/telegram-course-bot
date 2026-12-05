#!/bin/sh
set -eu
# Install as a root-owned forced-command entry; sudoers must allow only this fixed invocation.
case "${SSH_ORIGINAL_COMMAND-}" in
  ''|*[!0-9]*|0*) printf '%s\n' 'Expected a positive numeric run ID.' >&2; exit 1 ;;
esac
exec /usr/bin/sudo -n /usr/bin/node /opt/telegram-runtime/tools/ops/linux-host.mjs staging "$SSH_ORIGINAL_COMMAND"
