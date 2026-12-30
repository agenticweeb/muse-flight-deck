// Allowlist schema for ingest ticks. Anything not named here never reaches
// storage, broadcast, or the page. Pure module: unit-tested under node:test.
export type FlightState =
  | "ACTIVE" | "WAITING" | "STALL_SUSPECTED" | "VM_SILENT_OR_RECYCLED"
  | "DONE" | "NO_DATA" | "DEGRADED" | "FORMATTER_FAILED";

export interface AgentInfo {
  run_id: string; phase: string; step: string; waiting_on: string;
  state: string; started_at: number | null; status_age_s: number | null;
}
export interface Tick {
  ts: number;
  formatter: string;
  agent: AgentInfo;
  processes: Array<{ pid: number; pcpu: number; pmem: number; etime: string; state: string; comm: string; script: string }>;
  files: Array<{ path: string; age_s: number; bytes: number }>;
  git: { head: string | null; dirty: number | null };
  repos: Record<string, { head: string | null; dirty: number | null }>;
  disk: { used_pct: number | null; free_gb: number | null };
  hooks: Record<string, { outcome: string; age_s: number | null; polls: number }>;
}

const DENY = /(secret|token|password|passwd|credential|api[_-]?key|bearer|session|cookie|private|\.env|\.pem$|\.key$|\.p12$|id_rsa|id_ed25519|\.ssh|\.aws|\.gnupg|\.netrc|\.npmrc|auth\.json)/i;
export const isDenied = (s: string): boolean => DENY.test(s);

const str = (v: unknown, cap: number): string => {
  if (typeof v !== "string") return "";
  const s = v.replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, cap);
  return DENY.test(s) ? "" : s;
};
const num = (v: unknown, lo: number, hi: number): number | null => {
  const n = typeof v === "number" ? v : Number(v);
  return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : null;
};
const obj = (v: unknown): Record<string, unknown> =>
  v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};

export function sanitizeTick(raw: unknown): Tick {
  const b = obj(raw);
  const a = obj(b.agent);
  const agent: AgentInfo = {
    run_id: str(a.run_id, 64), phase: str(a.phase, 64), step: str(a.step, 160),
    waiting_on: str(a.waiting_on, 120), state: str(a.state, 32).toLowerCase(),
    started_at: num(a.started_at, 0, 4102444800),
    status_age_s: num(a.status_age_s, 0, 86400 * 30),
  };
  const processes = (Array.isArray(b.processes) ? b.processes : []).slice(0, 20).map((p) => {
    const q = obj(p);
    return {
      pid: num(q.pid, 0, 4194304) ?? 0, pcpu: num(q.pcpu, 0, 10000) ?? 0,
      pmem: num(q.pmem, 0, 100) ?? 0, etime: str(q.etime, 20), state: str(q.state, 4),
      comm: str(q.comm, 40), script: str(q.script, 40),
    };
  }).filter((p) => p.comm);
  const files = (Array.isArray(b.files) ? b.files : []).slice(0, 12).map((f) => {
    const q = obj(f);
    return { path: str(q.path, 180), age_s: num(q.age_s, 0, 86400 * 365) ?? 0, bytes: num(q.bytes, 0, 1e12) ?? 0 };
  }).filter((f) => f.path && !f.path.startsWith("/") && !f.path.includes(".."));
  const repo = (v: unknown) => {
    const q = obj(v);
    const head = str(q.head, 40);
    return { head: head || null, dirty: num(q.dirty, 0, 100000) };
  };
  const repos: Tick["repos"] = {};
  for (const [k, v] of Object.entries(obj(b.repos)).slice(0, 8)) {
    const name = str(k, 60);
    if (name) repos[name] = repo(v);
  }
  const hooks: Tick["hooks"] = {};
  for (const [k, v] of Object.entries(obj(b.hooks)).slice(0, 8)) {
    const name = str(k, 60); const q = obj(v);
    if (name) hooks[name] = { outcome: str(q.outcome, 40) || "?", age_s: num(q.age_s, 0, 86400 * 30), polls: num(q.polls, 0, 1e7) ?? 0 };
  }
  const d = obj(b.disk);
  return {
    ts: num(b.ts, 0, 4102444800) ?? 0,
    formatter: b.formatter === "failed" ? "failed" : b.formatter === "ok" ? "ok" : "",
    agent, processes, files,
    git: repo(b.git), repos,
    disk: { used_pct: num(d.used_pct, 0, 100), free_gb: num(d.free_gb, 0, 1e6) },
    hooks,
  };
}

/** Progress = step/phase/waiting/files/git changed. CPU churn alone is not progress. */
export function progressSig(t: Tick): string {
  return JSON.stringify([
    t.agent.run_id, t.agent.phase, t.agent.step, t.agent.waiting_on, t.agent.state,
    t.files.map((f) => f.path), t.git.head, t.git.dirty,
    Object.values(t.repos).map((r) => [r.head, r.dirty]),
  ]);
}

export const HEARTBEAT_S = 20;
export const STALE_S = 75;
export const ALARM_S = 150;
export const STALL_S = 300;
export const STATUS_FRESH_S = 300;

const DONE_STATES = new Set(["done", "completed", "complete", "finished", "success"]);
const ACTIVE_STATES = new Set(["running", "active", "working", "in_progress", "in-progress"]);

/**
 * State derivation. DONE always wins. ACTIVE requires positive evidence
 * (explicit running state, or a named phase/step with a fresh status file).
 * Missing agent data is NO_DATA; stale/unknown agent data is DEGRADED.
 * ACTIVE is never a default.
 */
export function deriveState(t: Tick, nowMs: number, lastProgressMs: number): FlightState {
  const a = t.agent;
  if (t.formatter === "failed") return "FORMATTER_FAILED";
  if (DONE_STATES.has(a.state)) return "DONE";
  if (a.waiting_on) return "WAITING";
  const hasAgent = Boolean(a.run_id || a.phase || a.step || a.state);
  if (!hasAgent) return "NO_DATA";
  if (a.state === "stall_suspected" || a.state === "stalled") return "STALL_SUSPECTED";
  if (lastProgressMs > 0 && nowMs - lastProgressMs >= STALL_S * 1000) return "STALL_SUSPECTED";
  const fresh = a.status_age_s === null || a.status_age_s <= STATUS_FRESH_S;
  if (ACTIVE_STATES.has(a.state) && fresh) return "ACTIVE";
  if ((a.phase || a.step) && fresh && (a.state === "" || ACTIVE_STATES.has(a.state))) return "ACTIVE";
  return "DEGRADED";
}
