// DO integration test: boots the real Worker + Durable Object under
// wrangler dev (miniflare/workerd) and drives HTTP + WebSocket end to end.
// Run: npm run test:do   (also in CI)
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import assert from "node:assert/strict";

const PORT = 8799;
const BASE = `http://127.0.0.1:${PORT}`;
const INGEST = "test-ingest-slug";
const ADMIN = "test-admin-slug";
let passed = 0;
const ok = (name) => { passed++; console.log(`ok ${passed} - ${name}`); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Alert stub: records every webhook the DO fires.
const alerts = [];
const stub = createServer((req, res) => {
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", () => { alerts.push(body); res.writeHead(200); res.end("{}"); });
});
await new Promise((r) => stub.listen(0, "127.0.0.1", r));
const stubUrl = `http://127.0.0.1:${stub.address().port}/notify`;

const wrangler = spawn(
  "node_modules/.bin/wrangler",
  ["dev", "--local", "--ip", "127.0.0.1", "--port", String(PORT),
   "--persist-to", `/tmp/fd-do-test-${process.pid}`,
   "--var", `INGEST_SLUG:${INGEST}`, "--var", `ADMIN_SLUG:${ADMIN}`,
   "--var", "VIEWER_TOKEN:test-viewer", "--var", "BUILD_VERSION:testsha",
   "--var", `OPTIONAL_ALERT_URL:${stubUrl}`],
  { detached: true, env: { ...process.env, CI: "true", WRANGLER_SEND_METRICS: "false" },
    stdio: ["ignore", "pipe", "pipe"] },
);
let log = "";
wrangler.stdout.on("data", (d) => (log += d));
wrangler.stderr.on("data", (d) => (log += d));

const post = async (path, body) => {
  const r = await fetch(BASE + path, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: r.status, headers: r.headers, json: await r.json().catch(() => ({})) };
};
const tick = (agent, extra = {}) => post(`/ping/${INGEST}`, {
  ts: Math.floor(Date.now() / 1000), formatter: "ok", agent,
  processes: [{ pid: 1, pcpu: 5, pmem: 1, etime: "00:01:00", state: "R", comm: "python3", script: "x.py" }],
  files: [{ path: "src/index.ts", age_s: 5, bytes: 2048 }],
  git: { head: "abc1234", dirty: 1 }, repos: {}, disk: { used_pct: 42, free_gb: 10 }, hooks: {},
  ...extra,
});
async function waitAlerts(n, what) {
  for (let i = 0; i < 50 && alerts.length < n; i++) await sleep(100);
  assert.ok(alerts.length >= n, `expected ${n} alerts (${what}), got ${alerts.length}: ${alerts.join(" | ")}`);
}

try {
  for (let i = 0; i < 60; i++) {
    try { if ((await fetch(BASE + "/healthz")).ok) break; } catch { /* booting */ }
    await sleep(500);
  }
  const health = await (await fetch(BASE + "/healthz")).json();
  assert.equal(health.version, "testsha");
  assert.ok(Math.abs(health.server_ts - Date.now()) < 10000);
  ok("healthz version + server_ts");

  const fav = await fetch(BASE + "/favicon.ico");
  assert.equal(fav.status, 200);
  assert.match(fav.headers.get("content-type"), /svg/);
  assert.equal((await fetch(BASE + "/definitely-not-a-page")).status, 404);
  ok("favicon serves svg, unknown path 404s");

  const page = await fetch(BASE + "/");
  const html = await page.text();
  const csp = page.headers.get("content-security-policy");
  assert.match(csp, /connect-src 'self'/);
  assert.doesNotMatch(csp, /ws:/);
  assert.match(html, /id="code"/);            // manual pair-code entry
  assert.match(html, /DISCONNECTED/);          // disconnect demotion
  assert.match(html, /id="trust"/);            // alert/build/session strip
  assert.match(html, /id="diag"/);             // copy diagnostics
  assert.match(html, /id="reconnect"/);        // manual reconnect
  assert.match(html, /id="histbtn"/);          // expand history
  assert.match(html, /<h2 /);                  // h2 a11y, no h3 skip
  assert.doesNotMatch(html, /Viewer token/);   // viewer token retired
  assert.match(page.headers.get("strict-transport-security") || "", /max-age=/);
  assert.match(html, /has\("pair"\)/);         // ?pair= rejected
  assert.match(html, /Africa\/Nairobi/);        // EAT absolute times
  assert.match(html, /Confirm lock/);           // lock confirm step
  assert.match(html, /next retry/);             // outbox next-retry banner
  assert.match(html, /NOT proven/);             // channel proof states
  assert.match(html, /aria-expanded/);          // keyboard expand
  assert.match(html, /renderRows/);             // in-place panels
  assert.doesNotMatch(html, /get\("pair"\)\s*\|\|/);
  ok("CSP connect-src self; page has code entry, demotion, trust strip");

  assert.equal((await post("/ping/wrong-slug", {})).status, 404);
  assert.equal((await post(`/pair/${INGEST}`)).status, 404, "ingest slug must not mint pairs");
  assert.equal((await post(`/alert-test/${INGEST}`)).status, 404);
  assert.equal((await tick({})).status, 200);
  assert.equal((await post(`/ping/${ADMIN}`, {})).status, 404, "admin slug must not ingest");
  ok("split slugs: ingest cannot admin, admin cannot ingest");

  // First tick above was NO_DATA (empty agent) -> alert. Then ACTIVE, then
  // NO_DATA again: dedupe must swallow the second NO_DATA alert.
  await waitAlerts(1, "NO_DATA");
  assert.match(alerts[0], /NO_DATA/);
  let r = await tick({ run_id: "r1", phase: "build", step: "working", state: "running", status_age_s: 1, started_at: Math.floor(Date.now() / 1000) - 60 });
  assert.equal(r.json.state, "ACTIVE");
  r = await tick({});
  assert.equal(r.json.state, "NO_DATA");
  await sleep(700);
  assert.equal(alerts.filter((a) => a.includes("NO_DATA")).length, 1, "dedupe: one NO_DATA alert per window");
  ok("NO_DATA alert fires once, deduped on repeat transition");

  r = await post(`/ping/${INGEST}`, { formatter: "failed", ts: Math.floor(Date.now() / 1000) });
  assert.equal(r.json.state, "FORMATTER_FAILED");
  await waitAlerts(2, "formatter");
  assert.match(alerts[1], /formatter/i);
  ok("formatter failure distinct state + alert");

  r = await tick({ run_id: "r1", phase: "build", step: "awaiting critic", state: "running", waiting_on: "critic", status_age_s: 1 });
  assert.equal(r.json.state, "WAITING");
  await waitAlerts(3, "waiting");
  assert.match(alerts[2], /WAITING on critic/);
  ok("WAITING alert on transition");

  // Pairing: minting a second code invalidates the first.
  const mint1 = await post(`/pair/${ADMIN}`);
  const mint2 = await post(`/pair/${ADMIN}`);
  assert.equal(mint1.status, 200); assert.equal(mint2.status, 200);
  assert.equal((await post("/pair-exchange", { code: mint1.json.code })).status, 401);
  // Atomic consume: two concurrent exchanges of one code, exactly one wins.
  const race = await Promise.all([
    post("/pair-exchange", { code: mint2.json.code.toLowerCase() }),
    post("/pair-exchange", { code: mint2.json.code }),
  ]);
  assert.deepEqual(race.map((r) => r.status).sort(), [200, 401],
    "single-use code consumed atomically");
  const ex = race.find((r) => r.status === 200);
  assert.ok(ex.json.token && ex.json.expires_at > Date.now());
  ok("pair mint invalidates prior code; exchange mints session");

  // Owner bypass: admin-authenticated mint never rate-limits the owner.
  for (let i = 0; i < 7; i++) assert.equal((await post(`/pair/${ADMIN}`)).status, 200);
  ok("pair mint owner bypass (7 mints, no 429)");
  // Invalid exchanges rate-limit with Retry-After.
  let last;
  for (let i = 0; i < 35; i++) last = await post("/pair-exchange", { code: "BOGUSXXXXXXX" });
  assert.equal(last.status, 429);
  assert.ok(Number(last.headers.get("retry-after")) > 0, "Retry-After header");
  ok("exchange 429 carries Retry-After");

  // WebSocket: auth, replay + meta, live tick broadcast, revoke closes socket.
  const ws = new WebSocket(`ws://127.0.0.1:${PORT}/ws`);
  const msgs = [];
  let closeCode = null;
  ws.addEventListener("message", (e) => msgs.push(JSON.parse(e.data)));
  ws.addEventListener("close", (e) => { closeCode = e.code; });
  await new Promise((res, rej) => { ws.addEventListener("open", res); ws.addEventListener("error", rej); });
  ws.send(JSON.stringify({ type: "auth", token: ex.json.token }));
  for (let i = 0; i < 50 && !msgs.some((m) => m.type === "auth_ok"); i++) await sleep(100);
  const authOk = msgs.find((m) => m.type === "auth_ok");
  assert.ok(authOk, "auth_ok received");
  assert.ok(authOk.ticks.length >= 3, "replay ticks present");
  assert.equal(authOk.meta.alert.armed, true);
  assert.equal(authOk.meta.alert.configured, true);
  assert.equal(authOk.meta.alert.channels.webhook.proven, true,
    "webhook armed only after successful delivery");
  assert.equal(authOk.meta.alert.channels.email.configured, false);
  assert.equal(authOk.meta.alert.channels.email.proven, false);
  assert.ok(authOk.meta.alert.last, "last alert visible in meta");
  assert.equal(authOk.meta.version, "testsha");
  assert.ok(authOk.session.expires_at > Date.now());
  assert.ok(Math.abs(authOk.meta.server_ts - Date.now()) < 10000);
  ok("ws auth_ok: replay, alert armed/last, build, session expiry, server_ts");

  await tick({ run_id: "r1", phase: "build", step: "broadcast check", state: "running", status_age_s: 1 });
  for (let i = 0; i < 50 && !msgs.some((m) => m.type === "tick" && m.tick?.agent?.step === "broadcast check"); i++) await sleep(100);
  assert.ok(msgs.some((m) => m.type === "tick"), "live tick broadcast");
  ok("live tick broadcast to authed socket");

  await post("/revoke", { token: ex.json.token });
  for (let i = 0; i < 50 && closeCode === null; i++) await sleep(100);
  assert.equal(closeCode, 4003, "revoke closes live socket with distinct 4003");
  ok("revoke closes live WebSocket");

  // Unauth socket cap: 8 held open, the 9th is refused.
  const held = [];
  for (let i = 0; i < 8; i++) {
    const s = new WebSocket(`ws://127.0.0.1:${PORT}/ws`);
    await new Promise((res) => { s.addEventListener("open", res); s.addEventListener("error", res); });
    held.push(s);
  }
  const ninth = new WebSocket(`ws://127.0.0.1:${PORT}/ws`);
  const ninthResult = await new Promise((res) => {
    ninth.addEventListener("open", () => res("open"));
    ninth.addEventListener("error", () => res("error"));
    setTimeout(() => res("timeout"), 3000);
  });
  assert.equal(ninthResult, "error", "9th unauth socket refused");
  held.forEach((s) => { try { s.close(); } catch { /* noop */ } });
  ok("unauthenticated WebSocket cap enforced");

  // Multi-run isolation: interleaved runs keep own state/progress.
  const w0 = alerts.filter((a) => a.includes("WAITING")).length;
  let mr = await tick({ run_id: "isoA", phase: "b", step: "s", state: "running", waiting_on: "gateA", status_age_s: 1 });
  assert.equal(mr.json.state, "WAITING");
  mr = await tick({ run_id: "isoB", phase: "b", step: "s", state: "running", status_age_s: 1 });
  assert.equal(mr.json.state, "ACTIVE");
  mr = await tick({ run_id: "isoA", phase: "b", step: "s", state: "running", waiting_on: "gateA", status_age_s: 1 });
  assert.equal(mr.json.state, "WAITING");
  await sleep(700);
  assert.equal(alerts.filter((a) => a.includes("WAITING")).length, w0 + 1,
    "isoA repeat WAITING after isoB tick must not re-alert");
  mr = await tick({ run_id: "isoB", phase: "b", step: "s", state: "running", waiting_on: "gateB", status_age_s: 1 });
  assert.equal(mr.json.state, "WAITING");
  await sleep(700);
  assert.equal(alerts.filter((a) => a.includes("WAITING")).length, w0 + 2,
    "isoB own WAITING transition alerts independently");
  ok("multi-run isolation: per-run state, no cross-run transition swallow/replay");

  // Hourly cap: distinct WAITING kinds deliver until 6 successes/hour,
  // then queue in outbox instead of delivering or vanishing.
  const beforeCap = alerts.length;
  for (let i = 0; i < 10 && alerts.length < 6; i++) {
    await tick({ run_id: "cap" + i, phase: "b", step: "s", state: "running", status_age_s: 1 });
    await tick({ run_id: "cap" + i, phase: "b", step: "s", state: "running", waiting_on: "gate" + i, status_age_s: 1 });
    await sleep(350);
  }
  assert.equal(alerts.length, 6, `cap holds at 6/hour (before ${beforeCap})`);
  await tick({ run_id: "capX", phase: "b", step: "s", state: "running", status_age_s: 1 });
  await tick({ run_id: "capX", phase: "b", step: "s", state: "running", waiting_on: "gateX", status_age_s: 1 });
  await sleep(600);
  assert.equal(alerts.length, 6, "7th alert capped, queued not delivered");
  ok("alert hourly cap 6, excess queued");

  // Stream body cap: oversized bodies 413 without buffering whole.
  const big = await fetch(`${BASE}/ping/${INGEST}`, { method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ pad: "x".repeat(70000) }) });
  assert.equal(big.status, 413);
  const bigPair = await fetch(`${BASE}/pair-exchange`, { method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ code: "x".repeat(5000) }) });
  assert.equal(bigPair.status, 413);
  ok("stream-capped bodies 413 (ingest + pair-exchange)");

  const at = await post(`/alert-test/${ADMIN}`);
  assert.equal(at.json.channels.webhook.ok, true);
  assert.equal(at.json.channels.email, null);
  assert.equal(at.status, 200);
  assert.equal(at.json.ok, true);
  assert.equal(at.json.status, 200);
  ok("alert-test proves webhook end to end");

  console.log(`\nDO integration: ${passed} checks PASS`);
} catch (e) {
  console.error("DO integration FAIL:", e.message);
  console.error(log.slice(-3000));
  process.exitCode = 1;
} finally {
  try { process.kill(-wrangler.pid, "SIGTERM"); } catch { /* gone */ }
  stub.close();
}
