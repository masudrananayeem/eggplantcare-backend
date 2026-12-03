import json

import numpy as np
import pytest

from app.bundle import BundleError, load_bundle


def test_dummy_requires_opt_in(dummy_bundle):
    with pytest.raises(BundleError, match="DUMMY"):
        load_bundle(dummy_bundle)
    b = load_bundle(dummy_bundle, allow_dummy=True)
    assert b.dummy and [m.name for m in b.members] == ["mobilenet_v3_small", "efficientnet_b0", "convnext_tiny"]


def test_uniform_fusion_is_mean(dummy_bundle):
    b = load_bundle(dummy_bundle, allow_dummy=True)
    x = np.random.default_rng(0).normal(size=(2, 3, 224, 224)).astype(np.float32)
    fused, members = b.predict(x)
    np.testing.assert_allclose(fused, np.mean(members, axis=0), atol=1e-12)
    np.testing.assert_allclose(fused.sum(axis=1), 1.0, atol=1e-12)


def test_tampered_member_detected(bundle_copy):
    (bundle_copy / "convnext_tiny.onnx").write_bytes((bundle_copy / "efficientnet_b0.onnx").read_bytes())
    with pytest.raises(BundleError, match="SHA-256 mismatch"):
        load_bundle(bundle_copy, allow_dummy=True)


def edit_manifest(path, fn):
    m = json.loads((path / "model_manifest.json").read_text())
    fn(m)
    (path / "model_manifest.json").write_text(json.dumps(m))


def test_wrong_class_order_rejected(bundle_copy):
    edit_manifest(bundle_copy, lambda m: m.__setitem__("classOrder", ["fungal", "healthy", "mosaic_virus"]))
    with pytest.raises(BundleError, match="study order"):
        load_bundle(bundle_copy, allow_dummy=True)


def test_path_escape_rejected(bundle_copy):
    edit_manifest(bundle_copy, lambda m: m["members"][0].__setitem__("file", "../evil.onnx"))
    with pytest.raises(BundleError, match="escapes"):
        load_bundle(bundle_copy, allow_dummy=True)


def test_weighted_fusion(bundle_copy):
    weights = {"mobilenet_v3_small": 0.2, "efficientnet_b0": 0.3, "convnext_tiny": 0.5}
    edit_manifest(bundle_copy, lambda m: m.__setitem__("fusion", {"method": "weighted_soft_voting", "weights": weights}))
    b = load_bundle(bundle_copy, allow_dummy=True)
    x = np.ones((1, 3, 224, 224), dtype=np.float32)
    fused, members = b.predict(x)
    expected = 0.2 * members[0] + 0.3 * members[1] + 0.5 * members[2]
    np.testing.assert_allclose(fused, expected / expected.sum(), atol=1e-12)


def test_bad_weights_rejected(bundle_copy):
    edit_manifest(bundle_copy, lambda m: m.__setitem__("fusion", {"method": "weighted_soft_voting",
                  "weights": {"mobilenet_v3_small": 0.5, "efficientnet_b0": 0.5, "convnext_tiny": 0.5}}))
    with pytest.raises(BundleError, match="sum to 1"):
        load_bundle(bundle_copy, allow_dummy=True)
