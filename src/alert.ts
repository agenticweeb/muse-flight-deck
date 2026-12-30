// Alert webhook: hard timeout per attempt, bounded retries with backoff.
// ntfy.sh topics take a plain-text body (JSON would render as raw JSON in
// the app); every other URL (e.g. the Telegram relay /notify) takes
// {text} JSON. Returns attempt count + final status; never logs the URL
// or auth header. Relay auth stays an optional upgrade: swap the URL to
// the relay and set OPTIONAL_ALERT_AUTH, no code change.
export interface AlertResult { ok: boolean; attempts: number; status: number | null; retryAfterMs?: number | null; channel?: string }

/** Retry-After: delta-seconds or HTTP-date, capped at 15min. */
export function parseRetryAfter(v: string | null | undefined, nowMs = Date.now()): number | null {
  if (!v) return null;
  const secs = Number(v);
  if (Number.isFinite(secs) && secs >= 0) return Math.min(secs * 1000, 900_000);
  const at = Date.parse(v);
  if (Number.isFinite(at)) return Math.min(Math.max(0, at - nowMs), 900_000);
  return null;
}

export function isNtfy(url: string): boolean {
  try { return new URL(url).hostname === "ntfy.sh"; } catch { return false; }
}

export async function sendAlert(
  url: string,
  auth: string | undefined,
  text: string,
  fetchFn: typeof fetch = fetch,
  sleep: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms)),
): Promise<AlertResult> {
  const ntfy = isNtfy(url);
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
            ? { Authorization: auth } : {}),
        },
        body: ntfy ? text : JSON.stringify({ text }),
        signal: AbortSignal.timeout(5000),
      });
      status = r.status;
      retryAfterMs = parseRetryAfter(r.headers?.get?.("retry-after"));
      if (r.ok) return { ok: true, attempts: attempt, status, retryAfterMs: null };
      if (r.status < 500 && r.status !== 429) return { ok: false, attempts: attempt, status, retryAfterMs };
    } catch {
      status = null;
    }
    // Honor Retry-After (429/503) instead of hammering on our own schedule.
    if (attempt < 3) await sleep(retryAfterMs ?? attempt * 1000);
  }
  return { ok: false, attempts: 3, status, retryAfterMs };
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
