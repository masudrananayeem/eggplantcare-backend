import base64
import io
import json
from pathlib import Path

import pytest
from fastapi.testclient import TestClient
from PIL import Image

FIXTURE = Path(__file__).resolve().parents[2] / "contract-fixtures" / "predict_v2_example.json"


@pytest.fixture()
def client(dummy_bundle, monkeypatch):
    monkeypatch.setenv("MODEL_BUNDLE_DIR", str(dummy_bundle))
    monkeypatch.setenv("ALLOW_DUMMY_BUNDLE", "1")
    monkeypatch.setenv("INFERENCE_TOKEN", "secret-token")
    from app.main import app
    with TestClient(app) as c:
        yield c


def image_b64(fmt="JPEG"):
    buf = io.BytesIO()
    Image.new("RGB", (320, 240), (90, 140, 70)).save(buf, fmt)
    return base64.b64encode(buf.getvalue()).decode()


AUTH = {"Authorization": "Bearer secret-token"}


def test_health_and_model_info(client):
    assert client.get("/health").json()["dummy"] is True
    info = client.get("/model-info").json()
    assert info["classOrder"] == ["healthy", "fungal", "mosaic_virus"]
    assert len(info["members"]) == 3 and len(info["manifestSha256"]) == 64


def test_predict_requires_token(client):
    r = client.post("/predict", json={"imageBase64": image_b64(), "mimeType": "image/jpeg"})
    assert r.status_code == 401


def test_predict_contract_v2(client):
    r = client.post("/predict", headers=AUTH, json={"imageBase64": image_b64(), "mimeType": "image/jpeg"})
    assert r.status_code == 200, r.text
    body = r.json()
    assert body["contractVersion"] == "bi-ede-inference/2"
    assert body["classOrder"] == ["healthy", "fungal", "mosaic_virus"]
    assert abs(sum(body["probabilities"]) - 1) < 1e-5
    assert [m["name"] for m in body["members"]] == ["mobilenet_v3_small", "efficientnet_b0", "convnext_tiny"]
    for i in range(3):  # uniform soft voting
        mean = sum(m["probabilities"][i] for m in body["members"]) / 3
        assert abs(mean - body["probabilities"][i]) < 1e-5
    assert body["model"]["dummy"] is True and body["model"]["inputSize"] == 224
    assert body["fusion"] == {"method": "uniform_soft_voting", "profile": "default"}


@pytest.mark.parametrize("payload,status", [
    ({"imageBase64": "@@@", "mimeType": "image/jpeg"}, 400),
    ({"imageBase64": base64.b64encode(b"hello").decode(), "mimeType": "image/jpeg"}, 422),
    ({"imageBase64": "", "mimeType": "image/gif"}, 400),
])
def test_predict_rejects_bad_input(client, payload, status):
    assert client.post("/predict", headers=AUTH, json=payload).status_code == status


def test_png_and_webp(client):
    for fmt, mime in [("PNG", "image/png"), ("WEBP", "image/webp")]:
        r = client.post("/predict", headers=AUTH, json={"imageBase64": image_b64(fmt), "mimeType": mime})
        assert r.status_code == 200, r.text


def test_refuses_to_start_without_token(dummy_bundle, monkeypatch):
    monkeypatch.setenv("MODEL_BUNDLE_DIR", str(dummy_bundle))
    monkeypatch.setenv("ALLOW_DUMMY_BUNDLE", "1")
    monkeypatch.delenv("INFERENCE_TOKEN", raising=False)
    monkeypatch.delenv("ALLOW_NO_TOKEN", raising=False)
    from app.main import app
    with pytest.raises(RuntimeError, match="INFERENCE_TOKEN"):
        with TestClient(app):
            pass
