import test from "node:test";import assert from "node:assert";import {readFileSync,existsSync} from "node:fs";
const src=readFileSync(new URL("../src/page.html",import.meta.url),"utf8");
const gen=readFileSync(new URL("../src/page.generated.ts",import.meta.url),"utf8");
test("page single source: src/page.html only, generated matches, no public duplicate",()=>{
 assert.equal(existsSync(new URL("../public/index.html",import.meta.url)),false);
 const m=gen.match(/export default (".*");/s);assert.ok(m);assert.equal(JSON.parse(m[1]),src);
 assert.ok(!/localStorage/.test(src));assert.ok(/sessionStorage/.test(src));
});
