#!/usr/bin/env bash
# Install the Flight Deck hook from the repo, or check for drift.
#   scripts/install-hook.sh           install formatter + hook script
#   scripts/install-hook.sh --check   exit 1 if installed copies drifted
# The ingest slug comes from ~/.config/flight-deck/.env (INGEST_SLUG) and is
# substituted into the installed copy only; the repo template keeps the
# placeholder. Slug is never printed. FD_HOME overrides $HOME for tests.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
FD_HOME="${FD_HOME:-$HOME}"
ENV_FILE="$FD_HOME/.config/flight-deck/.env"
FMT_DEST="$FD_HOME/workspace/tools/telemetry_format.py"
# Hook script path comes from the hook definition when present.
HOOK_DEST="$FD_HOME/hooks/scripts/flight-telemetry.sh"
DEF="$FD_HOME/hooks/definitions/flight-telemetry.json"
if [ -f "$DEF" ]; then
  p=$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1])).get("script_path",""))' "$DEF" 2>/dev/null || true)
  case "$p" in "~/"*) HOOK_DEST="$FD_HOME/${p#"~/"}";; /*) HOOK_DEST="$p";; esac
fi

slug() {
  [ -f "$ENV_FILE" ] || { echo "missing $ENV_FILE" >&2; exit 1; }
  local v
  v=$(grep -E '^INGEST_SLUG=' "$ENV_FILE" | tail -1 | cut -d= -f2-)
  [ -n "$v" ] || { echo "INGEST_SLUG empty in $ENV_FILE" >&2; exit 1; }
  printf '%s' "$v"
}
render_hook() { # template with slug substituted, to stdout
  local s; s=$(slug)
  python3 -c 'import sys; sys.stdout.write(open(sys.argv[1]).read().replace("/ping/INGEST_SLUG", "/ping/" + sys.argv[2]))' \
    "$ROOT/hooks/flight-telemetry.sh" "$s"
}

if [ "${1:-}" = "--check" ]; then
  fail=0
  if ! diff -q "$ROOT/hooks/telemetry_format.py" "$FMT_DEST" >/dev/null 2>&1; then
    echo "DRIFT: $FMT_DEST != hooks/telemetry_format.py" >&2; fail=1
  fi
  if ! render_hook | diff -q - "$HOOK_DEST" >/dev/null 2>&1; then
    echo "DRIFT: $HOOK_DEST != hooks/flight-telemetry.sh (slug substituted)" >&2; fail=1
  fi
  [ "$fail" = 0 ] && echo "hook install: no drift"
  exit "$fail"
fi

mkdir -p "$(dirname "$FMT_DEST")" "$(dirname "$HOOK_DEST")"
cp "$ROOT/hooks/telemetry_format.py" "$FMT_DEST"
render_hook > "$HOOK_DEST.tmp"
chmod +x "$HOOK_DEST.tmp"
mv "$HOOK_DEST.tmp" "$HOOK_DEST"
echo "installed formatter -> $FMT_DEST"
echo "installed hook -> $HOOK_DEST"
"$0" --check
