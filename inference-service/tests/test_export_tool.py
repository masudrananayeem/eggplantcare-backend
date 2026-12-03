"""The Colab/Kaggle export helpers (model-export/export_app_bundle.py), without PyTorch:
preprocessing must equal the service bit for bit, and a bundle built by the helpers must
load in the service and pass the parity checker."""
import json
import shutil
import sys
from datetime import datetime, timezone
from pathlib import Path

import numpy as np
import pytest
from PIL import Image

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "model-export"))
sys.path.insert(0, str(ROOT / "inference-service" / "tools"))
import export_app_bundle as ex  # noqa: E402
from check_parity import main as check_parity  # noqa: E402

from app.bundle import load_bundle  # noqa: E402
from app.preprocess import PreprocessConfig, decode_image, to_tensor  # noqa: E402


@pytest.mark.parametrize("size", [(4032, 3024), (3024, 4032), (640, 640), (1001, 333)])
def test_clean_view_equals_service_preprocessing(tmp_path, size):
    rng = np.random.default_rng(sum(size))
    img = Image.fromarray(rng.integers(0, 255, (size[1], size[0], 3), dtype=np.uint8))
    path = tmp_path / "x.jpg"
    img.save(path, "JPEG", quality=92)
    thesis = ex.clean_view(ex.load_rgb(path))
    cfg = PreprocessConfig.from_manifest(ex.PREPROCESSING)
    service = to_tensor(decode_image(path.read_bytes(), True), cfg)[0]
    assert thesis.shape == service.shape == (3, 384, 384)
    assert np.array_equal(thesis, service)


def test_exif_rotation_matches(tmp_path):
    img = Image.new("RGB", (300, 200), (20, 160, 40))
    exif = img.getexif()
    exif[0x0112] = 6  # rotate 90° CW on display
    path = tmp_path / "r.jpg"
    img.save(path, "JPEG", exif=exif)
    cfg = PreprocessConfig.from_manifest(ex.PREPROCESSING)
    assert ex.load_rgb(path).size == (200, 300)
    assert np.array_equal(ex.clean_view(ex.load_rgb(path)), to_tensor(decode_image(path.read_bytes(), True), cfg)[0])


def test_frozen_weights_and_checkpoint_discovery(tmp_path):
    report = {"results": [
        {"regime": "T1", "seed": 42, "checkpoint_policy": "challenge", "backbone_order": ex.MEMBER_ORDER, "optimized_weights": [0.0, 0.25, 0.75]},
        {"regime": "T3", "seed": 42, "checkpoint_policy": "challenge", "backbone_order": ex.MEMBER_ORDER, "optimized_weights": [0.1, 0.3, 0.6]},
        {"regime": "T3", "seed": 42, "checkpoint_policy": "clean", "backbone_order": ex.MEMBER_ORDER, "optimized_weights": [0.2, 0.2, 0.6]},
    ]}
    (tmp_path / "r.json").write_text(json.dumps(report))
    assert ex.frozen_weights(tmp_path / "r.json") == {"mobilenet_v3_small": 0.1, "efficientnet_b0": 0.3, "convnext_tiny": 0.6}
    run = tmp_path / "x" / "T3__convnext_tiny__seed42"
    run.mkdir(parents=True)
    for e in [1, 2, 10]:
        (run / f"best_challenge_epoch_{e:04d}.pth").write_bytes(b"x")
    (run / "best_clean_epoch_0011.pth").write_bytes(b"x")
    assert ex.find_run_dir(tmp_path, "T3__convnext_tiny__seed42") == run
    assert ex.find_best_checkpoint(run).name == "best_challenge_epoch_0010.pth"


def test_helpers_build_a_bundle_that_passes_parity(tmp_path, dummy_bundle):
    out = tmp_path / "app_bundle"
    (out / "parity").mkdir(parents=True)
    members = []
    for name in ex.MEMBER_ORDER:  # dummy ONNX stand-ins for the exported backbones
        shutil.copyfile(dummy_bundle / f"{name}.onnx", out / f"{name}.onnx")
        members.append({"name": name, "file": f"{name}.onnx", "sha256": ex.sha256_file(out / f"{name}.onnx"),
                        "inputName": "input", "outputName": "logits", "outputType": "logits"})
    weights = {"mobilenet_v3_small": 0.1, "efficientnet_b0": 0.3, "convnext_tiny": 0.6}
    manifest = ex.build_manifest(members=members, regime="T3", checkpoint_policy="best_challenge", seed=42,
                                 profiles=ex.build_profiles(weights), freeze_record_sha256=None,
                                 environment={"test": True}, created=datetime(2026, 12, 4, tzinfo=timezone.utc))
    (out / "model_manifest.json").write_text(json.dumps(manifest))
    import onnxruntime as ort
    sessions = {n: ort.InferenceSession(str(out / f"{n}.onnx"), providers=["CPUExecutionProvider"]) for n in ex.MEMBER_ORDER}
    rows = []
    for i in range(12):
        src = tmp_path / f"src{i}.png"
        Image.new("RGB", (500 + 30 * i, 360), (30 + 15 * i, 150, 60)).save(src)
        dst = f"{i:03d}.png"
        shutil.copyfile(src, out / "parity" / dst)
        x = ex.clean_view(ex.load_rgb(src))[None]
        row = {"file": dst, "source": src.name}
        for n in ex.MEMBER_ORDER:
            p = ex._softmax(sessions[n].run(["logits"], {"input": x})[0].astype(np.float64))[0]
            row.update({f"p_{n}_{c}": f"{p[j]:.8f}" for j, c in enumerate(ex.CLASS_ORDER)})
        rows.append(row)
    ex.write_parity_csv(out, rows)
    bundle = load_bundle(out)
    assert manifest["bundleId"] == "biede-T3-best_challenge-seed42-20261204"
    assert list(bundle.profiles) == ["t3_uniform", "t3_weighted", "t3_convnext"]
    assert bundle.preprocess.pad_rgb == (255, 255, 255) and bundle.preprocess.input_size == 384
    assert check_parity([str(out)]) == 0
    assert [p["id"] for p in ex.build_profiles(None)] == ["t3_uniform", "t3_convnext"]
