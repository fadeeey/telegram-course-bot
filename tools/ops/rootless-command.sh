#!/bin/sh
set -eu
case "${SSH_ORIGINAL_COMMAND-}" in
  ''|*[!0-9]*|0*) printf '%s\n' 'Expected a positive numeric run ID.' >&2; exit 1 ;;
esac
# The login account selects its installed runtime; no command is accepted from SSH.
exec "$HOME/.local/bin/node" "$HOME/.local/lib/telegram-runtime/tools/ops/rootless-host.mjs" staging "$SSH_ORIGINAL_COMMAND"
