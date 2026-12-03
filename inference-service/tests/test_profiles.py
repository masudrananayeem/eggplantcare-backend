"""Profiles: several registered app models served from one frozen bundle."""
import base64
import io
import json
from pathlib import Path

import numpy as np
import pytest
from fastapi.testclient import TestClient
from PIL import Image

from app.bundle import BundleError, UnknownProfile, load_bundle

FIXTURE = Path(__file__).resolve().parents[2] / "contract-fixtures" / "predict_v2_example.json"
TOKEN = {"X-Inference-Token": "secret-token"}


def jpeg_b64(fmt="JPEG", size=(320, 240)):
    buf = io.BytesIO()
    Image.new("RGB", size, (90, 140, 70)).save(buf, fmt)
    return base64.b64encode(buf.getvalue()).decode()


@pytest.fixture()
def client(profiled_bundle, monkeypatch):
    monkeypatch.setenv("MODEL_BUNDLE_DIR", str(profiled_bundle))
    monkeypatch.setenv("ALLOW_DUMMY_BUNDLE", "1")
    monkeypatch.setenv("INFERENCE_TOKEN", "secret-token")
    monkeypatch.delenv("HF_BUNDLE_REPO", raising=False)
    from app.main import app
    with TestClient(app) as c:
        yield c


def test_profiles_loaded(profiled_bundle):
    b = load_bundle(profiled_bundle, allow_dummy=True)
    assert list(b.profiles) == ["t3_uniform", "t3_weighted", "t3_convnext"]
    assert b.default_profile == "t3_uniform"
    assert b.profile("t3_convnext").method == "single_model"
    x = np.random.default_rng(1).normal(size=(1, 3, 384, 384)).astype(np.float32)
    uni, members = b.predict(x, "t3_uniform")
    np.testing.assert_allclose(uni, np.mean(members, axis=0), atol=1e-12)
    single, only = b.predict(x, "t3_convnext")
    assert len(only) == 1
    np.testing.assert_allclose(single, only[0], atol=1e-12)
    weighted, ms = b.predict(x, "t3_weighted")
    expected = 0.2 * ms[0] + 0.3 * ms[1] + 0.5 * ms[2]
    np.testing.assert_allclose(weighted, expected / expected.sum(), atol=1e-12)
    with pytest.raises(UnknownProfile):
        b.predict(x, "nope")


def _edit(bundle_dir, tmp_path, fn):
    import shutil
    dst = tmp_path / "edited"
    shutil.copytree(bundle_dir, dst)
    m = json.loads((dst / "model_manifest.json").read_text())
    fn(m)
    (dst / "model_manifest.json").write_text(json.dumps(m))
    return dst


@pytest.mark.parametrize("fn,match", [
    (lambda m: m["profiles"].append(dict(m["profiles"][0])), "duplicate"),
    (lambda m: m["profiles"][2].__setitem__("members", ["resnet50"]), "members"),
    (lambda m: m["profiles"][2].__setitem__("members", ["convnext_tiny", "efficientnet_b0"]), "exactly one"),
    (lambda m: m.__setitem__("defaultProfile", "missing"), "defaultProfile"),
    (lambda m: m["profiles"][0].__setitem__("id", "Bad ID!"), "profile id"),
])
def test_bad_profiles_rejected(profiled_bundle, tmp_path, fn, match):
    with pytest.raises(BundleError, match=match):
        load_bundle(_edit(profiled_bundle, tmp_path, fn), allow_dummy=True)


def test_predict_with_profile_and_custom_header(client):
    r = client.post("/predict", headers=TOKEN, json={"imageBase64": jpeg_b64(), "mimeType": "image/jpeg", "profile": "t3_convnext"})
    assert r.status_code == 200, r.text
    body = r.json()
    assert [m["name"] for m in body["members"]] == ["convnext_tiny"]
    assert body["fusion"] == {"method": "single_model", "profile": "t3_convnext"}
    assert body["model"]["profile"] == "t3_convnext" and body["model"]["inputSize"] == 384
    assert body["probabilities"] == pytest.approx(body["members"][0]["probabilities"], abs=1e-6)


