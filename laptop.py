#!/usr/bin/env python3
"""EggplantCare AI: run the whole system with THIS laptop as the model server.

Run from the eggplantcare-backend folder (Windows PowerShell, macOS or Linux):

    python laptop.py check     check everything; fixes small config mistakes by itself
    python laptop.py bundle    put the real thesis model (Drive zip / downloaded files) into inference-service/bundle
    python laptop.py local     run everything on this laptop: model + API + web + admin   (Ctrl+C stops all)
    python laptop.py deploy    publish API (Cloudflare Worker) + web + admin (Cloudflare Pages)
    python laptop.py online    the published site uses the model running on this laptop   (Ctrl+C stops)
    python laptop.py local --online    both at the same time
    python laptop.py status    which version runs here and on the live site
    python laptop.py check-admins   can the Admins tab add/remove admins?
    python laptop.py rollback  go back to the code before the last update (settings stay), then deploy

Only the Python standard library is used. The frontend folder is expected next to this one
(../eggplantcare-frontend); use --frontend PATH or the EGGPLANT_FRONTEND variable otherwise.
"""
from __future__ import annotations

import argparse
import collections
import json
import os
import re
import secrets
import shutil
import socket
import subprocess
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
import webbrowser
import zipfile
from pathlib import Path

WINDOWS = os.name == "nt"
ROOT = Path(__file__).resolve().parent
INF = ROOT / "inference-service"
WORKER = ROOT / "worker"
BUNDLE = INF / "bundle"
DUMMY_BUNDLE = INF / "bundle-dummy"
STATE_DIR = ROOT / ".laptop"
STATE_FILE = STATE_DIR / "state.json"
LOG_DIR = STATE_DIR / "logs"
TOKEN_FILE = Path(os.environ.get("EGGPLANT_TOKEN_FILE", str(Path.home() / "bi-ede-inference-token.txt")))

WEB_PROJECT = "eggplantcare-web"
ADMIN_PROJECT = "eggplantcare-admin"
APP_RELEASE = "9.4.0"
BUILD_TAG = f"eggplantcare-app-{APP_RELEASE}"  # also in frontend packages/shared/src/version.ts
BACKUP_DIR_NAME = "_backups"
PORT_MODEL, PORT_API, PORT_WEB, PORT_ADMIN = 7860, 8787, 5173, 5174
LOCAL_ORIGINS = [f"http://localhost:{PORT_WEB}", f"http://localhost:{PORT_ADMIN}"]
LOCAL_PREDICT_URL = f"http://127.0.0.1:{PORT_MODEL}/predict"
LOCAL_API_URL = f"http://localhost:{PORT_API}"

ANSI = re.compile(r"\x1b\[[0-9;?]*[ -/]*[@-~]")
ERRORISH = re.compile(r"error|exception|traceback|failed|fatal|refused|denied|\bERR\b|✘", re.I)
TUNNEL_URL = re.compile(r"https://(?!api\.)[a-z0-9-]+\.trycloudflare\.com")
WORKERS_DEV_URL = re.compile(r"https://[a-z0-9-]+\.[a-z0-9-]+\.workers\.dev")

try:  # never crash on odd characters in a Windows console
    sys.stdout.reconfigure(errors="replace")
    sys.stderr.reconfigure(errors="replace")
except Exception:  # noqa: BLE001
    pass


class Stop(Exception):
    """A problem the user must fix; the message says how."""


# ---------------------------------------------------------------- printing
def say(msg: str = "") -> None:
    print(msg, flush=True)


def ok(msg: str) -> None:
    say(f"  [OK] {msg}")


def warn(msg: str) -> None:
    say(f"  [!!] {msg}")


def bad(msg: str) -> None:
    say(f"  [XX] {msg}")


def step(msg: str) -> None:
    say(f"\n== {msg}")


# ---------------------------------------------------------------- small helpers
def frontend_dir(arg: str | None) -> Path:
    raw = arg or os.environ.get("EGGPLANT_FRONTEND") or str(ROOT.parent / "eggplantcare-frontend")
    return Path(raw).resolve()


def load_state() -> dict:
    try:
        return json.loads(STATE_FILE.read_text(encoding="utf-8"))
    except Exception:  # noqa: BLE001
        return {}


def save_state(**updates) -> None:
    STATE_DIR.mkdir(parents=True, exist_ok=True)
    state = load_state()
    state.update(updates)
    STATE_FILE.write_text(json.dumps(state, indent=2), encoding="utf-8")


def valid_http_url(value: str) -> bool:
    try:
        parts = urllib.parse.urlsplit(value.strip())
        if parts.scheme not in ("http", "https") or not parts.hostname:
            return False
        parts.port  # noqa: B018  (raises ValueError for "8787cd")
        return " " not in value.strip()
    except ValueError:
        return False


def http_get(url: str, timeout: float = 5.0) -> tuple[int, dict | str]:
    req = urllib.request.Request(url, headers={"Accept": "application/json, text/html;q=0.9, */*;q=0.8", "User-Agent": "eggplantcare-laptop"})
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            body = resp.read().decode("utf-8", "replace")
            status = resp.status
    except urllib.error.HTTPError as exc:
        body, status = exc.read().decode("utf-8", "replace"), exc.code
    except Exception as exc:  # noqa: BLE001
        return 0, f"{type(exc).__name__}: {exc}"
    try:
        return status, json.loads(body)
    except ValueError:
        return status, body


def port_open(port: int) -> bool:
    for host in ("127.0.0.1", "::1"):
        family = socket.AF_INET6 if ":" in host else socket.AF_INET
        try:
            with socket.socket(family, socket.SOCK_STREAM) as s:
                s.settimeout(0.4)
                if s.connect_ex((host, port)) == 0:
                    return True
        except OSError:
            continue
    return False


def venv_python() -> Path:
    return INF / ".venv" / ("Scripts/python.exe" if WINDOWS else "bin/python")


def node_bin() -> str:
    found = shutil.which("node")
    if not found:
        raise Stop("Node.js pawa jacche na. https://nodejs.org theke LTS install koro, tarpor notun PowerShell khulo.")
    return found


def wrangler_cmd() -> list[str]:
    js = WORKER / "node_modules" / "wrangler" / "bin" / "wrangler.js"
    if not js.is_file():
        raise Stop("worker er wrangler install nai. Chalao:  python laptop.py check")
    return [node_bin(), str(js)]


def find_vite(app_dir: Path) -> Path | None:
    direct = app_dir / "node_modules" / "vite" / "bin" / "vite.js"
    if direct.is_file():
        return direct
    store = app_dir.parent.parent / "node_modules" / ".pnpm"
    hits = sorted(store.glob("vite@*/node_modules/vite/bin/vite.js")) if store.is_dir() else []
    return hits[-1] if hits else None


def find_cloudflared() -> str | None:
    found = shutil.which("cloudflared")
    if found:
        return found
    if WINDOWS:
        local = Path(os.environ.get("LOCALAPPDATA", ""))
        candidates = [Path(r"C:\Program Files (x86)\cloudflared\cloudflared.exe"),
                      Path(r"C:\Program Files\cloudflared\cloudflared.exe"),
                      local / "Microsoft" / "WinGet" / "Links" / "cloudflared.exe"]
        candidates += sorted((local / "Microsoft" / "WinGet" / "Packages").glob("Cloudflare.cloudflared*/cloudflared*.exe"))
        for c in candidates:
            if c.is_file():
                return str(c)
    return None


def run(cmd: list[str], cwd: Path, *, capture: bool = False, echo: bool = True, stdin_text: str | None = None,
        env: dict | None = None, check: bool = True) -> tuple[int, str]:
    """Runs a command; with capture=True its output is shown live AND returned."""
    if not capture:
        proc = subprocess.run(cmd, cwd=str(cwd), env=env, input=stdin_text, text=stdin_text is not None)
        if check and proc.returncode != 0:
            raise Stop(f"Command fail holo ({proc.returncode}): {' '.join(Path(c).name if i == 0 else c for i, c in enumerate(cmd))}")
        return proc.returncode, ""
    proc = subprocess.Popen(cmd, cwd=str(cwd), env=env, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                            stdin=subprocess.PIPE if stdin_text is not None else None)
    if stdin_text is not None:
        assert proc.stdin is not None
        proc.stdin.write(stdin_text.encode())
        proc.stdin.close()
    out: list[str] = []
    assert proc.stdout is not None
    for raw in iter(proc.stdout.readline, b""):
        line = ANSI.sub("", raw.decode("utf-8", "replace").rstrip())
        out.append(line)
        if echo:
            say(f"     {line}")
    code = proc.wait()
    text = "\n".join(out)
    if check and code != 0:
        raise Stop(f"Command fail holo ({code}). Upore output ta dekho.")
    return code, text


