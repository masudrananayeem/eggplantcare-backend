# Export the thesis model for the app (Colab or Kaggle, CPU)

`export_app_bundle.py` turns the frozen **T3 · seed 42 · Challenge checkpoint** backbones into the bundle that `inference-service/` serves. It uses exactly the thesis code: torchvision backbones with a 3-class head, `model_state` checkpoints, and `clean_view` preprocessing (EXIF → RGB → 384 px letterbox on white, bilinear, ImageNet mean/std). A test in `inference-service/tests/test_export_tool.py` proves that this preprocessing and the server's preprocessing give bit-identical tensors.

The bundle has three **profiles**, matching the three thesis models that the admin console registers:

| Profile | Members | Fusion | Thesis field macro-F1 (3-seed mean) |
|---|---|---|---|
| `t3_uniform` (default) | MobileNetV3-Small, EfficientNet-B0, ConvNeXt-Tiny | uniform soft voting | 45.46% |
| `t3_weighted` | same three | frozen weights from `frozen_ensemble_report.json` | 61.80% |
| `t3_convnext` | ConvNeXt-Tiny | single backbone | 74.95% |

## Colab cell (copy, edit the 3 paths, run)

Runtime → CPU is enough. Upload `export_app_bundle.py` with the Files panel (or `wget` it from your GitHub repo).

```python
from google.colab import drive; drive.mount("/content/drive")
!pip -q install onnx onnxruntime onnxscript huggingface_hub

import glob, export_app_bundle as ex
ROOT = "/content/drive/MyDrive/BI-EDE_Research"            # your research folder

# 1) The three seed-42 T3 runs and their selected Challenge checkpoints
ckpts = {m: str(ex.find_best_checkpoint(ex.find_run_dir(ROOT, f"T3__{m}__seed42"), "challenge")) for m in ex.MEMBER_ORDER}
for m, p in ckpts.items(): print(m, p, ex.sha256_file(p))
# ↑ Compare these SHA-256 values with master_checkpoint_consolidation_v1/master_inventory_corrected_v1.json.
#   If they differ, pass the right files explicitly: ckpts = {"mobilenet_v3_small": ".../best_challenge_epoch_0002.pth", ...}

# 2) Frozen fusion weights (for the t3_weighted profile)
report = sorted(glob.glob(ROOT + "/ensemble_weight_freeze_v1/*/frozen_ensemble_report.json"))[-1]

# 3) 20–40 images from the PUBLIC white-background dataset (NOT field test images) — only used to prove preprocessing parity
parity = ROOT + "/PATH/TO/public_dataset/**/*.jpg"

ex.export_bundle(checkpoints=ckpts, frozen_ensemble_report=report, parity_images=parity,
                 out="/content/app_bundle",
                 expected_checkpoint_sha256=None)   # or {"convnext_tiny": "<sha from your inventory>", ...}
```

Every backbone must print `ONNX vs PyTorch max |Δp|` ≤ 1e-4. The cell writes `/content/app_bundle` and `/content/app_bundle.zip` (about 140 MB).

### Put the bundle on Hugging Face (recommended: private model repo)

```python
ex.upload_to_hub("/content/app_bundle", "YOUR-HF-NAME/bi-ede-app-bundle", token="hf_...write token...", private=True)
```

Then the inference Space only needs the secrets `HF_BUNDLE_REPO=YOUR-HF-NAME/bi-ede-app-bundle` and `HF_TOKEN=<read token>` (see `DEPLOY_GUIDE_BN.md`). Alternatively download the zip and upload its files into the Space's `bundle/` folder.

### Parity gate (on your laptop, optional but recommended)

```bash
cd inference-service
pip install -r requirements-dev.txt
# unzip app_bundle.zip into inference-service/bundle/
python tools/check_parity.py bundle        # must print PASS
```

## Kaggle

Same code: put the checkpoints and `frozen_ensemble_report.json` in a private Kaggle dataset, skip the Drive mount, and use paths under `/kaggle/input/...` and `out="/kaggle/working/app_bundle"`.

## Rules

- Choose the checkpoint before looking at any field-test number (thesis: seed 42, Challenge checkpoint). Do not swap seeds because one looks better on the field set.
- Nothing is trained or tuned here; the script only converts frozen weights.
- The script was written for PyTorch 2.x (tested logic: preprocessing, manifest, profiles, parity). The PyTorch/ONNX part runs for the first time in your Colab — read every printed line.
