#!/bin/sh
set -eu
export PATH="$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"
unset NODE_PATH NODE_OPTIONS ELECTRON_RUN_AS_NODE
command -v node >/dev/null 2>&1 || { printf '%s\n' '请先安装 Node.js 24，再双击此文件。'; exit 1; }
root=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
exec node "$root/scripts/install-local.mjs"
