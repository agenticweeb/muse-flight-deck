import { test } from "node:test";
import assert from "node:assert/strict";
import { sanitizeTick, deriveState, progressSig, HEARTBEAT_S, STALE_S, ALARM_S } from "../src/schema.ts";

const NOW = 1_800_000_000_000;
const base = (agent) => sanitizeTick({ ts: 1, agent, processes: [], files: [] });

test("timing constants: heartbeat 20, stale 75, alarm 150", () => {
  assert.equal(HEARTBEAT_S, 20); assert.equal(STALE_S, 75); assert.equal(ALARM_S, 150);
});

test("allowlist drops unknown + secret-bearing fields", () => {
  const t = sanitizeTick({
    ts: 1, evil: "x", agent: { run_id: "r1", phase: "build", step: "ok", state: "running", status_age_s: 5, api_key: "nope" },
    processes: [{ pid: 1, pcpu: 1, pmem: 1, etime: "00:01", state: "S", comm: "python3", script: "x.py", cmdline: "--token abc" }],
    files: [{ path: "a/b.ts", age_s: 1, bytes: 2 }, { path: ".env", age_s: 1, bytes: 2 },
            { path: "../etc/passwd", age_s: 1, bytes: 2 }, { path: "/abs/path", age_s: 1, bytes: 2 },
            { path: "keys/id_rsa", age_s: 1, bytes: 2 }],
  });
  const s = JSON.stringify(t);
  assert.ok(!s.includes("nope") && !s.includes("cmdline") && !s.includes(".env") && !s.includes("id_rsa"));
  assert.deepEqual(t.files.map((f) => f.path), ["a/b.ts"]);
  assert.equal(t.agent.run_id, "r1");
});

test("DONE wins over waiting, stall, stale status", () => {
  const t = base({ run_id: "r", state: "done", waiting_on: "x", status_age_s: 99999, step: "s" });
  assert.equal(deriveState(t, NOW, NOW - 10_000_000), "DONE");
});

test("no agent data is NO_DATA, never ACTIVE", () => {
  assert.equal(deriveState(base({}), NOW, NOW), "NO_DATA");
  assert.equal(deriveState(sanitizeTick(null), NOW, NOW), "NO_DATA");
  assert.equal(deriveState(sanitizeTick("junk"), NOW, NOW), "NO_DATA");
});

test("unknown/stale agent state is DEGRADED, never ACTIVE", () => {
  assert.equal(deriveState(base({ run_id: "r", state: "???", status_age_s: 10 }), NOW, NOW), "DEGRADED");
  assert.equal(deriveState(base({ run_id: "r", state: "running", status_age_s: 3600, step: "s" }), NOW, NOW), "DEGRADED");
});

test("ACTIVE needs evidence: running+fresh, or phase/step+fresh", () => {
  assert.equal(deriveState(base({ run_id: "r", state: "running", status_age_s: 10, step: "s" }), NOW, NOW), "ACTIVE");
  assert.equal(deriveState(base({ run_id: "r", phase: "build", status_age_s: 10 }), NOW, NOW), "ACTIVE");
});

test("WAITING distinct; stall at 5min no progress", () => {
  assert.equal(deriveState(base({ run_id: "r", state: "running", waiting_on: "critic", status_age_s: 1 }), NOW, NOW - 999_000), "WAITING");
  const t = base({ run_id: "r", state: "running", step: "s", status_age_s: 1 });
  assert.equal(deriveState(t, NOW, NOW - 299_000), "ACTIVE");
  assert.equal(deriveState(t, NOW, NOW - 300_000), "STALL_SUSPECTED");
});

test("progressSig ignores cpu churn, catches step change", () => {
  const a = sanitizeTick({ agent: { run_id: "r", step: "a", state: "running" }, processes: [{ pid: 1, pcpu: 1, comm: "x" }] });
  const b = sanitizeTick({ agent: { run_id: "r", step: "a", state: "running" }, processes: [{ pid: 2, pcpu: 99, comm: "y" }] });
  const c = sanitizeTick({ agent: { run_id: "r", step: "b", state: "running" }, processes: [] });
  assert.equal(progressSig(a), progressSig(b));
  assert.notEqual(progressSig(a), progressSig(c));
});

test("formatter failure is its own state, distinct from NO_DATA", () => {
  const t = sanitizeTick({ ts: 1, formatter: "failed" });
  assert.equal(t.formatter, "failed");
  assert.equal(deriveState(t, NOW, NOW), "FORMATTER_FAILED");
  assert.equal(sanitizeTick({ formatter: "junk" }).formatter, "");
  assert.equal(deriveState(base({}), NOW, NOW), "NO_DATA");
});

import { deriveReason, decideAlarm } from "../src/schema.ts";
test("null status age degrades, never activates", () => {
  assert.equal(deriveState(base({ run_id: "r", state: "running", step: "s" }), NOW, NOW), "DEGRADED");
  const r = deriveReason(base({ run_id: "r", state: "running" }), "DEGRADED", NOW, NOW);
  assert.match(r.cause, /unknown/); assert.match(r.threshold, /300s/); assert.ok(r.action);
});
test("stale WAITING degrades with cause/threshold/action", () => {
  const t = base({ run_id: "r", state: "running", waiting_on: "critic", status_age_s: 9999 });
  assert.equal(deriveState(t, NOW, NOW), "DEGRADED");
  const r = deriveReason(t, "DEGRADED", NOW, NOW);
  assert.match(r.cause, /WAITING on critic/); assert.match(r.threshold, /9999s exceeds 300s/);
  assert.equal(deriveState(base({ run_id: "r", waiting_on: "x", status_age_s: 5 }), NOW, NOW), "WAITING");
});
test("decideAlarm: DONE cancels, outbox survives DONE, silence fires", () => {
  assert.deepEqual(decideAlarm({ state: "DONE", lastTickMs: 0, nowMs: 999_000 }),
    { action: "cancel", nextAt: null });
  assert.equal(decideAlarm({ state: "DONE", lastTickMs: 0, nowMs: 1000, outboxNextMs: 5000 }).action,
    "retry-outbox");
  assert.equal(decideAlarm({ state: "ACTIVE", lastTickMs: 0, nowMs: 151_000 }).action, "silence");
  assert.equal(decideAlarm({ state: "ACTIVE", lastTickMs: 0, nowMs: 1000 }).nextAt, 150_000);
});

test("noise processes filtered server-side", () => {
  const t = sanitizeTick({ agent: { run_id: "r", state: "running", status_age_s: 1 },
    processes: [
      { pid: 1, pcpu: 5, comm: "python3", script: "x.py" },
      { pid: 2, pcpu: 1, comm: "kworker/0:1H" },
      { pid: 3, pcpu: 1, comm: "migration/2" },
      { pid: 4, pcpu: 1, comm: "ps" },
      { pid: 5, pcpu: 1, comm: "curl" },
    ] });
  assert.deepEqual(t.processes.map((p) => p.comm), ["python3"]);
});
