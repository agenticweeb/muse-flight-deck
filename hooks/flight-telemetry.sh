#!/usr/bin/env bash
# Flight Deck heartbeat: post unconditionally every poll (20s). Silence must
# mean "VM dead", never "nothing changed". Formatter failure posts a distinct
# marker so the deck shows FORMATTER_FAILED, not a blank NO_DATA.
# Template: scripts/install-hook.sh substitutes the ingest slug at install.
set -uo pipefail
source "$HATCH_HOOK_RUNTIME"
URL='https://muse-flight-deck.mochinokweguiyo.workers.dev/ping/INGEST_SLUG'
if body=$(python3 ~/workspace/tools/telemetry_format.py 2>/dev/null) && [ -n "$body" ]; then
  :
else
  body="{\"formatter\":\"failed\",\"ts\":$(date +%s)}"
fi
post() {
  curl -sS --max-time 5 -o /dev/null -w '%{http_code}' \
    -X POST -H 'Content-Type: application/json' --data "$body" "$URL" 2>/dev/null
}
code=$(post || echo 000)
if [ "$code" != "200" ]; then
  sleep 2
  code=$(post || echo 000)
fi
if [ "$code" = "200" ]; then
  silent 'telemetry sent' '{}'
else
  silent "telemetry failed http=$code" '{}'
fi
