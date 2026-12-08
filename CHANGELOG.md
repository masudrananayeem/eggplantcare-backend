# Changelog

## v9.4 — safe update + live version check (2026-12-08)
- Why: after the v9.3 deploy the live admin console still showed no Admins tab. The most likely cause is that the uploaded build came from a folder without the new frontend code; 9.4 checks this before and after every deploy.
- `APPLY_UPDATE.py` (root) / `python laptop.py update`: finds the configured install (worker/.dev.vars), backs up its code and settings to `_backups/`, copies only code (never `.env`, `.dev.vars`, the model bundle or `.laptop`), keeps the `wrangler.toml` values, runs pnpm/npm install, then deploys.
- `laptop.py deploy` stops before touching Cloudflare when the backend and frontend folders are not the same release; it reinstalls packages, deletes old `dist` builds before building, and after upload confirms that API, web and admin all report v9.4.0 (build tag `eggplantcare-app-9.4.0` in the published JavaScript, `release` on the Worker).
- New commands: `status` (versions here and live), `check-admins` (may the Worker grant/revoke the admin claim?), `rollback` (restore the code from the last backup, settings untouched, then deploy).
- Admins tab: the one-time setup box now names the exact service account (with a Copy button) and links straight to the project's IAM page. The Worker sends these non-secret details with the `AUTH_ADMIN_PERMISSION` error.
- Version shown in the admin and web footers; Worker `/` and `/api/health` report `release`.
- Tests: Worker 78, frontend 17, inference 57; update, rollback and live check tested on a copy of a v9.3 install.

