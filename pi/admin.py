#!/usr/bin/env python3
"""Admin page for the Pi burn station (port 8081).

Pull the latest code, rebuild the CLI when C# changed, restart the web UI (discimage-web.service)
and read its log. Standard library only. Same access token as the web UI (<work>/token); if the
work folder is not available it uses its own token in ~/.config/discimage-admin/token.

Restarting needs the sudo rule that pi/setup.sh installs (/etc/sudoers.d/discimage-admin).
Reading the log needs the systemd-journal group (set in discimage-admin.service).
"""
from __future__ import annotations

import argparse
import hmac
import json
import os
import secrets
import shutil
import subprocess
import threading
import time
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlparse

WEB_SERVICE = "discimage-web.service"
ADMIN_SERVICE = "discimage-admin.service"
BUILD_MARKER = "BUILD_COMMIT"
STARTED = time.time()


class Config:
    repo: Path
    work: Path
    cli_dir: Path
    dotnet_root: Path
    systemctl: str
    token: str
    web_port: int


CFG = Config()


def load_token(work: Path) -> str:
    for path in (work / "token",):
        try:
            text = path.read_text().strip()
            if text:
                return text
        except OSError:
            pass
    own = Path.home() / ".config" / "discimage-admin" / "token"
    if own.exists():
        return own.read_text().strip()
    own.parent.mkdir(parents=True, exist_ok=True)
    token = secrets.token_urlsafe(18)
    own.write_text(token + "\n")
    os.chmod(own, 0o600)
    return token


def run(cmd: list[str], timeout: float = 30) -> tuple[int, str]:
    try:
        p = subprocess.run(cmd, capture_output=True, text=True, timeout=timeout)
        return p.returncode, (p.stdout + p.stderr).strip()
    except (OSError, subprocess.TimeoutExpired) as error:
        return 1, str(error)


def git(*args: str, timeout: float = 30) -> tuple[int, str]:
    return run(["git", "-C", str(CFG.repo), *args], timeout)


# --------------------------------------------------------------------------- status

def build_commit() -> str:
    try:
        return (CFG.cli_dir / BUILD_MARKER).read_text().strip()
    except OSError:
        return ""


def status() -> dict:
    _, head = git("log", "-1", "--format=%h%x09%s%x09%cr%x09%an")
    _, branch = git("rev-parse", "--abbrev-ref", "HEAD")
    _, upstream = git("rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}")
    code, counts = git("rev-list", "--left-right", "--count", "HEAD...@{u}")
    ahead = behind = None
    if code == 0 and counts:
        ahead, behind = (int(x) for x in counts.split())
    _, incoming = git("log", "--format=%h%x09%s%x09%cr", "HEAD..@{u}") if behind else (0, "")
    _, dirty = git("status", "--porcelain")
    fetch_head = CFG.repo / ".git" / "FETCH_HEAD"
    fetched = fetch_head.stat().st_mtime if fetch_head.exists() else None

    built = build_commit()
    cli = CFG.cli_dir / "disc-image-studio"
    cli_stale = cli_is_stale()
    _, show = run([CFG.systemctl, "show", WEB_SERVICE, "-p", "ActiveState,SubState,ActiveEnterTimestamp,MainPID"])
    service = dict(line.split("=", 1) for line in show.splitlines() if "=" in line)
    h = head.split("\t") if head else []
    return {
        "repo": str(CFG.repo), "branch": branch, "upstream": upstream if upstream and "fatal" not in upstream else "",
        "head": {"hash": h[0], "subject": h[1], "when": h[2], "author": h[3]} if len(h) == 4 else None,
        "ahead": ahead, "behind": behind,
        "incoming": [dict(zip(("hash", "subject", "when"), line.split("\t"))) for line in incoming.splitlines() if line],
        "dirty": [line for line in dirty.splitlines() if line],
        "fetchedAgo": time.time() - fetched if fetched else None,
        "cli": {"path": str(cli), "exists": cli.exists(), "built": built,
                "builtAt": cli.stat().st_mtime if cli.exists() else None, "stale": cli_stale},
        "service": service, "webPort": CFG.web_port,
        "adminStale": Path(__file__).stat().st_mtime > STARTED,
        "job": JOBS.current_summary(),
    }


def journal(lines: int) -> str:
    code, out = run(["journalctl", "-u", WEB_SERVICE, "-n", str(lines), "--no-pager", "-o", "short-iso"], 20)
    if code and "No journal files" not in out and not out:
        return "(could not read the journal)"
    return out


