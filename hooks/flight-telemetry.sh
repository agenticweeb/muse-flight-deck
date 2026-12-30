#!/usr/bin/env bash
set -uo pipefail
source "$HATCH_HOOK_RUNTIME"
STATE="${HATCH_HOOK_STATE_DIR:-$HOME/hooks/state}/flight-last"
mkdir -p "$(dirname "$STATE")" 2>/dev/null || true
body=$(python3 ~/workspace/tools/telemetry_format.py 2>/dev/null || echo '{}')
hash=$(printf '%s' "$body" | python3 -c "import sys,json,hashlib;d=json.load(sys.stdin);d.pop('ts',None);[x.pop('age_s',None) for x in d.get('files',[])];print(hashlib.sha256(json.dumps(d,sort_keys=True).encode()).hexdigest())" 2>/dev/null || echo x)
now=$(date +%s); prev=$(cat "$STATE" 2>/dev/null || echo "0 none"); pts=${prev%% *}; phash=${prev##* }
if [ "$hash" != "$phash" ] || [ $((now-pts)) -ge 60 ]; then
  curl -sS --max-time 5 -X POST -H 'Content-Type: application/json' --data "$body" 'https://muse-flight-deck.mochinokweguiyo.workers.dev/ping/INGEST_SLUG' >/dev/null 2>&1 || true
  printf '%s %s' "$now" "$hash" > "$STATE" 2>/dev/null || true
  silent 'telemetry sent' '{}'
else
  silent 'telemetry unchanged' '{}'
fi
