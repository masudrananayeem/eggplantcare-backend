"""Creates a DUMMY bundle for plumbing tests only.

Each "model" is GlobalAveragePool -> Linear(3->3) on the normalized image, so its
output depends on average colour and NOTHING about disease. The manifest is marked
"dummy": true; the service refuses it unless ALLOW_DUMMY_BUNDLE=1 and the web app
shows a red "Test model" warning on every result.

By default the dummy mirrors the real BI-EDE app bundle layout: 384 px letterbox
with white padding and three profiles (t3_uniform, t3_weighted, t3_convnext), so the
admin console's model switching can be tested end to end before the real bundle exists.

Usage:  python tools/make_dummy_bundle.py bundle-dummy [--legacy]
"""
from __future__ import annotations

import hashlib
import json
import sys
from datetime import datetime, timezone
from pathlib import Path

import numpy as np
import onnx
from onnx import TensorProto, helper, numpy_helper

MEMBERS = ["mobilenet_v3_small", "efficientnet_b0", "convnext_tiny"]


def make_member(path: Path, seed: int) -> None:
    rng = np.random.default_rng(seed)
    w = rng.normal(0, 2.0, size=(3, 3)).astype(np.float32)
    b = rng.normal(0, 0.5, size=(3,)).astype(np.float32)
    graph = helper.make_graph(
        [
            helper.make_node("GlobalAveragePool", ["input"], ["pooled"]),
            helper.make_node("Flatten", ["pooled"], ["flat"], axis=1),
            helper.make_node("Gemm", ["flat", "W", "B"], ["logits"]),
        ],
        "dummy_member",
        [helper.make_tensor_value_info("input", TensorProto.FLOAT, ["batch", 3, None, None])],
        [helper.make_tensor_value_info("logits", TensorProto.FLOAT, ["batch", 3])],
        initializer=[numpy_helper.from_array(w, "W"), numpy_helper.from_array(b, "B")],
    )
    model = helper.make_model(graph, opset_imports=[helper.make_opsetid("", 17)], producer_name="bi-ede-dummy")
    model.ir_version = 8
    onnx.checker.check_model(model)
    onnx.save(model, path)


def main(out_dir: str, profiles: bool = True) -> None:
    out = Path(out_dir)
    out.mkdir(parents=True, exist_ok=True)
    members = []
    for i, name in enumerate(MEMBERS):
        f = out / f"{name}.onnx"
        make_member(f, seed=100 + i)
        members.append({"name": name, "file": f.name, "sha256": hashlib.sha256(f.read_bytes()).hexdigest(),
                        "inputName": "input", "outputName": "logits", "outputType": "logits"})
    manifest = {
        "schema": "bi-ede-model-bundle/1",
        "bundleId": "DUMMY-plumbing-test",
        "dummy": True,
        "createdAt": datetime.now(timezone.utc).isoformat(timespec="seconds"),
        "classOrder": ["healthy", "fungal", "mosaic_virus"],
        "regime": "none",
        "checkpointPolicy": "none",
        "seed": 0,
        "freezeRecordSha256": None,
        "preprocessing": {"inputSize": 224, "resizeMode": "letterbox", "interpolation": "bilinear",
                          "padRGB": [0, 0, 0], "mean": [0.485, 0.456, 0.406], "std": [0.229, 0.224, 0.225],
                          "exifTranspose": True},
        "fusion": {"method": "uniform_soft_voting"},
        "members": members,
        "notes": "Plumbing test only. Outputs are meaningless.",
    }
    if profiles:
        manifest["preprocessing"].update({"inputSize": 384, "padRGB": [255, 255, 255]})
        manifest["profiles"] = [
            {"id": "t3_uniform", "label": "T3 uniform ensemble (dummy)", "fusion": {"method": "uniform_soft_voting"}},
            {"id": "t3_weighted", "label": "T3 weighted ensemble (dummy)",
             "fusion": {"method": "weighted_soft_voting",
                        "weights": {"mobilenet_v3_small": 0.2, "efficientnet_b0": 0.3, "convnext_tiny": 0.5}}},
            {"id": "t3_convnext", "label": "T3 ConvNeXt-Tiny only (dummy)", "members": ["convnext_tiny"],
             "fusion": {"method": "single_model"}},
        ]
        manifest["defaultProfile"] = "t3_uniform"
    (out / "model_manifest.json").write_text(json.dumps(manifest, indent=2) + "\n")
    print(f"Dummy bundle written to {out} (profiles: {[p['id'] for p in manifest.get('profiles', [])] or ['default']})")


if __name__ == "__main__":
    args = [a for a in sys.argv[1:] if not a.startswith("--")]
    main(args[0] if args else "bundle-dummy", profiles="--legacy" not in sys.argv)
