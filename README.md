# Muse Flight Deck

Live telemetry cockpit for long Muse runs. A hook posts a sanitized heartbeat
every 20s, unconditionally: silence means the VM is dead, never "no change".
The page flags stale at 75s; a Durable Object alarm fires at 150s, merges the
last known tick into the silence state (panels never blank at the worst
moment), checks GitHub, and sends the alert webhook.

The page shows its own trust state at all times: build SHA, whether alerts
are armed and when the last one fired, GitHub data age, session expiry, and
device clock skew against server time (all ages use server time). A dropped
WebSocket demotes the pill to DISCONNECTED immediately; a green ACTIVE on a
dead socket would be a lie. DONE freezes the elapsed clock.

## States

`LOCKED` (no device session) · `AUTHENTICATING` · `NO_RUN` (unlocked, zero
ticks) · `NO_DATA` (heartbeat, no agent status) · `FORMATTER_FAILED`
(heartbeat, payload builder crashed) · `ACTIVE` (positive evidence only,
never a default) · `WAITING` · `DEGRADED` (stale/unknown status) ·
`STALL_SUSPECTED` (5min without progress) · `VM_SILENT_OR_RECYCLED` ·
`DISCONNECTED` (page lost its socket) · `DONE` (always wins, cancels the
alarm, freezes timers).

## Pairing

`POST /pair/<ADMIN_SLUG>` mints a single-use 5-minute code (stored hashed,
mint capped at 5 per 10min, minting invalidates any prior code). Open
`/#pair=CODE` on the device, or type the code into the locked page: the
fragment never reaches the server, the page exchanges it for a 7-day device
session token (stored hashed in the DO). `?pair=` query codes are ignored on
purpose; they leak into logs. Lock on the device revokes that session and
closes its live socket; `POST /revoke-all/<ADMIN_SLUG>` revokes every
session. Exchange is rate-limited per IP and globally. Pairing never reveals
`VIEWER_TOKEN`.

## Alerts

`OPTIONAL_ALERT_URL` points at a secret ntfy.sh topic (plain-text body,
high priority); subscribe to the topic in the ntfy app to receive alerts.
Alerts fire on VM silence and on transitions into `WAITING`,
`STALL_SUSPECTED`, `NO_DATA`, and `FORMATTER_FAILED`, deduped per kind for
30min and capped at 6/hour. `POST /alert-test/<ADMIN_SLUG>` test-fires and
bypasses dedupe. Relay upgrade stays optional: point the URL at the Telegram
relay `/notify` and set `OPTIONAL_ALERT_AUTH` to `Bearer <RELAY_SECRET>`;
the payload switches to JSON automatically and relay auth is never sent to
ntfy. Anonymous ntfy publishing from shared Cloudflare egress IPs can hit
429 rate limits; a free ntfy account access token (`OPTIONAL_ALERT_AUTH` =
`Bearer tk_...`) lifts that limit and is sent only to ntfy.

## Security

Split slugs: `INGEST_SLUG` can only post ticks (`/ping/<INGEST_SLUG>`);
`ADMIN_SLUG` mints pairs, revokes all, and tests alerts. Either rotates
without touching the other, and admin routes fail closed when `ADMIN_SLUG`
is unset. Server-side allowlist schema drops every field not named in
`src/schema.ts`; the hook applies an expanded secret-name denylist before
sending. Page ships with a per-response CSP nonce, no `unsafe-inline`,
`connect-src 'self'`. Unauthenticated WebSockets are capped (8) and reaped
at their 5s auth deadline; session expiry is rechecked on every cast and
frame. Unknown paths 404; `/favicon.ico` serves a real icon. Secrets live
only as Worker secrets and in `~/.config/flight-deck/.env` on the VM.

## Hook

`scripts/install-hook.sh` installs `hooks/telemetry_format.py` and the hook
script (ingest slug substituted from the env file) into place;
`scripts/install-hook.sh --check` fails on drift. The formatter runs in
well under 1s: hot files come from `find` with a 60s cache, hook logs are
tail-read with incremental poll counts, repo state is cached 45s. A
formatter crash posts `{"formatter":"failed"}` so the deck shows
FORMATTER_FAILED instead of a blank NO_DATA.

## Develop

Single page source is `src/page.html`; `npm run build:page` regenerates
`src/page.generated.ts` + `public/index.html` (CI fails on drift).
`npm run ci` runs page check, `tsc --noEmit`, node unit tests, python tests,
the hook-install fixture test, and DO integration tests that boot the real
Worker + Durable Object under wrangler dev and drive HTTP + WebSocket end to
end (split slugs, dedupe, pairing, revoke-closes-socket, unauth cap,
alert-test). GitHub panel data uses ETag conditional requests and keeps the
last good row (marked stale) when a refresh fails.
`GET /healthz` returns `{ok, version, ts, server_ts}`; deploy stamps
`BUILD_VERSION` with the git SHA and CI verifies it live.

License: MITNC-1.1 (LicenseRef-MITNC-1.1), source-available, NOT OSI Open Source.

## Deploy gates (human, exact)

CI deploy needs repo secrets `CLOUDFLARE_API_TOKEN` + `CLOUDFLARE_ACCOUNT_ID`
(github.com/agenticweeb/muse-flight-deck > Settings > Secrets and variables >
Actions). Until both exist the deploy job warns and skips, deploying nothing;
the Worker ships via Cloudflare API with `BUILD_VERSION` stamped to the
remote main SHA, verified on `/healthz`.
