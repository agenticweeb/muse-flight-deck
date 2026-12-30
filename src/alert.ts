// Alert channels: webhook (ntfy / Gotify / relay JSON), Cloudflare
// send_email binding, MailChannels fallback. Hard timeout per attempt,
// bounded retries. In-request Retry-After sleep caps at 5s: a 429 with
// Retry-After: 900 must not hang the DO alarm or alert-test for 15min.
// The full Retry-After still returns to the caller so the persistent
// outbox schedules the real retry. Never logs URLs, auth, or addresses.
export interface AlertResult {
  ok: boolean; attempts: number; status: number | null;
  retryAfterMs?: number | null; channel?: string; error?: string;
}

/** Retry-After: delta-seconds or HTTP-date, capped at 15min (outbox). */
export function parseRetryAfter(v: string | null | undefined, nowMs = Date.now()): number | null {
  if (!v) return null;
  const secs = Number(v);
  if (Number.isFinite(secs) && secs >= 0) return Math.min(secs * 1000, 900_000);
  const at = Date.parse(v);
  if (Number.isFinite(at)) return Math.min(Math.max(0, at - nowMs), 900_000);
  return null;
}

/** In-request sleep cap. Outbox backoff uses the uncapped value. */
export const RETRY_SLEEP_CAP_MS = 5_000;

export function isNtfy(url: string): boolean {
  try {
    const h = new URL(url).hostname;
    return h === "ntfy.sh" || h.startsWith("ntfy.");
  } catch { return false; }
}

/** Gotify: POST /message with X-Gotify-Key (or ?token= in the URL). */
export function isGotify(url: string): boolean {
  try { return /\/message\/?$/.test(new URL(url).pathname); } catch { return false; }
}

export async function sendAlert(
  url: string,
  auth: string | undefined,
  text: string,
  fetchFn: typeof fetch = fetch,
  sleep: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms)),
): Promise<AlertResult> {
  const ntfy = isNtfy(url);
  const gotify = !ntfy && isGotify(url);
  let status: number | null = null;
  let retryAfterMs: number | null = null;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const r = await fetchFn(url, {
        method: "POST",
        headers: {
          "Content-Type": ntfy ? "text/plain; charset=utf-8" : "application/json",
          // Relay edge 403s requests without a Mozilla UA (proven on VM route).
          "User-Agent": "Mozilla/5.0 (compatible; MuseFlightDeck/1.0)",
          ...(ntfy ? { Title: "Muse Flight Deck", Priority: "high", Tags: "warning" } : {}),
          // Relay auth never goes to ntfy; an ntfy access token
          // (Bearer tk_...) does, and lifts the anonymous IP rate limit
          // that shared Cloudflare egress IPs keep hitting (429).
          ...(auth && (!ntfy || /^Bearer tk_/.test(auth) || /^Basic /.test(auth))
            ? (gotify && !/^(Bearer|Basic) /.test(auth)
              ? { "X-Gotify-Key": auth }
              : { Authorization: auth })
            : {}),
        },
        body: ntfy ? text
          : gotify ? JSON.stringify({ title: "Muse Flight Deck", message: text, priority: 8 })
          : JSON.stringify({ text }),
        signal: AbortSignal.timeout(5000),
      });
      status = r.status;
      retryAfterMs = parseRetryAfter(r.headers?.get?.("retry-after"));
      if (r.ok) return { ok: true, attempts: attempt, status, retryAfterMs: null };
      if (r.status < 500 && r.status !== 429) return { ok: false, attempts: attempt, status, retryAfterMs };
    } catch {
      status = null;
    }
    // Honor Retry-After, capped: the outbox owns long waits, not this call.
    if (attempt < 3) await sleep(Math.min(retryAfterMs ?? attempt * 1000, RETRY_SLEEP_CAP_MS));
  }
  return { ok: false, attempts: 3, status, retryAfterMs };
}

/** Cloudflare send_email binding. Only delivers to a verified destination
 *  address (Email Routing) from an onboarded sending domain; anything else
 *  throws and the caller records the failure. Addresses come from Worker
 *  secrets, never logged. Resolves = accepted (status 200). */
export interface SendEmailBinding {
  send(message: {
    to: string; from: { email: string; name: string };
    subject: string; text: string;
  }): Promise<unknown>;
}
export async function sendBindingEmail(
  binding: SendEmailBinding, to: string, from: string, text: string,
): Promise<AlertResult> {
  try {
    await binding.send({
      to, from: { email: from, name: "Muse Flight Deck" },
      subject: "Muse Flight Deck alert", text,
    });
    return { ok: true, attempts: 1, status: 200, channel: "email", retryAfterMs: null };
  } catch (e) {
    return { ok: false, attempts: 1, status: null, channel: "email",
      error: e instanceof Error ? e.message.slice(0, 160) : "send_email failed" };
  }
}

/** MailChannels email channel. Needs a MailChannels account + verified
 *  sending domain (SPF/DKIM/domain lock); anonymous Workers sending ended
 *  and returns 401. Env-gated in the Worker, off until both addresses set.
 *  Addresses come from Worker secrets, never logged. */
export async function sendEmailAlert(
  to: string, from: string, text: string,
  fetchFn: typeof fetch = fetch,
): Promise<AlertResult> {
  try {
    const r = await fetchFn("https://api.mailchannels.net/tx/v1/send", {
      method: "POST",
      headers: { "Content-Type": "application/json",
        "User-Agent": "Mozilla/5.0 (compatible; MuseFlightDeck/1.0)" },
      body: JSON.stringify({
        personalizations: [{ to: [{ email: to }] }],
        from: { email: from, name: "Muse Flight Deck" },
        subject: "Muse Flight Deck alert",
        content: [{ type: "text/plain", value: text }],
      }),
      signal: AbortSignal.timeout(8000),
    });
    return { ok: r.ok, attempts: 1, status: r.status, channel: "email",
      retryAfterMs: parseRetryAfter(r.headers?.get?.("retry-after")) };
  } catch {
    return { ok: false, attempts: 1, status: null, channel: "email" };
  }
}

/** Outbox policy, pure + unit-tested. Dead-letter stops infinite retry:
 *  12 attempts or 24h in queue, whichever first. */
export const OUTBOX_MAX_ATTEMPTS = 12;
export const OUTBOX_MAX_AGE_MS = 24 * 3600_000;
export function isDeadLetter(attempts: number, firstAt: number, nowMs: number): boolean {
  return attempts >= OUTBOX_MAX_ATTEMPTS || (firstAt > 0 && nowMs - firstAt > OUTBOX_MAX_AGE_MS);
}
export function outboxBackoffMs(attempts: number, retryAfterMs: number | null | undefined): number {
  const backoff = retryAfterMs ?? Math.min(60_000 * 2 ** attempts, 900_000);
  // Floor: Retry-After: 0 must not spin the alarm; cap: 15min max wait.
  return Math.min(Math.max(backoff, 2_000), 900_000);
}
