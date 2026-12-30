// Alert webhook: hard timeout per attempt, bounded retries with backoff.
// Returns attempt count + final status; never logs the URL or auth header.
export interface AlertResult { ok: boolean; attempts: number; status: number | null }

export async function sendAlert(
  url: string,
  auth: string | undefined,
  text: string,
  fetchFn: typeof fetch = fetch,
  sleep: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms)),
): Promise<AlertResult> {
  let status: number | null = null;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const r = await fetchFn(url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          // Relay edge 403s requests without a Mozilla UA (proven on VM route).
          "User-Agent": "Mozilla/5.0 (compatible; MuseFlightDeck/1.0)",
          ...(auth ? { Authorization: auth } : {}),
        },
        body: JSON.stringify({ text }),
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
