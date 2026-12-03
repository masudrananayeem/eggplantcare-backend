# Changelog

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
