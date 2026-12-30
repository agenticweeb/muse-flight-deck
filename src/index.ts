import { DurableObject } from "cloudflare:workers";
import HTML from "./page.generated";
import { sanitizeTick, deriveState, progressSig, ALARM_S, type Tick } from "./schema";
import { fetchGithub, parseRepos, GITHUB_CACHE_MS, type GithubRepo } from "./github";
import { sendAlert } from "./alert";

interface Env {
  FLIGHT: DurableObjectNamespace<FlightRecorderDO>;
  INGEST_SLUG: string; VIEWER_TOKEN: string;
  OPTIONAL_ALERT_URL?: string; OPTIONAL_ALERT_AUTH?: string;
  GITHUB_WATCH_REPO?: string; BUILD_VERSION?: string;
}
const SESSION_TTL_MS = 7 * 86400_000;
const PAIR_TTL_MS = 300_000;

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
    // Legacy pairs table stored plaintext codes in a "code" column; if that
    // schema is live, the CREATE above no-ops and inserts would fail. Migrate.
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
  private async refreshGithub(force = false): Promise<GithubRepo[]> {
    const at = Number(this.metaGet("github_at") || 0);
    if (!force && Date.now() - at < GITHUB_CACHE_MS) return this.githubCached();
    if (this.githubRefreshing) return this.githubCached();
    this.githubRefreshing = true;
    try {
      const gh = await fetchGithub(parseRepos(this.env.GITHUB_WATCH_REPO));
      this.metaSet("github", JSON.stringify(gh));
      this.metaSet("github_at", String(Date.now()));
      this.cast({ type: "github", github: gh });
      return gh;
    } finally { this.githubRefreshing = false; }
  }
  private cast(m: unknown) {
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
      const cur = this.ctx.storage.sql.exec(
        "INSERT INTO ticks(ts,state,body) VALUES(?,?,?) RETURNING id", now, state, JSON.stringify(tick));
      const id = Number(([...cur][0] as any)?.id || 0);
      this.ctx.storage.sql.exec("DELETE FROM ticks WHERE ts<?", now - 86400_000);
      this.metaSet("last_tick", String(now));
      if (state === "DONE") await this.ctx.storage.deleteAlarm();
      else await this.ctx.storage.setAlarm(now + ALARM_S * 1000);
      this.ctx.waitUntil(this.refreshGithub().then(() => undefined).catch(() => undefined));
      this.cast({ type: "tick", id, state, ts: now, tick, github: this.githubCached() });
      return json({ ok: true, state, id });
    }

    if (u.pathname === "/pair-create") {
      const alphabet = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
      const code = [...crypto.getRandomValues(new Uint8Array(12))]
        .map((b) => alphabet[b % alphabet.length]).join("");
      this.ctx.storage.sql.exec("DELETE FROM pairs WHERE exp<?", now);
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
      const codeHash = await sha256Hex(String(b?.code || "").trim().toUpperCase());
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
          try { ws.close(4001, "revoked"); } catch { /* noop */ }
        }
        return json({ ok: true, scope: "all" });
      }
      let b: any;
      try { b = await req.json(); } catch { return json({ error: "bad" }, 400); }
      this.ctx.storage.sql.exec("UPDATE sessions SET revoked=1 WHERE token_hash=?",
        await sha256Hex(String(b?.token || "")));
      return json({ ok: true, scope: "device" });
    }

    if (u.pathname === "/alert-test") {
      if (!this.env.OPTIONAL_ALERT_URL) return json({ ok: false, configured: false });
      const r = await sendAlert(this.env.OPTIONAL_ALERT_URL, this.env.OPTIONAL_ALERT_AUTH,
        "Flight Deck: test alert (watchdog wiring check)");
      this.metaSet("alert_last", JSON.stringify({ ...r, at: now, test: true }));
      return json({ configured: true, ...r });
    }

    if (u.pathname === "/ws") {
      if (req.headers.get("Upgrade") !== "websocket") return json({ error: "ws only" }, 426);
      const pair = new WebSocketPair();
      this.ctx.acceptWebSocket(pair[1]);
      pair[1].serializeAttachment({ auth: false, deadline: now + 5000 });
      return new Response(null, { status: 101, webSocket: pair[0] });
    }
    return json({ error: "nf" }, 404);
  }

  private async tokenValid(token: string): Promise<boolean> {
    if (!token) return false;
    if (this.env.VIEWER_TOKEN && (await hashEq(token, this.env.VIEWER_TOKEN))) return true;
    const row = [...this.ctx.storage.sql.exec(
      "SELECT exp,revoked FROM sessions WHERE token_hash=?", await sha256Hex(token))][0] as any;
    return Boolean(row) && !row.revoked && Number(row.exp) > Date.now();
  }

  async webSocketMessage(ws: WebSocket, msg: string) {
    let m: any;
    try { m = JSON.parse(msg); } catch { ws.close(4001, "bad frame"); return; }
    const att = ws.deserializeAttachment() as any;
    if (att?.auth) return;
    if (att?.deadline && Date.now() > att.deadline) { ws.close(4001, "auth timeout"); return; }
    if (m?.type !== "auth" || !(await this.tokenValid(String(m.token || "")))) {
      ws.close(4001, "bad auth"); return;
    }
    ws.serializeAttachment({ auth: true });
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
      server_ts: Date.now(), version: this.env.BUILD_VERSION || "dev",
    }));
  }

  async alarm() {
    const now = Date.now();
    const prev = [...this.ctx.storage.sql.exec(
      "SELECT state,ts FROM ticks ORDER BY id DESC LIMIT 1")][0] as any;
    if (!prev || prev.state === "DONE") return;
    const lastTick = Number(this.metaGet("last_tick") || prev.ts || 0);
    if (now - lastTick < ALARM_S * 1000) {
      await this.ctx.storage.setAlarm(lastTick + ALARM_S * 1000);
      return;
    }
    const gh = await this.refreshGithub(true).catch(() => this.githubCached());
    if (prev.state !== "VM_SILENT_OR_RECYCLED") {
      const tick = { ts: Math.floor(now / 1000), github: gh };
      const cur = this.ctx.storage.sql.exec(
        "INSERT INTO ticks(ts,state,body) VALUES(?,?,?) RETURNING id",
        now, "VM_SILENT_OR_RECYCLED", JSON.stringify(tick));
      const id = Number(([...cur][0] as any)?.id || 0);
      this.cast({ type: "tick", id, state: "VM_SILENT_OR_RECYCLED", ts: now, tick, github: gh });
    }
    if (this.env.OPTIONAL_ALERT_URL) {
      const r = await sendAlert(this.env.OPTIONAL_ALERT_URL, this.env.OPTIONAL_ALERT_AUTH,
        `Flight Deck: VM silent ${ALARM_S}s — check GitHub for last pushed work`);
      this.metaSet("alert_last", JSON.stringify({ ...r, at: now }));
    }
    await this.ctx.storage.setAlarm(now + 600_000);
  }
}

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const u = new URL(req.url);
    const stub = () => env.FLIGHT.get(env.FLIGHT.idFromName("main"));
    const slugOk = async (prefix: string) =>
      req.method === "POST" && Boolean(env.INGEST_SLUG) &&
      (await hashEq(u.pathname.slice(prefix.length), env.INGEST_SLUG));

    if (u.pathname === "/healthz") {
      return json({ ok: true, version: env.BUILD_VERSION || "dev", ts: Date.now() });
    }
    if (u.pathname.startsWith("/ping/")) {
      if (!(await slugOk("/ping/"))) return json({ error: "nf" }, 404);
      const body = await req.text();
      if (body.length > 65536) return json({ error: "too big" }, 413);
      try { JSON.parse(body); } catch { return json({ error: "bad json" }, 400); }
      return stub().fetch(new Request("https://do/ingest", { method: "POST", body }));
    }
    if (u.pathname.startsWith("/pair/")) {
      if (!(await slugOk("/pair/"))) return json({ error: "nf" }, 404);
      return stub().fetch(new Request("https://do/pair-create", { method: "POST" }));
    }
    if (u.pathname.startsWith("/revoke-all/")) {
      if (!(await slugOk("/revoke-all/"))) return json({ error: "nf" }, 404);
      return stub().fetch(new Request("https://do/revoke-all", { method: "POST" }));
    }
    if (u.pathname.startsWith("/alert-test/")) {
      if (!(await slugOk("/alert-test/"))) return json({ error: "nf" }, 404);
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

    const nonce = randomToken(18);
    const csp = [
      "default-src 'none'",
      `script-src 'nonce-${nonce}'`,
      `style-src 'nonce-${nonce}'`,
      "connect-src 'self' ws: wss:",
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
