// Alarm/outbox integration: separate Worker instance with ALARM_S_OVERRIDE=2
// so silence, DONE-cancel, outbox retry, and close codes run in seconds.
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import assert from "node:assert/strict";

const PORT = 8801;
const BASE = `http://127.0.0.1:${PORT}`;
const INGEST = "alarm-ingest", ADMIN = "alarm-admin";
let passed = 0;
const ok = (n) => { passed++; console.log(`ok ${passed} - ${n}`); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const alerts = [];
let stubMode = "ok"; // ok | fail400ra (400 + Retry-After: 2)
const stub = createServer((req, res) => {
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", () => {
    if (stubMode === "fail400ra") {
      res.writeHead(400, { "Retry-After": "2" }); res.end("{}");
    } else { alerts.push(body); res.writeHead(200); res.end("{}"); }
  });
});
await new Promise((r) => stub.listen(0, "127.0.0.1", r));
const stubUrl = `http://127.0.0.1:${stub.address().port}/notify`;

const wrangler = spawn("node_modules/.bin/wrangler",
  ["dev", "--local", "--ip", "127.0.0.1", "--port", String(PORT),
   "--persist-to", `/tmp/fd-alarm-test-${process.pid}`,
   "--var", `INGEST_SLUG:${INGEST}`, "--var", `ADMIN_SLUG:${ADMIN}`,
   "--var", "BUILD_VERSION:testsha", "--var", "ALARM_S_OVERRIDE:2",
   "--var", "OUTBOX_ATTEMPTS_OVERRIDE:2",
   "--var", `OPTIONAL_ALERT_URL:${stubUrl}`],
  { detached: true, cwd: new URL("..", import.meta.url).pathname,
    env: { ...process.env, CI: "true", WRANGLER_SEND_METRICS: "false" },
    stdio: ["ignore", "pipe", "pipe"] });
let log = "";
wrangler.stdout.on("data", (d) => (log += d));
wrangler.stderr.on("data", (d) => (log += d));

const post = async (path, body) => {
  const r = await fetch(BASE + path, { method: "POST",
    headers: { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: r.status, json: await r.json().catch(() => ({})) };
};
const tick = (agent) => post(`/ping/${INGEST}`, {
  ts: Math.floor(Date.now() / 1000), formatter: "ok", agent,
  processes: [], files: [], git: {}, repos: {}, disk: {}, hooks: {} });
const active = { run_id: "a1", phase: "b", step: "working", state: "running", status_age_s: 1 };
async function waitFor(fn, what, ms = 12000) {
  for (let t = 0; t < ms; t += 200) { if (fn()) return; await sleep(200); }
  assert.fail(`timeout waiting: ${what}; alerts=${alerts.join(" | ")}`);
}
async function wsCloseCode(send) {
  const ws = new WebSocket(`ws://127.0.0.1:${PORT}/ws`);
  const code = new Promise((res) => ws.addEventListener("close", (e) => res(e.code)));
  await new Promise((res) => { ws.addEventListener("open", res); ws.addEventListener("error", res); });
  send(ws);
  return Promise.race([code, sleep(4000).then(() => null)]);
}

try {
  for (let i = 0; i < 60; i++) {
    try { if ((await fetch(BASE + "/healthz")).ok) break; } catch { /* booting */ }
    await sleep(500);
  }
  // Silence: ACTIVE tick, then nothing. Alarm (2s) fires silence alert.
  await tick(active);
  await waitFor(() => alerts.some((a) => /silent/i.test(a)), "silence alert");
  ok("alarm fires silence alert after heartbeat stops");

  // DONE cancels: no second silence alert after DONE.
  const n1 = alerts.filter((a) => /silent/i.test(a)).length;
  const done = await tick({ ...active, state: "done", step: "finished" });
  assert.equal(done.json.state, "DONE");
  await sleep(5000);
  assert.equal(alerts.filter((a) => /silent/i.test(a)).length, n1,
    "DONE cancels silence alarm");
  ok("DONE cancels alarm, no repeat silence alert");

  // Dedupe only on success + outbox + Retry-After: NO_DATA alert fails
  // (400, Retry-After 2), lands in outbox, retries and delivers.
  stubMode = "fail400ra";
  await tick({});
  await sleep(800);
  assert.ok(!alerts.some((a) => /NO_DATA/.test(a)), "failed alert not delivered");
  stubMode = "ok";
  const heartbeat = setInterval(() => tick({}), 900);
  try {
    await waitFor(() => alerts.some((a) => /NO_DATA/.test(a)), "outbox retry delivery");
  } finally { clearInterval(heartbeat); }
  ok("failed alert queued in outbox, Retry-After retry delivers (no dedupe swallow)");

  // Dead-letter: formatter alert fails twice (override max 2), then stops
  // retrying even after the channel recovers; meta carries the evidence.
  stubMode = "fail400ra";
  await post(`/ping/${INGEST}`, { formatter: "failed", ts: Math.floor(Date.now() / 1000) });
  const hb2 = setInterval(() =>
    post(`/ping/${INGEST}`, { formatter: "failed", ts: Math.floor(Date.now() / 1000) }), 900);
  await sleep(6000); // attempt 1 + outbox retry (Retry-After 2) = dead
  stubMode = "ok";
  await sleep(4000);
  clearInterval(hb2);
  assert.ok(!alerts.some((a) => /formatter/i.test(a)),
    "dead-lettered alert does not retry after channel recovers");
  ok("outbox dead-letter after max attempts, no infinite retry");

  // Close codes distinguish: bad auth 4001, frame cap 4009, revoke-all 4003.
  assert.equal(await wsCloseCode((ws) =>
    ws.send(JSON.stringify({ type: "auth", token: "old-viewer-token" }))), 4001,
    "retired viewer/bad token -> 4001");
  assert.equal(await wsCloseCode((ws) => ws.send("x".repeat(5000))), 4009,
    "oversized frame -> 4009");
  const mint = await post(`/pair/${ADMIN}`);
  const ex = await post("/pair-exchange", { code: mint.json.code });
  assert.equal(ex.status, 200);
  const ws = new WebSocket(`ws://127.0.0.1:${PORT}/ws`);
  const closed = new Promise((res) => ws.addEventListener("close", (e) => res(e.code)));
  await new Promise((res) => ws.addEventListener("open", res));
  ws.send(JSON.stringify({ type: "auth", token: ex.json.token }));
  await sleep(600);
  await post(`/revoke-all/${ADMIN}`);
  assert.equal(await Promise.race([closed, sleep(4000).then(() => null)]), 4003,
    "revoke-all -> 4003");
  ok("close codes: 4001 bad auth / 4009 frame cap / 4003 revoked");

  console.log(`\nAlarm integration: ${passed} checks PASS`);
} catch (e) {
  console.error("Alarm integration FAIL:", e.message);
  console.error(log.slice(-3000));
  process.exitCode = 1;
} finally {
  try { process.kill(-wrangler.pid, "SIGTERM"); } catch { /* gone */ }
  stub.close();
}
