"""Create / update the Hugging Face Space that serves the BI-EDE model, in one command.

Run it from the inference-service folder (the one with Dockerfile and app/):

    python tools/deploy_hf_space.py

What it does
  1. asks for your Hugging Face WRITE token (hidden input) and checks it
  2. checks the private bundle repo  <you>/bi-ede-app-bundle  (manifest + 3 ONNX files)
  3. creates the Docker Space        <you>/bi-ede-inference   (public, free CPU) if missing
  4. sets Space variable HF_BUNDLE_REPO and secrets HF_TOKEN + INFERENCE_TOKEN
     (INFERENCE_TOKEN is generated once and kept in ~/bi-ede-inference-token.txt)
  5. uploads only the service code (app/, tools/, Dockerfile, requirements.txt, README.md,
     .dockerignore, bundle/README.md) -- never a local/dummy bundle, never secrets
  6. waits for the build, then checks /health (dummy must be false) and /predict with the token
  7. prints the two values the Cloudflare Worker needs: AI_INFERENCE_URL and AI_INFERENCE_TOKEN

Options: --space NAME  --bundle-repo OWNER/NAME  --private-space  --dry-run (list files, no network)
"""
from __future__ import annotations

import argparse
import getpass
import json
import secrets
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path

PROBE_PNG_BASE64 = "iVBORw0KGgoAAAANSUhEUgAAAGAAAABICAIAAACGBWc0AAAB4UlEQVR42u2csXECMRREhUZVUIKLcEQFxNTAEFGEI4YaHLsCIhdBBYyHiBqc3TA2d5b0V/p7eBUQMXPSu92VdKd/i+vtEtTGWxQCARIgARIgARIgARIgtUct+V5+fdzk/O1j++7Vw0XnrUYmER5enQBBuLiQaguoEZeepFoB6obmT0yH0363euOaxVzoPLzu4bQffikU5IXmt5TuoVgUhAREQieE8PqytKNBroN40NzT+Tx/7VYEK2laOpC+WS1GaKuBDmQRYAJESOcHGjuj+B/oWHo7+918Dh2HDGKQz0ToAHckNYCo6JQKp5RRlK3ACvKVT4WtjCJKEg7SYo7yAdIpGkWUduZtMUjodArp/v5qKpzMqI6y1SwBkdBhzCD30KEGxCMcRosR0mFREJutuABxCofFYuR0ygDB33870skfS1Lo0AHit1V9BtldxkCnaBRR2qF4aM8TOqUmSBIO3mJFN4GKTqf3YplGY5vL62aYJFu1msUmbgghHYfTHWNXfSY6mDOKQxhxbiCMi1vMIc71ccMZOvalf3rWSEY9ewBsNYYTyfYzt4SVCSaLjR3WdnyFD39oVQ9oWjg8tRrOCpq2lap9VC+mikPfr7+oZjWoLFyABEhNgARIgARIgObZvgEWdi+K/2AR9wAAAABJRU5ErkJggg=="
TOKEN_FILE = Path.home() / "bi-ede-inference-token.txt"
TOP_FILES = ["Dockerfile", ".dockerignore", "requirements.txt", "README.md", "bundle/README.md"]
CODE_DIRS = ["app", "tools"]
ERROR_STAGES = {"BUILD_ERROR", "RUNTIME_ERROR", "CONFIG_ERROR"}


def find_source_dir() -> Path:
    here = Path(__file__).resolve().parent
    for cand in (Path.cwd(), here.parent, here):
        if (cand / "Dockerfile").is_file() and (cand / "app" / "main.py").is_file():
            return cand
    sys.exit("ERROR: inference-service folder pai nai. PowerShell e oi folder e jao jekhane 'Dockerfile' ar 'app' "
             "folder ache (ls dile dekhabe), tarpor abar chalao.")


def files_to_upload(src: Path) -> list[str]:
    out: list[str] = []
    for rel in TOP_FILES:
        if not (src / rel).is_file():
            sys.exit(f"ERROR: {rel} file ta nai -- v9 er inference-service folder theke chalao.")
        out.append(rel)
    for d in CODE_DIRS:
        for p in sorted((src / d).rglob("*")):
            if p.is_file() and "__pycache__" not in p.parts and p.suffix in {".py", ".txt", ".json", ".md"}:
                out.append(p.relative_to(src).as_posix())
    readme = (src / "README.md").read_text(encoding="utf-8")
    if not readme.startswith("---") or "sdk: docker" not in readme or "app_port: 7860" not in readme:
        sys.exit("ERROR: README.md er upore Space config (sdk: docker, app_port: 7860) nai.")
    return out