# --------------------------------------------------------------------------- jobs

class Job:
    def __init__(self, title: str, steps: list):
        self.id = secrets.token_hex(6)
        self.title = title
        self.steps = steps          # list of (label, callable(job) -> bool)
        self.log: list[str] = []
        self.state = "running"
        self.started = time.time()
        self.finished = None

    def write(self, text: str) -> None:
        for line in text.rstrip("\n").splitlines() or [""]:
            self.log.append(line)
        del self.log[:-4000]

    def sh(self, cmd: list[str], *, env: dict | None = None, timeout: float = 3600) -> bool:
        self.write("$ " + " ".join(cmd))
        try:
            proc = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True,
                                    env={**os.environ, **(env or {})}, bufsize=1)
        except OSError as error:
            self.write(f"could not start: {error}")
            return False
        deadline = time.time() + timeout
        assert proc.stdout
        for line in proc.stdout:
            self.write(line)
            if time.time() > deadline:
                proc.kill()
                self.write("timed out")
                return False
        return proc.wait() == 0

    def summary(self, full: bool = False) -> dict:
        out = {"id": self.id, "title": self.title, "state": self.state, "started": self.started, "finished": self.finished}
        if full:
            out["log"] = self.log
        return out


class Jobs:
    def __init__(self):
        self.lock = threading.Lock()
        self.current: Job | None = None
        self.last: Job | None = None

    def start(self, job: Job) -> Job:
        with self.lock:
            if self.current and self.current.state == "running":
                raise ApiError(409, f"Busy: {self.current.title}")
            self.current = job
        threading.Thread(target=self._run, args=(job,), daemon=True).start()
        return job

    def _run(self, job: Job) -> None:
        try:
            for label, step in job.steps:
                job.write(f"\n== {label}")
                if not step(job):
                    job.state = "failed"
                    job.write(f"\n{label} failed.")
                    break
            else:
                job.state = "done"
                job.write("\nDone.")
        except Exception as error:  # report anything unexpected in the job log
            job.state = "failed"
            job.write(f"\nError: {error}")
        job.finished = time.time()

    def current_summary(self) -> dict | None:
        return self.current.summary() if self.current else None


JOBS = Jobs()


def step_fetch(job: Job) -> bool:
    return job.sh(["git", "-C", str(CFG.repo), "fetch", "--prune"], timeout=180)


def step_pull(job: Job) -> bool:
    _, before = git("rev-parse", "HEAD")
    job.before = before
    ok = job.sh(["git", "-C", str(CFG.repo), "pull", "--ff-only"], timeout=300)
    if not ok:
        job.write("The pull did not complete. If it mentions local changes, commit or discard them on the Pi first.")
        return False
    _, after = git("rev-parse", "HEAD")
    job.after = after
    if before == after:
        job.write("Already up to date.")
    else:
        _, files = git("diff", "--name-only", before, after)
        job.changed = files.splitlines()
        job.write(f"Updated {before[:7]} -> {after[:7]}; {len(job.changed)} files changed.")
        if "pi/admin.py" in job.changed:
            job.write("The admin page itself changed: press 'Restart this admin page' afterwards to use the new version.")
    return True


def cli_is_stale() -> bool | None:
    """True when C# code changed after the CLI was built; None when that cannot be told."""
    cli = CFG.cli_dir / "disc-image-studio"
    if not cli.exists():
        return True
    built = build_commit()
    if built:
        code, changed = git("diff", "--name-only", built, "HEAD", "--", "src")
        return None if code else bool(changed.strip())
    # Built outside this page (install.sh or by hand): compare the binary's time with the
    # last commit that touched src/.
    code, when = git("log", "-1", "--format=%ct", "--", "src")
    if code or not when.strip():
        return None
    return int(when.strip()) > cli.stat().st_mtime


def cli_needs_build() -> bool:
    return cli_is_stale() is not False


