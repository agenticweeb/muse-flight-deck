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

/** Kernel threads + one-shot shell tools flood the process panel and say
 *  nothing about the run. Filtered here (server) and in the formatter. */
const NOISE_COMM = /^\[?(kworker|migration|cpuhp|ksoftirqd|rcu_|irq\/|scsi_|kdevtmpfs|netns|khungtaskd|oom_reaper|writeback|kcompactd|ksmd|khugepaged|kintegrityd|kblockd|ata_sff|devfreq_wq|kstrp|kswapd|kthreadd|idle_inject|watchdog|ps|sleep|cat|head|tail|grep|sed|awk|tr|cut|date|stat|find|timeout|curl)\b/i;
export const isNoiseProcess = (comm: string): boolean => NOISE_COMM.test(comm || "");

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
      comm: str(q.comm, 40), script: str(q.script, 40) || str(q.comm, 40),
    };
  }).filter((p) => p.comm && !isNoiseProcess(p.comm));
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
  // A stale WAITING is not trustworthy: the status file stopped moving,
  // so nobody can tell whether the run still waits or died waiting.
  if (a.waiting_on && a.status_age_s !== null && a.status_age_s <= STATUS_FRESH_S) return "WAITING";
  if (a.waiting_on) return "DEGRADED"; // stale/unknown-age waiting, before stall logic
  const hasAgent = Boolean(a.run_id || a.phase || a.step || a.state);
  if (!hasAgent) return "NO_DATA";
  if (a.state === "stall_suspected" || a.state === "stalled") return "STALL_SUSPECTED";
  if (lastProgressMs > 0 && nowMs - lastProgressMs >= STALL_S * 1000) return "STALL_SUSPECTED";
  // Unknown status age is not freshness. Null age degrades, never activates.
  const fresh = a.status_age_s !== null && a.status_age_s <= STATUS_FRESH_S;
  if (ACTIVE_STATES.has(a.state) && fresh) return "ACTIVE";
  if ((a.phase || a.step) && fresh && (a.state === "" || ACTIVE_STATES.has(a.state))) return "ACTIVE";
  return "DEGRADED";
}

export interface StateReason { cause: string; threshold: string; action: string }

/** Plain cause/threshold/action for every non-ACTIVE state. The page renders
 *  this verbatim in the hero so DEGRADED never reads as a mystery. */
export function deriveReason(t: Tick, state: FlightState, nowMs: number, lastProgressMs: number): StateReason {
  const a = t.agent;
  const age = a.status_age_s;
  switch (state) {
    case "FORMATTER_FAILED":
      return { cause: "telemetry formatter crashed on the VM", threshold: "heartbeat ok, payload empty",
        action: "check ~/workspace/tools/telemetry_format.py on the VM" };
    case "NO_DATA":
      return { cause: "heartbeat alive, agent status file missing or empty", threshold: "no run_id/phase/step/state",
        action: "check ~/.muse_status.json writer" };
    case "WAITING":
      return { cause: `waiting on ${a.waiting_on || "something"}`, threshold: `status age ${age ?? "?"}s of ${STATUS_FRESH_S}s fresh limit`,
        action: "answer the waiting gate; stale waiting degrades after 300s" };
    case "STALL_SUSPECTED":
      return { cause: "no progress signal changed", threshold: `${STALL_S}s without step/file/git change`,
        action: "inspect the stuck step; nudge or restart the run" };
    case "VM_SILENT_OR_RECYCLED":
      return { cause: "no heartbeat reached the deck", threshold: `${ALARM_S}s silence alarm`,
        action: "check GitHub for last pushed work, then the VM" };
    case "DONE":
      return { cause: "agent marked the run done", threshold: "alarm cancelled, clock frozen",
        action: "none; pair a new run when ready" };
    case "DEGRADED": {
      if (a.waiting_on && (age === null || age > STATUS_FRESH_S)) {
        return { cause: `WAITING on ${a.waiting_on} but status is stale`,
          threshold: `status age ${age === null ? "unknown" : age + "s"} exceeds ${STATUS_FRESH_S}s fresh limit`,
          action: "confirm the run still waits; refresh the status file or answer the gate" };
      }
      if (age === null) {
        return { cause: "status file age unknown (null)", threshold: `fresh limit ${STATUS_FRESH_S}s cannot be proven`,
          action: "fix the formatter status_age_s field; unknown age never counts as active" };
      }
      if (age > STATUS_FRESH_S) {
        return { cause: "agent status file stopped moving", threshold: `status age ${age}s exceeds ${STATUS_FRESH_S}s fresh limit`,
          action: "check whether the run died or the status writer stalled" };
      }
      return { cause: `unknown agent state "${a.state || "(empty)"}"`, threshold: "ACTIVE needs running state or phase/step with fresh status",
        action: "fix the status writer state value" };
    }
    default:
      return { cause: "positive evidence of work", threshold: `status age ${age ?? "?"}s within ${STATUS_FRESH_S}s`,
        action: "none" };
  }
}

export interface AlarmDecision { action: "cancel" | "silence" | "wait" | "retry-outbox"; nextAt: number | null }
/** Pure alarm decision, unit-tested: DONE cancels silence, outbox retries
 *  keep their own schedule even after DONE. */
export function decideAlarm(opts: {
  state: string; lastTickMs: number; nowMs: number; alarmS?: number; outboxNextMs?: number | null;
}): AlarmDecision {
  const alarmMs = (opts.alarmS ?? ALARM_S) * 1000;
  const outbox = opts.outboxNextMs ?? null;
  if (opts.state === "DONE") {
    return outbox && outbox > opts.nowMs
      ? { action: "retry-outbox", nextAt: outbox }
      : outbox ? { action: "retry-outbox", nextAt: opts.nowMs }
      : { action: "cancel", nextAt: null };
  }
  const silenceAt = opts.lastTickMs + alarmMs;
  if (opts.nowMs >= silenceAt && opts.state !== "VM_SILENT_OR_RECYCLED") {
    return { action: "silence", nextAt: opts.nowMs + 600_000 };
  }
  const candidates = [opts.state === "VM_SILENT_OR_RECYCLED" ? opts.nowMs + 600_000 : silenceAt,
    ...(outbox ? [outbox] : [])];
  return { action: outbox && outbox <= opts.nowMs ? "retry-outbox" : "wait",
    nextAt: Math.min(...candidates) };
}
