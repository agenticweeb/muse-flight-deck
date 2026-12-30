import { DurableObject } from "cloudflare:workers";
import HTML from "./page.ts";
interface Env { FLIGHT: DurableObjectNamespace; INGEST_SLUG: string; VIEWER_TOKEN: string; OPTIONAL_ALERT_URL?: string; OPTIONAL_ALERT_AUTH?: string; GITHUB_WATCH_REPO?: string; }
async function hashEq(a:string,b:string){const e=new TextEncoder();const [x,y]=await Promise.all([crypto.subtle.digest("SHA-256",e.encode(a)),crypto.subtle.digest("SHA-256",e.encode(b))]);const u=new Uint8Array(x),v=new Uint8Array(y);let d=0;for(let i=0;i<u.length;i++)d|=u[i]^v[i];return d===0}
const CSP="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self' ws: wss:; img-src data:; base-uri 'none'; frame-ancestors 'none'";
export class FlightRecorderDO extends DurableObject<Env> {
 hits:number[]=[];
 constructor(ctx:DurableObjectState,env:Env){super(ctx,env);ctx.storage.sql.exec(`CREATE TABLE IF NOT EXISTS ticks(id INTEGER PRIMARY KEY AUTOINCREMENT,ts INTEGER,state TEXT,body TEXT);CREATE TABLE IF NOT EXISTS pairs(code TEXT PRIMARY KEY,exp INTEGER)`);}
 async fetch(req:Request){const u=new URL(req.url);
  if(u.pathname==="/ingest"){const now=Date.now();this.hits=this.hits.filter(t=>now-t<60000);if(this.hits.length>=120)return new Response("rate",{status:429});this.hits.push(now);
   let b:any;try{b=await req.json()}catch{return new Response("bad json",{status:400})}
   if(!b||typeof b!=="object"||Array.isArray(b))return new Response("bad body",{status:400});
   const prev=[...this.ctx.storage.sql.exec("SELECT ts,state,body FROM ticks ORDER BY id DESC LIMIT 1")][0] as any;
   const sig=(x:any)=>JSON.stringify([x?.files?.map((f:any)=>f.path),x?.processes?.map((q:any)=>q.pid),x?.agent?.step]);
   let pb:any={};try{pb=prev?JSON.parse(prev.body):{}}catch{}
   const stalled=prev&&now-prev.ts>50000&&sig(pb)===sig(b)&&b.agent?.state!=="DONE";
   const state=b.agent?.state==="STALL_SUSPECTED"||stalled?"STALL_SUSPECTED":b.agent?.waiting_on?"WAITING":b.agent?.state==="DONE"?"DONE":"ACTIVE";
   this.ctx.storage.sql.exec("INSERT INTO ticks(ts,state,body) VALUES(?,?,?)",now,state,JSON.stringify(b));
   this.ctx.storage.sql.exec("DELETE FROM ticks WHERE ts<?",now-864e5);
   if(state!=="DONE")await this.ctx.storage.setAlarm(now+90000);else await this.ctx.storage.deleteAlarm();
   this.cast({type:"tick",state,ts:now,tick:b});return Response.json({ok:true,state});}
  if(u.pathname==="/pair-create"){const code=[...crypto.getRandomValues(new Uint8Array(9))].map(b=>"ABCDEFGHJKMNPQRSTUVWXYZ23456789"[b%31]).join("");const exp=Date.now()+300000;this.ctx.storage.sql.exec("DELETE FROM pairs WHERE exp<?",Date.now());this.ctx.storage.sql.exec("INSERT INTO pairs(code,exp) VALUES(?,?)",code,exp);return Response.json({code,expires_in:300});}
  if(u.pathname==="/pair-exchange"){let b:any;try{b=await req.json()}catch{return new Response("bad",{status:400})}
   const row=[...this.ctx.storage.sql.exec("SELECT exp FROM pairs WHERE code=?",String(b.code||""))][0] as any;
   if(!row||row.exp<Date.now())return new Response("invalid or expired code",{status:401});
   this.ctx.storage.sql.exec("DELETE FROM pairs WHERE code=?",String(b.code));
   return Response.json({token:this.env.VIEWER_TOKEN});}
  if(u.pathname==="/ws"){const pair=new WebSocketPair();this.ctx.acceptWebSocket(pair[1]);
   pair[1].serializeAttachment({auth:false,deadline:Date.now()+5000});
   setTimeout(()=>{try{if(!(pair[1].deserializeAttachment() as any)?.auth)pair[1].close(4001,"auth timeout")}catch{}},5000);
   return new Response(null,{status:101,webSocket:pair[0]});}
  return new Response("nf",{status:404});}
 cast(m:any){for(const ws of this.ctx.getWebSockets()){try{if((ws.deserializeAttachment() as any)?.auth)ws.send(JSON.stringify(m))}catch{}}}
 async webSocketMessage(ws:WebSocket,msg:string){let m:any;try{m=JSON.parse(msg)}catch{ws.close(4001);return}
  const att=ws.deserializeAttachment() as any;
  if(att?.deadline&&Date.now()>att.deadline&&!att.auth){ws.close(4001,"auth timeout");return}
  if(m.type!=="auth"||!(await hashEq(String(m.token||""),this.env.VIEWER_TOKEN))){ws.close(4001,"bad auth");return}
  ws.serializeAttachment({auth:true});
  const rows=[...this.ctx.storage.sql.exec("SELECT ts,state,body FROM ticks ORDER BY id DESC LIMIT 60")].reverse();
  ws.send(JSON.stringify({type:"history",ticks:rows.map((r:any)=>{let t={};try{t=JSON.parse(r.body)}catch{}return{ts:r.ts,state:r.state,tick:t}})}));}
 async alarm(){const prev=[...this.ctx.storage.sql.exec("SELECT state FROM ticks ORDER BY id DESC LIMIT 1")][0] as any;
  if(prev?.state==="DONE")return;
  let gh:any=null;const repos=(this.env.GITHUB_WATCH_REPO||"agenticweeb/muse-flight-deck,agenticweeb/TRADING_OS,agenticweeb/muse-operator-os").split(",").map(x=>x.trim()).filter(Boolean);gh=[];for(const repo of repos){
  try{const h={"User-Agent":"flight-deck"};
   const r=await fetch(`https://api.github.com/repos/${repo}/commits?per_page=1`,{headers:h});const j:any=await r.json();
   const a=await fetch(`https://api.github.com/repos/${repo}/actions/runs?per_page=1`,{headers:h});const aj:any=await a.json();const run=aj.workflow_runs?.[0];
   gh.push({repo,sha:j[0]?.sha?.slice(0,7),msg:String(j[0]?.commit?.message||"").split("\n")[0].slice(0,120),actions:run?`${run.name} ${run.status}/${run.conclusion||"—"}`:"none"})}catch{}}
  const tick={ts:Math.floor(Date.now()/1000),state:"VM_SILENT_OR_RECYCLED",github:gh};
  this.ctx.storage.sql.exec("INSERT INTO ticks(ts,state,body) VALUES(?,?,?)",Date.now(),tick.state,JSON.stringify(tick));
  this.cast({type:"tick",state:tick.state,ts:Date.now(),tick});
  if(this.env.OPTIONAL_ALERT_URL){try{await fetch(this.env.OPTIONAL_ALERT_URL,{method:"POST",headers:{"Content-Type":"application/json",...(this.env.OPTIONAL_ALERT_AUTH?{Authorization:this.env.OPTIONAL_ALERT_AUTH}:{})},body:JSON.stringify({text:"Flight Deck: VM silent 90s"})})}catch{}}}
}
export default {async fetch(req:Request,env:Env){const u=new URL(req.url);
 if(u.pathname.startsWith("/ping/")){const slug=u.pathname.slice(6);
  if(req.method!=="POST"||!(await hashEq(slug,env.INGEST_SLUG)))return new Response("nf",{status:404});
  const len=Number(req.headers.get("content-length")||0);if(len>65536)return new Response("too big",{status:413});
  const body=await req.text();if(body.length>65536)return new Response("too big",{status:413});
  try{JSON.parse(body)}catch{return new Response("bad json",{status:400})}
  return env.FLIGHT.get(env.FLIGHT.idFromName("main")).fetch(new Request("https://do/ingest",{method:"POST",body}));}
 if(u.pathname.startsWith("/pair/")){const slug=u.pathname.slice(6);
  if(req.method!=="POST"||!(await hashEq(slug,env.INGEST_SLUG)))return new Response("nf",{status:404});
  return env.FLIGHT.get(env.FLIGHT.idFromName("main")).fetch(new Request("https://do/pair-create",{method:"POST"}));}
 if(u.pathname==="/pair-exchange"){if(req.method!=="POST")return new Response("nf",{status:404});
  return env.FLIGHT.get(env.FLIGHT.idFromName("main")).fetch(new Request("https://do/pair-exchange",{method:"POST",body:await req.text()}));}
 if(u.pathname==="/ws")return env.FLIGHT.get(env.FLIGHT.idFromName("main")).fetch(req);
 return new Response(HTML,{headers:{"Content-Type":"text/html;charset=utf-8","Content-Security-Policy":CSP,"X-Content-Type-Options":"nosniff","Referrer-Policy":"no-referrer"}});}};
