#!/usr/bin/env python3
import json,os,re,subprocess,time,pathlib,sys,shutil
WS=pathlib.Path.home()/"workspace"
def script_of(pid):
 try:
  parts=pathlib.Path(f"/proc/{pid}/cmdline").read_bytes().split(b"\0")
  for p in parts[1:]:
   s=p.decode(errors="ignore")
   if s.endswith((".py",".sh")) and not s.startswith("-"): return os.path.basename(s)[:40]
 except: pass
 return ""
def procs(raw=None):
 out=raw or subprocess.run(["ps","-eo","pid,pcpu,pmem,etime,state,comm","--sort=-pcpu"],capture_output=True,text=True).stdout
 rows=[]
 for line in out.splitlines()[1:16]:
  p=line.split(None,5)
  if len(p)<6: continue
  rows.append({"pid":int(p[0]),"pcpu":float(p[1]),"pmem":float(p[2]),"etime":p[3],"state":p[4],"comm":os.path.basename(p[5])[:40],"script":script_of(p[0]) if raw is None else ""})
 return rows
def files():
 bad=re.compile(r'(\.env|secret|token|\.key$|\.pem$)',re.I); items=[]; seen=[0]
 skip={".git","node_modules","__pycache__","venv",".venv","ts-spaces","space-versions","knowledge"}
 def scan(d,depth):
  if depth>3 or seen[0]>6000: return
  try: entries=list(os.scandir(d))
  except: return
  for e in entries:
   seen[0]+=1
   if e.name in skip or bad.search(e.name): continue
   try:
    if e.is_dir(follow_symlinks=False): scan(e.path,depth+1)
    else:
     st=e.stat(); items.append((st.st_mtime,{"path":str(pathlib.Path(e.path).relative_to(WS)),"age_s":int(time.time()-st.st_mtime),"bytes":st.st_size}))
   except: pass
 scan(WS,0)
 return [x[1] for x in sorted(items,key=lambda x:x[0],reverse=True)[:8]]
def hook_health():
 out={}
 for name in ("telegram-wake","flight-telemetry"):
  p=pathlib.Path.home()/f"hooks/logs/{name}.jsonl"
  try:
   lines=p.read_text().splitlines(); last=json.loads(lines[-1]) if lines else {}
   out[name]={"outcome":last.get("outcome","?"),"age_s":int(time.time()-last.get("finished_at_ms",0)/1000) if last.get("finished_at_ms") else None,"polls":len(lines)}
  except: out[name]={"outcome":"no-log","polls":0}
 return out
def repo_state(name):
 d=WS/name
 try:
  head=subprocess.run(["git","-C",str(d),"rev-parse","--short","HEAD"],capture_output=True,text=True,timeout=3).stdout.strip()
  dirty=len(subprocess.run(["git","-C",str(d),"status","--porcelain"],capture_output=True,text=True,timeout=3).stdout.splitlines())
  return {"head":head or "api-tracked","dirty":dirty if head else sum(1 for p in list(d.glob("*"))+list(d.glob("*/*")) if p.is_file() and p.stat().st_mtime>time.time()-3600)}
 except: return {"head":None,"dirty":None}
def snap():
 agent={}
 try:
  agent=json.loads((WS/".muse_status.json").read_text())
  if not agent.get("started_at"): agent["started_at"]=int((WS/".muse_status.json").stat().st_mtime)
 except: pass
 repos={n:repo_state(n) for n in ("quant-trading-os","muse-flight-deck","muse-operator-os")}
 du=shutil.disk_usage(str(WS))
 return {"ts":int(time.time()),"processes":procs(),"files":files(),"git":repos["muse-flight-deck"],"repos":repos,
  "disk":{"used_pct":round(du.used/du.total*100,1),"free_gb":round(du.free/1e9,1)},
  "agent":agent,"hooks":hook_health()}
if __name__=="__main__":
 if "--self-test" in sys.argv:
  mock="PID %CPU %MEM ELAPSED S COMMAND\n1 1.0 0.1 00:10 S python3\n"
  out=json.dumps({"processes":procs(mock),"files":files()})
  assert "secret123" not in out and ".env" not in out
  print("sanitizer PASS"); sys.exit(0)
 print(json.dumps(snap()))
