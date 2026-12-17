#!/bin/sh
# Opens the demo project for the README screenshots: a fresh git copy in $1, with the saved threads, Claude answers replayed from cache/.
# After taking pictures, save new threads with: cp "$1/.redline/state.json" docs/screenshots/state.json
set -e
here=$(cd "$(dirname "$0")" && pwd)
dir=${1:?usage: run.sh <scratch folder> [port]}
rm -rf "$dir" && mkdir -p "$dir" && cp -R "$here/demo/." "$dir"
(cd "$dir" && git init -q && git add . && git -c user.name=Demo -c user.email=demo@example.com commit -qm "First draft")
if [ -f "$here/state.json" ]; then mkdir -p "$dir/.redline" && cp "$here/state.json" "$dir/.redline/state.json"; fi
cd "$here/../.." && node build.js && REDLINE_CLAUDE="$here/claude-cache.mjs" exec node bin/redline.js "$dir" --port "${2:-4795}" --no-open
