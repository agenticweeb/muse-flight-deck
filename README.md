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
dead socket would be a lie. DONE freezes the elapsed clock. A failed or
unarmed alert channel takes over the hero with a warning banner, never just
a trust-strip footnote. DEGRADED and WAITING heroes state cause, threshold,
and action; unknown status age and stale WAITING degrade instead of
pretending. Silence shows "silent since" with absolute time + timezone.
Trust and GitHub rows update in place (no per-second DOM rebuild) and wrap
on mobile, with literal separators so wrapped facts stay separate. Panels
update in place too: expanded cells, focus, and selection survive ticks.
Copy diagnostics, manual reconnect, expandable full history, tap-or-keyboard
(Enter/Space) expandable cells, a two-tap lock confirm, dual labeled
sparkline scales (CPU auto-ceiling left, disk 0-100% right), and absolute
times in EAT (Africa/Nairobi) ship in the page. GitHub rows state cause and
action when stale, unreachable, or CI-failing.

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
session token (stored hashed in the DO; exchange consumes the code with one
atomic `DELETE ... RETURNING`, so concurrent exchanges mint one session).
`?pair=` query codes are ignored on
purpose; they leak into logs. Lock on the device revokes that session and
closes its live socket; `POST /revoke-all/<ADMIN_SLUG>` revokes every
session. Exchange is rate-limited per IP and globally. The old viewer token is retired: every session is a paired device with a
7-day expiry, and the `VIEWER_TOKEN` Worker secret can be deleted.

## Alerts

`OPTIONAL_ALERT_URL` points at a secret ntfy.sh topic (plain-text body,
high priority); subscribe to the topic in the ntfy app to receive alerts.
Alerts fire on VM silence and on transitions into `WAITING`, `DEGRADED`,
`STALL_SUSPECTED`, `NO_DATA`, and `FORMATTER_FAILED`. Dedupe (30min/kind)
and the 6/hour cap record only on successful delivery; failures land in a
persistent outbox retried by the Durable Object alarm with backoff that
honors `Retry-After` (in-request sleep caps at 5s; the outbox owns long
waits), capped alerts queue instead of vanishing, and after 12 attempts or
24h an alert dead-letters: retry stops and the banner/trust strip show it.
The banner and trust strip show outbox depth and next retry time (EAT).
A channel counts armed only after a successful send; configured-but-failed
reads NOT proven, with webhook and email statuses shown separately.
`POST /alert-test/<ADMIN_SLUG>` test-fires, bypasses dedupe, and returns
both channel statuses.
Email fallback is DISABLED by default (live send failed: destination address not verified in Cloudflare Email Routing); set `EMAIL_ALERT_ENABLED=1` only after verifying the address and proving a send. Two routes then exist: the Cloudflare `send_email` binding
(`SEND_EMAIL` in wrangler config) plus `ALERT_EMAIL_TO` / `ALERT_EMAIL_FROM`
Worker secrets, or MailChannels via `OPTIONAL_ALERT_EMAIL` +
`OPTIONAL_ALERT_FROM`. Proven 2026-12-30: MailChannels returns HTTP 401
without an account and verified sending domain. The send_email binding
only delivers to a verified Email Routing destination from an onboarded
sending domain; until Mystic verifies the destination address in
Cloudflare Email Routing, email stays configured-unproven and the webhook
carries alerts. Gotify (`/message` URL + app token) and self-hosted ntfy
(`ntfy.*` host) webhooks also work. The
Altare `/flight-alert` Telegram route in `altare/flight_alert.py` is the
prepared fallback; its header lists the exact Mystic deploy gate. Relay upgrade stays optional: point the URL at the Telegram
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
`connect-src 'self'`. GitHub links pass an https://github.com allowlist on
server and page. Request bodies stream with a hard cap (413 past it, never
fully buffered). Rate rows sweep hourly so per-IP keys cannot accumulate.
Unauthenticated WebSockets are capped (8) and reaped
at their 5s auth deadline; session expiry is rechecked on every cast and
frame. Unknown paths 404; `/favicon.ico` serves a real icon. Secrets live
only as Worker secrets and in `~/.config/flight-deck/.env` on the VM.

## Hook

`scripts/install-hook.sh` installs `hooks/telemetry_format.py` and the hook
script (both chmod 700, atomic rename) into place and deletes a stale
`flight-telemetry.sh` beside the live script; `--check` fails on drift,
wrong mode, or a stale copy. Hook worst case is 13s (6 formatter + 3 curl
+ 1 sleep + 3 retry) inside the 15s script timeout. The process panel
filters kernel/shell noise and groups duplicates (chrome x12 = one row). The hook reads `INGEST_SLUG` from
`~/.config/flight-deck/.env` (chmod 600) at runtime and feeds it to curl via
`-K -` stdin config, so the slug never appears in argv, the installed file,
or the repo. The formatter runs in well under 1s with subprocess timeouts
throughout: hot files come from `find` with a 60s cache, hook logs are
tail-read with incremental poll counts, repo state is cached 45s. Cache
writes are atomic (tmp + rename, mode 600) and empty/failed results are
never cached. A formatter crash posts `{"formatter":"failed"}` so the deck
shows FORMATTER_FAILED instead of a blank NO_DATA.

## Develop

Single page source is `src/page.html`; `npm run build:page` regenerates
`src/page.generated.ts` + `public/index.html` (CI fails on drift).
`npm run ci` runs page check, `tsc --noEmit`, node unit tests, python tests,
the hook-install fixture test, and DO integration tests that boot the real
Worker + Durable Object under wrangler dev and drive HTTP + WebSocket end to
end (split slugs, dedupe, pairing, revoke-closes-socket, unauth cap,
alert-test, hourly cap) plus an alarm instance with a 2s override proving
silence alert, DONE alarm cancel, outbox Retry-After delivery, and distinct
WebSocket close codes (4001 bad auth, 4002 expired, 4003 revoked, 4004 auth
timeout, 4009 oversized frame; frames capped at 4096 bytes). Responses carry
HSTS. Rate-limit rows delete scoped per key. GitHub panel data uses ETag
conditional requests, keeps the last good row (marked stale with reason)
when a refresh fails, and shows per-repo fetched/commit ages with repo,
commit, and Actions links.
`GET /healthz` returns `{ok, version, ts, server_ts}`; deploy stamps
`BUILD_VERSION` with the git SHA and CI verifies it live.

License: MITNC-1.1 (LicenseRef-MITNC-1.1), source-available, NOT OSI Open Source.

## Deploy gates (human, exact)

The deploy workflow is `workflow_dispatch` only and fails loudly when repo
secrets `CLOUDFLARE_API_TOKEN` + `CLOUDFLARE_ACCOUNT_ID` are missing
(github.com/agenticweeb/muse-flight-deck > Settings > Secrets and variables >
Actions); push CI (`ci.yml`) stays green without them. Until both exist,
the Worker ships via Cloudflare API with `BUILD_VERSION` stamped to the
remote main SHA, verified on `/healthz`. DO code updates are `immediate`
(wrangler config): deferred updates left the live object on old code for
minutes after a deploy.
