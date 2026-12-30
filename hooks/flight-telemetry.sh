#!/usr/bin/env bash
# Flight Deck heartbeat: post unconditionally every poll (20s). Silence must
# mean "VM dead", never "nothing changed". Formatter failure posts a distinct
# marker so the deck shows FORMATTER_FAILED, not a blank NO_DATA.
# The ingest slug is read from ~/.config/flight-deck/.env at runtime and fed
# to curl via `-K -` (config on stdin): it never appears in argv (ps), in
# this installed file, or in the repo. Installed copy is chmod 700.
set -uo pipefail
source "$HATCH_HOOK_RUNTIME"
ENV_FILE="$HOME/.config/flight-deck/.env"
SLUG=$(grep -E '^INGEST_SLUG=' "$ENV_FILE" 2>/dev/null | tail -1 | cut -d= -f2-)
if [ -z "${SLUG:-}" ]; then
  silent 'telemetry failed: INGEST_SLUG missing in env file' '{}'
  exit 0
fi
# Budget: script_timeout is 15s. Worst case 6 (formatter) + 3 (curl)
# + 1 (sleep) + 3 (curl retry) = 13s, inside the budget with headroom.
if body=$(timeout 6 python3 ~/workspace/tools/telemetry_format.py 2>/dev/null) && [ -n "$body" ]; then
  :
else
  body="{\"formatter\":\"failed\",\"ts\":$(date +%s)}"
fi
post() {
  printf 'url = "https://muse-flight-deck.mochinokweguiyo.workers.dev/ping/%s"\n' "$SLUG" |
    curl -sS --max-time 3 -K - -o /dev/null -w '%{http_code}' \
      -X POST -H 'Content-Type: application/json' --data "$body" 2>/dev/null
}
code=$(post || echo 000)
if [ "$code" != "200" ]; then
  sleep 1
  code=$(post || echo 000)
fi
if [ "$code" = "200" ]; then
  silent 'telemetry sent' '{}'
else
  silent "telemetry failed http=$code" '{}'
fi
