import base64
import io

import numpy as np
import pytest
from fastapi.testclient import TestClient
from PIL import Image

from app.bundle import load_bundle
from app.explain import occlusion_map
from app.preprocess import PreprocessConfig, layout, to_tensor

BASE = {"inputSize": 224, "resizeMode": "letterbox", "interpolation": "bilinear", "padRGB": [0, 0, 0],
        "mean": [0.485, 0.456, 0.406], "std": [0.229, 0.224, 0.225], "exifTranspose": True}


def leaf_image(w=400, h=200):
    img = Image.new("RGB", (w, h), (120, 95, 60))
    for x in range(w // 4, 3 * w // 4):
        for y in range(h // 4, 3 * h // 4):
            img.putpixel((x, y), (60, 140, 60))
    return img


@pytest.mark.parametrize("mode,extra", [("letterbox", {}), ("resize", {}), ("resize_center_crop", {"resizeShorterTo": 256})])
def test_layout_maps_corners_consistently(mode, extra):
    cfg = PreprocessConfig.from_manifest({**BASE, "resizeMode": mode, **extra})
    lay = layout(400, 200, cfg)
    # The original image's full extent maps onto the resized size.
    assert round(400 * lay.scale_x) == lay.resized[0] and round(200 * lay.scale_y) == lay.resized[1]
    assert to_tensor(leaf_image(), cfg).shape == (1, 3, 224, 224)


def test_letterbox_tensor_unchanged_by_refactor():
    cfg = PreprocessConfig.from_manifest(BASE)
    img = leaf_image()
    # Reference: explicit letterbox as in v7.
    scale = 224 / 400
    nw, nh = round(400 * scale), round(200 * scale)
    canvas = Image.new("RGB", (224, 224), (0, 0, 0))
    canvas.paste(img.resize((nw, nh), Image.Resampling.BILINEAR), ((224 - nw) // 2, (224 - nh) // 2))
    ref = (np.asarray(canvas, np.float32) / 255 - np.asarray(BASE["mean"], np.float32)) / np.asarray(BASE["std"], np.float32)
    np.testing.assert_array_equal(to_tensor(img, cfg)[0], ref.transpose(2, 0, 1))


def test_occlusion_skips_padding_and_stays_in_image(dummy_bundle):
    bundle = load_bundle(dummy_bundle, allow_dummy=True)
    img = leaf_image(400, 200)  # wide → letterbox bars top and bottom
    out = occlusion_map(bundle, to_tensor(img, bundle.preprocess), img.size, grid=7)
    assert out["grid"] == 7 and out["targetClass"] in bundle.class_order
    assert 0 < len(out["cells"]) < 49  # padding rows dropped
    for c in out["cells"]:
        assert 0 <= c["x"] <= 1 and 0 <= c["y"] <= 1 and c["w"] > 0 and c["h"] > 0
        assert c["x"] + c["w"] <= 1.0001 and c["y"] + c["h"] <= 1.0001
    # Cells tile the whole original image.
    assert abs(sum(c["w"] * c["h"] for c in out["cells"]) - 1.0) < 0.02
    assert any(abs(c["drop"]) > 1e-6 for c in out["cells"])


def test_grid_is_clamped(dummy_bundle):
    bundle = load_bundle(dummy_bundle, allow_dummy=True)
    img = leaf_image(300, 300)
    assert occlusion_map(bundle, to_tensor(img, bundle.preprocess), img.size, grid=99)["grid"] == 10
    assert len(occlusion_map(bundle, to_tensor(img, bundle.preprocess), img.size, grid=1)["cells"]) == 16


@pytest.fixture()
def client(dummy_bundle, monkeypatch):
    monkeypatch.setenv("MODEL_BUNDLE_DIR", str(dummy_bundle))
    monkeypatch.setenv("ALLOW_DUMMY_BUNDLE", "1")
    monkeypatch.setenv("INFERENCE_TOKEN", "secret-token")
    from app.main import app
    with TestClient(app) as c:
        yield c


def b64(img):
    buf = io.BytesIO(); img.save(buf, "JPEG"); return base64.b64encode(buf.getvalue()).decode()


def test_explain_endpoint(client):
    auth = {"Authorization": "Bearer secret-token"}
    r = client.post("/explain", headers=auth, json={"imageBase64": b64(leaf_image()), "mimeType": "image/jpeg", "targetClass": "fungal"})
    assert r.status_code == 200, r.text
    body = r.json()
    assert body["targetClass"] == "fungal" and body["method"] == "occlusion" and body["dummy"] is True
    assert client.post("/explain", headers=auth, json={"imageBase64": b64(leaf_image()), "mimeType": "image/jpeg", "targetClass": "white_mold"}).status_code == 400
    assert client.post("/explain", json={"imageBase64": b64(leaf_image()), "mimeType": "image/jpeg"}).status_code == 401
