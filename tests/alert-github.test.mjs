import { test } from "node:test";
import assert from "node:assert/strict";
import { sendAlert, isNtfy, parseRetryAfter, sendEmailAlert } from "../src/alert.ts";
import { parseRepos, shapeRepo, fetchGithub } from "../src/github.ts";

const noSleep = async () => {};
const jsonRes = (data, etag) => ({
  ok: true, status: 200,
  headers: { get: (h) => (h.toLowerCase() === "etag" ? etag ?? null : null) },
  json: async () => data,
});

test("alert retries 5xx then succeeds; timeout counts as failure", async () => {
  let n = 0;
  const flaky = async () => ({ ok: ++n >= 3, status: n >= 3 ? 200 : 503 });
  const r1 = await sendAlert("https://example.invalid/hook", undefined, "hi", flaky, noSleep);
  assert.equal(r1.ok, true); assert.equal(r1.attempts, 3); assert.equal(r1.status, 200);
  const dead = async () => { throw new Error("timeout"); };
  const rd = await sendAlert("https://example.invalid/hook", "Bearer x", "hi", dead, noSleep);
  assert.equal(rd.ok, false); assert.equal(rd.attempts, 3); assert.equal(rd.status, null);
});

test("relay alert: Mozilla UA + auth + JSON body", async () => {
  let seen;
  const cap = async (url, init) => { seen = init; return { ok: true, status: 200 }; };
  assert.equal((await sendAlert("https://example.invalid/notify", "Bearer x", "hi", cap, noSleep)).ok, true);
  assert.match(seen.headers["User-Agent"], /^Mozilla\/5\.0/);
  assert.equal(seen.headers.Authorization, "Bearer x");
  assert.deepEqual(JSON.parse(seen.body), { text: "hi" });
});

test("ntfy alert: plain text + title, never relay auth or raw JSON", async () => {
  let seen;
  const cap = async (url, init) => { seen = init; return { ok: true, status: 200 }; };
  assert.equal(isNtfy("https://ntfy.sh/topic"), true);
  assert.equal(isNtfy("https://relay.example/notify"), false);
  assert.equal((await sendAlert("https://ntfy.sh/topic", "Bearer relay-secret", "VM silent", cap, noSleep)).ok, true);
  assert.equal(seen.body, "VM silent");
  assert.equal(seen.headers.Authorization, undefined);
  assert.match(seen.headers.Title, /Flight Deck/);
  // ntfy access token is sent (lifts anonymous IP rate limit)
  await sendAlert("https://ntfy.sh/topic", "Bearer tk_example", "hi", cap, noSleep);
  assert.equal(seen.headers.Authorization, "Bearer tk_example");
});

test("alert does not retry 4xx", async () => {
  let n = 0;
  const bad = async () => { n++; return { ok: false, status: 404 }; };
  const r = await sendAlert("https://example.invalid/hook", undefined, "hi", bad, noSleep);
  assert.equal(n, 1); assert.equal(r.ok, false);
});

test("github repo parsing rejects junk", () => {
  assert.deepEqual(parseRepos("a/b, junk, c/d_e.f, ../x"), ["a/b", "c/d_e.f"]);
  assert.ok(parseRepos(undefined).length >= 1);
});

