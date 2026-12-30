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
"$ROOT/scripts/install-hook.sh" >/dev/null
"$ROOT/scripts/install-hook.sh" --check >/dev/null
grep -q '/ping/fixture-slug-123' "$TMP/hooks/scripts/flight-telemetry-2.sh"
grep -q 'FORMATTER_FAILED\|formatter.*failed' "$TMP/hooks/scripts/flight-telemetry-2.sh"
diff -q "$ROOT/hooks/telemetry_format.py" "$TMP/workspace/tools/telemetry_format.py" >/dev/null
echo "ok - install + check + slug substitution"
echo '# tampered' >> "$TMP/workspace/tools/telemetry_format.py"
if "$ROOT/scripts/install-hook.sh" --check >/dev/null 2>&1; then
  echo "FAIL - drift not detected" >&2; exit 1
fi
echo "ok - drift detected"
# Repo template must never carry a real slug.
grep -q '/ping/INGEST_SLUG' "$ROOT/hooks/flight-telemetry.sh"
echo "ok - repo template keeps placeholder"
echo "hook install tests PASS"