## v9.3 — admins, feedback, dark mode, daily chart (2026-12-06)
- Admin console **Admins** tab: list admins, grant the `admin: true` claim by email, remove it (ends that account's sessions; you cannot remove yourself or the last admin), change history in `adminEvents`. Worker: `GET/POST /api/admin/admins`, `DELETE /api/admin/admins/:uid` via the Identity Toolkit admin API (needs the IAM role "Firebase Authentication Admin" on the Worker's service account; the UI shows the one-time steps when it is missing).
- **User feedback** on each result ("Was this result right?" → correct / wrong + optional actual class and note): `POST /api/scans/:id/feedback` (owner only, rate-limited, only the `feedback` field changes); shown in history and in the admin scan table; summarised on the admin Overview, labelled as user-reported (not a verified label or a thesis metric).
- **Scans per day** chart on the admin Overview (last 14 days in the admin's time zone, hover details, table view): `GET /api/admin/insights`.
- **Dark mode** for the web app (header toggle, remembered per browser, follows the system by default; printing stays light).
- Tests: Worker 77 (9 new), inference 57, frontend 17; browser run of every new flow.

## v9.2 — laptop server (2026-12-05)
- `eggplantcare-backend/laptop.py` (Python standard library only, Windows-first):
  - `check`: checks Python packages, model bundle (SHA-256 + self-test), `worker/.dev.vars` and `frontend/.env`; fixes small mistakes itself (malformed `VITE_API_BASE_URL` such as `http://localhost:8787cd`, bad `AI_INFERENCE_URL`, missing local origins, duplicate keys) and keeps CRLF line endings.
  - `bundle`: installs the real bundle from the Drive zip (or the loose manifest + ONNX files) into `inference-service/bundle`, validated before the old one is replaced.
  - `local`: model + API + web + admin in one window with readiness checks; refuses a stale dummy model server or a busy port; Ctrl+C stops everything.
  - `deploy`: Cloudflare login, Pages projects, Worker deploy with `ALLOWED_ORIGINS`, Firebase secrets from `.dev.vars` (`wrangler secret bulk`), production build (`.env.production`) and Pages upload.
  - `online`: Cloudflare quick tunnel to the laptop's model server; updates the published Worker's `AI_INFERENCE_URL` / `AI_INFERENCE_TOKEN` and verifies `/api/model` end to end.
- One strong model token (`~/bi-ede-inference-token.txt`) shared by the model server, the local Worker and the published Worker.
- `wrangler.toml` carries the Firebase project id and bucket; `.laptop/` is git-ignored.
- `deploy_hf_space.py` explains the 402 (Hugging Face Docker Spaces now need PRO) and points to the laptop server.
- Guides: `START_HERE.md` (root) and `eggplantcare-backend/LAPTOP_SERVER.md`.

## v9.1 — deploy helpers (2026-12-05)
- `inference-service/tools/deploy_hf_space.py`: one command creates/updates the Hugging Face Space, sets `HF_BUNDLE_REPO`, `HF_TOKEN`, `INFERENCE_TOKEN`, uploads only the service code, waits for the build and checks `/health` and `/predict`.
- Worker ignores a malformed `AI_INFERENCE_URL` (logs it) instead of failing `/api/model` with 500.

## v9 — model registry, final thesis content, Cloudflare-ready split (2026-12-03)

### Repos
- Split into **eggplantcare-frontend** (pnpm monorepo: web + admin → two Cloudflare Pages projects) and **eggplantcare-backend** (Worker, inference service, model export, Firebase rules, scripts). Each has its own CI, README and the Bangla A–Z deploy guide.

### Admin can change the model (no redeploy)
- Firestore model registry (`models`, `modelSecrets`, `settings/inference`, `modelEvents`), written only by the Worker.
- Admin **Models** page: add the three thesis models in one click, register new models (default or custom endpoint, write-only tokens), **Test** (health, model card, class order, profile, backbones, real probe prediction), **Activate** (re-tests first, refuses dummy bundles unless forced, atomic switch), retire/restore/delete, scans served per model, change history.
- Every scan records which registered model answered; the explanation map uses the same model.
- Without a registry the Worker still uses `AI_INFERENCE_URL` (backward compatible).

### Current verification model
- **BI-EDE T3 Uniform Ensemble v1.0.0** (MobileNetV3-Small + EfficientNet-B0 + ConvNeXt-Tiny, regime T3, seed 42, Challenge checkpoint, 384 px) is the default active model; T3 Weighted and T3 ConvNeXt-Tiny are registered as comparison models. All three are profiles of one exported bundle.
- `model-export/export_app_bundle.py`: Colab/Kaggle export that reproduces the thesis code (torchvision heads, `model_state` checkpoints, white 384 px letterbox); frozen fusion weights read from `frozen_ensemble_report.json`; per-member parity reference; optional upload to a private Hugging Face model repo.

### Inference service 2.0
- Bundle **profiles** (uniform / weighted / single backbone) selected per request; responses echo the profile and the Worker rejects a mismatch.
- `X-Inference-Token` header (works with private Hugging Face Spaces), optional bundle download from a private HF model repo, `GET /` for host health checks.
- **Fix:** multi-picture JPEG (MPO) photos from phones were rejected with 422; they are now analysed like the thesis pipeline (first frame).
- Parity checker verifies every member and every profile.

### Worker 2.0
- Direct-upload photo mode (`IMAGE_STORAGE="none"`, default): no Firebase Storage/Blaze plan needed; small preview kept for history; map re-computed only for the same photo (SHA-256 checked).
- Wrangler 4, native `[[ratelimits]]` binding (10 scans/min/user), observability on.
- **Fix:** entry module exported a constant, which the Workers runtime rejects at start-up.

### Interface
- Final thesis title, verified external results (5 methods), H1–H3 with 95% CIs, efficiency benchmark, project/team card.
- Honest label wording: field labels are expert-assisted visual reassessments (no laboratory/pathologist confirmation claimed).
- Active-model strip on Analyze, hero chip on Overview, model name on results/history/CSV, single-backbone results handled, mobile result cards; all new text in Bangla.

### Verified here
- Tests: frontend 17, Worker 67, inference 57. Builds + `wrangler deploy --dry-run` pass; Worker starts in `wrangler dev`.
- End-to-end in a browser against the real Worker code and the real inference service (Google services faked): add presets → test → activation refused for the dummy bundle → forced switch to ConvNeXt → scan used 1 backbone → switch back → scan used 3 backbones; direct-upload scan + occlusion map. No page errors.
- Not run here: real Firebase/Cloudflare/Hugging Face deployment and the PyTorch/ONNX part of the export (no PyTorch in this environment) — the first Colab run is its test.