def test_default_profile_and_fixture(client):
    r = client.post("/predict", headers=TOKEN, json={"imageBase64": jpeg_b64(), "mimeType": "image/jpeg"})
    assert r.status_code == 200, r.text
    body = r.json()
    assert body["fusion"]["profile"] == "t3_uniform" and len(body["members"]) == 3
    # Shared fixture consumed by the Worker's contract test (worker/test/contract.test.ts).
    FIXTURE.parent.mkdir(exist_ok=True)
    FIXTURE.write_text(json.dumps(body, indent=2) + "\n")


def test_unknown_profile_is_400(client):
    r = client.post("/predict", headers=TOKEN, json={"imageBase64": jpeg_b64(), "mimeType": "image/jpeg", "profile": "zzz"})
    assert r.status_code == 400 and "unknown profile" in r.json()["error"]


def test_wrong_custom_token_is_401(client):
    r = client.post("/predict", headers={"X-Inference-Token": "nope"}, json={"imageBase64": jpeg_b64(), "mimeType": "image/jpeg"})
    assert r.status_code == 401


def test_model_info_per_profile(client):
    info = client.get("/model-info", params={"profile": "t3_weighted"}).json()
    assert info["profile"] == "t3_weighted" and info["fusion"]["method"] == "weighted_soft_voting"
    assert [p["id"] for p in info["profiles"]] == ["t3_uniform", "t3_weighted", "t3_convnext"]
    assert len(info["members"]) == 3
    single = client.get("/model-info", params={"profile": "t3_convnext"}).json()
    assert [m["name"] for m in single["members"]] == ["convnext_tiny"]
    assert client.get("/model-info", params={"profile": "zzz"}).status_code == 400
    health = client.get("/health").json()
    assert health["defaultProfile"] == "t3_uniform" and client.get("/").json()["ok"] is True


def test_explain_with_profile(client):
    r = client.post("/explain", headers=TOKEN, json={"imageBase64": jpeg_b64(), "mimeType": "image/jpeg", "profile": "t3_convnext", "grid": 4})
    assert r.status_code == 200, r.text
    assert r.json()["profile"] == "t3_convnext"


def test_mpo_phone_jpeg_accepted(client):
    """Many phones save multi-picture JPEGs (MPO). They must be analysed, not rejected."""
    from app.preprocess import decode_image
    buf = io.BytesIO()
    first = Image.new("RGB", (64, 48), (10, 200, 10))
    second = Image.new("RGB", (64, 48), (200, 10, 10))
    first.save(buf, "MPO", save_all=True, append_images=[second])
    data = buf.getvalue()
    img = decode_image(data, exif_transpose=True)
    assert img.size == (64, 48) and img.getpixel((5, 5))[1] > 150  # first frame
    r = client.post("/predict", headers=TOKEN, json={"imageBase64": base64.b64encode(data).decode(), "mimeType": "image/jpeg"})
    assert r.status_code == 200, r.text


def test_hf_download_path(monkeypatch, tmp_path, profiled_bundle):
    """HF_BUNDLE_REPO downloads the bundle and loads it from the download folder."""
    import shutil
    import sys
    import types
    calls = {}

    def fake_snapshot_download(**kw):
        calls.update(kw)
        shutil.copytree(profiled_bundle, Path(kw["local_dir"]) / "bundle", dirs_exist_ok=True)
        return kw["local_dir"]

    monkeypatch.setitem(sys.modules, "huggingface_hub", types.SimpleNamespace(snapshot_download=fake_snapshot_download))
    monkeypatch.setenv("HF_BUNDLE_REPO", "someone/bi-ede-app-bundle")
    monkeypatch.setenv("HF_BUNDLE_SUBDIR", "bundle")
    monkeypatch.setenv("HF_BUNDLE_CACHE", str(tmp_path / "dl"))
    monkeypatch.setenv("HF_TOKEN", "hf_x")
    from app.main import resolve_bundle_dir
    path = resolve_bundle_dir()
    assert calls["repo_id"] == "someone/bi-ede-app-bundle" and calls["token"] == "hf_x"
    assert load_bundle(path, allow_dummy=True).default_profile == "t3_uniform"
