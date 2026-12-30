import { DurableObject } from "cloudflare:workers";
import HTML from "./page.generated";
import { sanitizeTick, deriveState, deriveReason, decideAlarm, progressSig, ALARM_S, type Tick } from "./schema";
import { fetchGithub, parseRepos, GITHUB_CACHE_MS, type GithubRepo } from "./github";
import { sendAlert, sendEmailAlert, sendBindingEmail, isDeadLetter,
  outboxBackoffMs, type AlertResult, type SendEmailBinding } from "./alert";

interface Env {
  FLIGHT: DurableObjectNamespace<FlightRecorderDO>;
  /** Ingest only: the hook posts here. Leaking it lets an attacker fake ticks. */
  INGEST_SLUG: string;
  /** Admin only: pair mint, revoke-all, alert-test. Rotate independently. */
  ADMIN_SLUG?: string;
    OPTIONAL_ALERT_URL?: string; OPTIONAL_ALERT_AUTH?: string;
  /** MailChannels email fallback; both set or channel stays off. Secrets. */
  OPTIONAL_ALERT_EMAIL?: string; OPTIONAL_ALERT_FROM?: string;
  /** Cloudflare send_email binding + verified destination. Binding alone
   *  never arms email: both addresses set AND a successful send required. */
  SEND_EMAIL?: SendEmailBinding;
  ALERT_EMAIL_TO?: string; ALERT_EMAIL_FROM?: string;
  /** Test/deploy overrides, clamped; unset in prod. */
  ALARM_S_OVERRIDE?: string; ALERT_CAP_OVERRIDE?: string;
  OUTBOX_ATTEMPTS_OVERRIDE?: string;
  GITHUB_WATCH_REPO?: string; BUILD_VERSION?: string;
}
const SESSION_TTL_MS = 7 * 86400_000;
const PAIR_TTL_MS = 300_000;
const WS_AUTH_DEADLINE_MS = 5_000;
const WS_UNAUTH_CAP = 8;
const WS_TOTAL_CAP = 32;
const ALERT_DEDUPE_MS = 30 * 60_000;
const ALERT_HOURLY_CAP = 6;
const WS_FRAME_CAP = 4096;
// Distinct close codes: page tells expired from revoked from bad auth.
const WS_CLOSE = { badAuth: 4001, expired: 4002, revoked: 4003, authTimeout: 4004, badFrame: 4009 } as const;
const HSTS = "max-age=31536000; includeSubDomains";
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
const json = (body: unknown, status = 200, extra: Record<string,string> = {}) => new Response(JSON.stringify(body), {
  status, headers: { "Content-Type": "application/json", "Cache-Control": "no-store",
    "Strict-Transport-Security": HSTS, "X-Content-Type-Options": "nosniff", ...extra },
});
const rate429 = (retryAfterS: number) => json(
  { error: "rate limited", retry_after_s: retryAfterS }, 429,
  { "Retry-After": String(retryAfterS) });

interface ChannelStatus { configured: boolean; proven: boolean; ok: boolean | null;
  status: number | null; at: number | null; attempts: number; error?: string }
interface AlertLast { ok: boolean; attempts: number; status: number | null; at: number;
  kind: string; test?: boolean; channel?: string;
  channels?: { webhook: ChannelStatus | null; email: ChannelStatus | null } }
interface DeadLetter { kind: string; attempts: number; at: number; status: number | null }
interface OutboxItem { kind: string; text: string; attempts: number; next_at: number; first_at: number }

