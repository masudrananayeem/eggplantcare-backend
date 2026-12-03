"""Export the frozen BI-EDE T3 checkpoints to the app bundle (ONNX + manifest + parity reference).

Run it in Google Colab or Kaggle (CPU is enough) — see README.md in this folder for the
copy-paste cell. It reproduces the thesis code exactly:

  * backbones   torchvision mobilenet_v3_small / efficientnet_b0 / convnext_tiny, weights=None,
                classifier[-1] replaced by Linear(in_features, 3)   (trainer.make_model)
  * checkpoint  best_<policy>_epoch_XXXX.pth with the weights under "model_state"
  * input       EXIF transpose → RGB → letterbox 384×384 on WHITE, bilinear resize,
                ImageNet mean/std                                     (clean_view)
  * classes     healthy, fungal, mosaic_virus

Output folder (default /content/app_bundle, zipped to app_bundle.zip):
  model_manifest.json        schema "bi-ede-model-bundle/1" with three profiles:
                               t3_uniform  (all three, uniform soft voting — thesis primary)
                               t3_weighted (all three, frozen fusion weights) — only if weights are given/found
                               t3_convnext (ConvNeXt-Tiny alone)
  <backbone>.onnx            one per member, output = logits
  parity/                    20–50 SOURCE images + parity_reference.csv with per-member probabilities
                             computed by PyTorch, for `python tools/check_parity.py bundle`

Nothing is trained or tuned. Never pick the seed/checkpoint by looking at field-test results.
"""
from __future__ import annotations

import csv
import glob
import hashlib
import json
import shutil
from datetime import datetime, timezone
from pathlib import Path
from typing import Iterable, Mapping, Sequence

import numpy as np
from PIL import Image, ImageOps

CLASS_ORDER = ["healthy", "fungal", "mosaic_virus"]
MEMBER_ORDER = ["mobilenet_v3_small", "efficientnet_b0", "convnext_tiny"]
IMAGENET_MEAN = np.array([0.485, 0.456, 0.406], dtype=np.float32)
IMAGENET_STD = np.array([0.229, 0.224, 0.225], dtype=np.float32)

# Frozen preprocessing of BI-EDE_Definitive_v1 (thesis §3): must match clean_view() below.
PREPROCESSING = {
    "inputSize": 384,
    "resizeMode": "letterbox",
    "interpolation": "bilinear",
    "padRGB": [255, 255, 255],
    "mean": IMAGENET_MEAN.tolist(),
    "std": IMAGENET_STD.tolist(),
    "exifTranspose": True,
}


# ---------------------------------------------------------------------------
# Preprocessing — a copy of the thesis code (load_rgb + clean_view + normalize_imagenet)
# ---------------------------------------------------------------------------
def load_rgb(path: str | Path) -> Image.Image:
    with Image.open(path) as im:
        return ImageOps.exif_transpose(im).convert("RGB")


