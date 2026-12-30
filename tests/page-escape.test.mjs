import test from "node:test";import assert from "node:assert";import {readFileSync} from "node:fs";
const html=readFileSync(new URL("../src/page.html",import.meta.url),"utf8");
test("tick strings never reach innerHTML unescaped",()=>{
 const assigns=[...html.matchAll(/\.innerHTML\s*=\s*([^;\n]+)/g)].map(m=>m[1]);
 assert.ok(assigns.length>0);
 for(const a of assigns) assert.ok(!/(tick|p\.|f\.|g\.|msg|path|comm|script)/.test(a)||a.includes("esc("),a);
 assert.match(html,/const esc=s=>/);assert.match(html,/textContent=want/);
});
test("mobile process cards + single source markers",()=>{
 assert.match(html,/#proc td::before\{content:attr\(data-label\)/);
 assert.match(html,/dataset\.label=/);
});
