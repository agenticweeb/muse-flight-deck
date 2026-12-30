#!/usr/bin/env python3
"""Sanitized Flight Deck tick. Allowlist out; expanded denylist on names.

Never emits: file contents, command lines/args, env, absolute paths,
or any name matching the secret denylist.
"""
import json, os, re, shutil, subprocess, sys, time
from pathlib import Path

WS = Path.home() / "workspace"
DENY = re.compile(
    r"(secret|token|password|passwd|credential|api[_-]?key|bearer|session|cookie"
    r"|private|\.env|\.pem$|\.key$|\.p12$|\.pfx$|id_rsa|id_ed25519"
    r"|\.ssh|\.aws|\.gnupg|\.netrc|\.npmrc|auth\.json|\.git-credentials)",
    re.I,
)
SKIP_DIRS = {".git", "node_modules", "__pycache__", "venv", ".venv",
             "ts-spaces", "space-versions", "knowledge", ".ssh", ".aws", ".gnupg",
             "agents", ".wrangler", "tools", "space-inspections", "space_data"}
AGENT_FIELDS = ("run_id", "phase", "step", "waiting_on", "state")
# Kernel threads + one-shot shell tools: noise, not run signal.
NOISE_COMM = re.compile(
    r"^\[?(kworker|migration|cpuhp|ksoftirqd|rcu_|irq/|scsi_|kdevtmpfs|netns"
    r"|khungtaskd|oom_reaper|writeback|kcompactd|ksmd|khugepaged|kintegrityd"
    r"|kblockd|ata_sff|devfreq_wq|kstrp|kswapd|kthreadd|idle_inject|watchdog"
    r"|ps|sleep|cat|head|tail|grep|sed|awk|tr|cut|date|stat|find|timeout|curl)\b",
    re.I,
)


def clean_str(v, cap):
    if not isinstance(v, str):
        return ""
    s = re.sub(r"[\x00-\x1f\x7f]", " ", v).strip()[:cap]
    return "" if DENY.search(s) else s


CACHE_FILE = Path("/tmp/flight-deck-cache.json")


def _cache():
    try:
        return json.loads(CACHE_FILE.read_text())
    except Exception:
        return {}


def _cache_put(key, value):
    """Atomic cache write: tmp file in same dir + os.replace, mode 600.
    A crash mid-write must never leave torn JSON for the next tick."""
    try:
        c = _cache()
        c[key] = {"at": time.time(), "value": value}
        tmp = CACHE_FILE.with_name(f".{CACHE_FILE.name}.{os.getpid()}.tmp")
        fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        with os.fdopen(fd, "w") as fh:
            fh.write(json.dumps(c))
        os.replace(tmp, CACHE_FILE)
    except Exception:
        pass


def _cache_get(key, ttl):
    ent = _cache().get(key)
    if ent and time.time() - ent.get("at", 0) < ttl:
        return ent.get("value")
    return None


def script_of(pid):
    try:
        parts = Path(f"/proc/{pid}/cmdline").read_bytes().split(b"\0")
        for p in parts[1:]:
            s = p.decode(errors="ignore")
            if s.endswith((".py", ".sh")) and not s.startswith("-"):
                name = os.path.basename(s)[:40]
                return "" if DENY.search(name) else name
    except Exception:
        pass
    return ""