# ---------------------------------------------------------------- .env / .dev.vars files
def _unquote(value: str) -> str:
    value = value.strip()
    if len(value) >= 2 and value[0] == value[-1] and value[0] in "\"'":
        return value[1:-1]
    if " #" in value:
        value = value.split(" #", 1)[0].rstrip()
    return value


def parse_env(text: str) -> list[tuple[str, str, int, int]]:
    """(key, value, first_line, last_line) for every assignment; quoted values may span lines."""
    lines = text.splitlines()
    entries: list[tuple[str, str, int, int]] = []
    i = 0
    while i < len(lines):
        stripped = lines[i].strip()
        if not stripped or stripped.startswith("#") or "=" not in stripped:
            i += 1
            continue
        key, value = stripped.split("=", 1)
        key = key.strip().removeprefix("export ").strip()
        value = value.strip()
        start = i
        if value[:1] in ("\"", "'") and (len(value) == 1 or not value.endswith(value[0])):
            quote, parts = value[0], [value]
            while i + 1 < len(lines):
                i += 1
                parts.append(lines[i])
                if lines[i].rstrip().endswith(quote):
                    break
            value = "\n".join(parts)
        entries.append((key, _unquote(value), start, i))
        i += 1
    return entries


def env_values(path: Path) -> dict[str, str]:
    if not path.is_file():
        return {}
    return {k: v for k, v, _, _ in parse_env(path.read_text(encoding="utf-8-sig"))}


def env_duplicates(path: Path) -> list[str]:
    seen = collections.Counter(k for k, _, _, _ in parse_env(path.read_text(encoding="utf-8-sig")))
    return [k for k, n in seen.items() if n > 1]


def set_env_value(path: Path, key: str, value: str) -> None:
    """Sets KEY=value once (removes duplicates), keeping every other line as it was."""
    text = ""
    if path.is_file():
        with open(path, encoding="utf-8-sig", newline="") as f:
            text = f.read()
    newline = "\r\n" if "\r\n" in text else "\n"
    lines = text.splitlines()
    spans = [(a, b) for k, _, a, b in parse_env(text) if k == key]
    new_line = f"{key}={value}"
    if spans:
        first = spans[0][0]
        drop = {n for a, b in spans for n in range(a, b + 1)}
        out = []
        for n, line in enumerate(lines):
            if n == first:
                out.append(new_line)
            elif n not in drop:
                out.append(line)
    else:
        out = lines + [new_line]
    with open(path, "w", encoding="utf-8", newline="") as f:
        f.write(newline.join(out) + newline)


def set_toml_var(text: str, key: str, value: str) -> str:
    pattern = re.compile(rf'^({re.escape(key)}\s*=\s*)".*"\s*$', re.M)
    if pattern.search(text):
        return pattern.sub(lambda m: f'{m.group(1)}"{value}"', text, count=1)
    return text.replace("[vars]\n", f'[vars]\n{key} = "{value}"\n', 1)


def get_toml_var(text: str, key: str) -> str | None:
    m = re.search(rf'^{re.escape(key)}\s*=\s*"(.*)"\s*$', text, re.M)
    return m.group(1) if m else None


def inference_token() -> str:
    """One strong shared secret for the model server, the local Worker and the published Worker."""
    if TOKEN_FILE.is_file() and TOKEN_FILE.read_text(encoding="utf-8").strip():
        return TOKEN_FILE.read_text(encoding="utf-8").strip()
    token = secrets.token_urlsafe(36)
    TOKEN_FILE.write_text(token + "\n", encoding="utf-8")
    ok(f"Notun model token banano holo: {TOKEN_FILE}")
    return token


# ---------------------------------------------------------------- checks
class Report:
    def __init__(self) -> None:
        self.errors: list[str] = []

    def error(self, msg: str) -> None:
        bad(msg)
        self.errors.append(msg)


def check_python(rep: Report, *, install: bool = True) -> None:
    step("Model server (Python)")
    vpy = venv_python()
    if not vpy.is_file():
        if not install:
            rep.error("inference-service\\.venv nai.")
            return
        warn("inference-service\\.venv nai, banacchi...")
        run([sys.executable, "-m", "venv", str(INF / ".venv")], INF)
    probe = [str(vpy), "-c", "import onnxruntime, fastapi, uvicorn, numpy, PIL; print(onnxruntime.__version__)"]
    if subprocess.run(probe, cwd=str(INF), capture_output=True).returncode != 0:
        if not install:
            rep.error("Python package missing (onnxruntime/fastapi/...).")
            return
        warn("Python package install korchi (ekbar e, internet lagbe)...")
        run([str(vpy), "-m", "pip", "install", "-r", "requirements.txt"], INF)
    ok(f"Python packages ready ({vpy.relative_to(ROOT)})")


def validate_bundle(path: Path, allow_dummy: bool) -> dict:
    code = ("import json; from app.bundle import load_bundle; "
            f"b = load_bundle({str(path)!r}, allow_dummy={allow_dummy}); "
            "print('BUNDLE=' + json.dumps({'id': b.bundle_id, 'dummy': b.dummy, 'profiles': list(b.profiles), "
            "'members': [m.name for m in b.members]}))")
    proc = subprocess.run([str(venv_python()), "-c", code], cwd=str(INF), capture_output=True, text=True,
                          encoding="utf-8", errors="replace")
    for line in proc.stdout.splitlines():
        if line.startswith("BUNDLE="):
            return json.loads(line[len("BUNDLE="):])
    tail = (proc.stderr or proc.stdout).strip().splitlines()[-1:] or ["unknown error"]
    raise Stop(f"Model bundle thik nai: {tail[0]}")


def check_bundle(rep: Report, *, dummy: bool = False, auto_setup: bool = True) -> dict | None:
    step("Model bundle")
    if dummy:
        info = validate_bundle(DUMMY_BUNDLE, allow_dummy=True)
        warn(f"DUMMY model use hocche ({info['id']}) -- result er kono mane nai, shudhu test er jonno")
        return info
    if not (BUNDLE / "model_manifest.json").is_file():
        if auto_setup and find_bundle_source():
            setup_bundle(None)
        else:
            rep.error("Real model nai. Drive theke app_bundle_T3_seed42.zip Downloads e namao, tarpor:  python laptop.py bundle")
            return None
    try:
        info = validate_bundle(BUNDLE, allow_dummy=False)
    except Stop as exc:
        rep.error(str(exc) + "  ->  abar  python laptop.py bundle  chalao")
        return None
    ok(f"Real model: {info['id']}  (profiles: {', '.join(info['profiles'])})")
    return info


