# Muse Flight Deck

Live telemetry cockpit for long Muse runs. A hook posts a sanitized heartbeat
every 20s, unconditionally: silence means the VM is dead, never "no change".
The page flags stale at 75s; a Durable Object alarm fires at 150s, checks
GitHub, and sends the optional alert webhook (5s timeout, 3 attempts).

## States

`LOCKED` (no device session) · `AUTHENTICATING` · `NO_RUN` (unlocked, zero
ticks) · `NO_DATA` (heartbeat, no agent status) · `ACTIVE` (positive evidence
only, never a default) · `WAITING` · `DEGRADED` (stale/unknown status) ·
`STALL_SUSPECTED` (5min without progress) · `VM_SILENT_OR_RECYCLED` · `DONE`
(always wins, cancels the alarm).

## Pairing

`POST /pair/<INGEST_SLUG>` mints a single-use 5-minute code (stored hashed).
Open `/#pair=CODE` on the device: the fragment never reaches the server, the
page exchanges it for a 7-day device session token (stored hashed in the DO,
revocable via Lock on the device or `POST /revoke-all/<INGEST_SLUG>`).
Exchange is rate-limited per IP and globally. Pairing never reveals
`VIEWER_TOKEN`.

## Security

Server-side allowlist schema drops every field not named in `src/schema.ts`;
the hook applies an expanded secret-name denylist before sending. Page ships
with a per-response CSP nonce, no `unsafe-inline`. Secrets (`INGEST_SLUG`,
`VIEWER_TOKEN`, optional `OPTIONAL_ALERT_URL`/`OPTIONAL_ALERT_AUTH`,
`GITHUB_WATCH_REPO`) live only as Worker secrets, never in URLs except the
ingest slug path the hook already uses.

## Develop

Single page source is `src/page.html`; `npm run build:page` regenerates
`src/page.generated.ts` + `public/index.html` (CI fails on drift).
`npm run ci` runs page check, `tsc --noEmit`, node tests, python tests.
`GET /healthz` returns `{ok, version, ts}`; deploy stamps `BUILD_VERSION`
with the git SHA and CI verifies it live. `POST /alert-test/<INGEST_SLUG>`
test-fires the alert webhook.

License: MITNC-1.1 (LicenseRef-MITNC-1.1), source-available, NOT OSI Open Source.

## Deploy gates (human, exact)

CI deploy needs repo secrets `CLOUDFLARE_API_TOKEN` + `CLOUDFLARE_ACCOUNT_ID`
(github.com/agenticweeb/muse-flight-deck > Settings > Secrets and variables >
Actions). Until both exist the deploy job warns and skips, deploying nothing;
the Worker ships via Cloudflare API with `BUILD_VERSION` stamped to the
remote main SHA, verified on `/healthz`. Alert webhook needs Worker secrets
`OPTIONAL_ALERT_URL` (relay `/notify`) + `OPTIONAL_ALERT_AUTH`
(`Bearer <RELAY_SECRET>`); `POST /alert-test/<INGEST_SLUG>` proves it.