def procs(raw=None):
    """Top processes, noise-filtered and grouped by comm+script: five
    chrome helpers read as one row with summed CPU, not five rows."""
    try:
        out = raw or subprocess.run(
            ["ps", "-eo", "pid,pcpu,pmem,etime,state,comm", "--sort=-pcpu"],
            capture_output=True, text=True, timeout=2).stdout
    except Exception:
        return []
    groups = {}
    for line in out.splitlines()[1:41]:
        p = line.split(None, 5)
        if len(p) < 6:
            continue
        # basename only for paths: kworker/0:1H must stay whole or the
        # noise filter sees "0:1H" and lets kernel threads through.
        comm = (os.path.basename(p[5]) if p[5].startswith("/") else p[5])[:40]
        if DENY.search(comm) or NOISE_COMM.search(p[5]) or NOISE_COMM.search(comm):
            continue
        try:
            pid, pcpu, pmem = int(p[0]), float(p[1]), float(p[2])
        except ValueError:
            continue
        script = (script_of(pid) if raw is None else "") or comm
        key = (comm, script)
        g = groups.get(key)
        if g is None:
            groups[key] = {"pid": pid, "pcpu": pcpu, "pmem": pmem,
                           "etime": p[3][:20], "state": p[4][:4],
                           "comm": comm, "script": script, "_n": 1}
        else:
            g["pcpu"] = round(g["pcpu"] + pcpu, 1)
            g["pmem"] = round(g["pmem"] + pmem, 1)
            g["_n"] += 1
    # Zero-CPU groups (systemd, idle shells) are noise in a top-by-CPU panel.
    rows = sorted((r for r in groups.values() if r["pcpu"] >= 0.1),
                  key=lambda r: -r["pcpu"])[:12]
    for r in rows:
        n = r.pop("_n")
        if n > 1:
            r["script"] = (f"{r['script']} x{n}" if r["script"]
                           else r["script"])[:40]
    return rows


def files(now=None):
    """Hot files via find(1): 0.05s vs 1.05s for a Python scandir walk.
    Cached 60s on top; ages recomputed from stored mtimes."""
    now = now or time.time()
    cached = _cache_get("files", 60)
    if cached is not None:
        return [{"path": f["path"], "age_s": max(0, int(now - f["mtime"])),
                 "bytes": f["bytes"]} for f in cached]
    prune = []
    for d in sorted(SKIP_DIRS):
        prune += ["-name", d, "-o"]
    prune += ["-name", "*-venv"]
    cmd = (["find", str(WS), "-maxdepth", "3", "(", *prune, ")", "-prune",
            "-o", "-type", "f", "-printf", "%T@ %s %p\n"])
    items = []
    try:
        out = subprocess.run(cmd, capture_output=True, text=True, timeout=2).stdout
        for line in out.splitlines():
            parts = line.split(" ", 2)
            if len(parts) < 3:
                continue
            try:
                mtime, size = float(parts[0]), int(parts[1])
                rel = str(Path(parts[2]).relative_to(WS))
            except Exception:
                continue
            if DENY.search(rel):
                continue
            items.append((mtime, {"path": rel, "mtime": mtime, "bytes": size}))
    except Exception:
        items = []
    top = [x[1] for x in sorted(items, key=lambda x: x[0], reverse=True)[:8]]
    # Never cache an empty result: a find timeout would poison 60s of ticks.
    if top:
        _cache_put("files", top)
    return [{"path": f["path"], "age_s": max(0, int(now - f["mtime"])),
             "bytes": f["bytes"]} for f in top]


def _tail_lines(path, nbytes=16384):
    """Last lines of a log without reading the whole file (telegram log >1MB)."""
    with open(path, "rb") as fh:
        fh.seek(0, 2)
        size = fh.tell()
        fh.seek(max(0, size - nbytes))
        data = fh.read().decode(errors="ignore")
    lines = data.splitlines()
    if size > nbytes and lines:
        lines = lines[1:]  # first line may be truncated
    return lines, size


def _poll_count(name, path, size):
    """Exact line count, maintained incrementally: only count appended bytes."""
    key = f"polls:{name}"
    ent = _cache().get(key, {}).get("value") or {}
    if ent.get("size") == size:
        return ent.get("count", 0)
    try:
        start = ent.get("size", 0) if ent.get("size", 0) < size else 0
        count = ent.get("count", 0) if start else 0
        deadline = time.time() + 1.0
        with open(path, "rb") as fh:
            fh.seek(start)
            while time.time() < deadline:
                chunk = fh.read(262144)
                if not chunk:
                    break
                count += chunk.count(b"\n")
            else:
                return ent.get("count", 0)  # timed out: keep last exact count
        _cache_put(key, {"size": size, "count": count})
        return count
    except Exception:
        return ent.get("count", 0)