def check_worker(rep: Report, *, fix: bool = True) -> None:
    step("API (Cloudflare Worker) local settings: worker\\.dev.vars")
    errors_before = len(rep.errors)
    if not (WORKER / "node_modules" / "wrangler").is_dir():
        if fix:
            npm = shutil.which("npm")
            if not npm:
                rep.error("npm pawa jacche na (Node.js install koro).")
                return
            warn("worker er npm package install korchi...")
            run([npm, "install"], WORKER)
        else:
            rep.error("worker\\node_modules nai (npm install).")
    dev_vars = WORKER / ".dev.vars"
    if not dev_vars.is_file():
        rep.error("worker\\.dev.vars nai. .dev.vars.example copy kore Firebase service account er email ar private key boshao.")
        return
    v = env_values(dev_vars)
    for dup in env_duplicates(dev_vars):
        warn(f".dev.vars e {dup} duibar ache -- ekta rakhchi")
        if fix:
            set_env_value(dev_vars, dup, v[dup])
    project = v.get("FIREBASE_PROJECT_ID", "")
    if not project or project.startswith("replace"):
        rep.error(".dev.vars e FIREBASE_PROJECT_ID nai")
    else:
        ok(f"Firebase project: {project}")
    if "@" not in v.get("FIREBASE_CLIENT_EMAIL", ""):
        rep.error(".dev.vars e FIREBASE_CLIENT_EMAIL thik nai (service account er client_email)")
    if "PRIVATE KEY" not in v.get("FIREBASE_PRIVATE_KEY", ""):
        rep.error(".dev.vars e FIREBASE_PRIVATE_KEY thik nai (JSON file er private_key)")
    if not valid_http_url(v.get("AI_INFERENCE_URL", "")):
        warn(f"AI_INFERENCE_URL bhul chilo ({v.get('AI_INFERENCE_URL', '')!r}) -> {LOCAL_PREDICT_URL}")
        if fix:
            set_env_value(dev_vars, "AI_INFERENCE_URL", LOCAL_PREDICT_URL)
    origins = [o.strip() for o in v.get("ALLOWED_ORIGINS", "").split(",") if o.strip()]
    missing = [o for o in LOCAL_ORIGINS if o not in origins]
    if missing:
        warn(f"ALLOWED_ORIGINS e {', '.join(missing)} chilo na -> add korchi")
        if fix:
            set_env_value(dev_vars, "ALLOWED_ORIGINS", ",".join(origins + missing))
    if fix:
        token = inference_token()
        if v.get("AI_INFERENCE_TOKEN") != token:
            set_env_value(dev_vars, "AI_INFERENCE_TOKEN", token)
            ok("AI_INFERENCE_TOKEN ke model server er token er sathe mileye dilam")
    if len(rep.errors) == errors_before:
        ok(".dev.vars thik ache")


def check_frontend(rep: Report, front: Path, *, fix: bool = True) -> None:
    step(f"Web + admin settings: {front.name}\\.env")
    if not front.is_dir():
        rep.error(f"Frontend folder pawa jay nai: {front}  (--frontend diye path dao)")
        return
    if not (front / "node_modules").is_dir():
        pnpm = shutil.which("pnpm")
        if fix and pnpm:
            warn("frontend er package install korchi (pnpm install)...")
            run([pnpm, "install"], front)
        else:
            rep.error("frontend\\node_modules nai. Chalao:  npm install -g pnpm@9.15.0  tarpor  pnpm install")
    env_file = front / ".env"
    if not env_file.is_file():
        rep.error(".env nai. .env.example copy kore Firebase web config boshao.")
        return
    v = env_values(env_file)
    api = v.get("VITE_API_BASE_URL", "")
    if not valid_http_url(api):
        warn(f"VITE_API_BASE_URL bhul chilo ({api!r}) -> {LOCAL_API_URL}")
        if fix:
            set_env_value(env_file, "VITE_API_BASE_URL", LOCAL_API_URL)
    else:
        ok(f"VITE_API_BASE_URL = {api}")
    for key in ("VITE_FIREBASE_API_KEY", "VITE_FIREBASE_AUTH_DOMAIN", "VITE_FIREBASE_PROJECT_ID", "VITE_FIREBASE_APP_ID"):
        if not v.get(key) or v[key].startswith("replace"):
            rep.error(f".env e {key} nai")
    worker_project = env_values(WORKER / ".dev.vars").get("FIREBASE_PROJECT_ID")
    if worker_project and v.get("VITE_FIREBASE_PROJECT_ID") and worker_project != v["VITE_FIREBASE_PROJECT_ID"]:
        rep.error(f"Firebase project mile na: .env = {v['VITE_FIREBASE_PROJECT_ID']}, .dev.vars = {worker_project}")
    for app in ("web", "admin"):
        if (front / "node_modules").is_dir() and not find_vite(front / "apps" / app):
            rep.error(f"apps/{app} er vite pawa jacche na (frontend folder e pnpm install chalao)")


def cmd_check(args) -> int:
    rep = Report()
    front = frontend_dir(args.frontend)
    check_python(rep)
    check_bundle(rep, dummy=args.dummy)
    check_worker(rep)
    check_frontend(rep, front)
    step("Online mode er jonno (optional)")
    if find_cloudflared():
        ok("cloudflared ache")
    else:
        warn("cloudflared nai. Online mode lagle:  winget install --id Cloudflare.cloudflared -e")
    state = load_state()
    if state.get("worker_url"):
        ok(f"Deploy kora ache: {state.get('web_url')} | API {state['worker_url']}")
    else:
        warn("Ekhono deploy hoy nai (python laptop.py deploy)")
    say()
    if rep.errors:
        say(f"{len(rep.errors)} ta jinish thik korte hobe (upore [XX] dekho).")
        return 1
    say("Shob thik ache. Local e chalate:  python laptop.py local")
    return 0


# ---------------------------------------------------------------- bundle setup
def search_dirs() -> list[Path]:
    home = Path.home()
    dirs = [home / "Downloads", home / "Desktop", home / "OneDrive" / "Downloads", home / "OneDrive" / "Desktop", Path.cwd()]
    return [d for d in dirs if d.is_dir()]


def find_bundle_source() -> Path | None:
    zips: list[Path] = []
    for d in search_dirs():
        zips += [p for p in d.glob("*.zip") if "app_bundle" in p.name.lower()]
    if zips:
        return max(zips, key=lambda p: p.stat().st_mtime)
    for d in search_dirs():
        if (d / "model_manifest.json").is_file():
            return d / "model_manifest.json"
    return None


def setup_bundle(source: str | None) -> dict:
    step("Real model bundle boshano")
    src = Path(source).expanduser().resolve() if source else find_bundle_source()
    if not src or not src.exists():
        raise Stop("app_bundle zip pawa jay nai. Google Drive -> My Drive -> BI-EDE_Research -> app_bundle_T3_seed42.zip "
                   "Download koro (Downloads folder e), tarpor abar chalao. Onno jaygay thakle:  python laptop.py bundle \"FULL\\PATH\\file.zip\"")
    say(f"  Source: {src}")
    staging = INF / ".bundle_incoming"
    shutil.rmtree(staging, ignore_errors=True)
    staging.mkdir(parents=True)
    try:
        if src.suffix.lower() == ".zip":
            with zipfile.ZipFile(src) as zf:
                for name in zf.namelist():
                    if name.startswith(("/", "\\")) or ".." in Path(name).parts:
                        raise Stop(f"zip e onnirapod path: {name}")
                say(f"  Extract korchi ({src.stat().st_size / 1e6:.0f} MB)...")
                zf.extractall(staging)
            manifests = sorted(staging.rglob("model_manifest.json"), key=lambda p: len(p.parts))
            if not manifests:
                raise Stop("zip er bhitore model_manifest.json nai -- bhul zip?")
            src_dir = manifests[0].parent
        else:  # loose files: model_manifest.json next to the .onnx files
            manifest_path = src if src.name == "model_manifest.json" else src / "model_manifest.json"
            manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
            src_dir = staging
            shutil.copy2(manifest_path, staging / "model_manifest.json")
            for m in manifest.get("members", []):
                f = manifest_path.parent / m["file"]
                if not f.is_file():
                    raise Stop(f"{m['file']} pawa jay nai {manifest_path.parent} e")
                shutil.copy2(f, staging / m["file"])
        info = validate_bundle(src_dir, allow_dummy=False)
        BUNDLE.mkdir(exist_ok=True)
        for child in BUNDLE.iterdir():
            if child.name != "README.md":
                shutil.rmtree(child) if child.is_dir() else child.unlink()
        for child in src_dir.iterdir():
            if child.name not in ("README.md", ".cache", ".gitattributes"):
                shutil.move(str(child), str(BUNDLE / child.name))
    finally:
        shutil.rmtree(staging, ignore_errors=True)
    info = validate_bundle(BUNDLE, allow_dummy=False)
    ok(f"Model ready: {info['id']}  ({', '.join(info['members'])})")
    return info


def cmd_bundle(args) -> int:
    rep = Report()
    check_python(rep)
    setup_bundle(args.path)
    say("\nEkhon chalao:  python laptop.py local")
    return 0


