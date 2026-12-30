#!/usr/bin/env bash
# Fixture test: install into a temp HOME, check passes, tamper, check fails.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
mkdir -p "$TMP/.config/flight-deck" "$TMP/hooks/definitions"
printf 'INGEST_SLUG=fixture-slug-123\n' > "$TMP/.config/flight-deck/.env"
cat > "$TMP/hooks/definitions/flight-telemetry.json" <<'JSON'
{"id":"flight-telemetry","script_path":"~/hooks/scripts/flight-telemetry-2.sh"}
JSON
export FD_HOME="$TMP"
mkdir -p "$TMP/hooks/scripts"
printf '# stale dead copy\n' > "$TMP/hooks/scripts/flight-telemetry.sh"
"$ROOT/scripts/install-hook.sh" >/dev/null
# Stale hook beside the live -2 script must be deleted by install.
[ ! -f "$TMP/hooks/scripts/flight-telemetry.sh" ] || { echo "FAIL - stale hook kept" >&2; exit 1; }
[ "$(stat -c %a "$TMP/workspace/tools/telemetry_format.py")" = "700" ] || { echo "FAIL - formatter mode != 700" >&2; exit 1; }
echo "ok - stale hook deleted, formatter mode 700"
# Hook budget: formatter timeout + curl + sleep + curl retry < 15s timeout.
fmt=$(grep -oE 'timeout [0-9]+ python3 ~' "$ROOT/hooks/flight-telemetry.sh" | grep -oE '[0-9]+' | head -1)
curl_t=$(grep -oE -- '--max-time [0-9]+' "$ROOT/hooks/flight-telemetry.sh" | grep -oE '[0-9]+' | head -1)
sleep_t=$(grep -oE 'sleep [0-9]+' "$ROOT/hooks/flight-telemetry.sh" | grep -oE '[0-9]+' | head -1)
total=$((fmt + curl_t + sleep_t + curl_t))
[ "$total" -lt 15 ] || { echo "FAIL - hook worst case ${total}s >= 15s budget" >&2; exit 1; }
echo "ok - hook worst case ${total}s < 15s budget"
"$ROOT/scripts/install-hook.sh" --check >/dev/null
# Slug must NOT be in the installed file; hook reads env + curl -K stdin.
if grep -q 'fixture-slug-123' "$TMP/hooks/scripts/flight-telemetry-2.sh"; then
  echo "FAIL - slug baked into installed hook" >&2; exit 1
fi
grep -q 'curl .* -K -' "$TMP/hooks/scripts/flight-telemetry-2.sh"
[ "$(stat -c %a "$TMP/hooks/scripts/flight-telemetry-2.sh")" = "700" ]
grep -q 'FORMATTER_FAILED\|formatter.*failed' "$TMP/hooks/scripts/flight-telemetry-2.sh"
diff -q "$ROOT/hooks/telemetry_format.py" "$TMP/workspace/tools/telemetry_format.py" >/dev/null
echo "ok - install + check + slug via stdin, mode 700"
echo '# tampered' >> "$TMP/workspace/tools/telemetry_format.py"
if "$ROOT/scripts/install-hook.sh" --check >/dev/null 2>&1; then
  echo "FAIL - drift not detected" >&2; exit 1
fi
echo "ok - drift detected"
# Repo template must never carry a real slug or placeholder URL.
if grep -qE '/ping/[A-Za-z0-9]' "$ROOT/hooks/flight-telemetry.sh"; then
  echo "FAIL - ping URL in repo template" >&2; exit 1
fi
echo "ok - repo template keeps placeholder"
echo "hook install tests PASS"