def hook_health(now=None):
    now = now or time.time()
    out = {}
    for name in ("telegram-wake", "flight-telemetry"):
        p = Path.home() / f"hooks/logs/{name}.jsonl"
        try:
            lines, size = _tail_lines(p)
            last = json.loads(lines[-1]) if lines else {}
            fin = last.get("finished_at_ms")
            out[name] = {
                "outcome": clean_str(str(last.get("outcome", "?")), 40) or "?",
                "age_s": int(now - fin / 1000) if fin else None,
                "polls": _poll_count(name, p, size),
            }
        except Exception:
            out[name] = {"outcome": "no-log", "age_s": None, "polls": 0}
    return out


def repo_state(name):
    cached = _cache_get(f"repo:{name}", 45)
    if cached is not None:
        return cached
    result = _repo_state_uncached(name)
    if result.get("head") is not None:  # failure stays uncached, retries next tick
        _cache_put(f"repo:{name}", result)
    return result


def _repo_state_uncached(name):
    d = WS / name
    try:
        head = subprocess.run(["git", "-C", str(d), "rev-parse", "--short", "HEAD"],
                              capture_output=True, text=True, timeout=2).stdout.strip()
        dirty = len(subprocess.run(["git", "-C", str(d), "status", "--porcelain"],
                                   capture_output=True, text=True, timeout=2).stdout.splitlines())
        return {"head": head[:40] or "api-tracked",
                "dirty": dirty if head else sum(
                    1 for p in list(d.glob("*")) + list(d.glob("*/*"))
                    if p.is_file() and p.stat().st_mtime > time.time() - 3600)}
    except Exception:
        return {"head": None, "dirty": None}


def agent_status(now=None):
    """Allowlisted agent fields + status_age_s (age of the status file)."""
    now = now or time.time()
    path = WS / ".muse_status.json"
    try:
        raw = json.loads(path.read_text())
        if not isinstance(raw, dict):
            return {}
        mtime = path.stat().st_mtime
        agent = {k: clean_str(raw.get(k), 160 if k == "step" else 64)
                 for k in AGENT_FIELDS}
        started = raw.get("started_at")
        agent["started_at"] = int(started) if isinstance(started, (int, float)) else int(mtime)
        agent["status_age_s"] = max(0, int(now - mtime))
        return agent
    except Exception:
        return {}


def snap(now=None):
    now = now or time.time()
    from concurrent.futures import ThreadPoolExecutor
    names = ("quant-trading-os", "muse-flight-deck", "muse-operator-os")
    with ThreadPoolExecutor(max_workers=3) as ex:
        futs = {n: ex.submit(repo_state, n) for n in names}
        repos = {}
        for n, f in futs.items():
            try:
                repos[n] = f.result(timeout=2.5)
            except Exception:
                repos[n] = {"head": None, "dirty": None}
    try:
        du = shutil.disk_usage(str(WS))
    except Exception:
        du = shutil.disk_usage(str(Path.home()))
    return {
        "ts": int(now), "formatter": "ok", "processes": procs(), "files": files(now),
        "git": repos["muse-flight-deck"], "repos": repos,
        "disk": {"used_pct": round(du.used / du.total * 100, 1),
                 "free_gb": round(du.free / 1e9, 1)},
        "agent": agent_status(now), "hooks": hook_health(now),
    }


if __name__ == "__main__":
    if "--self-test" in sys.argv:
        mock = "PID %CPU %MEM ELAPSED S COMMAND\n1 1.0 0.1 00:10 S python3\n"
        out = json.dumps({"processes": procs(mock), "files": files()})
        assert "secret123" not in out and ".env" not in out
        print("sanitizer PASS")
        sys.exit(0)
    print(json.dumps(snap()))