def step_build(job: Job, force: bool = False) -> bool:
    if not force and not cli_needs_build():
        job.write("No C# changes since the last build; skipping.")
        return True
    dotnet = CFG.dotnet_root / "dotnet"
    if not dotnet.exists():
        job.write(f"{dotnet} not found. Run pi/install.sh once to install the .NET SDK.")
        return False
    _, commit = git("rev-parse", "HEAD")
    staging = CFG.cli_dir.with_name(CFG.cli_dir.name + ".next")
    previous = CFG.cli_dir.with_name(CFG.cli_dir.name + ".prev")
    shutil.rmtree(staging, ignore_errors=True)
    # Same flags as pi/install.sh. Publish beside the live folder, then swap, so a burn or
    # generation already running keeps its copy of the old binary.
    ok = job.sh([str(dotnet), "publish", str(CFG.repo / "src/DiscImageStudio.Cli/DiscImageStudio.Cli.csproj"),
                 "-c", "Release", "-r", "linux-arm64", "--self-contained", "true", "-o", str(staging),
                 "-p:PublishSingleFile=true", "-p:IncludeNativeLibrariesForSelfExtract=true"],
                env={"DOTNET_ROOT": str(CFG.dotnet_root), "PATH": f"{CFG.dotnet_root}:{os.environ.get('PATH', '')}",
                     "DOTNET_CLI_TELEMETRY_OPTOUT": "1"}, timeout=3600)
    if not ok:
        shutil.rmtree(staging, ignore_errors=True)
        return False
    if not job.sh([str(staging / "disc-image-studio"), "--help"], timeout=60):
        job.write("The new build does not start; keeping the old one.")
        return False
    (staging / BUILD_MARKER).write_text(commit + "\n")
    shutil.rmtree(previous, ignore_errors=True)
    if CFG.cli_dir.exists():
        CFG.cli_dir.rename(previous)
    staging.rename(CFG.cli_dir)
    job.write(f"Installed the new CLI in {CFG.cli_dir} (previous build kept in {previous}).")
    return True


def step_restart_web(job: Job) -> bool:
    ok = job.sh(["sudo", "-n", CFG.systemctl, "restart", WEB_SERVICE], timeout=60)
    if not ok:
        job.write("Restart refused: run pi/setup.sh once to install the sudo rule for the admin page.")
        return False
    time.sleep(2)
    code, state = run([CFG.systemctl, "is-active", WEB_SERVICE])
    job.write(f"{WEB_SERVICE}: {state}")
    return state == "active"


def step_restart_admin(job: Job) -> bool:
    job.write("Restarting the admin page; reload this page in a few seconds.")
    return job.sh(["sudo", "-n", CFG.systemctl, "restart", "--no-block", ADMIN_SERVICE], timeout=30)


def make_job(action: str, options: dict) -> Job:
    rebuild = bool(options.get("rebuild", True))
    if action == "fetch":
        return Job("Check for updates", [("Fetch", step_fetch)])
    if action == "pull":
        return Job("Pull", [("Pull", step_pull)])
    if action == "update":
        steps = [("Pull", step_pull)]
        if rebuild:
            steps.append(("Rebuild the CLI if C# changed", lambda job: step_build(job)))
        steps.append(("Restart the web UI", step_restart_web))
        return Job("Pull and restart", steps)
    if action == "restart":
        return Job("Restart the web UI", [("Restart the web UI", step_restart_web)])
    if action == "build":
        return Job("Rebuild the CLI", [("Rebuild the CLI", lambda job: step_build(job, force=True)),
                                       ("Restart the web UI", step_restart_web)])
    if action == "restart-admin":
        return Job("Restart the admin page", [("Restart the admin page", step_restart_admin)])
    raise ApiError(400, f"Unknown action {action!r}.")


# --------------------------------------------------------------------------- HTTP

class ApiError(Exception):
    def __init__(self, status: int, message: str):
        super().__init__(message)
        self.status = status


class Handler(BaseHTTPRequestHandler):
    server_version = "DiscImageAdmin/1"

    def log_message(self, fmt, *args):
        pass

    def _send(self, status: int, body: bytes, ctype: str) -> None:
        self.send_response(status)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def _json(self, data, status: int = 200) -> None:
        self._send(status, json.dumps(data).encode(), "application/json")

    def _authorized(self, query: dict) -> bool:
        supplied = self.headers.get("X-Token") or (query.get("token") or [""])[0]
        return hmac.compare_digest(supplied.encode(), CFG.token.encode())

    def _handle(self, method: str) -> None:
        url = urlparse(self.path)
        query = parse_qs(url.query)
        try:
            if url.path in ("/", "/index.html"):
                return self._send(200, PAGE.encode(), "text/html; charset=utf-8")
            if not url.path.startswith("/api/"):
                raise ApiError(404, "Not found.")
            if not self._authorized(query):
                raise ApiError(401, "Missing or wrong access token.")
            name = url.path[5:]
            if method == "GET" and name == "status":
                return self._json(status())
            if method == "GET" and name == "log":
                lines = max(10, min(2000, int((query.get("lines") or ["200"])[0])))
                return self._json({"text": journal(lines)})
            if method == "GET" and name == "job":
                job = JOBS.current
                return self._json(job.summary(full=True) if job else None)
            if method == "POST" and name.startswith("action/"):
                length = int(self.headers.get("Content-Length") or 0)
                options = json.loads(self.rfile.read(length) or b"{}") if length else {}
                job = JOBS.start(make_job(name.split("/", 1)[1], options))
                return self._json(job.summary())
            raise ApiError(404, "Not found.")
        except ApiError as error:
            self._json({"error": str(error)}, error.status)
        except Exception as error:
            self._json({"error": f"{type(error).__name__}: {error}"}, 500)

    def do_GET(self):
        self._handle("GET")

    def do_POST(self):
        self._handle("POST")


