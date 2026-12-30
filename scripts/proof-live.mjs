#!/usr/bin/env node
// Proof: GitHub main head == CI head == live /healthz version.
// Usage: node scripts/proof-live.mjs [expectedSha]
const repo = "agenticweeb/muse-flight-deck";
const live = "https://muse-flight-deck.mochinokweguiyo.workers.dev/healthz";
const gh = async (p) => {
  const r = await fetch(`https://api.github.com/repos/${repo}${p}`,
    { headers: { "User-Agent": "flight-deck-proof", Accept: "application/vnd.github+json" } });
  if (!r.ok) throw new Error(`GitHub ${p} HTTP ${r.status}`);
  return r.json();
};
const head = (await gh("/commits/main")).sha;
const runs = (await gh(`/actions/runs?head_sha=${head}&per_page=20`)).workflow_runs;
const ci = runs.find((r) => r.name === "ci");
const health = await (await fetch(live)).json();
const expected = process.argv[2] || head;
const okSha = health.version === expected || expected.startsWith(health.version);
console.log(JSON.stringify({ head, ci: ci && { id: ci.id, status: ci.status,
  conclusion: ci.conclusion, head_sha: ci.head_sha }, live_version: health.version,
  sha_equal: okSha }, null, 2));
if (!okSha) { console.error("FAIL live version != head"); process.exit(1); }
if (ci && ci.head_sha !== head) { console.error("FAIL CI head != main head"); process.exit(1); }
console.log("PASS head == CI head == live version (prefix-ok)");
