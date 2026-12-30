#!/usr/bin/env bash
# Install the Flight Deck hook from the repo, or check for drift.
#   scripts/install-hook.sh           install formatter + hook script
#   scripts/install-hook.sh --check   exit 1 if installed copies drifted
# The hook reads INGEST_SLUG from ~/.config/flight-deck/.env at runtime and
# feeds it to curl via stdin config: no slug in the installed file, argv, or
# repo. Installed hook + formatter are chmod 700, env file tightened to 600.
# A stale flight-telemetry.sh beside the live -2 script is deleted: two
# copies invite editing the dead one.
# FD_HOME overrides $HOME for tests.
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


if [ "${1:-}" = "--check" ]; then
  fail=0
  if ! diff -q "$ROOT/hooks/telemetry_format.py" "$FMT_DEST" >/dev/null 2>&1; then
    echo "DRIFT: $FMT_DEST != hooks/telemetry_format.py" >&2; fail=1
  fi
  if ! diff -q "$ROOT/hooks/flight-telemetry.sh" "$HOOK_DEST" >/dev/null 2>&1; then
    echo "DRIFT: $HOOK_DEST != hooks/flight-telemetry.sh" >&2; fail=1
  fi
  if [ -f "$HOOK_DEST" ] && [ "$(stat -c %a "$HOOK_DEST" 2>/dev/null)" != "700" ]; then
    echo "DRIFT: $HOOK_DEST mode != 700" >&2; fail=1
  fi
  if [ -f "$FMT_DEST" ] && [ "$(stat -c %a "$FMT_DEST" 2>/dev/null)" != "700" ]; then
    echo "DRIFT: $FMT_DEST mode != 700" >&2; fail=1
  fi
  STALE="$FD_HOME/hooks/scripts/flight-telemetry.sh"
  if [ "$HOOK_DEST" != "$STALE" ] && [ -f "$STALE" ]; then
    echo "DRIFT: stale hook $STALE still present (live hook is $HOOK_DEST)" >&2; fail=1
  fi
  [ "$fail" = 0 ] && echo "hook install: no drift"
  exit "$fail"
fi

mkdir -p "$(dirname "$FMT_DEST")" "$(dirname "$HOOK_DEST")"
cp "$ROOT/hooks/telemetry_format.py" "$FMT_DEST.tmp"
chmod 700 "$FMT_DEST.tmp"
mv "$FMT_DEST.tmp" "$FMT_DEST"
cp "$ROOT/hooks/flight-telemetry.sh" "$HOOK_DEST.tmp"
chmod 700 "$HOOK_DEST.tmp"
mv "$HOOK_DEST.tmp" "$HOOK_DEST"
STALE="$FD_HOME/hooks/scripts/flight-telemetry.sh"
if [ "$HOOK_DEST" != "$STALE" ] && [ -f "$STALE" ]; then
  rm "$STALE"
  echo "deleted stale hook -> $STALE"
fi
[ -f "$ENV_FILE" ] && chmod 600 "$ENV_FILE"
echo "installed formatter -> $FMT_DEST"
echo "installed hook -> $HOOK_DEST"
"$0" --check