test("github shaping; failure with no history shows unreachable", async () => {
  const shaped = shapeRepo("a/b",
    [{ sha: "abcdef1234", html_url: "https://github.com/a/b/commit/abcdef1234",
       commit: { message: "msg\nbody", committer: { date: "2026-12-30T00:00:00Z" } } }],
    { workflow_runs: [{ name: "ci", status: "completed", conclusion: "success",
                        html_url: "https://github.com/a/b/actions/runs/1" }] });
  assert.equal(shaped.sha, "abcdef1"); assert.equal(shaped.msg, "msg");
  assert.equal(shaped.actions, "ci completed/success"); assert.equal(shaped.ok, true);
  assert.ok(shaped.fetched_at > 0); assert.equal(shaped.commit_at, Date.parse("2026-12-30T00:00:00Z"));
  assert.match(shaped.commit_url, /commit/); assert.match(shaped.actions_url, /runs/);
  assert.equal(shaped.repo_url, "https://github.com/a/b");
  const res = await fetchGithub(["a/b"], { fetchFn: async () => { throw new Error("down"); } });
  assert.equal(res.rows[0].ok, false);
  assert.equal(res.rows[0].actions, "unreachable");
  assert.equal(res.reached, false);
  const priv = await fetchGithub(["a/secret"], { fetchFn: async () => ({ ok: false, status: 404, text: async () => "Not Found" }) });
  assert.equal(priv.rows[0].actions, "private — no public CI");
  assert.match(priv.rows[0].reason, /private or missing/);
  assert.match(priv.rows[0].action, /make it public or remove/);
});

test("github keep-last-good: failed refresh keeps row, marks stale", async () => {
  const prev = [{ repo: "a/b", sha: "abc1234", msg: "last good", actions: "ci completed/success", ok: true }];
  const res = await fetchGithub(["a/b"], { prev, fetchFn: async () => { throw new Error("down"); } });
  assert.equal(res.rows[0].sha, "abc1234");
  assert.equal(res.rows[0].stale, true);
  assert.match(res.rows[0].reason, /refresh failed/);
  assert.equal(res.reached, false);
});

test("github ETag: If-None-Match sent, 304 keeps row, counts reached", async () => {
  const prev = [{ repo: "a/b", sha: "abc1234", msg: "m", actions: "ci completed/success", ok: true }];
  const seen = [];
  const fetchFn = async (url, init) => {
    seen.push(init.headers["If-None-Match"]);
    return { ok: false, status: 304, headers: { get: () => null }, json: async () => null };
  };
  const etags = {
    "https://api.github.com/repos/a/b/commits?per_page=1": '"c1"',
    "https://api.github.com/repos/a/b/actions/runs?per_page=1": '"r1"',
  };
  const res = await fetchGithub(["a/b"], { prev, etags, fetchFn });
  assert.deepEqual(seen.sort(), ['"c1"', '"r1"']);
  assert.equal(res.rows[0].sha, "abc1234");
  assert.equal(res.rows[0].stale, false);
  assert.equal(res.reached, true);
  assert.deepEqual(res.etags, etags);
});

test("github ETag captured from 200 responses", async () => {
  const fetchFn = async (url) => url.includes("/commits")
    ? jsonRes([{ sha: "1234567890", commit: { message: "new" } }], '"c2"')
    : jsonRes({ workflow_runs: [{ name: "ci", status: "completed", conclusion: "success" }] }, '"r2"');
  const res = await fetchGithub(["a/b"], { fetchFn });
  assert.equal(res.rows[0].sha, "1234567");
  assert.equal(Object.values(res.etags).sort().join(","), '"c2","r2"');
  assert.equal(res.reached, true);
});

test("Retry-After parsed and honored as sleep", async () => {
  assert.equal(parseRetryAfter("7"), 7000);
  assert.equal(parseRetryAfter("99999"), 900_000);
  assert.equal(parseRetryAfter(null), null);
  const sleeps = [];
  let n = 0;
  const limited = async () => (++n < 2
    ? { ok: false, status: 429, headers: { get: () => "3" } }
    : { ok: true, status: 200, headers: { get: () => null } });
  const r = await sendAlert("https://ntfy.sh/t", undefined, "hi", limited,
    async (ms) => sleeps.push(ms));
  assert.equal(r.ok, true); assert.deepEqual(sleeps, [3000]);
});
test("email channel posts MailChannels shape, 401 is failure not crash", async () => {
  let seen;
  const cap = async (url, init) => { seen = { url, init };
    return { ok: false, status: 401, headers: { get: () => null } }; };
  const r = await sendEmailAlert("to@example.com", "from@example.com", "alert text", cap);
  assert.equal(r.ok, false); assert.equal(r.status, 401); assert.equal(r.channel, "email");
  assert.match(seen.url, /mailchannels/);
  assert.equal(JSON.parse(seen.init.body).personalizations[0].to[0].email, "to@example.com");
});