export class FlightRecorderDO extends DurableObject<Env> {
  private githubRefreshing = false;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS ticks(id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER, state TEXT, body TEXT);
      CREATE TABLE IF NOT EXISTS pairs(code_hash TEXT PRIMARY KEY, exp INTEGER);
      CREATE TABLE IF NOT EXISTS sessions(token_hash TEXT PRIMARY KEY, exp INTEGER, created INTEGER, revoked INTEGER DEFAULT 0);
      CREATE TABLE IF NOT EXISTS meta(k TEXT PRIMARY KEY, v TEXT);
      CREATE TABLE IF NOT EXISTS rate(k TEXT, ts INTEGER);
      CREATE INDEX IF NOT EXISTS rate_k_ts ON rate(k, ts);
      CREATE INDEX IF NOT EXISTS rate_ts ON rate(ts);`);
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
  private alarmS(): number {
    const n = Number(this.env.ALARM_S_OVERRIDE);
    return Number.isFinite(n) && n >= 2 ? Math.min(n, ALARM_S) : ALARM_S;
  }
  private alertCap(): number {
    const n = Number(this.env.ALERT_CAP_OVERRIDE);
    return Number.isFinite(n) && n >= 1 ? Math.min(n, 100) : ALERT_HOURLY_CAP;
  }
  private outbox(): OutboxItem[] {
    try { const o = JSON.parse(this.metaGet("alert_outbox") || "[]");
      return Array.isArray(o) ? o.filter((x) => x && x.kind && x.text) : []; }
    catch { return []; }
  }
  private outboxSet(items: OutboxItem[]) {
    this.metaSet("alert_outbox", JSON.stringify(items.slice(-20)));
  }
  private emailConfigured(): boolean {
    // Email failed live: destination address not verified in Cloudflare
    // Email Routing. Claim disabled until EMAIL_ALERT_ENABLED=1 is set
    // after verification + a proven send; webhook is the alert channel.
    if ((this.env as any).EMAIL_ALERT_ENABLED !== "1") return false;
    return Boolean((this.env.SEND_EMAIL && this.env.ALERT_EMAIL_TO && this.env.ALERT_EMAIL_FROM)
      || (this.env.OPTIONAL_ALERT_EMAIL && this.env.OPTIONAL_ALERT_FROM));
  }
  private alertConfigured(): boolean {
    return Boolean(this.env.OPTIONAL_ALERT_URL) || this.emailConfigured();
  }
  /** Per-channel proof. A channel counts armed ONLY after a successful
   *  send; configured-but-failed (MailChannels 401, unverified send_email
   *  destination) reads configured/unproven, never armed. */
  private channelStatuses(): { webhook: ChannelStatus; email: ChannelStatus } {
    let saved: any = {};
    try { saved = JSON.parse(this.metaGet("alert_channels") || "{}"); } catch { saved = {}; }
    const mk = (configured: boolean, v: any): ChannelStatus => ({
      configured,
      proven: Boolean(configured && v?.ok),
      ok: v && typeof v.ok === "boolean" ? v.ok : null,
      status: v?.status ?? null, at: v?.at ?? null,
      attempts: Number(v?.attempts || 0),
      ...(v?.error ? { error: String(v.error).slice(0, 160) } : {}),
    });
    return { webhook: mk(Boolean(this.env.OPTIONAL_ALERT_URL), saved.webhook),
             email: mk(this.emailConfigured(), saved.email) };
  }
  private recordChannels(tried: { webhook: AlertResult | null; email: AlertResult | null }) {
    let saved: any = {};
    try { saved = JSON.parse(this.metaGet("alert_channels") || "{}"); } catch { saved = {}; }
    const now = Date.now();
    for (const k of ["webhook", "email"] as const) {
      const r = tried[k];
      if (r) saved[k] = { ok: r.ok, status: r.status, at: now, attempts: r.attempts,
        ...(r.error ? { error: r.error } : {}) };
    }
    this.metaSet("alert_channels", JSON.stringify(saved));
  }
  private deadDue(attempts: number, firstAt: number, now: number): boolean {
    const n = Number(this.env.OUTBOX_ATTEMPTS_OVERRIDE);
    const max = Number.isFinite(n) && n >= 2 ? Math.min(n, 12) : undefined;
    return max ? attempts >= max || isDeadLetter(0, firstAt, now)
               : isDeadLetter(attempts, firstAt, now);
  }
  private deadLetter(): DeadLetter | null {
    try { const d = JSON.parse(this.metaGet("alert_dead") || "null");
      return d && d.kind ? d : null; } catch { return null; }
  }
  /** Transparency block the page renders verbatim: build, alert, github age. */
  private metaBlock() {
    return {
      server_ts: Date.now(),
      version: this.env.BUILD_VERSION || "dev",
      alert: { configured: this.alertConfigured(),
        armed: (() => { const c = this.channelStatuses();
          return c.webhook.proven || c.email.proven; })(),
        channels: this.channelStatuses(),
        last: this.alertLast(),
        dead: this.deadLetter(),
        outbox: this.outbox().map((o) => ({ kind: o.kind, attempts: o.attempts,
          next_at: o.next_at, first_at: o.first_at })) },
      github_at: Number(this.metaGet("github_at") || 0) || null,
      silent_since: Number(this.metaGet("silent_since") || 0) || null,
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
        if (!att?.auth && att?.deadline && now > att.deadline) ws.close(WS_CLOSE.authTimeout, "auth timeout");
        else if (att?.auth && att?.exp && now > att.exp) ws.close(WS_CLOSE.expired, "session expired");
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
  private rateCount(key: string, windowMs: number): number {
    const now = Date.now();
    // Global sweep (throttled 1/min): per-IP exchange keys would otherwise
    // accumulate forever; scoped deletes only touch the queried key.
    if (now - Number(this.metaGet("rate_sweep_at") || 0) > 60_000) {
      this.metaSet("rate_sweep_at", String(now));
      this.ctx.storage.sql.exec("DELETE FROM rate WHERE ts<?", now - 3600_000);
      this.ctx.storage.sql.exec("DELETE FROM pairs WHERE exp<?", now);
    }
    // Scoped delete: one key's window must never erase another key's rows
    // (a 10min pair-mint sweep used to wipe the 1h alert cap).
    this.ctx.storage.sql.exec("DELETE FROM rate WHERE k=? AND ts<?", key, now - windowMs);
    const n = [...this.ctx.storage.sql.exec("SELECT COUNT(*) AS c FROM rate WHERE k=?", key)][0] as any;
    return Number(n?.c || 0);
  }
  private rateRecord(key: string) {
    this.ctx.storage.sql.exec("INSERT INTO rate(k,ts) VALUES(?,?)", key, Date.now());
  }
  /** Returns 0 when allowed (and records), else Retry-After seconds. */
  private rateLimited(key: string, limit: number, windowMs: number): number {
    if (this.rateCount(key, windowMs) >= limit) {
      const row = [...this.ctx.storage.sql.exec(
        "SELECT MIN(ts) AS t FROM rate WHERE k=?", key)][0] as any;
      const oldest = Number(row?.t || Date.now());
      return Math.max(1, Math.ceil((oldest + windowMs - Date.now()) / 1000));
    }
    this.rateRecord(key); return 0;
  }
  private async deliverEmail(text: string): Promise<AlertResult> {
    if (this.env.SEND_EMAIL && this.env.ALERT_EMAIL_TO && this.env.ALERT_EMAIL_FROM) {
      return sendBindingEmail(this.env.SEND_EMAIL,
        this.env.ALERT_EMAIL_TO, this.env.ALERT_EMAIL_FROM, text);
    }
    return sendEmailAlert(this.env.OPTIONAL_ALERT_EMAIL!, this.env.OPTIONAL_ALERT_FROM!, text);
  }
  /** One delivery attempt across channels: webhook first, email fallback.
   *  Both channel results return + persist, so the deck shows webhook AND
   *  email status instead of whichever happened to run last. */
  private async deliverAlert(text: string) {
    const tried: { webhook: AlertResult | null; email: AlertResult | null } =
      { webhook: null, email: null };
    let result: AlertResult & { channel: string };
    if (this.env.OPTIONAL_ALERT_URL) {
      const r = await sendAlert(this.env.OPTIONAL_ALERT_URL, this.env.OPTIONAL_ALERT_AUTH, text);
      tried.webhook = r;
      if (r.ok || !this.emailConfigured()) {
        result = { ...r, channel: "webhook" };
      } else {
        const e = await this.deliverEmail(text);
        tried.email = e;
        result = e.ok ? { ...e, channel: "webhook+email" }
          : { ...r, channel: "webhook+email",
              retryAfterMs: e.retryAfterMs ?? r.retryAfterMs };
      }
    } else if (this.emailConfigured()) {
      const e = await this.deliverEmail(text);
      tried.email = e;
      result = { ...e, channel: "email" };
    } else {
      result = { ok: false, attempts: 0, status: null, retryAfterMs: null, channel: "none" };
    }
    this.recordChannels(tried);
    const snap = (r: AlertResult | null, configured: boolean): ChannelStatus | null =>
      r ? { configured, proven: r.ok, ok: r.ok, status: r.status, at: Date.now(),
            attempts: r.attempts, ...(r.error ? { error: r.error } : {}) } : null;
    return { ...result, channels: {
      webhook: snap(tried.webhook, Boolean(this.env.OPTIONAL_ALERT_URL)),
      email: snap(tried.email, this.emailConfigured()),
    } };
  }
  /** Keep the DO alarm at the earliest of silence deadline / outbox retry. */
  private async scheduleAlarm() {
    const now = Date.now();
    const state = this.metaGet("last_state") || "";
    const lastTick = Number(this.metaGet("last_tick") || 0);
    const next = this.outbox().reduce<number | null>(
      (m, o) => (m === null || o.next_at < m ? o.next_at : m), null);
    const d = decideAlarm({ state, lastTickMs: lastTick, nowMs: now,
      alarmS: this.alarmS(), outboxNextMs: next });
    if (d.action === "cancel" || d.nextAt === null) {
      await this.ctx.storage.deleteAlarm();
    } else {
      const target = Math.max(d.nextAt, now + 250);
      // Never push an existing earlier alarm later: every heartbeat
      // reschedules, and a floor past the heartbeat interval starved
      // the outbox retry forever. An early alarm re-decides on fire.
      const existing = await this.ctx.storage.getAlarm();
      if (!existing || target < existing) await this.ctx.storage.setAlarm(target);
    }
  }
  /**
   * Alert with dedupe + cap. Dedupe and the hourly cap record ONLY on
   * success: a failed alert must not suppress its own retry for 30min.
   * Failures land in a persistent outbox, retried by the DO alarm with
   * backoff honoring Retry-After. alert-test bypasses dedupe/cap/outbox.
   */
  private async fireAlert(kind: string, text: string,
    opts: { test?: boolean; fromOutbox?: boolean } = {}) {
    if (!this.alertConfigured()) {
      return { ok: false, attempts: 0, status: null, skipped: "not-armed" };
    }
    const now = Date.now();
    if (!opts.test && !opts.fromOutbox) {
      let seen: Record<string, number> = {};
      try { seen = JSON.parse(this.metaGet("alert_seen") || "{}"); } catch { seen = {}; }
      if (now - (seen[kind] || 0) < ALERT_DEDUPE_MS) {
        // Already delivered inside the window: any queued copy is stale.
        // Removing it breaks the dedupe->alarm->dedupe spin loop.
        this.outboxSet(this.outbox().filter((o) => o.kind !== kind));
        await this.scheduleAlarm();
        return { ok: true, attempts: 0, status: null, skipped: "deduped" };
      }
    }
    if (!opts.test && this.rateCount("alert:global", 3600_000) >= this.alertCap()) {
      // Cap is a delivery limit, not a loss: queue for after the window.
      // Attempts/first_at survive re-queue, else dead-letter never trips.
      const prev = this.outbox().find((o) => o.kind === kind);
      const attempts = prev?.attempts || 0;
      if (this.deadDue(attempts, prev?.first_at || now, now)) {
        this.metaSet("alert_dead", JSON.stringify(
          { kind, attempts, at: now, status: null } satisfies DeadLetter));
        this.outboxSet(this.outbox().filter((o) => o.kind !== kind));
      } else {
        this.outboxSet([...this.outbox().filter((o) => o.kind !== kind),
          { kind, text, attempts, next_at: now + 600_000,
            first_at: prev?.first_at || now }]);
      }
      this.cast({ type: "meta", meta: this.metaBlock() });
      await this.scheduleAlarm();
      return { ok: false, attempts: 0, status: null, skipped: "capped-queued" };
    }
    const r = await this.deliverAlert(text);
    this.metaSet("alert_last", JSON.stringify(
      { ok: r.ok, attempts: r.attempts, status: r.status, channel: r.channel,
        channels: r.channels, at: now, kind,
        ...(opts.test ? { test: true } : {}) } satisfies AlertLast));
    if (r.ok && !opts.test) {
      let seen: Record<string, number> = {};
      try { seen = JSON.parse(this.metaGet("alert_seen") || "{}"); } catch { seen = {}; }
      seen[kind] = now;
      this.metaSet("alert_seen", JSON.stringify(seen));
      this.rateRecord("alert:global");
      this.outboxSet(this.outbox().filter((o) => o.kind !== kind));
      if (this.deadLetter()?.kind === kind) this.metaSet("alert_dead", "null");
    } else if (!r.ok && !opts.test) {
      const prev = this.outbox().find((o) => o.kind === kind);
      const attempts = (prev?.attempts || 0) + 1;
      const firstAt = prev?.first_at || now;
      if (this.deadDue(attempts, firstAt, now)) {
        // Dead-letter: stop retrying, surface it, keep the evidence.
        this.metaSet("alert_dead", JSON.stringify(
          { kind, attempts, at: now, status: r.status } satisfies DeadLetter));
        this.outboxSet(this.outbox().filter((o) => o.kind !== kind));
      } else {
        this.outboxSet([...this.outbox().filter((o) => o.kind !== kind),
          { kind, text, attempts,
            next_at: now + outboxBackoffMs(attempts, r.retryAfterMs),
            first_at: firstAt }]);
      }
    }
    this.cast({ type: "meta", meta: this.metaBlock() });
    if (!opts.test) await this.scheduleAlarm();
    return r;
  }
  /** Retry due outbox alerts; called from alarm(). */
  private async drainOutbox() {
    const now = Date.now();
    for (const item of this.outbox().filter((o) => o.next_at <= now)) {
      if (!this.outbox().some((o) => o.kind === item.kind)) continue;
      if (this.deadDue(item.attempts, item.first_at, now)) {
        this.metaSet("alert_dead", JSON.stringify(
          { kind: item.kind, attempts: item.attempts, at: now, status: null }));
        this.outboxSet(this.outbox().filter((o) => o.kind !== item.kind));
        continue;
      }
      // fromOutbox: the queue entry is the retry authorization, so dedupe
      // must not swallow it. Cap still holds (fireAlert re-queues).
      await this.fireAlert(item.kind, item.text, { fromOutbox: true });
    }
  }

  async fetch(req: Request): Promise<Response> {
    const u = new URL(req.url);
    const now = Date.now();

    if (u.pathname === "/ingest") {
      // Persistent rate row: in-memory counters reset on DO eviction.
      const ingestRetry = this.rateLimited("ingest", 120, 60_000);
      if (ingestRetry) return rate429(ingestRetry);
      let raw: unknown;
      try { raw = await req.json(); } catch { return json({ error: "bad json" }, 400); }
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) return json({ error: "bad body" }, 400);
      const tick: Tick = sanitizeTick(raw);
      // Multi-run isolation: progress/state keyed per run_id so parallel
      // runs cannot reset each other's stall clock or swallow transitions.
      const runKey = (tick.agent.run_id || "unknown").replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 64);
      const sig = progressSig(tick);
      let lastProgress = Number(this.metaGet(`last_progress:${runKey}`) || 0);
      if (this.metaGet(`progress_sig:${runKey}`) !== sig || !lastProgress) {
        this.metaSet(`progress_sig:${runKey}`, sig);
        lastProgress = now;
        this.metaSet(`last_progress:${runKey}`, String(now));
      }
      this.metaSet("last_progress", String(lastProgress));
      const state = deriveState(tick, now, lastProgress);
      const prevState = this.metaGet(`last_state:${runKey}`) || "";
      this.metaSet(`last_state:${runKey}`, state);
      this.metaSet("last_state", state);
      const cur = this.ctx.storage.sql.exec(
        "INSERT INTO ticks(ts,state,body) VALUES(?,?,?) RETURNING id", now, state, JSON.stringify(tick));
      const id = Number(([...cur][0] as any)?.id || 0);
      this.ctx.storage.sql.exec("DELETE FROM ticks WHERE ts<?", now - 86400_000);
      this.metaSet("last_tick", String(now));
      this.metaSet("silent_since", "0");
      await this.scheduleAlarm();
      this.ctx.waitUntil(this.refreshGithub().then(() => undefined).catch(() => undefined));
      const reason = deriveReason(tick, state, now, lastProgress);
      this.cast({ type: "tick", id, state, ts: now, tick, reason,
        github: this.githubCached(), meta: this.metaBlock() });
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
        } else if (state === "DEGRADED") {
          this.ctx.waitUntil(this.fireAlert(`degraded:${run}`,
            `Flight Deck: DEGRADED — ${reason.cause} (${reason.threshold}). Action: ${reason.action}`).then(() => undefined));
        } else if (state === "FORMATTER_FAILED") {
          this.ctx.waitUntil(this.fireAlert("formatter_failed",
            "Flight Deck: telemetry formatter is failing on the VM; heartbeat alive, payload empty").then(() => undefined));
        }
      }
      return json({ ok: true, state, id });
    }

    if (u.pathname === "/pair-create") {
      // Owner bypass: edge already authenticated ADMIN_SLUG; minting must
      // never lock the owner out. Invalidate prior: one live code ever.
      const alphabet = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
      const code = [...crypto.getRandomValues(new Uint8Array(12))]
        .map((b) => alphabet[b % alphabet.length]).join("");
      this.ctx.storage.sql.exec("DELETE FROM pairs");
      this.ctx.storage.sql.exec("INSERT INTO pairs(code_hash,exp) VALUES(?,?)",
        await sha256Hex(code), now + PAIR_TTL_MS);
      return json({ code, expires_in: PAIR_TTL_MS / 1000, fragment: `#pair=${code}` });
    }

    if (u.pathname === "/pair-exchange") {
      let b: any;
      try { b = await req.json(); } catch { return json({ error: "bad" }, 400); }
      const code = String(b?.code || "").trim().toUpperCase().replace(/[\s-]/g, "");
      const codeHash = await sha256Hex(code);
      // Owner bypass: a live minted code exchanges even under attack-rate
      // limits; only invalid guesses consume the budget.
      const live = [...this.ctx.storage.sql.exec(
        "SELECT exp FROM pairs WHERE code_hash=? AND exp>=?", codeHash, now)][0];
      if (!live) {
        const ip = req.headers.get("x-fd-ip") || "unknown";
        const exRetry = this.rateLimited(`ex:${await sha256Hex(ip)}`, 10, 600_000) ||
          this.rateLimited("ex:global", 30, 600_000);
        if (exRetry) return rate429(exRetry);
      }
      // Atomic consume: DELETE..RETURNING in one statement. SELECT-then-
      // DELETE let two concurrent exchanges both read the row and both
      // mint sessions from one single-use code.
      const row = [...this.ctx.storage.sql.exec(
        "DELETE FROM pairs WHERE code_hash=? RETURNING exp", codeHash)][0] as any;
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
          try { if ((ws.deserializeAttachment() as any)?.auth) ws.close(WS_CLOSE.revoked, "revoked"); } catch { /* noop */ }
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
          if (att?.auth && att?.tokenHash === tokenHash) ws.close(WS_CLOSE.revoked, "revoked");
        } catch { /* noop */ }
      }
      return json({ ok: true, scope: "device" });
    }

    if (u.pathname === "/alert-test") {
      if (!this.alertConfigured()) return json({ ok: false, configured: false });
      const r = await this.fireAlert("test", "Flight Deck: test alert (watchdog wiring check)", { test: true });
      return json({ configured: true, ...r });
    }

    if (u.pathname === "/ws") {
      if (req.headers.get("Upgrade") !== "websocket") return json({ error: "ws only" }, 426);
      this.reapSockets();
      const sockets = this.ctx.getWebSockets();
      const unauth = sockets.filter((ws) => {
        try { return !(ws.deserializeAttachment() as any)?.auth; } catch { return true; }
      }).length;
      if (sockets.length >= WS_TOTAL_CAP || unauth >= WS_UNAUTH_CAP) {
        return rate429(5);
      }
      const pair = new WebSocketPair();
      this.ctx.acceptWebSocket(pair[1]);
      pair[1].serializeAttachment({ auth: false, deadline: now + WS_AUTH_DEADLINE_MS });
      return new Response(null, { status: 101, webSocket: pair[0] });
    }
    return json({ error: "nf" }, 404);
  }

  private async tokenCheck(token: string): Promise<{ ok: boolean; exp: number | null; kind: string }> {
    // Viewer token retired: every session is a paired device with expiry.
    if (!token) return { ok: false, exp: null, kind: "" };
    const row = [...this.ctx.storage.sql.exec(
      "SELECT exp,revoked FROM sessions WHERE token_hash=?", await sha256Hex(token))][0] as any;
    const ok = Boolean(row) && !row.revoked && Number(row.exp) > Date.now();
    return { ok, exp: row ? Number(row.exp) : null, kind: "device" };
  }

  async webSocketMessage(ws: WebSocket, msg: string | ArrayBuffer) {
    // Frame cap before parse: auth/ping frames are tiny by design.
    const size = typeof msg === "string" ? msg.length : msg.byteLength;
    if (size > WS_FRAME_CAP) { ws.close(WS_CLOSE.badFrame, "frame too large"); return; }
    let m: any;
    try { m = JSON.parse(typeof msg === "string" ? msg : new TextDecoder().decode(msg)); }
    catch { ws.close(WS_CLOSE.badFrame, "bad frame"); return; }
    const att = ws.deserializeAttachment() as any;
    if (att?.auth) {
      // Recheck expiry on every frame from an authed socket.
      if (att.exp && Date.now() > att.exp) { ws.close(WS_CLOSE.expired, "session expired"); return; }
      if (m?.type === "ping") ws.send(JSON.stringify({ type: "pong", meta: this.metaBlock() }));
      return;
    }
    if (att?.deadline && Date.now() > att.deadline) { ws.close(WS_CLOSE.authTimeout, "auth timeout"); return; }
    const token = String(m?.token || "");
    const check = m?.type === "auth" ? await this.tokenCheck(token) : { ok: false, exp: null, kind: "" };
    if (!check.ok) { ws.close(WS_CLOSE.badAuth, "bad auth"); return; }
    ws.serializeAttachment({ auth: true, tokenHash: await sha256Hex(token), exp: check.exp, kind: check.kind });
    const rows = [...this.ctx.storage.sql.exec(
      "SELECT id,ts,state,body FROM ticks ORDER BY id DESC LIMIT 60")].reverse() as any[];
    const ticks = rows.map((r) => {
      let tick: unknown = {};
      try { tick = sanitizeTick(JSON.parse(r.body)); } catch { /* keep empty */ }
      return { id: Number(r.id), ts: Number(r.ts), state: String(r.state), tick,
        reason: deriveReason(tick as Tick, String(r.state) as any, Number(r.ts),
          Number(this.metaGet("last_progress") || 0)) };
    });
    this.ctx.waitUntil(this.refreshGithub().then(() => undefined).catch(() => undefined));
    ws.send(JSON.stringify({
      type: "auth_ok", ticks, github: this.githubCached(),
      session: { kind: check.kind, expires_at: check.exp },
      silent_since: Number(this.metaGet("silent_since") || 0) || null,
      meta: this.metaBlock(),
      server_ts: Date.now(), version: this.env.BUILD_VERSION || "dev",
    }));
  }

  async alarm() {
    const now = Date.now();
    this.reapSockets();
    await this.drainOutbox();
    const prev = [...this.ctx.storage.sql.exec(
      "SELECT state,ts,body FROM ticks ORDER BY id DESC LIMIT 1")][0] as any;
    if (!prev) { await this.scheduleAlarm(); return; }
    const lastTick = Number(this.metaGet("last_tick") || prev.ts || 0);
    const decision = decideAlarm({ state: String(prev.state), lastTickMs: lastTick,
      nowMs: now, alarmS: this.alarmS(),
      outboxNextMs: this.outbox().reduce<number | null>(
        (m, o) => (m === null || o.next_at < m ? o.next_at : m), null) });
    if (decision.action === "cancel") { await this.ctx.storage.deleteAlarm(); return; }
    if (decision.action !== "silence") {
      // Long silence: re-alert on the 10min alarm cadence; success-dedupe
      // inside fireAlert holds it to once per 30min.
      if (prev.state === "VM_SILENT_OR_RECYCLED") {
        await this.fireAlert("silence",
          `Flight Deck: VM still silent since ${new Date(lastTick).toISOString()}`);
      }
      await this.scheduleAlarm(); return;
    }
    const gh = await this.refreshGithub(true).catch(() => this.githubCached());
    let merged: Tick;
    try { merged = sanitizeTick(JSON.parse(prev.body)); } catch { merged = sanitizeTick({}); }
    merged.ts = Math.floor(now / 1000);
    const cur = this.ctx.storage.sql.exec(
      "INSERT INTO ticks(ts,state,body) VALUES(?,?,?) RETURNING id",
      now, "VM_SILENT_OR_RECYCLED", JSON.stringify(merged));
    const id = Number(([...cur][0] as any)?.id || 0);
    this.metaSet("last_state", "VM_SILENT_OR_RECYCLED");
    this.metaSet("silent_since", String(lastTick));
    this.cast({
      type: "tick", id, state: "VM_SILENT_OR_RECYCLED", ts: now, tick: merged,
      reason: deriveReason(merged, "VM_SILENT_OR_RECYCLED", now, lastTick),
      github: gh, meta: this.metaBlock(), silent_since: lastTick,
    });
    await this.fireAlert("silence",
      `Flight Deck: VM silent ${this.alarmS()}s — check GitHub for last pushed work`);
    await this.scheduleAlarm();
  }
}

