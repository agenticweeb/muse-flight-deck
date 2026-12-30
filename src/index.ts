import { DurableObject } from "cloudflare:workers";
interface Env { FLIGHT: DurableObjectNamespace; ASSETS: Fetcher; INGEST_SLUG: string; VIEWER_TOKEN: string; OPTIONAL_ALERT_URL?: string; GITHUB_WATCH_REPO?: string; }
const eq=(a:string,b:string)=>{let d=a.length^b.length;for(let i=0;i<Math.max(a.length,b.length);i++)d|=(a.charCodeAt(i)||0)^(b.charCodeAt(i)||0);return d===0};
export class FlightRecorderDO extends DurableObject<Env> {
 constructor(ctx:DurableObjectState,env:Env){super(ctx,env);ctx.storage.sql.exec(`CREATE TABLE IF NOT EXISTS ticks(id INTEGER PRIMARY KEY AUTOINCREMENT,ts INTEGER,state TEXT,body TEXT)`);}
 async fetch(req:Request){const u=new URL(req.url);
  if(u.pathname==="/ingest"){const b:any=await req.json();const prev=[...this.ctx.storage.sql.exec("SELECT ts,body FROM ticks ORDER BY id DESC LIMIT 1")][0] as any;
   const sig=(x:any)=>JSON.stringify([x?.files?.map((f:any)=>f.path),x?.processes?.map((q:any)=>q.pid),x?.agent?.step]);
   const stalled=prev&&Date.now()-prev.ts>50000&&sig(JSON.parse(prev.body))===sig(b)&&b.agent?.state!=="DONE";
   const state=b.agent?.state==="STALL_SUSPECTED"||stalled?"STALL_SUSPECTED":b.agent?.waiting_on?"WAITING":b.agent?.state==="DONE"?"DONE":"ACTIVE";
   this.ctx.storage.sql.exec("INSERT INTO ticks(ts,state,body) VALUES(?,?,?)",Date.now(),state,JSON.stringify(b));
   this.ctx.storage.sql.exec("DELETE FROM ticks WHERE ts<?",Date.now()-864e5);
   await this.ctx.storage.setAlarm(Date.now()+90000);this.cast({type:"tick",state,tick:b});return Response.json({ok:true,state});}
  if(u.pathname==="/ws"){const pair=new WebSocketPair();this.ctx.acceptWebSocket(pair[1]);return new Response(null,{status:101,webSocket:pair[0]});}
  return new Response("nf",{status:404});}
 cast(m:any){for(const ws of this.ctx.getWebSockets()){try{if((ws.deserializeAttachment() as any)?.auth)ws.send(JSON.stringify(m))}catch{}}}
 async webSocketMessage(ws:WebSocket,msg:string){let m:any;try{m=JSON.parse(msg)}catch{ws.close(4001);return}
  if(m.type!=="auth"||!eq(String(m.token||""),this.env.VIEWER_TOKEN)){ws.close(4001,"bad auth");return}
  ws.serializeAttachment({auth:true});
  const rows=[...this.ctx.storage.sql.exec("SELECT ts,state,body FROM ticks ORDER BY id DESC LIMIT 60")].reverse();
  ws.send(JSON.stringify({type:"history",ticks:rows.map((r:any)=>({ts:r.ts,state:r.state,tick:JSON.parse(r.body)}))}));}
 async alarm(){let gh=null;const repo=this.env.GITHUB_WATCH_REPO||"agenticweeb/muse-flight-deck";
  try{const r=await fetch(`https://api.github.com/repos/${repo}/commits?per_page=1`,{headers:{"User-Agent":"flight-deck"}});const j:any=await r.json();gh={repo,sha:j[0]?.sha?.slice(0,7),msg:j[0]?.commit?.message?.split("\n")[0]}}catch{}
  const tick={ts:Date.now(),state:"VM_SILENT_OR_RECYCLED",github:gh};
  this.ctx.storage.sql.exec("INSERT INTO ticks(ts,state,body) VALUES(?,?,?)",tick.ts,tick.state,JSON.stringify(tick));
  this.cast({type:"tick",state:tick.state,tick});
  if(this.env.OPTIONAL_ALERT_URL){try{await fetch(this.env.OPTIONAL_ALERT_URL,{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({text:"Flight Deck: VM silent 90s"})})}catch{}}}
}
export default {async fetch(req:Request,env:Env){const u=new URL(req.url);
 if(u.pathname.startsWith("/ping/")){const slug=u.pathname.slice(6);if(req.method!=="POST"||!eq(slug,env.INGEST_SLUG))return new Response("nf",{status:404});
  return env.FLIGHT.get(env.FLIGHT.idFromName("main")).fetch(new Request("https://do/ingest",{method:"POST",body:await req.text()}));}
 if(u.pathname==="/ws")return env.FLIGHT.get(env.FLIGHT.idFromName("main")).fetch(req);
 return env.ASSETS.fetch(req);}};