def ask_token(prompt: str, api_cls, allow_empty: bool = False):
    while True:
        tok = getpass.getpass(prompt).strip()
        if not tok and allow_empty:
            return None, None
        if not tok.startswith("hf_"):
            print("  Eta token er VALUE na (hf_ diye shuru hoy). huggingface.co/settings/tokens theke abar copy koro.")
            continue
        try:
            who = api_cls(token=tok).whoami()
            return tok, who
        except Exception as exc:  # noqa: BLE001
            print(f"  Token kaj korche na ({type(exc).__name__}). Abar paste koro.")


def http_json(url: str, *, data: dict | None = None, token: str | None = None, timeout: int = 90):
    headers = {"Accept": "application/json"}
    body = None
    if data is not None:
        body = json.dumps(data).encode()
        headers["Content-Type"] = "application/json"
    if token:
        headers["X-Inference-Token"] = token
    req = urllib.request.Request(url, data=body, headers=headers, method="POST" if body else "GET")
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            return resp.status, json.loads(resp.read().decode() or "{}")
    except urllib.error.HTTPError as exc:
        return exc.code, {"error": exc.read().decode(errors="replace")[:300]}


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--space", default="bi-ede-inference")
    ap.add_argument("--bundle-repo", default=None, help="default: <your-username>/bi-ede-app-bundle")
    ap.add_argument("--private-space", action="store_true", help="then the Worker also needs AI_HF_TOKEN")
    ap.add_argument("--dry-run", action="store_true")
    ap.add_argument("--wait-minutes", type=int, default=25)
    args = ap.parse_args()

    src = find_source_dir()
    files = files_to_upload(src)
    print(f"Source folder: {src}")
    print(f"Upload hobe {len(files)} ta file: " + ", ".join(files))
    if args.dry_run:
        return

    try:
        from huggingface_hub import HfApi
    except ImportError:
        sys.exit("ERROR: huggingface_hub nai. Chalao:  python -m pip install huggingface_hub")

    print("\n[1/6] Hugging Face WRITE token paste koro (type korle kichu dekhabe na, eta normal), tarpor Enter:")
    write_token, who = ask_token("  WRITE token: ", HfApi)
    user = who["name"]
    api = HfApi(token=write_token)
    space_id = f"{user}/{args.space}"
    bundle_repo = args.bundle_repo or f"{user}/bi-ede-app-bundle"
    print(f"  OK -- logged in as {user}")

    print(f"\n[2/6] Bundle repo check: {bundle_repo}")
    try:
        remote = set(api.list_repo_files(bundle_repo, repo_type="model"))
    except Exception as exc:  # noqa: BLE001
        sys.exit(f"ERROR: {bundle_repo} pora jacche na ({type(exc).__name__}). Colab er upload ta abar dekho.")
    need = {"model_manifest.json", "mobilenet_v3_small.onnx", "efficientnet_b0.onnx", "convnext_tiny.onnx"}
    missing = sorted(need - remote)
    if missing:
        sys.exit(f"ERROR: bundle repo te nai: {missing}")
    print(f"  OK -- {len(remote)} files, manifest + 3 ONNX ache"
          f"{', parity/ ache' if any(f.startswith('parity/') for f in remote) else ''}")

    print("\n  Space er jonno alada READ token dile safer (huggingface.co/settings/tokens -> Create -> Read).")
    read_token, _ = ask_token("  READ token (shudhu Enter chaple upore WRITE token tai use hobe): ", HfApi,
                              allow_empty=True)
    space_hf_token = read_token or write_token
    try:
        HfApi(token=space_hf_token).model_info(bundle_repo)
    except Exception:  # noqa: BLE001
        sys.exit("ERROR: ei token diye private bundle repo pora jay na. Onno token dao.")

    if TOKEN_FILE.is_file() and TOKEN_FILE.read_text().strip():
        inference_token = TOKEN_FILE.read_text().strip()
        print(f"\n  INFERENCE_TOKEN ager tai use hocche ({TOKEN_FILE})")
    else:
        inference_token = secrets.token_urlsafe(36)
        TOKEN_FILE.write_text(inference_token + "\n")
        print(f"\n  Notun INFERENCE_TOKEN banano holo, save holo: {TOKEN_FILE}")

    print(f"\n[3/6] Space: {space_id}")
    try:
        api.create_repo(space_id, repo_type="space", space_sdk="docker", private=args.private_space, exist_ok=True)
    except Exception as exc:  # noqa: BLE001
        if "402" in str(exc):
            sys.exit("ERROR: Hugging Face e Docker Space ekhon PRO ($9/mash) chhara banano jay na (2026 theke). "
                     "PRO na nile laptop ke model server banao:  cd ..  ->  python laptop.py online  (LAPTOP_SERVER.md dekho)")
        raise
    print(f"  OK -- https://huggingface.co/spaces/{space_id}")

    print("\n[4/6] Variable + secrets set hocche")
    api.add_space_variable(space_id, "HF_BUNDLE_REPO", bundle_repo)
    api.add_space_secret(space_id, "HF_TOKEN", space_hf_token)
    api.add_space_secret(space_id, "INFERENCE_TOKEN", inference_token)
    print("  OK -- HF_BUNDLE_REPO (variable), HF_TOKEN + INFERENCE_TOKEN (secret)")

    print("\n[5/6] Code upload hocche")
    api.upload_folder(repo_id=space_id, repo_type="space", folder_path=str(src), allow_patterns=files,
                      delete_patterns=["app/*", "tools/*", "bundle/*"],
                      commit_message="BI-EDE inference service (bi-ede-inference/2)")
    print("  OK -- upload shesh, ekhon Docker build hobe (5-10 min)")

    info = api.space_info(space_id)
    host = (getattr(info, "host", None) or f"https://{user.lower()}-{args.space.lower()}.hf.space").rstrip("/")
    print(f"\n[6/6] Build er jonno wait korchi (max {args.wait_minutes} min). Logs: "
          f"https://huggingface.co/spaces/{space_id}?logs=container")
    deadline, last, started = time.time() + args.wait_minutes * 60, None, time.time()
    while time.time() < deadline:
        try:
            stage = api.get_space_runtime(space_id).stage
        except Exception:  # noqa: BLE001
            stage = "UNKNOWN"
        if stage != last:
            print(f"  {time.strftime('%H:%M:%S')}  {stage}")
            last = stage
        if stage == "RUNNING":
            break
        if stage in ERROR_STAGES or (stage == "NO_APP_FILE" and time.time() - started > 180):
            sys.exit(f"ERROR: Space {stage}. Logs khule screenshot dao: "
                     f"https://huggingface.co/spaces/{space_id}?logs=container")
        time.sleep(15)
    else:
        sys.exit("Ekhono RUNNING hoy nai. Kichukkhon por abar script ta chalao (kono kichu duplicate hobe na).")

    status, health = 0, {}
    for _ in range(12):
        status, health = http_json(f"{host}/health")
        if status == 200:
            break
        time.sleep(10)
    print(f"\n  /health -> {status} {health}")
    if status != 200 or health.get("dummy") is not False:
        sys.exit("ERROR: health thik nai (dummy false hoar kotha). Logs dekho.")

    probe = {"imageBase64": PROBE_PNG_BASE64, "mimeType": "image/png"}
    no_tok, _ = http_json(f"{host}/predict", data=probe)
    ok_status, pred = http_json(f"{host}/predict", data=probe, token=inference_token)
    print(f"  /predict without token -> {no_tok} (401 hoar kotha)")
    probs, classes = pred.get("probabilities") or [], pred.get("classOrder") or []
    top = classes[probs.index(max(probs))] if probs and len(probs) == len(classes) else "?"
    print(f"  /predict with token    -> {ok_status} (probe image top class: {top}, "
          f"profile: {(pred.get('model') or {}).get('profile')})")
    if no_tok != 401 or ok_status != 200:
        sys.exit("ERROR: /predict check fail. Output ta pathao.")

    print("\n================ SPACE READY ================")
    print(f"Bundle : {health.get('bundleId')}")
    print("Worker er jonno egula lagbe (Step 4):")
    print(f"  AI_INFERENCE_URL   = {host}/predict")
    print(f"  AI_INFERENCE_TOKEN = {TOKEN_FILE} file er bhitorer lekha ta")
    if args.private_space:
        print("  AI_HF_TOKEN        = READ token (Space private tai)")


if __name__ == "__main__":
    main()