def clean_view(image: Image.Image, size: int = 384) -> np.ndarray:
    """Letterbox on white, bilinear, ImageNet normalization → float32 CHW."""
    ratio = size / max(image.size)
    shape = tuple(max(1, round(v * ratio)) for v in image.size)
    resized = image.resize(shape, Image.Resampling.BILINEAR)
    canvas = Image.new("RGB", (size, size), "white")
    canvas.paste(resized, ((size - shape[0]) // 2, (size - shape[1]) // 2))
    x = np.asarray(canvas).astype(np.float32) / 255.0
    x = (x - IMAGENET_MEAN) / IMAGENET_STD
    return np.ascontiguousarray(x.transpose(2, 0, 1))


# ---------------------------------------------------------------------------
# Helpers that do not need PyTorch (unit-tested in inference-service/tests)
# ---------------------------------------------------------------------------
def sha256_file(path: str | Path) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as fh:
        for chunk in iter(lambda: fh.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def find_best_checkpoint(run_dir: str | Path, policy: str = "challenge") -> Path:
    """Latest best_<policy>_epoch_XXXX.pth in a run folder (each new best is saved with its epoch)."""
    files = sorted(Path(run_dir).glob(f"best_{policy}_epoch_*.pth"), key=lambda p: int(p.stem.rsplit("_", 1)[-1]))
    if not files:
        raise FileNotFoundError(f"no best_{policy}_epoch_*.pth in {run_dir}")
    return files[-1]


def find_run_dir(root: str | Path, run_id: str) -> Path:
    """Finds the folder named e.g. T3__convnext_tiny__seed42 anywhere under root."""
    hits = [p for p in Path(root).rglob(run_id) if p.is_dir() and list(p.glob("best_*_epoch_*.pth"))]
    if len(hits) != 1:
        raise FileNotFoundError(f"expected exactly one run folder {run_id!r} with checkpoints under {root}, found {len(hits)}: {hits[:5]}")
    return hits[0]


def frozen_weights(report_path: str | Path, regime: str = "T3", seed: int = 42, policy: str = "challenge") -> dict[str, float]:
    """Validation-fitted fusion weights from frozen_ensemble_report.json (order: mobile, efficientnet, convnext)."""
    report = json.loads(Path(report_path).read_text())
    rows = [r for r in report.get("results", []) if r.get("regime") == regime and int(r.get("seed", -1)) == seed
            and r.get("checkpoint_policy") in {policy, f"best_{policy}"}]
    if len(rows) != 1:
        raise ValueError(f"expected one frozen weight record for {regime}/seed {seed}/{policy}, found {len(rows)}")
    order = rows[0].get("backbone_order") or MEMBER_ORDER
    weights = [float(w) for w in rows[0]["optimized_weights"]]
    if sorted(order) != sorted(MEMBER_ORDER) or len(weights) != 3:
        raise ValueError(f"unexpected backbone order {order}")
    out = dict(zip(order, weights))
    if abs(sum(out.values()) - 1) > 1e-6 or min(out.values()) < 0:
        raise ValueError(f"weights must be non-negative and sum to 1: {out}")
    return {m: out[m] for m in MEMBER_ORDER}


def build_profiles(weights: Mapping[str, float] | None) -> list[dict]:
    profiles = [{"id": "t3_uniform", "label": "T3 uniform ensemble (thesis primary)", "fusion": {"method": "uniform_soft_voting"}}]
    if weights:
        profiles.append({"id": "t3_weighted", "label": "T3 weighted ensemble",
                         "fusion": {"method": "weighted_soft_voting", "weights": {m: float(weights[m]) for m in MEMBER_ORDER}}})
    profiles.append({"id": "t3_convnext", "label": "T3 ConvNeXt-Tiny (single backbone)", "members": ["convnext_tiny"],
                     "fusion": {"method": "single_model"}})
    return profiles


def build_manifest(*, members: list[dict], regime: str, checkpoint_policy: str, seed: int, profiles: list[dict],
                   freeze_record_sha256: str | None, environment: dict, created: datetime | None = None) -> dict:
    created = created or datetime.now(timezone.utc)
    return {
        "schema": "bi-ede-model-bundle/1",
        "bundleId": f"biede-{regime}-{checkpoint_policy}-seed{seed}-{created:%Y%m%d}",
        "dummy": False,
        "createdAt": created.isoformat(timespec="seconds"),
        "classOrder": CLASS_ORDER,
        "regime": regime,
        "checkpointPolicy": checkpoint_policy,
        "seed": seed,
        "freezeRecordSha256": freeze_record_sha256,
        "preprocessing": PREPROCESSING,
        "fusion": {"method": "uniform_soft_voting"},
        "members": members,
        "profiles": profiles,
        "defaultProfile": "t3_uniform",
        "environment": environment,
    }


def write_parity_csv(out_dir: Path, rows: list[dict]) -> None:
    fields = ["file", "source"] + [f"p_{m}_{c}" for m in MEMBER_ORDER for c in CLASS_ORDER]
    with (out_dir / "parity" / "parity_reference.csv").open("w", newline="") as fh:
        writer = csv.DictWriter(fh, fieldnames=fields)
        writer.writeheader()
        writer.writerows(rows)


def _expand(images: Iterable[str] | str) -> list[str]:
    if isinstance(images, str):
        return sorted(glob.glob(images, recursive=True))
    out: list[str] = []
    for item in images:
        out.extend(sorted(glob.glob(item, recursive=True)) if any(ch in item for ch in "*?[") else [item])
    return out


# ---------------------------------------------------------------------------
# PyTorch part
# ---------------------------------------------------------------------------
def build_model(name: str):
    import torch.nn as nn
    from torchvision import models
    constructors = {"mobilenet_v3_small": models.mobilenet_v3_small, "efficientnet_b0": models.efficientnet_b0,
                    "convnext_tiny": models.convnext_tiny}
    model = constructors[name](weights=None)
    old = model.classifier[-1]
    assert isinstance(old, nn.Linear)
    model.classifier[-1] = nn.Linear(old.in_features, len(CLASS_ORDER))
    return model


def load_checkpoint_state(path: str | Path) -> dict:
    import torch
    try:
        payload = torch.load(path, map_location="cpu", weights_only=True)
    except Exception:  # older payloads with non-tensor objects; the file is your own frozen checkpoint
        payload = torch.load(path, map_location="cpu", weights_only=False)
    state = payload
    if isinstance(payload, dict):
        for key in ("model_state", "model_state_dict", "state_dict", "model"):
            if key in payload and isinstance(payload[key], dict):
                state = payload[key]
                break
    return {k[7:] if k.startswith("module.") else k: v for k, v in state.items()}


def _softmax(z: np.ndarray) -> np.ndarray:
    z = z - z.max(axis=1, keepdims=True)
    e = np.exp(z)
    return e / e.sum(axis=1, keepdims=True)


def _onnx_export(model, path: Path, size: int, opset: int):
    import torch
    dummy = torch.randn(1, 3, size, size)
    kwargs = dict(input_names=["input"], output_names=["logits"], dynamic_axes={"input": {0: "batch"}, "logits": {0: "batch"}},
                  opset_version=opset, do_constant_folding=True)
    try:
        torch.onnx.export(model, dummy, str(path), dynamo=False, **kwargs)  # single-file TorchScript exporter
    except TypeError:  # older torch without the dynamo flag
        torch.onnx.export(model, dummy, str(path), **kwargs)


def export_bundle(
    *,
    checkpoints: Mapping[str, str],
    parity_images: Sequence[str] | str,
    out: str = "/content/app_bundle",
    regime: str = "T3",
    checkpoint_policy: str = "best_challenge",
    seed: int = 42,
    fusion_weights: Mapping[str, float] | None = None,
    frozen_ensemble_report: str | None = None,
    freeze_record: str | None = None,
    expected_checkpoint_sha256: Mapping[str, str] | None = None,
    opset: int = 17,
    max_parity_images: int = 40,
    make_zip: bool = True,
) -> Path:
    import onnxruntime as ort
    import torch

    if sorted(checkpoints) != sorted(MEMBER_ORDER):
        raise ValueError(f"checkpoints must contain exactly {MEMBER_ORDER}")
    if fusion_weights is None and frozen_ensemble_report:
        fusion_weights = frozen_weights(frozen_ensemble_report, regime, seed, checkpoint_policy.replace("best_", ""))
    images = _expand(parity_images)[:max_parity_images]
    if len(images) < 10:
        raise ValueError(f"need at least 10 parity images from the PUBLIC source dataset, got {len(images)}")

    out_dir = Path(out)
    if out_dir.exists():
        shutil.rmtree(out_dir)
    (out_dir / "parity").mkdir(parents=True)
    size = PREPROCESSING["inputSize"]
    torch.manual_seed(0)
    torch_models, members = {}, []

    for name in MEMBER_ORDER:
        ckpt = Path(checkpoints[name])
        ckpt_sha = sha256_file(ckpt)
        if expected_checkpoint_sha256 and expected_checkpoint_sha256.get(name) and expected_checkpoint_sha256[name] != ckpt_sha:
            raise RuntimeError(f"{name}: checkpoint SHA-256 {ckpt_sha} differs from the frozen record {expected_checkpoint_sha256[name]}")
        model = build_model(name)
        model.load_state_dict(load_checkpoint_state(ckpt), strict=True)
        model.eval()
        torch_models[name] = model
        onnx_path = out_dir / f"{name}.onnx"
        _onnx_export(model, onnx_path, size, opset)
        sess = ort.InferenceSession(str(onnx_path), providers=["CPUExecutionProvider"])
        x = torch.randn(2, 3, size, size)
        with torch.no_grad():
            ref = torch.softmax(model(x).float(), dim=1).numpy()
        got = _softmax(sess.run(["logits"], {"input": x.numpy()})[0])
        diff = float(np.abs(ref - got).max())
        print(f"[{name}] checkpoint {ckpt.name} sha256 {ckpt_sha[:16]}…  ONNX vs PyTorch max |Δp| = {diff:.2e}")
        if diff > 1e-4:
            raise RuntimeError(f"{name}: ONNX export does not match PyTorch (max |Δp| {diff:.2e})")
        members.append({"name": name, "file": onnx_path.name, "sha256": sha256_file(onnx_path), "inputName": "input",
                        "outputName": "logits", "outputType": "logits", "sourceCheckpoint": ckpt.name,
                        "sourceCheckpointSha256": ckpt_sha})

    rows = []
    for i, src in enumerate(images):
        src_path = Path(src)
        dst = f"{i:03d}{src_path.suffix.lower() or '.jpg'}"
        shutil.copyfile(src_path, out_dir / "parity" / dst)
        x = torch.from_numpy(clean_view(load_rgb(src_path), size)).unsqueeze(0)
        row = {"file": dst, "source": src_path.name}
        with torch.no_grad():
            for name in MEMBER_ORDER:
                p = torch.softmax(torch_models[name](x).float(), dim=1).numpy()[0]
                row.update({f"p_{name}_{c}": f"{p[j]:.8f}" for j, c in enumerate(CLASS_ORDER)})
        rows.append(row)
    write_parity_csv(out_dir, rows)

    manifest = build_manifest(
        members=members, regime=regime, checkpoint_policy=checkpoint_policy, seed=seed,
        profiles=build_profiles(fusion_weights),
        freeze_record_sha256=sha256_file(freeze_record) if freeze_record else None,
        environment={"torch": torch.__version__, "onnxruntime": ort.__version__, "opset": opset},
    )
    (out_dir / "model_manifest.json").write_text(json.dumps(manifest, indent=2) + "\n")
    print(f"\nBundle {manifest['bundleId']} written to {out_dir}")
    print(f"profiles: {[p['id'] for p in manifest['profiles']]}" + ("" if fusion_weights else "  (t3_weighted skipped: no frozen weights given)"))
    print(f"parity images: {len(rows)}")
    if make_zip:
        archive = shutil.make_archive(str(out_dir), "zip", root_dir=out_dir)
        print(f"zip: {archive}  ({Path(archive).stat().st_size / 1e6:.1f} MB)")
    return out_dir


def upload_to_hub(bundle_dir: str, repo_id: str, token: str, private: bool = True) -> None:
    """Optional: push the bundle to a (private) Hugging Face model repo for HF_BUNDLE_REPO."""
    from huggingface_hub import HfApi
    api = HfApi(token=token)
    api.create_repo(repo_id, repo_type="model", private=private, exist_ok=True)
    api.upload_folder(folder_path=bundle_dir, repo_id=repo_id, repo_type="model", commit_message="BI-EDE app bundle")
    print(f"uploaded to https://huggingface.co/{repo_id}")