# ---------------------------------------------------------------- running services
class Service:
    def __init__(self, name: str, cmd: list[str], cwd: Path, env: dict | None = None, on_line=None):
        self.name, self.cmd, self.cwd, self.env, self.on_line = name, cmd, cwd, env, on_line
        self.proc: subprocess.Popen | None = None
        self.tail: collections.deque[str] = collections.deque(maxlen=25)
        self.verbose = True
        self.reused = False

    def start(self) -> None:
        LOG_DIR.mkdir(parents=True, exist_ok=True)
        log = open(LOG_DIR / f"{self.name}.log", "w", encoding="utf-8")
        env = dict(self.env or os.environ)
        env.update({"NO_COLOR": "1", "FORCE_COLOR": "0", "PYTHONUNBUFFERED": "1", "PYTHONIOENCODING": "utf-8"})
        kwargs: dict = {} if WINDOWS else {"start_new_session": True}
        self.proc = subprocess.Popen(self.cmd, cwd=str(self.cwd), env=env, stdin=subprocess.DEVNULL,
                                     stdout=subprocess.PIPE, stderr=subprocess.STDOUT, **kwargs)
        threading.Thread(target=self._pump, args=(log,), daemon=True).start()

    def _pump(self, log) -> None:
        assert self.proc and self.proc.stdout
        for raw in iter(self.proc.stdout.readline, b""):
            line = ANSI.sub("", raw.decode("utf-8", "replace").rstrip())
            if not line.strip():
                continue
            self.tail.append(line)
            log.write(line + "\n")
            log.flush()
            if self.on_line:
                self.on_line(line)
            if self.verbose or ERRORISH.search(line):
                say(f"  [{self.name}] {line}")
        log.close()

    def alive(self) -> bool:
        return self.reused or (self.proc is not None and self.proc.poll() is None)

    def stop(self) -> None:
        if not self.proc or self.proc.poll() is not None:
            return
        if WINDOWS:
            subprocess.run(["taskkill", "/PID", str(self.proc.pid), "/T", "/F"], capture_output=True)
        else:
            import signal
            try:
                os.killpg(os.getpgid(self.proc.pid), signal.SIGTERM)
            except ProcessLookupError:
                pass
        try:
            self.proc.wait(timeout=10)
        except subprocess.TimeoutExpired:
            self.proc.kill()


def model_health() -> tuple[bool, str, dict]:
    status, body = http_get(f"http://127.0.0.1:{PORT_MODEL}/health", timeout=3)
    if status == 200 and isinstance(body, dict):
        return True, body.get("bundleId", "?"), body
    return False, str(body)[:120], {}


def wait_for(label: str, probe, services: list[Service], timeout: float) -> object:
    deadline = time.time() + timeout
    while time.time() < deadline:
        result = probe()
        if result:
            return result
        for s in services:
            if not s.alive():
                say("\n".join(f"  [{s.name}] {line}" for line in s.tail))
                raise Stop(f"{s.name} bondho hoye gelo (upore shesh line gula dekho). Log: {LOG_DIR / (s.name + '.log')}")
        time.sleep(1)
    raise Stop(f"{label} {int(timeout)} second e ready holo na. Log: {LOG_DIR}")


def model_service(dummy: bool, token: str) -> Service:
    env = {k: v for k, v in os.environ.items() if k not in ("HF_BUNDLE_REPO", "HF_TOKEN", "ALLOW_NO_TOKEN")}
    env.update({"MODEL_BUNDLE_DIR": str(DUMMY_BUNDLE if dummy else BUNDLE), "INFERENCE_TOKEN": token})
    if dummy:
        env["ALLOW_DUMMY_BUNDLE"] = "1"
    else:
        env.pop("ALLOW_DUMMY_BUNDLE", None)
    cmd = [str(venv_python()), "-m", "uvicorn", "app.main:app", "--host", "127.0.0.1", "--port", str(PORT_MODEL),
           "--workers", "1"]
    return Service("model", cmd, INF, env)


def model_accepts_token(token: str) -> bool:
    req = urllib.request.Request(f"http://127.0.0.1:{PORT_MODEL}/predict", data=b"{}", method="POST",
                                 headers={"Content-Type": "application/json", "X-Inference-Token": token})
    try:
        urllib.request.urlopen(req, timeout=5)
        return True
    except urllib.error.HTTPError as exc:
        return exc.code != 401  # 400 = token accepted, body rejected
    except Exception:  # noqa: BLE001
        return False


def reuse_or_fail(name: str, port: int, healthy: bool, hint: str) -> bool:
    """True = a healthy copy is already running on that port, so use it."""
    if not port_open(port):
        return False
    if healthy:
        ok(f"{name} age thekei chalche (port {port}) -- oitai use korchi")
        return True
    raise Stop(f"Port {port} e onno kichu chalche. {hint}")


def update_worker_secrets(values: dict[str, str]) -> None:
    STATE_DIR.mkdir(parents=True, exist_ok=True)
    fd, tmp = tempfile.mkstemp(prefix="secrets-", suffix=".json", dir=str(STATE_DIR))
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            json.dump(values, f)
        run(wrangler_cmd() + ["secret", "bulk", tmp], WORKER, capture=True)
    finally:
        try:
            os.unlink(tmp)
        except OSError:
            pass


