// Honest proof render: real WS tick data drawn as labeled snapshot.
// NOT a browser screenshot (no Chromium/viewport in VM; Lightpanda strips CSS).
import fs from "node:fs"; import sharp from "sharp";
const d=JSON.parse(fs.readFileSync("proof/round8-ticks.json","utf8"));
const row=d.ticks.at(-1), t=row.tick, esc=s=>String(s??"").replace(/[&<>"]/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;"}[c]));
function svg(w,h,mobile){
 const lines=[`STATE ${row.state}`,`run ${t.agent.run_id}`,`phase ${t.agent.phase} · ${t.agent.step}`,
  `disk ${t.disk.used_pct}% · free ${t.disk.free_gb}GB`,
  ...t.processes.slice(0,mobile?4:6).map(p=>`${p.pid} ${p.comm}/${p.script} cpu ${p.pcpu}% mem ${p.pmem}% ${p.etime}`),
  ...t.files.slice(0,mobile?3:5).map(f=>`${f.path} ${f.bytes}B age ${f.age_s}s`),
  ...Object.entries(t.hooks).map(([k,v])=>`hook ${k} ${v.outcome} polls ${v.polls} age ${v.age_s}s`)];
 return `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}"><rect width="100%" height="100%" fill="#0A0C10"/>
 <text x="24" y="40" fill="#3B82F6" font-family="monospace" font-size="${mobile?16:28}">FLIGHT DECK — OWNER DATA</text>
 <text x="24" y="68" fill="#F59E0B" font-family="monospace" font-size="13">data-render live ticks (${d.ticks.length}), not browser screenshot · ${w}px</text>
 ${lines.map((l,i)=>`<text x="24" y="${110+i*(mobile?30:34)}" fill="#E6EDF3" font-family="monospace" font-size="${mobile?13:16}">${esc(l.length>(mobile?44:110)?l.slice(0,(mobile?44:110)-1)+'…':l)}</text>`).join("")}</svg>`;
}
await sharp(Buffer.from(svg(1440,900,false))).png().toFile("proof/fd-round8-1440.png");
await sharp(Buffer.from(svg(390,844,true))).png().toFile("proof/fd-round8-390.png");
console.log("rendered round8 distinct");
