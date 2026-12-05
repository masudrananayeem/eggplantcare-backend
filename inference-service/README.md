---
title: BI-EDE Inference
emoji: 🍆
colorFrom: green
colorTo: gray
sdk: docker
app_port: 7860
pinned: false
---

# BI-EDE inference service

Serves the **frozen** three-backbone ensemble (MobileNetV3-Small, EfficientNet-B0, ConvNeXt-Tiny) as ONNX on CPU and answers the Worker with contract `bi-ede-inference/2`.

## Endpoints

| Method | Path | Notes |
|---|---|---|
| GET | `/health` | `{ ok, bundleId, dummy }` |
| GET | `/model-info?profile=` | Public model card: class order, preprocessing, profiles, fusion, member SHA-256, manifest SHA-256 |
| POST | `/predict` | header `X-Inference-Token: <INFERENCE_TOKEN>` (or `Authorization: Bearer`); body `{ imageBase64, mimeType, profile? }` |
| POST | `/explain` | token; body `{ imageBase64, mimeType, targetClass?, grid?, profile? }` → occlusion map cells `{x, y, w, h, drop}` in original-image fractions |

`/explain` hides one grid cell at a time (filled with the normalization mean) and reports how much the fused probability of the target class drops. It needs grid² + 1 forward passes per model (50 for the default 7×7), so on a free CPU host it can take tens of seconds with ConvNeXt-Tiny. It is a qualitative display aid, not the thesis's Grad-CAM analysis (protocol §9.3), and is never stored.

`/predict` response:

```json
{
  "contractVersion": "bi-ede-inference/2",
  "classOrder": ["healthy", "fungal", "mosaic_virus"],
  "probabilities": [0.12, 0.71, 0.17],
  "members": [{ "name": "mobilenet_v3_small", "probabilities": [0.2, 0.6, 0.2] }, "..."],
  "fusion": { "method": "uniform_soft_voting" },
  "model": { "bundleId": "...", "regime": "T3", "checkpointPolicy": "best_challenge", "seed": 42, "inputSize": 224, "manifestSha256": "...", "dummy": false },
  "timingMs": 85.2
}
```

## Profiles (one bundle, several app models)

A bundle may list `profiles` — named ways to combine its members, e.g. `t3_uniform`, `t3_weighted`, `t3_convnext`. The Worker sends the profile of the model that is active in the admin console; the response echoes it (`fusion.profile`, `model.profile`) and the Worker rejects a mismatch. Bundles without profiles (v8) have one profile called `default`.

## Getting the bundle

- **Local folder** `MODEL_BUNDLE_DIR` (default `bundle/`), or
- **Hugging Face model repo** (recommended for Spaces): set `HF_BUNDLE_REPO=user/repo` (+ `HF_TOKEN` for a private repo, optional `HF_BUNDLE_REVISION`, `HF_BUNDLE_SUBDIR`). The files are downloaded at start-up and verified like a local bundle.

Phone photos saved as multi-picture JPEG (MPO) are accepted; the first frame is used, as in the thesis pipeline.

## Safety checks at start-up

- every ONNX file's SHA-256 must equal the manifest (tampering/mix-ups fail loudly);
- `classOrder` must be exactly `healthy, fungal, mosaic_virus`;
- preprocessing keys are **required** (no silent defaults that could differ from training);
- weighted fusion weights must be non-negative and sum to 1;
- a self-test inference must return finite probabilities of the right shape;
- dummy bundles are refused unless `ALLOW_DUMMY_BUNDLE=1`; a token is required unless `ALLOW_NO_TOKEN=1`.

Images are decoded with Pillow, EXIF orientation is applied (`exifTranspose`), formats are limited to JPEG/PNG/WebP and images above 60 MP are rejected.

## Bundle → parity → deploy

1. In Colab or Kaggle: `model-export/export_app_bundle.py` (see `model-export/README.md`).
2. Copy the bundle folder to `inference-service/bundle/`.
3. **Parity gate**: `python tools/check_parity.py bundle` must print `PASS`. It re-runs the service pipeline on the SOURCE-validation parity images and compares with probabilities that the training code computed in Kaggle.
4. Run locally: `INFERENCE_TOKEN=... uvicorn app.main:app --port 7860`.
5. Deploy the Docker image. Free CPU option: a Hugging Face Space with the Docker SDK (this README's header configures it). Secrets: `INFERENCE_TOKEN`, and `HF_TOKEN` + variable `HF_BUNDLE_REPO` when the bundle lives in a private model repo. A public Space with a private bundle repo keeps the weights private without extra Worker settings; a private Space also works if the Worker gets `AI_HF_TOKEN`. Free hosts sleep when idle, so the first request can take up to a minute — the Worker timeout is 60 s by default.
   Shortcut: `python tools/deploy_hf_space.py` (run in this folder) creates or updates the Space, sets the variable and both secrets, uploads only the service code, waits for the build and checks `/health` and `/predict`.

> Kaggle-only rule: the thesis protocol requires all *research computation* (training, evaluation, statistics) on Kaggle. Serving a frozen model for a demo is not research computation, but confirm the hosting choice with your supervisor. App latency measured on this host must not be reported as the thesis efficiency benchmark (protocol §9.5).

## Tests

```bash
pip install -r requirements-dev.txt
python -m pytest
```