def cmd_run(args, *, local: bool, online: bool) -> int:
    front = frontend_dir(args.frontend)
    rep = Report()
    check_python(rep)
    check_bundle(rep, dummy=args.dummy)
    if local:
        check_worker(rep)
        check_frontend(rep, front)
    if rep.errors:
        raise Stop("Upore [XX] gula thik koro, tarpor abar chalao.")
    token = inference_token()
    state = load_state()
    if online:
        if not state.get("worker_url"):
            raise Stop("Age deploy koro:  python laptop.py deploy")
        if not find_cloudflared():
            raise Stop("cloudflared nai. Chalao:  winget install --id Cloudflare.cloudflared -e   tarpor NOTUN PowerShell e abar chalao.")
        if args.dummy:
            raise Stop("Online e dummy model deya jabe na.")

    services: list[Service] = []
    step("Server chalu korchi (Ctrl+C dile shob bondho hobe)")

    healthy, detail, body = model_health()
    if healthy and body.get("dummy") and not args.dummy:
        raise Stop("Port 7860 e purono DUMMY model server chalche. Oi PowerShell window ta bondho koro (ba Ctrl+C), tarpor abar chalao.")
    if healthy and not model_accepts_token(token):
        raise Stop("Port 7860 e purono model server chalche onno token diye. Oi PowerShell window ta bondho koro, tarpor abar chalao.")
    model = model_service(args.dummy, token)
    if reuse_or_fail("Model server", PORT_MODEL, healthy, "Purono model server window bondho koro."):
        model.reused = True
    else:
        services.append(model)

    tunnel_url: list[str] = []
    if online:
        def grab(line: str) -> None:
            m = TUNNEL_URL.search(line)
            if m and not tunnel_url:
                tunnel_url.append(m.group(0))
        services.append(Service("tunnel", [find_cloudflared(), "tunnel", "--no-autoupdate", "--url",
                                           f"http://127.0.0.1:{PORT_MODEL}"], ROOT, on_line=grab))

    if local:
        if port_open(PORT_API):
            raise Stop("Port 8787 e purono API (npm run dev) chalche. Oi window ta bondho koro, tarpor abar chalao.")
        services.append(Service("api", wrangler_cmd() + ["dev", "--port", str(PORT_API)], WORKER))
        for name, port in (("web", PORT_WEB), ("admin", PORT_ADMIN)):
            up = port_open(port) and http_get(f"http://localhost:{port}/", 3)[0] == 200
            if not reuse_or_fail(name, port, up, f"Purono 'pnpm dev:{name}' window bondho koro."):
                vite = find_vite(front / "apps" / name)
                if not vite:
                    raise Stop(f"apps/{name} er vite nai -- frontend folder e  pnpm install  chalao")
                services.append(Service(name, [node_bin(), str(vite), "--port", str(port), "--strictPort"],
                                        front / "apps" / name))

    for s in services:
        s.start()

    try:
        def model_ready():
            up, ident, _ = model_health()
            return ident if up else None
        bundle_id = wait_for("Model server", model_ready, services, 180)
        summary = [f"  Model server : http://127.0.0.1:{PORT_MODEL}   {bundle_id}"
                   f"{'  (DUMMY)' if args.dummy else '  (real thesis model)'}"]
        if local:
            def api_ready():
                status, body = http_get(f"{LOCAL_API_URL}/api/health", 3)
                return body if status == 200 and isinstance(body, dict) else None
            health = wait_for("API", api_ready, services, 120)
            status, card = http_get(f"{LOCAL_API_URL}/api/model", 20)
            model_line = "model OK" if isinstance(card, dict) and card.get("reachable") else f"model NOT reachable ({status})"
            db_line = "database OK" if health.get("databaseConfigured") else "database NOT configured"
            summary.append(f"  API          : {LOCAL_API_URL}   {db_line}, {model_line}, registry {health.get('registry')}")
            for name, port in (("web", PORT_WEB), ("admin", PORT_ADMIN)):
                wait_for(name, lambda p=port: http_get(f"http://localhost:{p}/", 3)[0] == 200, services, 120)
            summary += [f"  Web          : http://localhost:{PORT_WEB}", f"  Admin        : http://localhost:{PORT_ADMIN}"]
        if online:
            url = wait_for("Tunnel", lambda: tunnel_url[0] if tunnel_url else None, services, 90)
            reach = None
            for _ in range(20):
                status, body = http_get(f"{url}/health", 6)
                if status == 200:
                    reach = body
                    break
                time.sleep(3)
            ok(f"Tunnel: {url}" + ("" if reach else "  (laptop theke ekhono khulche na, Worker diye check korchi)"))
            step("Published API ke ei laptop er model dekhacchi")
            update_worker_secrets({"AI_INFERENCE_URL": f"{url}/predict", "AI_INFERENCE_TOKEN": token})
            worker_url = state["worker_url"]
            card: dict = {}
            for _ in range(15):
                status, body = http_get(f"{worker_url}/api/model", 25)
                if status == 200 and isinstance(body, dict) and body.get("reachable"):
                    card = body
                    break
                time.sleep(4)
            if not card:
                raise Stop(f"Published API ({worker_url}) model e pouchate parche na. Tunnel window er error dekho.")
            ok(f"Published API model dekhte pacche: {(card.get('info') or {}).get('bundleId', bundle_id)}")
            save_state(tunnel_url=url, tunnel_started=time.strftime("%Y-%m-%d %H:%M"))
            summary += [f"  Online model : {url}", f"  Live web     : {state.get('web_url')}",
                        f"  Live admin   : {state.get('admin_url')}"]
        for s in services:
            s.verbose = False
        say("\n================== READY ==================")
        say("\n".join(summary))
        say("  Ei window khola rakho. Ctrl+C = shob bondho.")
        if online:
            say("  Laptop bondho/sleep korle live site e 'model offline' dekhabe; abar 'python laptop.py online' chalalei hobe.")
        say("===========================================")
        if local and not args.no_browser:
            webbrowser.open(f"http://localhost:{PORT_WEB}")
        while True:
            time.sleep(2)
            for s in services:
                if not s.alive():
                    say("\n".join(f"  [{s.name}] {line}" for line in s.tail))
                    raise Stop(f"{s.name} bondho hoye geche. Log: {LOG_DIR / (s.name + '.log')}")
    except KeyboardInterrupt:
        say("\nBondho korchi...")
        return 0
    finally:
        for s in reversed(services):
            s.stop()


# ---------------------------------------------------------------- deploy
def wrangler_logged_in() -> bool:
    _, out = run(wrangler_cmd() + ["whoami"], WORKER, capture=True, echo=False, check=False)
    return "You are logged in" in out


def pages_domains() -> dict[str, list[str]]:
    code, out = run(wrangler_cmd() + ["pages", "project", "list", "--json"], WORKER.parent, capture=True,
                    echo=False, check=False)
    start = out.find("[")
    if code != 0 or start < 0:
        return {}
    try:
        rows = json.loads(out[start:out.rfind("]") + 1])
    except ValueError:
        return {}
    return {r.get("Project Name"): [d.strip() for d in str(r.get("Project Domains", "")).split(",") if d.strip()]
            for r in rows}


def ensure_pages_project(name: str, known: dict[str, list[str]], cwd: Path) -> str:
    if name not in known:
        say(f"  Pages project banacchi: {name}")
        _, out = run(wrangler_cmd() + ["pages", "project", "create", name, "--production-branch", "main"], cwd,
                     capture=True, check=False)
        m = re.search(r"available at https://([a-z0-9.-]+\.pages\.dev)", out)
        if m:
            return m.group(1)
        known.update(pages_domains())
        if name not in known:
            raise Stop(f"Pages project '{name}' banano gelo na. Upore error dekho.")
    domains = [d for d in known[name] if d.endswith(".pages.dev")]
    return domains[0] if domains else f"{name}.pages.dev"


def cmd_deploy(args) -> int:
    front = frontend_dir(args.frontend)
    rep = Report()
    check_worker(rep)
    check_frontend(rep, front)
    check_release(rep, front)
    if rep.errors:
        raise Stop("Upore [XX] gula thik koro, tarpor abar chalao. Live site e kichu change kora hoy nai.")
    pnpm = shutil.which("pnpm")
    if not pnpm:
        raise Stop("pnpm nai. Chalao:  npm install -g pnpm@9.15.0")
    if not (WORKER / "node_modules" / "jose").is_dir() and shutil.which("npm"):
        run([shutil.which("npm"), "install", "--no-audit", "--no-fund"], WORKER)
    dev_vars = env_values(WORKER / ".dev.vars")
    token = inference_token()

    step("1/6 Cloudflare login")
    if not wrangler_logged_in():
        say("  Browser e Cloudflare login page khulbe -> Allow chapo.")
        run(wrangler_cmd() + ["login"], WORKER)
        if not wrangler_logged_in():
            raise Stop("Cloudflare login hoy nai.")
    ok("Cloudflare e logged in")

    step("2/6 Pages project (web + admin)")
    known = pages_domains()
    web_domain = ensure_pages_project(args.web_project, known, front)
    admin_domain = ensure_pages_project(args.admin_project, known, front)
    ok(f"web   -> https://{web_domain}")
    ok(f"admin -> https://{admin_domain}")

    step("3/6 API (Worker) deploy")
    toml_path = WORKER / "wrangler.toml"
    toml = toml_path.read_text(encoding="utf-8")
    toml = set_toml_var(toml, "FIREBASE_PROJECT_ID", dev_vars["FIREBASE_PROJECT_ID"])
    bucket = dev_vars.get("FIREBASE_STORAGE_BUCKET") or f"{dev_vars['FIREBASE_PROJECT_ID']}.firebasestorage.app"
    toml = set_toml_var(toml, "FIREBASE_STORAGE_BUCKET", bucket)
    toml = set_toml_var(toml, "ALLOWED_ORIGINS", ",".join([f"https://{web_domain}", f"https://{admin_domain}"] + LOCAL_ORIGINS))
    toml_path.write_text(toml, encoding="utf-8")
    code, out = run(wrangler_cmd() + ["deploy"], WORKER, capture=True, check=False)
    if "workers.dev subdomain" in out:
        raise Stop("Tomar Cloudflare account e workers.dev subdomain nai. https://dash.cloudflare.com -> Workers & Pages "
                   "-> ekbar khulo (subdomain set koro), tarpor abar  python laptop.py deploy")
    if code != 0:
        raise Stop("Worker deploy fail holo (upore error).")
    m = WORKERS_DEV_URL.search(out)
    worker_url = m.group(0) if m else load_state().get("worker_url")
    if not worker_url:
        raise Stop("Worker URL khuje pai nai output e. Cloudflare dashboard -> Workers -> eggplantcare-api e URL ta dekho.")
    secrets_payload = {"FIREBASE_CLIENT_EMAIL": dev_vars["FIREBASE_CLIENT_EMAIL"],
                       "FIREBASE_PRIVATE_KEY": dev_vars["FIREBASE_PRIVATE_KEY"],
                       "AI_INFERENCE_TOKEN": token}
    update_worker_secrets(secrets_payload)
    ok(f"API live: {worker_url}")
    save_state(worker_url=worker_url, web_url=f"https://{web_domain}", admin_url=f"https://{admin_domain}")

    step("4/6 Web + admin build")
    set_env_value(front / ".env.production", "VITE_API_BASE_URL", worker_url)
    run([pnpm, "install", "--frozen-lockfile"], front)
    for app in ("web", "admin"):
        shutil.rmtree(front / "apps" / app / "dist", ignore_errors=True)  # never upload an old build
    run([pnpm, "--filter", "@eggplant/web", "build"], front)
    run([pnpm, "--filter", "@eggplant/admin", "build"], front)

    step("5/6 Web + admin upload (Cloudflare Pages)")
    for project, app in ((args.web_project, "web"), (args.admin_project, "admin")):
        dist = front / "apps" / app / "dist"
        if not (dist / "index.html").is_file():
            raise Stop(f"{app} build pawa jay nai ({dist}).")
        run(wrangler_cmd() + ["pages", "deploy", str(dist), "--project-name", project,
                              "--branch", "main", "--commit-dirty=true"], front, capture=True)

    step("6/6 Check")
    status, health = http_get(f"{worker_url}/api/health", 20)
    if status == 200 and isinstance(health, dict):
        ok(f"API health OK (database {'OK' if health.get('databaseConfigured') else 'NOT configured'}, registry {health.get('registry')})")
    else:
        warn(f"API health {status}: {str(health)[:120]}")
    live_ok = verify_live({"worker_url": worker_url, "web_url": f"https://{web_domain}", "admin_url": f"https://{admin_domain}"})
    report_admin_permission()

    say("\n================== DEPLOYED ==================" if live_ok else "\n============ DEPLOYED (live check baki) ============")
    say(f"  Web   : https://{web_domain}\n  Admin : https://{admin_domain}\n  API   : {worker_url}")
    say("\n  EKBAR e korte hobe (haate, 1 min):")
    say("   Firebase console -> Authentication -> Settings -> Authorized domains -> Add domain:")
    say(f"     {web_domain}\n     {admin_domain}")
    say("\n  Model chalu korte (laptop server):  python laptop.py online")
    say("==============================================")
    return 0


