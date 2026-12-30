#!/usr/bin/env python3
import json,os,re,subprocess,time,pathlib,sys
WS=pathlib.Path.home()/"workspace"
def procs(raw=None):
 out=raw or subprocess.run(["ps","-eo","pid,pcpu,pmem,etime,state,comm","--sort=-pcpu"],capture_output=True,text=True).stdout
 rows=[]
 for line in out.splitlines()[1:16]:
  p=line.split(None,5)
  if len(p)<6: continue
  rows.append({"pid":int(p[0]),"pcpu":float(p[1]),"pmem":float(p[2]),"etime":p[3],"state":p[4],"comm":os.path.basename(p[5])[:40],"script":""})
 return rows
def files():
 bad=re.compile(r'(\.env|secret|token|\.key$|\.pem$)',re.I); items=[]; skip={".git","node_modules","tools","ts-spaces","knowledge","quant-trading-os","space-versions"}
 def scan(d,depth):
  if depth>2: return
  try: entries=list(os.scandir(d))
  except: return
  for e in entries:
   if e.name in skip or bad.search(e.name): continue
   try:
    if e.is_dir(follow_symlinks=False): scan(e.path,depth+1)
    else:
     st=e.stat(); items.append((st.st_mtime,{"path":str(pathlib.Path(e.path).relative_to(WS)),"age_s":int(time.time()-st.st_mtime),"bytes":st.st_size}))
   except: pass
 scan(WS,0)
 return [x[1] for x in sorted(items,key=lambda x:x[0],reverse=True)[:5]]
def hook_health():
 out={}
 for name in ("telegram-wake","flight-telemetry"):
  p=pathlib.Path.home()/f"hooks/logs/{name}.jsonl"
  try:
   lines=p.read_text().splitlines(); last=json.loads(lines[-1]) if lines else {}
   out[name]={"outcome":last.get("outcome","?"),"age_s":int(time.time()-last.get("finished_at_ms",0)/1000) if last.get("finished_at_ms") else None,"polls":len(lines)}
  except: out[name]={"outcome":"no-log","polls":0}
 return out
def snap():
 agent={}
 try: agent=json.loads((WS/".muse_status.json").read_text())
 except: pass
 git={}
 try:
  git={"head":subprocess.run(["git","-C",str(WS/"muse-flight-deck"),"rev-parse","--short","HEAD"],capture_output=True,text=True,timeout=3).stdout.strip(),
       "dirty":len(subprocess.run(["git","-C",str(WS/"muse-flight-deck"),"status","--porcelain"],capture_output=True,text=True,timeout=3).stdout.splitlines())}
 except: pass
 return {"ts":int(time.time()),"processes":procs(),"files":files(),"git":git,"agent":agent,"hooks":hook_health()}
if __name__=="__main__":
 if "--self-test" in sys.argv:
  mock="PID %CPU %MEM ELAPSED S COMMAND\n1 1.0 0.1 00:10 S python3\n"
  out=json.dumps({"processes":procs(mock),"files":files()})
  assert "secret123" not in out and ".env" not in out
  print("sanitizer PASS"); sys.exit(0)
 print(json.dumps(snap()))
