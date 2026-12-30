import { DurableObject } from "cloudflare:workers";
import HTML from "./page.generated";
import { sanitizeTick, deriveState, progressSig, ALARM_S, type Tick } from "./schema";
import { fetchGithub, parseRepos, GITHUB_CACHE_MS, type GithubRepo } from "./github";
import { sendAlert } from "./alert";

interface Env {
  FLIGHT: DurableObjectNamespace<FlightRecorderDO>;
  /** Ingest only: the hook posts here. Leaking it lets an attacker fake ticks. */
  INGEST_SLUG: string;
  /** Admin only: pair mint, revoke-all, alert-test. Rotate independently. */
  ADMIN_SLUG?: string;
  VIEWER_TOKEN: string;
  OPTIONAL_ALERT_URL?: string; OPTIONAL_ALERT_AUTH?: string;
  GITHUB_WATCH_REPO?: string; BUILD_VERSION?: string;
}
const SESSION_TTL_MS = 7 * 86400_000;
const PAIR_TTL_MS = 300_000;
const WS_AUTH_DEADLINE_MS = 5_000;
const WS_UNAUTH_CAP = 8;
const WS_TOTAL_CAP = 32;
const ALERT_DEDUPE_MS = 30 * 60_000;
const ALERT_HOURLY_CAP = 6;
const FAVICON = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" rx="12" fill="#0a0c10"/><circle cx="32" cy="32" r="14" fill="none" stroke="#10b981" stroke-width="5"/><circle cx="32" cy="32" r="4" fill="#10b981"/></svg>`;

async function sha256Hex(s: string): Promise<string> {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
async function hashEq(a: string, b: string): Promise<boolean> {
  const [x, y] = await Promise.all([sha256Hex(a), sha256Hex(b)]);
  let d = 0;
  for (let i = 0; i < x.length; i++) d |= x.charCodeAt(i) ^ y.charCodeAt(i);
  return d === 0;
}
function randomToken(bytes = 32): string {
  return btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(bytes))))
    .replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), {
  status, headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
});

interface AlertLast { ok: boolean; attempts: number; status: number | null; at: number; kind: string; test?: boolean }