# ---------------------------------------------------------------- release, live check, admins permission
def read_version(folder: Path) -> str | None:
    f = folder / "VERSION"
    if not f.is_file():
        return None
    try:
        return f.read_text(encoding="utf-8").strip() or None
    except OSError:
        return None


def guess_frontend_version(front: Path) -> str:
    v = read_version(front)
    if v:
        return v
    if (front / "apps" / "admin" / "src" / "AdminsPage.tsx").is_file():
        return "9.3"
    if (front / "apps" / "admin" / "src" / "ModelsPage.tsx").is_file():
        return "9.0-9.2"
    return "purono (9 er age)" if (front / "package.json").is_file() else "nai"


def guess_backend_version(back: Path) -> str:
    v = read_version(back)
    if v:
        return v
    if (back / "worker" / "src" / "admins.ts").is_file():
        return "9.3"
    if (back / "laptop.py").is_file():
        return "9.2"
    return "purono (9.2 er age)" if (back / "worker").is_dir() else "nai"


def check_release(rep: Report, front: Path) -> None:
    step(f"Version: dui folder ei {APP_RELEASE} kina")
    say(f"     backend : {ROOT}")
    say(f"     frontend: {front}")
    back_v, front_v = guess_backend_version(ROOT), guess_frontend_version(front)
    if back_v != APP_RELEASE:
        rep.error(f"backend folder er VERSION {back_v}, kintu laptop.py {APP_RELEASE}. Update ta purapuri copy hoy nai.")
    else:
        ok(f"backend  v{back_v}")
    version_ts = front / "packages" / "shared" / "src" / "version.ts"
    tagged = version_ts.is_file() and BUILD_TAG in version_ts.read_text(encoding="utf-8", errors="replace")
    if front_v != APP_RELEASE or not tagged:
        rep.error(f"frontend folder ta purono (v{front_v}). Deploy korle live site e purono admin/web e thakbe. "
                  f"Notun zip er APPLY_UPDATE.py chalao (or notun eggplantcare-frontend folder ta {front} e bosao).")
    else:
        ok(f"frontend v{front_v}")


def live_release(base_url: str) -> tuple[str | None, str]:
    """Release of a published Pages site, read from the build tag inside its JavaScript."""
    status, html = http_get(f"{base_url.rstrip('/')}/?v={int(time.time())}", 15)
    if status != 200 or not isinstance(html, str):
        return None, f"HTTP {status}"
    scripts = list(dict.fromkeys(re.findall(r'(?:src|href)="(/assets/[^"?#]+\.js)"', html)))
    if not scripts:
        return None, "page e JavaScript pawa jay nai"
    for src in scripts:
        code, js = http_get(f"{base_url.rstrip('/')}{src}", 25)
        if code == 200 and isinstance(js, str):
            m = re.search(r"eggplantcare-app-(\d+\.\d+\.\d+)", js)
            if m:
                return m.group(1), src
    return None, "build tag nai (9.4 er ager version)"


def worker_release(worker_url: str) -> str | None:
    status, body = http_get(f"{worker_url.rstrip('/')}/", 15)
    if status == 200 and isinstance(body, dict):
        return str(body["release"]) if body.get("release") else "9.3 ba ager"
    return None


def verify_live(urls: dict[str, str], wait: float = 120) -> bool:
    step("Live site e notun version cholche kina (check)")
    good = True
    worker = urls.get("worker_url")
    if worker:
        rel = worker_release(worker)
        if rel == APP_RELEASE:
            ok(f"API   v{rel}  ({worker})")
        else:
            good = False
            bad(f"API   {rel or 'khulche na'} (dorkar {APP_RELEASE})  ({worker})")
    for label, key in (("web", "web_url"), ("admin", "admin_url")):
        url = urls.get(key)
        if not url:
            continue
        deadline = time.time() + wait
        found, note = live_release(url)
        while found != APP_RELEASE and time.time() < deadline:
            time.sleep(6)
            found, note = live_release(url)
        if found == APP_RELEASE:
            ok(f"{label:<5} v{found}  ({url})")
        else:
            good = False
            bad(f"{label:<5} {('v' + found) if found else note}  (dorkar {APP_RELEASE})  ({url})")
    if not good:
        warn("Cloudflare kokhono 1-2 min deri kore. 2 min pore:  python laptop.py status")
    return good


def admin_permission() -> dict:
    """Asks Google whether the Worker's service account may manage Firebase users."""
    v = env_values(WORKER / ".dev.vars")
    script = WORKER / "scripts" / "check-admin-permission.mjs"
    if not script.is_file() or not (WORKER / "node_modules" / "jose").is_dir():
        return {"ok": False, "status": 0, "reason": "checker-missing"}
    env = dict(os.environ, EC_CLIENT_EMAIL=v.get("FIREBASE_CLIENT_EMAIL", ""),
               EC_PRIVATE_KEY=v.get("FIREBASE_PRIVATE_KEY", ""), EC_PROJECT_ID=v.get("FIREBASE_PROJECT_ID", ""))
    try:
        proc = subprocess.run([node_bin(), str(script)], cwd=str(WORKER), env=env, capture_output=True, text=True, timeout=60)
        line = (proc.stdout or "").strip().splitlines()[-1] if (proc.stdout or "").strip() else ""
        return json.loads(line) if line else {"ok": False, "status": 0, "reason": (proc.stderr or "no output")[-200:]}
    except Exception as exc:  # noqa: BLE001
        return {"ok": False, "status": 0, "reason": f"{type(exc).__name__}"}


