#!/bin/sh
set -eu
script_dir=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)
runtime=''
case "$(uname -s)" in
  Darwin) embedded="${ANTIGRAVITY_USER_DATA_DIR:-$HOME/Library/Application Support/Antigravity}/bin/agy-node" ;;
  *) embedded="${ANTIGRAVITY_USER_DATA_DIR:-${XDG_CONFIG_HOME:-$HOME/.config}/Antigravity}/bin/agy-node" ;;
esac
check_node() {
  "$1" -p "Number(process.versions.node.split('.')[0])>22||(Number(process.versions.node.split('.')[0])===22&&Number(process.versions.node.split('.')[1])>=13)" 2>/dev/null || true
}
if command -v node >/dev/null 2>&1 && [ "$(check_node "$(command -v node)")" = "true" ]; then
  runtime=$(command -v node)
elif [ -x "$embedded" ] && [ "$(check_node "$embedded")" = "true" ]; then
  runtime="$embedded"
fi
if [ -z "$runtime" ]; then
  printf '%s\n' 'Node.js >= 22.13 (or Antigravity bundled agy-node) is required.' >&2
  exit 1
fi
exec "$runtime" "$script_dir/scripts/uninstall.mjs" "$@"
