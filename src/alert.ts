// Alert webhook: hard timeout per attempt, bounded retries with backoff.
// ntfy.sh topics take a plain-text body (JSON would render as raw JSON in
// the app); every other URL (e.g. the Telegram relay /notify) takes
// {text} JSON. Returns attempt count + final status; never logs the URL
// or auth header. Relay auth stays an optional upgrade: swap the URL to
// the relay and set OPTIONAL_ALERT_AUTH, no code change.
export interface AlertResult { ok: boolean; attempts: number; status: number | null }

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
      if (r.ok) return { ok: true, attempts: attempt, status };
      if (r.status < 500 && r.status !== 429) return { ok: false, attempts: attempt, status };
    } catch {
      status = null;
    }
    if (attempt < 3) await sleep(attempt * 1000);
  }
  return { ok: false, attempts: 3, status };
}