def report_admin_permission() -> bool:
    step("Admins tab: notun admin add korar permission")
    r = admin_permission()
    sa, project = r.get("serviceAccount") or "(worker/.dev.vars er FIREBASE_CLIENT_EMAIL)", r.get("projectId") or ""
    if r.get("ok"):
        ok("Worker notun admin add/remove korte parbe. Admin panel -> Admins tab -> email diye 'Make admin'.")
        return True
    if r.get("status") in (401, 403):
        warn("Admins tab e 'Make admin' ekhono kaj korbe na: Worker er service account e ekta role dite hobe (ekbar, 1 min):")
        say(f"       1. Ei link kholo: https://console.cloud.google.com/iam-admin/iam?project={project}")
        say(f"       2. List e ei account ta khujo:  {sa}")
        say("          tar dan pashe pencil (Edit principal) chapo")
        say("       3. 'Add another role' -> search: Firebase Authentication Admin -> select -> Save")
        say("       4. 1-2 min pore:  python laptop.py check-admins   (OK dekhale admin panel e Try again)")
        return False
    warn(f"Permission check kora gelo na ({r.get('reason') or r.get('status')}). Pore:  python laptop.py check-admins")
    return False


def cmd_check_admins(_args) -> int:
    return 0 if report_admin_permission() else 1


def cmd_status(args) -> int:
    front = frontend_dir(args.frontend)
    step("Ei laptop er code")
    say(f"     backend  v{guess_backend_version(ROOT)}  {ROOT}")
    say(f"     frontend v{guess_frontend_version(front)}  {front}")
    state = load_state()
    if not state.get("worker_url"):
        warn("Ekhono deploy hoy nai (python laptop.py deploy)")
        return 1
    return 0 if verify_live(state, wait=0) else 1


# ---------------------------------------------------------------- update / rollback
SKIP_DIRS = {"node_modules", "dist", ".wrangler", ".laptop", ".venv", "venv", "__pycache__", ".pytest_cache",
             BACKUP_DIR_NAME, ".git", ".turbo", "screenshots-test-run"}
KEEP_NAMES = {".env", ".env.local", ".env.production", ".env.development", ".env.production.local",
              ".env.development.local", ".dev.vars", ".firebaserc"}
MERGE_FILES = {"eggplantcare-backend/worker/wrangler.toml"}
APP_DIRS = ("eggplantcare-backend", "eggplantcare-frontend")


def _skipped(rel: str) -> bool:
    parts = rel.split("/")
    if any(p in SKIP_DIRS for p in parts[:-1]):
        return True
    if rel.startswith("eggplantcare-backend/inference-service/bundle/") or rel.endswith(".tsbuildinfo"):
        return True
    return parts[-1] in (".DS_Store", "Thumbs.db")


def code_files(root: Path) -> dict[str, Path]:
    """Every code/doc file of an install (relative posix path -> absolute path), secrets excluded."""
    out: dict[str, Path] = {}
    for top in APP_DIRS:
        base = root / top
        if not base.is_dir():
            continue
        for dirpath, dirnames, filenames in os.walk(base):
            dirnames[:] = [d for d in dirnames if d not in SKIP_DIRS
                           and not (Path(dirpath) / d).as_posix().endswith("eggplantcare-backend/inference-service/bundle")]
            for name in filenames:
                p = Path(dirpath) / name
                rel = p.relative_to(root).as_posix()
                if name in KEEP_NAMES or _skipped(rel):
                    continue
                out[rel] = p
    for p in root.iterdir():
        if p.is_file() and p.suffix.lower() in (".md", ".py", ".txt") and p.name not in KEEP_NAMES:
            out[p.name] = p
    return out


def merge_wrangler(new_text: str, old_text: str) -> str:
    """New wrangler.toml, but every [vars] value and the Worker name this laptop already uses."""
    merged = new_text
    for key in re.findall(r'^([A-Z][A-Z0-9_]*)\s*=\s*".*"\s*$', new_text, re.M):
        old = get_toml_var(old_text, key)
        if old is not None and not old.startswith(("replace-with", "<")):
            merged = set_toml_var(merged, key, old)
    m_old = re.search(r'^name\s*=\s*"(.*)"\s*$', old_text, re.M)
    if m_old:
        merged = re.sub(r'^name\s*=\s*".*"\s*$', f'name = "{m_old.group(1)}"', merged, count=1, flags=re.M)
    return merged


def backup_install(root: Path, label: str) -> Path:
    """Zips the install's code AND its local settings (.env, .dev.vars) so it can be restored."""
    out_dir = root / BACKUP_DIR_NAME
    out_dir.mkdir(parents=True, exist_ok=True)
    target = out_dir / f"before-{label}-{time.strftime('%Y%m%d-%H%M%S')}.zip"
    files = code_files(root)
    for top in APP_DIRS:  # settings too: this zip stays on this laptop
        for dirpath, dirnames, filenames in os.walk(root / top):
            dirnames[:] = [d for d in dirnames if d not in SKIP_DIRS]
            for name in filenames:
                if name in KEEP_NAMES:
                    p = Path(dirpath) / name
                    files[p.relative_to(root).as_posix()] = p
    with zipfile.ZipFile(target, "w", zipfile.ZIP_DEFLATED) as z:
        for rel, p in sorted(files.items()):
            z.write(p, rel)
    return target


def find_installs(exclude: Path | None = None) -> list[Path]:
    """Folders that hold a configured EggplantCare install (worker/.dev.vars + frontend)."""
    def is_install(d: Path) -> bool:
        return (d / "eggplantcare-backend" / "worker" / ".dev.vars").is_file() and (d / "eggplantcare-frontend" / "package.json").is_file()

    skip = {"windows", "program files", "program files (x86)", "programdata", "$recycle.bin", "appdata",
            "node_modules", "system volume information", ".git", "library", "applications", "proc", "sys", "usr"}
    roots: list[tuple[Path, int]] = []
    home = Path.home()
    for sub in ("Desktop", "Documents", "Downloads", "OneDrive", "Projects", ""):
        roots.append((home / sub, 4))
    if WINDOWS:
        for letter in "CDEFGH":
            drive = Path(f"{letter}:\\")
            if drive.exists():
                roots.append((drive, 3))
    found: list[Path] = []
    seen: set[str] = set()
    for base, depth in roots:
        stack = [(base, 0)]
        while stack:
            d, lvl = stack.pop()
            try:
                key = str(d.resolve()).lower()
            except OSError:
                continue
            if key in seen:
                continue
            seen.add(key)
            if is_install(d):
                if not exclude or d.resolve() != exclude.resolve():
                    found.append(d.resolve())
                continue
            if lvl >= depth:
                continue
            try:
                for entry in os.scandir(d):
                    if entry.is_dir(follow_symlinks=False) and entry.name.lower() not in skip and not entry.name.startswith("."):
                        stack.append((Path(entry.path), lvl + 1))
            except OSError:
                continue
    return sorted(set(found), key=lambda p: str(p).lower())


def ask(question: str, assume_yes: bool) -> bool:
    if assume_yes:
        say(f"{question} y")
        return True
    try:
        return input(f"{question} (y/n): ").strip().lower() in ("y", "yes", "h", "ha", "haan")
    except EOFError:
        return False


def install_dependencies(root: Path) -> None:
    pnpm = shutil.which("pnpm")
    if not pnpm:
        raise Stop("pnpm nai. Chalao:  npm install -g pnpm@9.15.0   tarpor abar chalao.")
    run([pnpm, "install", "--frozen-lockfile"], root / "eggplantcare-frontend")
    npm = shutil.which("npm")
    if npm:
        run([npm, "install", "--no-audit", "--no-fund"], root / "eggplantcare-backend" / "worker")