PAGE = r"""<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Disc Image Studio · admin</title>
<style>
:root { --bg:#f4f4f1; --card:#fff; --ink:#1d1f22; --muted:#6b6f76; --line:#e2e2dc; --accent:#2456d6; --bad:#b3261e; --good:#1f7a3a; --warn:#9a5b00;
  font-family: system-ui, -apple-system, "Segoe UI", sans-serif; color: var(--ink); }
@media (prefers-color-scheme: dark) { :root { --bg:#141518; --card:#1d1f23; --ink:#e8e8e6; --muted:#9a9ea6; --line:#30333a; --accent:#6f95ff; --bad:#ff6b60; --good:#5ccf7e; --warn:#e6a23c; } }
* { box-sizing: border-box; } body { margin:0; background:var(--bg); }
a { color: var(--accent); }
header { padding: 14px 20px 0; } h1 { font-size: 19px; margin: 0; } h2 { font-size: 15px; margin: 0 0 10px; }
main { display:grid; grid-template-columns: repeat(auto-fit, minmax(380px, 1fr)); gap: 16px; padding: 16px 20px 40px; }
.card { background:var(--card); border:1px solid var(--line); border-radius:10px; padding:16px; min-width:0; }
.wide { grid-column: 1 / -1; }
dl { display:grid; grid-template-columns: max-content 1fr; gap: 4px 14px; margin: 0; font-size: 13px; } dt { color: var(--muted); } dd { margin:0; word-break: break-word; }
button { font: inherit; font-size: 13px; padding: 6px 12px; border-radius: 6px; border: 1px solid var(--line); background: var(--bg); color: var(--ink); cursor: pointer; }
button.primary { background: var(--accent); border-color: var(--accent); color: #fff; } button:disabled { opacity: .5; cursor: default; }
.row { display:flex; flex-wrap:wrap; gap: 8px 12px; align-items:center; margin: 10px 0; }
label { font-size: 13px; display:inline-flex; gap:6px; align-items:center; }
pre { background: #111; color: #ddd; padding: 10px; border-radius: 8px; font-size: 12px; overflow: auto; max-height: 420px; white-space: pre-wrap; word-break: break-word; margin: 0; }
.muted { color: var(--muted); font-size: 13px; } .good { color: var(--good); } .bad { color: var(--bad); } .warn { color: var(--warn); }
ul { margin: 4px 0; padding-left: 18px; font-size: 13px; } code { font-size: 12px; }
#login { max-width: 420px; margin: 60px auto; } input[type=checkbox] { width: auto; } #tokenInput { font: inherit; padding: 6px; width: 100%; border:1px solid var(--line); border-radius:6px; background:var(--bg); color:var(--ink); }
</style></head>
<body>
<header><h1>Disc Image Studio · admin</h1><p class="muted" id="sub"></p></header>
<div id="login" class="card" hidden>
  <h2>Access token</h2><p class="muted">The same token as the web UI (in the work folder's <code>token</code> file).</p>
  <input id="tokenInput" autocomplete="off"><div class="row"><button class="primary" id="tokenGo">Open</button></div>
</div>
<main id="app" hidden>
  <div class="card">
    <h2>Code</h2>
    <dl id="code"></dl>
    <div id="incoming"></div>
    <div class="row">
      <button id="fetch">Check for updates</button>
      <button id="update" class="primary">Pull and restart</button>
      <label><input type="checkbox" id="rebuild" checked> Rebuild the CLI when C# changed</label>
    </div>
  </div>
  <div class="card">
    <h2>Web UI service</h2>
    <dl id="svc"></dl>
    <div class="row">
      <button id="restart">Restart the web UI</button>
      <button id="build">Rebuild the CLI now</button>
      <button id="restartAdmin">Restart this admin page</button>
    </div>
    <p class="muted" id="webLink"></p>
  </div>
  <div class="card wide">
    <h2 id="jobTitle">Last action</h2>
    <pre id="jobLog">Nothing run yet.</pre>
  </div>
  <div class="card wide">
    <div class="row" style="margin-top:0"><h2 style="margin:0">Web UI log</h2>
      <button id="logRefresh">Refresh</button><label><input type="checkbox" id="logFollow" checked> Follow</label></div>
    <pre id="log"></pre>
  </div>
</main>
<script>
"use strict";
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
let token = new URLSearchParams(location.hash.slice(1)).get("token") || localStorage.getItem("discimageAdminToken") || "";
async function api(method, path, body) {
  const r = await fetch("/api/" + path, { method, headers: { "X-Token": token, "Content-Type": "application/json" }, body: body ? JSON.stringify(body) : undefined });
  const data = await r.json().catch(() => ({}));
  if (r.status === 401) { showLogin(); throw new Error("token"); }
  if (!r.ok) throw new Error(data.error || r.statusText);
  return data;
}
function showLogin() { $("app").hidden = true; $("login").hidden = false; }
$("tokenGo").onclick = () => { token = $("tokenInput").value.trim(); try { localStorage.setItem("discimageAdminToken", token); } catch {} start(); };
const ago = (s) => s == null ? "never" : s < 90 ? `${Math.round(s)} s ago` : s < 5400 ? `${Math.round(s / 60)} min ago` : `${Math.round(s / 3600)} h ago`;
const dl = (rows) => rows.filter(([, v]) => v !== "" && v != null).map(([k, v]) => `<dt>${k}</dt><dd>${v}</dd>`).join("");
let running = false;
async function refresh() {
  const s = await api("GET", "status");
  $("sub").textContent = s.repo;
  const behind = s.behind == null ? "unknown (check for updates)" : s.behind === 0 ? '<span class="good">up to date</span>' : `<span class="warn">${s.behind} new commit${s.behind === 1 ? "" : "s"}</span>`;
  $("code").innerHTML = dl([
    ["Branch", esc(s.branch) + (s.upstream ? ` <span class="muted">tracking ${esc(s.upstream)}</span>` : "")],
    ["Current", s.head ? `<code>${esc(s.head.hash)}</code> ${esc(s.head.subject)} <span class="muted">(${esc(s.head.when)})</span>` : ""],
    ["Updates", behind + ` <span class="muted">· checked ${ago(s.fetchedAgo)}</span>`],
    ["Ahead", s.ahead ? `<span class="warn">${s.ahead} local commit${s.ahead === 1 ? "" : "s"} not pushed</span>` : ""],
    ["Local changes", s.dirty.length ? `<span class="warn">${s.dirty.length} file${s.dirty.length === 1 ? "" : "s"}: ${esc(s.dirty.slice(0, 6).join(", "))}</span>` : ""],
    ["CLI build", !s.cli.exists ? '<span class="bad">not built</span>' : s.cli.stale === true ? '<span class="warn">older than the C# code: rebuild</span>'
      : s.cli.stale === false ? `<span class="good">current</span> <span class="muted">${s.cli.built ? `(built from ${esc(s.cli.built.slice(0, 7))})` : "(built after the last C# change)"}</span>` : '<span class="muted">unknown</span>'],
    ["Admin page", s.adminStale ? '<span class="warn">updated: press “Restart this admin page”</span>' : ""],
  ]);
  $("incoming").innerHTML = s.incoming.length ? `<p class="muted">Incoming:</p><ul>${s.incoming.map((c) => `<li><code>${esc(c.hash)}</code> ${esc(c.subject)} <span class="muted">${esc(c.when)}</span></li>`).join("")}</ul>` : "";
  const sv = s.service, active = sv.ActiveState === "active";
  $("svc").innerHTML = dl([
    ["State", `<span class="${active ? "good" : "bad"}">${esc(sv.ActiveState || "unknown")}</span> (${esc(sv.SubState || "")})`],
    ["Since", esc(sv.ActiveEnterTimestamp || "")], ["PID", sv.MainPID && sv.MainPID !== "0" ? esc(sv.MainPID) : ""],
  ]);
  $("webLink").innerHTML = `Web UI: <a href="http://${location.hostname}:${s.webPort}/#token=${encodeURIComponent(token)}" target="_blank">http://${esc(location.hostname)}:${s.webPort}</a>`;
  running = s.job && s.job.state === "running";
  for (const id of ["fetch", "update", "restart", "build", "restartAdmin"]) $(id).disabled = running;
}
async function refreshJob() {
  const j = await api("GET", "job");
  if (!j) return;
  $("jobTitle").innerHTML = `${esc(j.title)} · <span class="${j.state === "done" ? "good" : j.state === "failed" ? "bad" : "warn"}">${j.state}</span>`;
  const pre = $("jobLog"), atEnd = pre.scrollTop + pre.clientHeight >= pre.scrollHeight - 20;
  pre.textContent = j.log.join("\n");
  if (atEnd) pre.scrollTop = pre.scrollHeight;
  running = j.state === "running";
}
async function refreshLog() {
  const r = await api("GET", "log?lines=300"), pre = $("log"), atEnd = pre.scrollTop + pre.clientHeight >= pre.scrollHeight - 20;
  pre.textContent = r.text || "(empty)";
  if (atEnd) pre.scrollTop = pre.scrollHeight;
}
async function act(action, confirmText) {
  if (confirmText && !confirm(confirmText)) return;
  try { await api("POST", "action/" + action, { rebuild: $("rebuild").checked }); running = true; await refreshJob(); await refresh(); }
  catch (e) { if (e.message !== "token") alert(e.message); }
}
$("fetch").onclick = () => act("fetch");
$("update").onclick = () => act("update", "Pull the latest code and restart the web UI? A burn in progress would be interrupted.");
$("restart").onclick = () => act("restart", "Restart the web UI? A burn in progress would be interrupted.");
$("build").onclick = () => act("build", "Rebuild the CLI (several minutes) and restart the web UI?");
$("restartAdmin").onclick = () => act("restart-admin");
$("logRefresh").onclick = () => refreshLog();
let timer = null;
async function start() {
  try { await refresh(); } catch (e) { if (e.message === "token") return; throw e; }
  $("login").hidden = true; $("app").hidden = false;
  if (location.hash.includes("token=")) { try { localStorage.setItem("discimageAdminToken", token); } catch {} history.replaceState(null, "", location.pathname); }
  await refreshJob(); await refreshLog();
  clearInterval(timer);
  let tick = 0;
  timer = setInterval(async () => {
    tick++;
    try {
      if (running) { await refreshJob(); if (!running) await refresh(); }
      if (tick % 5 === 0) await refresh();
      if ($("logFollow").checked && tick % 3 === 0) await refreshLog();
    } catch {}
  }, 1000);
}
if (token) start(); else showLogin();
</script>
</body></html>
"""