export class FlightRecorderDO extends DurableObject<Env> {
  private ingestHits: number[] = [];
  private githubRefreshing = false;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS ticks(id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER, state TEXT, body TEXT);
      CREATE TABLE IF NOT EXISTS pairs(code_hash TEXT PRIMARY KEY, exp INTEGER);
      CREATE TABLE IF NOT EXISTS sessions(token_hash TEXT PRIMARY KEY, exp INTEGER, created INTEGER, revoked INTEGER DEFAULT 0);
      CREATE TABLE IF NOT EXISTS meta(k TEXT PRIMARY KEY, v TEXT);
      CREATE TABLE IF NOT EXISTS rate(k TEXT, ts INTEGER);
      CREATE INDEX IF NOT EXISTS rate_k_ts ON rate(k, ts);`);
    const cols = [...ctx.storage.sql.exec("PRAGMA table_info(pairs)")] as any[];
    if (cols.length && !cols.some((c) => c.name === "code_hash")) {
      ctx.storage.sql.exec("DROP TABLE pairs; CREATE TABLE pairs(code_hash TEXT PRIMARY KEY, exp INTEGER)");
    }
  }

  private metaGet(k: string): string | null {
    const r = [...this.ctx.storage.sql.exec("SELECT v FROM meta WHERE k=?", k)][0] as any;
    return r ? String(r.v) : null;
  }
  private metaSet(k: string, v: string) {
    this.ctx.storage.sql.exec(
      "INSERT INTO meta(k,v) VALUES(?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v", k, v);
  }
  private githubCached(): GithubRepo[] {
    try { const g = JSON.parse(this.metaGet("github") || "[]"); return Array.isArray(g) ? g : []; }
    catch { return []; }
  }
  private alertLast(): AlertLast | null {
    try { const a = JSON.parse(this.metaGet("alert_last") || "null"); return a && typeof a === "object" ? a : null; }
    catch { return null; }
  }
  /** Transparency block the page renders verbatim: build, alert, github age. */
  private metaBlock() {
    return {
      server_ts: Date.now(),
      version: this.env.BUILD_VERSION || "dev",
      alert: { armed: Boolean(this.env.OPTIONAL_ALERT_URL), last: this.alertLast() },
      github_at: Number(this.metaGet("github_at") || 0) || null,
    };
  }
  private async refreshGithub(force = false): Promise<GithubRepo[]> {
    const at = Number(this.metaGet("github_at") || 0);
    if (!force && Date.now() - at < GITHUB_CACHE_MS) return this.githubCached();
    if (this.githubRefreshing) return this.githubCached();
    this.githubRefreshing = true;
    try {
      let etags: Record<string, string> = {};
      try { etags = JSON.parse(this.metaGet("github_etags") || "{}"); } catch { etags = {}; }
      const res = await fetchGithub(parseRepos(this.env.GITHUB_WATCH_REPO),
        { prev: this.githubCached(), etags });
      this.metaSet("github", JSON.stringify(res.rows));
      this.metaSet("github_etags", JSON.stringify(res.etags));
      // Age means "last time GitHub actually answered", not last attempt.
      if (res.reached) this.metaSet("github_at", String(Date.now()));
      this.cast({ type: "github", github: res.rows, meta: this.metaBlock() });
      return res.rows;
    } finally { this.githubRefreshing = false; }
  }
  /** Close unauthenticated sockets past their deadline; drop expired sessions. */
  private reapSockets() {
    const now = Date.now();
    for (const ws of this.ctx.getWebSockets()) {
      try {
        const att = ws.deserializeAttachment() as any;
        if (!att?.auth && att?.deadline && now > att.deadline) ws.close(4001, "auth timeout");
        else if (att?.auth && att?.exp && now > att.exp) ws.close(4001, "session expired");
      } catch { /* dead */ }
    }
  }
  private cast(m: unknown) {
    this.reapSockets();
    const s = JSON.stringify(m);
    for (const ws of this.ctx.getWebSockets()) {
      try { if ((ws.deserializeAttachment() as any)?.auth) ws.send(s); } catch { /* dead */ }
    }
  }
  private rateLimited(key: string, limit: number, windowMs: number): boolean {
    const now = Date.now();
    this.ctx.storage.sql.exec("DELETE FROM rate WHERE ts<?", now - windowMs);
    const n = [...this.ctx.storage.sql.exec("SELECT COUNT(*) AS c FROM rate WHERE k=?", key)][0] as any;
    if (Number(n?.c || 0) >= limit) return true;
    this.ctx.storage.sql.exec("INSERT INTO rate(k,ts) VALUES(?,?)", key, now);
    return false;
  }
  /**
   * Alert with dedupe + cap: same kind at most once per 30min, at most
   * 6 alerts/hour across kinds. alert-test bypasses (explicit human proof).
   */
  private async fireAlert(kind: string, text: string, opts: { test?: boolean } = {}) {
    if (!this.env.OPTIONAL_ALERT_URL) return { ok: false, attempts: 0, status: null, skipped: "not-armed" };
    const now = Date.now();
    if (!opts.test) {
      let seen: Record<string, number> = {};
      try { seen = JSON.parse(this.metaGet("alert_seen") || "{}"); } catch { seen = {}; }
      if (now - (seen[kind] || 0) < ALERT_DEDUPE_MS) return { ok: true, attempts: 0, status: null, skipped: "deduped" };
      if (this.rateLimited("alert:global", ALERT_HOURLY_CAP, 3600_000)) {
        return { ok: false, attempts: 0, status: null, skipped: "capped" };
      }
      seen[kind] = now;
      this.metaSet("alert_seen", JSON.stringify(seen));
    }
    const r = await sendAlert(this.env.OPTIONAL_ALERT_URL, this.env.OPTIONAL_ALERT_AUTH, text);
    this.metaSet("alert_last", JSON.stringify({ ...r, at: now, kind, ...(opts.test ? { test: true } : {}) }));
    this.cast({ type: "meta", meta: this.metaBlock() });
    return r;
  }

  async fetch(req: Request): Promise<Response> {
    const u = new URL(req.url);
    const now = Date.now();

    if (u.pathname === "/ingest") {
      this.ingestHits = this.ingestHits.filter((t) => now - t < 60000);
      if (this.ingestHits.length >= 120) return json({ error: "rate" }, 429);
      this.ingestHits.push(now);
      let raw: unknown;
      try { raw = await req.json(); } catch { return json({ error: "bad json" }, 400); }
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) return json({ error: "bad body" }, 400);
      const tick: Tick = sanitizeTick(raw);
      const sig = progressSig(tick);
      let lastProgress = Number(this.metaGet("last_progress") || 0);
      if (this.metaGet("progress_sig") !== sig || !lastProgress) {
        this.metaSet("progress_sig", sig);
        lastProgress = now;
        this.metaSet("last_progress", String(now));
      }
      const state = deriveState(tick, now, lastProgress);
      const prevState = this.metaGet("last_state") || "";
      this.metaSet("last_state", state);
      const cur = this.ctx.storage.sql.exec(
        "INSERT INTO ticks(ts,state,body) VALUES(?,?,?) RETURNING id", now, state, JSON.stringify(tick));
      const id = Number(([...cur][0] as any)?.id || 0);
      this.ctx.storage.sql.exec("DELETE FROM ticks WHERE ts<?", now - 86400_000);
      this.metaSet("last_tick", String(now));
      if (state === "DONE") await this.ctx.storage.deleteAlarm();
      else await this.ctx.storage.setAlarm(now + ALARM_S * 1000);
      this.ctx.waitUntil(this.refreshGithub().then(() => undefined).catch(() => undefined));
      this.cast({ type: "tick", id, state, ts: now, tick, github: this.githubCached(), meta: this.metaBlock() });
      // State alerts fire on transition only; dedupe+cap live in fireAlert.
      if (state !== prevState) {
        const step = tick.agent.step || tick.agent.phase || "no step reported";
        const run = tick.agent.run_id || "unknown run";
        if (state === "WAITING") {
          this.ctx.waitUntil(this.fireAlert(`waiting:${run}`,
            `Flight Deck: WAITING on ${tick.agent.waiting_on || "something"} (${run}, ${step})`).then(() => undefined));
        } else if (state === "STALL_SUSPECTED") {
          this.ctx.waitUntil(this.fireAlert(`stall:${run}`,
            `Flight Deck: STALL suspected, no progress 5min (${run}, ${step})`).then(() => undefined));
        } else if (state === "NO_DATA") {
          this.ctx.waitUntil(this.fireAlert("no_data",
            "Flight Deck: heartbeat alive but agent sent no status (NO_DATA)").then(() => undefined));
        } else if (state === "FORMATTER_FAILED") {
          this.ctx.waitUntil(this.fireAlert("formatter_failed",
            "Flight Deck: telemetry formatter is failing on the VM; heartbeat alive, payload empty").then(() => undefined));
        }
      }
      return json({ ok: true, state, id });
    }

    if (u.pathname === "/pair-create") {
      // Mint cap + invalidate prior: only one live code ever exists.
      if (this.rateLimited("pair:mint", 5, 600_000)) return json({ error: "rate limited" }, 429);
      const alphabet = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
      const code = [...crypto.getRandomValues(new Uint8Array(12))]
        .map((b) => alphabet[b % alphabet.length]).join("");
      this.ctx.storage.sql.exec("DELETE FROM pairs");
      this.ctx.storage.sql.exec("INSERT INTO pairs(code_hash,exp) VALUES(?,?)",
        await sha256Hex(code), now + PAIR_TTL_MS);
      return json({ code, expires_in: PAIR_TTL_MS / 1000, fragment: `#pair=${code}` });
    }

    if (u.pathname === "/pair-exchange") {
      const ip = req.headers.get("x-fd-ip") || "unknown";
      if (this.rateLimited(`ex:${await sha256Hex(ip)}`, 10, 600_000) ||
          this.rateLimited("ex:global", 30, 600_000)) {
        return json({ error: "rate limited" }, 429);
      }
      let b: any;
      try { b = await req.json(); } catch { return json({ error: "bad" }, 400); }
      const code = String(b?.code || "").trim().toUpperCase().replace(/[\s-]/g, "");
      const codeHash = await sha256Hex(code);
      const row = [...this.ctx.storage.sql.exec(
        "SELECT exp FROM pairs WHERE code_hash=?", codeHash)][0] as any;
      this.ctx.storage.sql.exec("DELETE FROM pairs WHERE code_hash=?", codeHash);
      if (!row || Number(row.exp) < now) return json({ error: "invalid or expired code" }, 401);
      const token = randomToken(32);
      const exp = now + SESSION_TTL_MS;
      this.ctx.storage.sql.exec("DELETE FROM sessions WHERE exp<? OR revoked=1", now);
      this.ctx.storage.sql.exec(
        "INSERT INTO sessions(token_hash,exp,created,revoked) VALUES(?,?,?,0)",
        await sha256Hex(token), exp, now);
      return json({ token, expires_at: exp });
    }

    if (u.pathname === "/revoke" || u.pathname === "/revoke-all") {
      if (u.pathname === "/revoke-all") {
        this.ctx.storage.sql.exec("UPDATE sessions SET revoked=1");
        for (const ws of this.ctx.getWebSockets()) {
          try { if ((ws.deserializeAttachment() as any)?.auth) ws.close(4001, "revoked"); } catch { /* noop */ }
        }
        return json({ ok: true, scope: "all" });
      }
      let b: any;
      try { b = await req.json(); } catch { return json({ error: "bad" }, 400); }
      const tokenHash = await sha256Hex(String(b?.token || ""));
      this.ctx.storage.sql.exec("UPDATE sessions SET revoked=1 WHERE token_hash=?", tokenHash);
      // Revoke closes the live socket too, not just future auth.
      for (const ws of this.ctx.getWebSockets()) {
        try {
          const att = ws.deserializeAttachment() as any;
          if (att?.auth && att?.tokenHash === tokenHash) ws.close(4001, "revoked");
        } catch { /* noop */ }
      }
      return json({ ok: true, scope: "device" });
    }

    if (u.pathname === "/alert-test") {
      if (!this.env.OPTIONAL_ALERT_URL) return json({ ok: false, configured: false });
      const r = await this.fireAlert("test", "Flight Deck: test alert (watchdog wiring check)", { test: true });
      return json({ configured: true, ...r });
    }

    if (u.pathname === "/ws") {
      if (req.headers.get("Upgrade") !== "websocket") return json({ error: "ws only" }, 426);
      this.reapSockets();
      const sockets = this.ctx.getWebSockets();
      const unauth = sockets.filter((ws) => {
        try { return !(ws.deserializeAttachment() as any)?.auth; } catch { return false; }
      }).length;
      if (sockets.length >= WS_TOTAL_CAP || unauth >= WS_UNAUTH_CAP) {
        return json({ error: "too many sockets" }, 429);
      }
      const pair = new WebSocketPair();
      this.ctx.acceptWebSocket(pair[1]);
      pair[1].serializeAttachment({ auth: false, deadline: now + WS_AUTH_DEADLINE_MS });
      return new Response(null, { status: 101, webSocket: pair[0] });
    }
    return json({ error: "nf" }, 404);
  }

  private async tokenCheck(token: string): Promise<{ ok: boolean; exp: number | null; kind: string }> {
    if (!token) return { ok: false, exp: null, kind: "" };
    if (this.env.VIEWER_TOKEN && (await hashEq(token, this.env.VIEWER_TOKEN))) {
      return { ok: true, exp: null, kind: "viewer" };
    }
    const row = [...this.ctx.storage.sql.exec(
      "SELECT exp,revoked FROM sessions WHERE token_hash=?", await sha256Hex(token))][0] as any;
    const ok = Boolean(row) && !row.revoked && Number(row.exp) > Date.now();
    return { ok, exp: row ? Number(row.exp) : null, kind: "device" };
  }

  async webSocketMessage(ws: WebSocket, msg: string) {
    let m: any;
    try { m = JSON.parse(msg); } catch { ws.close(4001, "bad frame"); return; }
    const att = ws.deserializeAttachment() as any;
    if (att?.auth) {
      // Recheck expiry on every frame from an authed socket.
      if (att.exp && Date.now() > att.exp) { ws.close(4001, "session expired"); return; }
      if (m?.type === "ping") ws.send(JSON.stringify({ type: "pong", meta: this.metaBlock() }));
      return;
    }
    if (att?.deadline && Date.now() > att.deadline) { ws.close(4001, "auth timeout"); return; }
    const token = String(m?.token || "");
    const check = m?.type === "auth" ? await this.tokenCheck(token) : { ok: false, exp: null, kind: "" };
    if (!check.ok) { ws.close(4001, "bad auth"); return; }
    ws.serializeAttachment({ auth: true, tokenHash: await sha256Hex(token), exp: check.exp, kind: check.kind });
    const rows = [...this.ctx.storage.sql.exec(
      "SELECT id,ts,state,body FROM ticks ORDER BY id DESC LIMIT 60")].reverse() as any[];
    const ticks = rows.map((r) => {
      let tick: unknown = {};
      try { tick = sanitizeTick(JSON.parse(r.body)); } catch { /* keep empty */ }
      return { id: Number(r.id), ts: Number(r.ts), state: String(r.state), tick };
    });
    this.ctx.waitUntil(this.refreshGithub().then(() => undefined).catch(() => undefined));
    ws.send(JSON.stringify({
      type: "auth_ok", ticks, github: this.githubCached(),
      session: { kind: check.kind, expires_at: check.exp },
      meta: this.metaBlock(),
      server_ts: Date.now(), version: this.env.BUILD_VERSION || "dev",
    }));
  }

  async alarm() {
    const now = Date.now();
    this.reapSockets();
    const prev = [...this.ctx.storage.sql.exec(
      "SELECT state,ts,body FROM ticks ORDER BY id DESC LIMIT 1")][0] as any;
    if (!prev || prev.state === "DONE") return;
    const lastTick = Number(this.metaGet("last_tick") || prev.ts || 0);
    if (now - lastTick < ALARM_S * 1000) {
      await this.ctx.storage.setAlarm(lastTick + ALARM_S * 1000);
      return;
    }
    const gh = await this.refreshGithub(true).catch(() => this.githubCached());
    if (prev.state !== "VM_SILENT_OR_RECYCLED") {
      // Silence merges the last real tick: panels keep the final known
      // processes/files/agent instead of blanking at the worst moment.
      let merged: Tick;
      try { merged = sanitizeTick(JSON.parse(prev.body)); } catch { merged = sanitizeTick({}); }
      merged.ts = Math.floor(now / 1000);
      const cur = this.ctx.storage.sql.exec(
        "INSERT INTO ticks(ts,state,body) VALUES(?,?,?) RETURNING id",
        now, "VM_SILENT_OR_RECYCLED", JSON.stringify(merged));
      const id = Number(([...cur][0] as any)?.id || 0);
      this.metaSet("last_state", "VM_SILENT_OR_RECYCLED");
      this.cast({
        type: "tick", id, state: "VM_SILENT_OR_RECYCLED", ts: now, tick: merged,
        github: gh, meta: this.metaBlock(), silent_since: lastTick,
      });
    }
    await this.fireAlert("silence",
      `Flight Deck: VM silent ${ALARM_S}s — check GitHub for last pushed work`);
    await this.ctx.storage.setAlarm(now + 600_000);
  }
}

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const u = new URL(req.url);
    const stub = () => env.FLIGHT.get(env.FLIGHT.idFromName("main"));
    // Split slugs: ingest slug can only post ticks; admin slug mints pairs,
    // revokes all, tests alerts. Either rotates without touching the other.
    // Fail closed when ADMIN_SLUG is unset.
    const slugOk = async (prefix: string, secret: string | undefined) =>
      req.method === "POST" && Boolean(secret) &&
      (await hashEq(u.pathname.slice(prefix.length), secret as string));

    if (u.pathname === "/healthz") {
      const now = Date.now();
      return json({ ok: true, version: env.BUILD_VERSION || "dev", ts: now, server_ts: now });
    }
    if (u.pathname.startsWith("/ping/")) {
      if (!(await slugOk("/ping/", env.INGEST_SLUG))) return json({ error: "nf" }, 404);
      const body = await req.text();
      if (body.length > 65536) return json({ error: "too big" }, 413);
      try { JSON.parse(body); } catch { return json({ error: "bad json" }, 400); }
      return stub().fetch(new Request("https://do/ingest", { method: "POST", body }));
    }
    if (u.pathname.startsWith("/pair/")) {
      if (!(await slugOk("/pair/", env.ADMIN_SLUG))) return json({ error: "nf" }, 404);
      return stub().fetch(new Request("https://do/pair-create", { method: "POST" }));
    }
    if (u.pathname.startsWith("/revoke-all/")) {
      if (!(await slugOk("/revoke-all/", env.ADMIN_SLUG))) return json({ error: "nf" }, 404);
      return stub().fetch(new Request("https://do/revoke-all", { method: "POST" }));
    }
    if (u.pathname.startsWith("/alert-test/")) {
      if (!(await slugOk("/alert-test/", env.ADMIN_SLUG))) return json({ error: "nf" }, 404);
      return stub().fetch(new Request("https://do/alert-test", { method: "POST" }));
    }
    if (u.pathname === "/pair-exchange" && req.method === "POST") {
      const body = await req.text();
      if (body.length > 4096) return json({ error: "too big" }, 413);
      return stub().fetch(new Request("https://do/pair-exchange", {
        method: "POST", body,
        headers: { "x-fd-ip": req.headers.get("cf-connecting-ip") || "unknown" },
      }));
    }
    if (u.pathname === "/revoke" && req.method === "POST") {
      const body = await req.text();
      if (body.length > 4096) return json({ error: "too big" }, 413);
      return stub().fetch(new Request("https://do/revoke", { method: "POST", body }));
    }
    if (u.pathname === "/ws") return stub().fetch(req);
    if (req.method !== "GET" && req.method !== "HEAD") return json({ error: "nf" }, 404);
    if (u.pathname === "/favicon.ico" || u.pathname === "/favicon.svg") {
      return new Response(FAVICON, {
        headers: { "Content-Type": "image/svg+xml", "Cache-Control": "public, max-age=86400" },
      });
    }
    // Unknown paths 404. Serving the page for everything hid broken links
    // and made /favicon.ico return HTML with a 200.
    if (u.pathname !== "/" && u.pathname !== "/index.html") return json({ error: "nf" }, 404);

    const nonce = randomToken(18);
    const csp = [
      "default-src 'none'",
      `script-src 'nonce-${nonce}'`,
      `style-src 'nonce-${nonce}'`,
      // Same-origin only: the WS endpoint lives on this origin.
      "connect-src 'self'",
      "img-src data:", "base-uri 'none'", "frame-ancestors 'none'", "form-action 'none'",
    ].join("; ");
    return new Response(HTML.replaceAll("__NONCE__", nonce), {
      headers: {
        "Content-Type": "text/html;charset=utf-8",
        "Content-Security-Policy": csp,
        "X-Content-Type-Options": "nosniff",
        "Referrer-Policy": "no-referrer",
        "Cache-Control": "no-store",
      },
    });
  },
};
