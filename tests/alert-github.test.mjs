import { test } from "node:test";
import assert from "node:assert/strict";
import { sendAlert } from "../src/alert.ts";
import { parseRepos, shapeRepo, fetchGithub } from "../src/github.ts";

const noSleep = async () => {};

test("alert retries 5xx then succeeds; timeout counts as failure", async () => {
  let n = 0;
  const flaky = async () => ({ ok: ++n >= 3, status: n >= 3 ? 200 : 503 });
  const r = await sendAlert("https://example.invalid/hook", undefined, "hi", flaky, noSleep);
  assert.deepEqual(r, { ok: true, attempts: 3, status: 200 });

  const dead = async () => { throw new Error("timeout"); };
  const r2 = await sendAlert("https://example.invalid/hook", "Bearer x", "hi", dead, noSleep);
  assert.deepEqual(r2, { ok: false, attempts: 3, status: null });
});

test("alert sends Mozilla UA + auth header (relay edge 403s bare UA)", async () => {
  let seen;
  const cap = async (url, init) => { seen = init; return { ok: true, status: 200 }; };
  const r = await sendAlert("https://example.invalid/hook", "Bearer x", "hi", cap, noSleep);
  assert.equal(r.ok, true);
  assert.match(seen.headers["User-Agent"], /^Mozilla\/5\.0/);
  assert.equal(seen.headers.Authorization, "Bearer x");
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

test("github shaping + fetch failure degrade per-repo", async () => {
  const shaped = shapeRepo("a/b",
    [{ sha: "abcdef1234", commit: { message: "msg\nbody" } }],
    { workflow_runs: [{ name: "ci", status: "completed", conclusion: "success" }] });
  assert.deepEqual(shaped, { repo: "a/b", sha: "abcdef1", msg: "msg", actions: "ci completed/success", ok: true });

  const fail = async () => { throw new Error("down"); };
  const rows = await fetchGithub(["a/b"], fail);
  assert.equal(rows[0].ok, false); assert.equal(rows[0].actions, "unreachable");
});
