import test from "node:test";import assert from "node:assert";import {readFileSync} from "node:fs";import {createHash} from "node:crypto";
const src=readFileSync(new URL("../src/page.html",import.meta.url),"utf8");
const pub=readFileSync(new URL("../public/index.html",import.meta.url),"utf8");
const gen=readFileSync(new URL("../src/page.generated.ts",import.meta.url),"utf8");
test("page single source sync: src == public == generated",()=>{
 assert.equal(pub,src);
 const m=gen.match(/export default (".*");/s);assert.ok(m);
 assert.equal(JSON.parse(m[1]),src);
 assert.equal(createHash("sha256").update(src).digest("hex"),createHash("sha256").update(pub).digest("hex"));
});