def cmd_update(args) -> int:
    source = Path(args.source).resolve() if args.source else ROOT.parent
    if not (source / "eggplantcare-backend" / "laptop.py").is_file() or not (source / "eggplantcare-frontend" / "package.json").is_file():
        raise Stop(f"Update er folder thik na: {source}")
    step(f"Update {APP_RELEASE}: kon folder e deploy kora EggplantCare ache, khujchi")
    if args.target:
        target = Path(args.target).resolve()
        if not (target / "eggplantcare-backend" / "worker" / ".dev.vars").is_file():
            raise Stop(f"{target} e eggplantcare-backend\\worker\\.dev.vars nai. Je folder theke deploy korechile seta dao.")
    else:
        installs = find_installs(exclude=source)
        if not installs:
            raise Stop("Kono configured install pawa jay nai. Path dao:  python APPLY_UPDATE.py \"D:\\Web Development\\Eggplantcare-AI\"")
        for i, p in enumerate(installs, 1):
            st = {}
            try:
                st = json.loads((p / "eggplantcare-backend" / ".laptop" / "state.json").read_text(encoding="utf-8"))
            except Exception:  # noqa: BLE001
                pass
            say(f"   {i}. {p}   (backend v{guess_backend_version(p / 'eggplantcare-backend')}, "
                f"frontend v{guess_frontend_version(p / 'eggplantcare-frontend')}"
                f"{', deploy kora: ' + st['admin_url'] if st.get('admin_url') else ''})")
        if len(installs) > 1:
            warn("Ekadhik copy pawa gelo. Je folder theke 'python laptop.py deploy' chalao, seta bachai nao.")
            if args.yes:
                raise Stop("--yes er sathe path o dao:  python APPLY_UPDATE.py \"<folder>\"")
            pick = input(f"Kon ta update korbo? (1-{len(installs)}): ").strip()
            if not pick.isdigit() or not 1 <= int(pick) <= len(installs):
                raise Stop("Kichu change kora hoy nai.")
            target = installs[int(pick) - 1]
        else:
            target = installs[0]
    if target == source:
        raise Stop("Update er folder ar install er folder ek. Zip ta alada folder e unzip koro (jemon Downloads).")
    ok(f"Install: {target}")

    new_files, old_files = code_files(source), code_files(target)
    changed = [r for r, p in new_files.items() if r not in MERGE_FILES and (r not in old_files or old_files[r].read_bytes() != p.read_bytes())]
    say(f"     {len(changed)} ta file notun/bodlabe. .env, .dev.vars, model bundle, .laptop, node_modules dhora hobe na.")
    if not ask(f"{target} update korbo?", args.yes):
        raise Stop("Kichu change kora hoy nai.")

    step("1/4 Backup (agerta phire pete)")
    backup = backup_install(target, f"{APP_RELEASE}")
    ok(f"Backup: {backup}   (ferot jete:  python laptop.py rollback)")

    step("2/4 Notun code copy")
    for rel in changed:
        dst = target / rel
        dst.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(new_files[rel], dst)
    for rel in MERGE_FILES:
        if rel in new_files:
            dst = target / rel
            old_text = dst.read_text(encoding="utf-8") if dst.is_file() else ""
            new_text = new_files[rel].read_text(encoding="utf-8")
            dst.write_text(merge_wrangler(new_text, old_text) if old_text else new_text, encoding="utf-8")
    ok(f"{len(changed)} ta file copy holo")

    step("3/4 Packages (pnpm install, npm install)")
    install_dependencies(target)

    step("4/4 Deploy")
    laptop = target / "eggplantcare-backend" / "laptop.py"
    if args.no_deploy or not ask("Ekhon live site e deploy korbo?", args.yes):
        say(f"\nDeploy pore korte:  cd \"{laptop.parent}\"  tarpor  python laptop.py deploy")
        return 0
    return subprocess.run([sys.executable, str(laptop), "deploy"], cwd=str(laptop.parent)).returncode


def cmd_rollback(args) -> int:
    root = ROOT.parent
    backups = sorted((root / BACKUP_DIR_NAME).glob("before-*.zip"))
    if args.file:
        chosen = Path(args.file).resolve()
    elif backups:
        chosen = backups[-1]
    else:
        raise Stop(f"Kono backup nai ({root / BACKUP_DIR_NAME}).")
    step(f"Rollback: {chosen.name}")
    with zipfile.ZipFile(chosen) as z:
        names = [n for n in z.namelist() if not n.endswith("/")]
        restore = [n for n in names if Path(n).name not in KEEP_NAMES]
        if not ask(f"{root} er code {chosen.name} er moto kore dibo? (.env/.dev.vars/model bundle thakbe)", args.yes):
            raise Stop("Kichu change kora hoy nai.")
        current = code_files(root)
        extra = [r for r in current if r not in set(names) and not r.startswith(BACKUP_DIR_NAME)]
        moved_dir = root / BACKUP_DIR_NAME / f"removed-{time.strftime('%Y%m%d-%H%M%S')}"
        for rel in extra:  # files the update added: moved aside, never deleted
            dst = moved_dir / rel
            dst.parent.mkdir(parents=True, exist_ok=True)
            shutil.move(str(current[rel]), str(dst))
        for rel in restore:
            dst = root / rel
            dst.parent.mkdir(parents=True, exist_ok=True)
            with z.open(rel) as src, open(dst, "wb") as out:
                shutil.copyfileobj(src, out)
    ok(f"{len(restore)} ta file ferot ana holo" + (f"; {len(extra)} ta notun file sorano holo: {moved_dir}" if extra else ""))
    install_dependencies(root)
    if args.no_deploy or not ask("Live site eo ager version deploy korbo?", args.yes):
        say("Deploy pore korte:  python laptop.py deploy")
        return 0
    return subprocess.run([sys.executable, str(ROOT / "laptop.py"), "deploy"], cwd=str(ROOT)).returncode


# ---------------------------------------------------------------- main
def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--frontend", help="path of the eggplantcare-frontend folder")
    sub = ap.add_subparsers(dest="cmd", required=True)
    p = sub.add_parser("check", help="check everything (fixes small config mistakes)")
    p.add_argument("--dummy", action="store_true", help="check the dummy bundle instead of the real one")
    p = sub.add_parser("bundle", help="put the real model into inference-service/bundle")
    p.add_argument("path", nargs="?", help="zip file or folder with model_manifest.json (default: search Downloads)")
    for name in ("local", "online"):
        p = sub.add_parser(name)
        p.add_argument("--dummy", action="store_true", help="use the dummy bundle (plumbing test only)")
        p.add_argument("--no-browser", action="store_true")
        if name == "local":
            p.add_argument("--online", action="store_true", help="also connect the published site to this laptop")
    p = sub.add_parser("deploy", help="publish Worker + web + admin to Cloudflare")
    p.add_argument("--web-project", default=WEB_PROJECT)
    p.add_argument("--admin-project", default=ADMIN_PROJECT)
    sub.add_parser("status", help="versions on this laptop and on the live site")
    sub.add_parser("check-admins", help="can the Worker add/remove admins (Admins tab)?")
    p = sub.add_parser("update", help="copy this release into the configured install, back it up first, then deploy")
    p.add_argument("target", nargs="?", help="install folder (contains eggplantcare-backend and eggplantcare-frontend)")
    p.add_argument("--from", dest="source", help="folder of the new release (default: the folder of this laptop.py)")
    p.add_argument("--yes", action="store_true", help="answer yes to every question")
    p.add_argument("--no-deploy", action="store_true", help="copy and install only")
    p = sub.add_parser("rollback", help="go back to the code before the last update (settings stay)")
    p.add_argument("--file", help="backup zip (default: the newest in _backups)")
    p.add_argument("--yes", action="store_true")
    p.add_argument("--no-deploy", action="store_true")
    args = ap.parse_args(argv)
    import signal

    def interrupt(*_):
        raise KeyboardInterrupt
    signal.signal(signal.SIGINT, signal.default_int_handler)
    for name in ("SIGTERM", "SIGBREAK"):  # SIGBREAK = Ctrl+Break / closing the window on Windows
        if hasattr(signal, name):
            signal.signal(getattr(signal, name), interrupt)
    try:
        if args.cmd == "check":
            return cmd_check(args)
        if args.cmd == "bundle":
            return cmd_bundle(args)
        if args.cmd == "local":
            return cmd_run(args, local=True, online=args.online)
        if args.cmd == "online":
            return cmd_run(args, local=False, online=True)
        if args.cmd == "deploy":
            return cmd_deploy(args)
        if args.cmd == "status":
            return cmd_status(args)
        if args.cmd == "check-admins":
            return cmd_check_admins(args)
        if args.cmd == "update":
            return cmd_update(args)
        if args.cmd == "rollback":
            return cmd_rollback(args)
    except Stop as exc:
        say(f"\n[XX] {exc}")
        return 1
    except KeyboardInterrupt:
        say("\nBondho.")
        return 130
    return 0


if __name__ == "__main__":
    sys.exit(main())