def main(argv=None) -> None:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--repo", default=str(Path(__file__).resolve().parent.parent))
    parser.add_argument("--work", default="~/dis-work", help="web UI work folder (for the shared access token)")
    parser.add_argument("--cli-dir", default="~/dis", help="folder of the published CLI")
    parser.add_argument("--dotnet-root", default="~/.dotnet")
    parser.add_argument("--systemctl", default=shutil.which("systemctl") or "/usr/bin/systemctl")
    parser.add_argument("--host", default="0.0.0.0")
    parser.add_argument("--port", type=int, default=8081)
    parser.add_argument("--web-port", type=int, default=8080, help="web UI port, for the link")
    args = parser.parse_args(argv)
    CFG.repo = Path(args.repo).expanduser().resolve()
    CFG.work = Path(args.work).expanduser()
    CFG.cli_dir = Path(args.cli_dir).expanduser()
    CFG.dotnet_root = Path(args.dotnet_root).expanduser()
    CFG.systemctl = args.systemctl
    CFG.token = load_token(CFG.work)
    CFG.web_port = args.web_port
    # Never wait for a password or passphrase prompt that nobody can answer.
    os.environ.setdefault("GIT_TERMINAL_PROMPT", "0")
    os.environ.setdefault("GIT_SSH_COMMAND", "ssh -o BatchMode=yes")
    server = ThreadingHTTPServer((args.host, args.port), Handler)
    print(f"Admin page on port {args.port} for {CFG.repo}. Open http://<pi-address>:{args.port}/#token={CFG.token}", flush=True)
    server.serve_forever()


if __name__ == "__main__":
    main()