import { isGotify, sendBindingEmail, isDeadLetter, outboxBackoffMs,
  RETRY_SLEEP_CAP_MS } from "../src/alert.ts";
import { safeGithubHref } from "../src/github.ts";

test("Retry-After sleep caps at 5s, full value returns for outbox", async () => {
  const sleeps = [];
  const limited = async () => ({ ok: false, status: 429,
    headers: { get: () => "900" } });
  const r = await sendAlert("https://ntfy.sh/t", undefined, "hi", limited,
    async (ms) => sleeps.push(ms));
  assert.equal(r.ok, false);
  assert.deepEqual(sleeps, [RETRY_SLEEP_CAP_MS, RETRY_SLEEP_CAP_MS]);
  assert.equal(r.retryAfterMs, 900_000);
});

test("gotify channel: /message shape + X-Gotify-Key, self-host ntfy", async () => {
  let seen;
  const cap = async (url, init) => { seen = init; return { ok: true, status: 200 }; };
  assert.equal(isGotify("https://gotify.example/message"), true);
  assert.equal(isNtfy("https://ntfy.example.com/topic"), true);
  await sendAlert("https://gotify.example/message", "app-token", "VM silent", cap, noSleep);
  assert.equal(seen.headers["X-Gotify-Key"], "app-token");
  assert.equal(JSON.parse(seen.body).message, "VM silent");
  await sendAlert("https://ntfy.example.com/topic", undefined, "hi", cap, noSleep);
  assert.equal(seen.body, "hi");
});

test("send_email binding: resolve is ok, throw is recorded failure", async () => {
  let msg;
  const okBinding = { send: async (m) => { msg = m; } };
  const r1 = await sendBindingEmail(okBinding, "to@example.com", "from@example.com", "alert");
  assert.equal(r1.ok, true); assert.equal(r1.status, 200); assert.equal(msg.to, "to@example.com");
  const badBinding = { send: async () => { throw new Error("destination not verified"); } };
  const r2 = await sendBindingEmail(badBinding, "to@example.com", "from@example.com", "alert");
  assert.equal(r2.ok, false); assert.match(r2.error, /not verified/);
});

test("outbox dead-letter + backoff floor/cap", () => {
  assert.equal(isDeadLetter(12, Date.now(), Date.now()), true);
  assert.equal(isDeadLetter(3, Date.now() - 25 * 3600_000, Date.now()), true);
  assert.equal(isDeadLetter(3, Date.now(), Date.now()), false);
  assert.equal(outboxBackoffMs(1, 0), 2000);
  assert.equal(outboxBackoffMs(1, 900_000), 900_000);
  assert.equal(outboxBackoffMs(20, null), 900_000);
});

test("github href allowlist kills javascript:/lookalike, keeps github.com", () => {
  assert.equal(safeGithubHref("javascript:alert(1)", "https://github.com/a/b"),
    "https://github.com/a/b");
  assert.equal(safeGithubHref("https://github.com.evil.example/x", "fb"), "fb");
  assert.equal(safeGithubHref("https://github.com/a/b/commit/abc", "fb"),
    "https://github.com/a/b/commit/abc");
  const shaped = shapeRepo("a/b",
    [{ sha: "abcdef1234", html_url: "javascript:alert(1)",
       commit: { message: "m" } }],
    { workflow_runs: [{ name: "ci", status: "completed", conclusion: "failure",
                        html_url: "data:text/html,x" }] });
  assert.match(shaped.commit_url, /^https:\/\/github\.com\//);
  assert.match(shaped.actions_url, /^https:\/\/github\.com\//);
  assert.match(shaped.reason, /cause: latest Actions run failure/);
  assert.match(shaped.action, /action: open the Actions run/);
});