/** Stream-capped body read: buffering the whole body before the length
 *  check meant the cap never bounded memory. Cancel past the cap. */
async function readBodyCapped(req: Request, cap: number): Promise<string | null> {
  const declared = Number(req.headers.get("content-length") || 0);
  if (declared > cap) return null;
  if (!req.body) return "";
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > cap) { await reader.cancel().catch(() => undefined); return null; }
    chunks.push(value);
  }
  const buf = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) { buf.set(c, off); off += c.byteLength; }
  return new TextDecoder().decode(buf);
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
      const body = await readBodyCapped(req, 65536);
      if (body === null) return json({ error: "too big" }, 413);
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
      const body = await readBodyCapped(req, 4096);
      if (body === null) return json({ error: "too big" }, 413);
      return stub().fetch(new Request("https://do/pair-exchange", {
        method: "POST", body,
        headers: { "x-fd-ip": req.headers.get("cf-connecting-ip") || "unknown" },
      }));
    }
    if (u.pathname === "/revoke" && req.method === "POST") {
      const body = await readBodyCapped(req, 4096);
      if (body === null) return json({ error: "too big" }, 413);
      return stub().fetch(new Request("https://do/revoke", { method: "POST", body }));
    }
    if (u.pathname === "/ws") return stub().fetch(req);
    if (req.method !== "GET" && req.method !== "HEAD") return json({ error: "nf" }, 404);
    if (u.pathname === "/favicon.ico" || u.pathname === "/favicon.svg") {
      return new Response(FAVICON, {
        headers: { "Content-Type": "image/svg+xml", "Cache-Control": "public, max-age=86400",
          "Strict-Transport-Security": HSTS, "X-Content-Type-Options": "nosniff" },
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
        "Strict-Transport-Security": HSTS,
        "Cache-Control": "no-store",
      },
    });
  },
};
