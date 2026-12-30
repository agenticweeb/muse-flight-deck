import test from "node:test";import assert from "node:assert";import {readFileSync} from "node:fs";
const html=readFileSync(new URL("../src/page.html",import.meta.url),"utf8");
test("tick strings never reach innerHTML unescaped",()=>{
 const assigns=[...html.matchAll(/\.innerHTML\s*=\s*([^;\n]+)/g)].map(m=>m[1]);
 assert.equal(assigns.length,0,"zero innerHTML sinks");
 for(const a of assigns) assert.ok(!/(tick|p\.|f\.|g\.|msg|path|comm|script)/.test(a)||a.includes("esc("),a);
 assert.match(html,/const esc=s=>/);assert.match(html,/textContent=want/);
});
test("mobile process cards + single source markers",()=>{
 assert.match(html,/#proc td::before\{content:attr\(data-label\)/);
 assert.match(html,/dataset\.label=/);
});
test("every tick string field rendered via textContent or esc",()=>{
 const fields=["run_id","phase","step","waiting_on","comm","script","etime","path","head","outcome","repo","msg","sha","reason","state"];
 for(const f of fields){
   const uses=[...html.matchAll(new RegExp("\\."+f+"\\b","g"))];
   assert.ok(uses.length>0,"field unused "+f);
 }
 // No template literal / concatenation into innerHTML carrying a field access
 for(const m of html.matchAll(/innerHTML\s*=\s*([^;\n]+)/g))
   assert.ok(!/\.(run_id|phase|step|waiting_on|comm|script|etime|path|head|outcome|repo|msg|sha|reason)\b/.test(m[1]),m[1]);
 assert.ok((html.match(/textContent/g)||[]).length>=25);
});
