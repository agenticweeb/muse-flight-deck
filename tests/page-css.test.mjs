import test from "node:test"; import assert from "node:assert/strict"; import fs from "node:fs";
const html = fs.readFileSync(new URL("../src/page.html", import.meta.url), "utf8");
test("mobile wrap: single column, cards/tables wrap, no x-overflow", () => {
  assert.match(html, /@media\(max-width:700px\)\{[\s\S]*?main\{grid-template-columns:minmax\(0,1fr\)/);
  assert.match(html, /body\{overflow-x:hidden\}/);
  assert.match(html, /#files td\{white-space:normal;overflow-wrap:anywhere/);
  assert.match(html, /#proc td\{[^}]*overflow-wrap:anywhere/);
  assert.match(html, /\.hero h1\{overflow-wrap:anywhere\}/);
  assert.match(html, /header\{[^}]*flex-wrap:wrap/);
  assert.match(html, /html,body\{max-width:100%;overflow-x:hidden\}/);
  assert.match(html, /header>\*\{min-width:0;max-width:100%;overflow-wrap:anywhere\}/);
});
test("dotted separators + CI link + private label", () => {
  assert.match(html, /\.trust>span\{[^}]*border-left:1px dotted/);
  assert.match(html, /\.ghrow\{[^}]*border-bottom:1px dotted/);
  assert.match(html, /id="cilink" href="https:\/\/github\.com\/agenticweeb\/muse-flight-deck\/actions"/);
  assert.match(html, /private or missing repo/);
});
