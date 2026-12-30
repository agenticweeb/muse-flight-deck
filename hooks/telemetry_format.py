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
             "ts-spaces", "space-versions", "knowledge", ".ssh", ".aws", ".gnupg"}
AGENT_FIELDS = ("run_id", "phase", "step", "waiting_on", "state")


def clean_str(v, cap):
    if not isinstance(v, str):
        return ""
    s = re.sub(r"[\x00-\x1f\x7f]", " ", v).strip()[:cap]
    return "" if DENY.search(s) else s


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
    out = raw or subprocess.run(
        ["ps", "-eo", "pid,pcpu,pmem,etime,state,comm", "--sort=-pcpu"],
        capture_output=True, text=True).stdout
    rows = []
    for line in out.splitlines()[1:16]:
        p = line.split(None, 5)
        if len(p) < 6:
            continue
        comm = os.path.basename(p[5])[:40]
        if DENY.search(comm):
            continue
        try:
            rows.append({"pid": int(p[0]), "pcpu": float(p[1]), "pmem": float(p[2]),
                         "etime": p[3][:20], "state": p[4][:4], "comm": comm,
                         "script": script_of(p[0]) if raw is None else ""})
        except ValueError:
            continue
    return rows


def files(now=None):
    now = now or time.time()
    items, seen = [], [0]

    def scan(d, depth):
        if depth > 3 or seen[0] > 6000:
            return
        try:
            entries = list(os.scandir(d))
        except Exception:
            return
        for e in entries:
            seen[0] += 1
            if e.name in SKIP_DIRS or DENY.search(e.name):
                continue
            try:
                if e.is_dir(follow_symlinks=False):
                    scan(e.path, depth + 1)
                elif e.is_file(follow_symlinks=False):
                    rel = str(Path(e.path).relative_to(WS))
                    if DENY.search(rel):
                        continue
                    st = e.stat()
                    items.append((st.st_mtime, {
                        "path": rel, "age_s": max(0, int(now - st.st_mtime)),
                        "bytes": st.st_size}))
            except Exception:
                pass

    scan(WS, 0)
    return [x[1] for x in sorted(items, key=lambda x: x[0], reverse=True)[:8]]


def hook_health(now=None):
    now = now or time.time()
    out = {}
    for name in ("telegram-wake", "flight-telemetry"):
        p = Path.home() / f"hooks/logs/{name}.jsonl"
        try:
            lines = p.read_text().splitlines()
            last = json.loads(lines[-1]) if lines else {}
            fin = last.get("finished_at_ms")
            out[name] = {
                "outcome": clean_str(str(last.get("outcome", "?")), 40) or "?",
                "age_s": int(now - fin / 1000) if fin else None,
                "polls": len(lines),
            }
        except Exception:
            out[name] = {"outcome": "no-log", "age_s": None, "polls": 0}
    return out


def repo_state(name):
    d = WS / name
    try:
        head = subprocess.run(["git", "-C", str(d), "rev-parse", "--short", "HEAD"],
                              capture_output=True, text=True, timeout=3).stdout.strip()
        dirty = len(subprocess.run(["git", "-C", str(d), "status", "--porcelain"],
                                   capture_output=True, text=True, timeout=3).stdout.splitlines())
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
    repos = {n: repo_state(n) for n in ("quant-trading-os", "muse-flight-deck", "muse-operator-os")}
    du = shutil.disk_usage(str(WS))
    return {
        "ts": int(now), "processes": procs(), "files": files(now),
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
