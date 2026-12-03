import io

import numpy as np
import pytest
from PIL import Image

from app.preprocess import PreprocessConfig, PreprocessError, decode_image, to_tensor

BASE = {"inputSize": 224, "resizeMode": "letterbox", "interpolation": "bilinear", "padRGB": [0, 0, 0],
        "mean": [0.485, 0.456, 0.406], "std": [0.229, 0.224, 0.225], "exifTranspose": True}


def jpeg(w, h, color=(40, 160, 60), orientation=None) -> bytes:
    img = Image.new("RGB", (w, h), color)
    buf = io.BytesIO()
    if orientation:
        exif = Image.Exif()
        exif[0x0112] = orientation
        img.save(buf, "JPEG", exif=exif)
    else:
        img.save(buf, "JPEG")
    return buf.getvalue()


def test_letterbox_shape_and_padding():
    cfg = PreprocessConfig.from_manifest(BASE)
    x = to_tensor(decode_image(jpeg(400, 200), True), cfg)
    assert x.shape == (1, 3, 224, 224) and x.dtype == np.float32
    # Top rows are padding: pixel 0 normalized -> -mean/std.
    expected = -np.asarray(BASE["mean"]) / np.asarray(BASE["std"])
    np.testing.assert_allclose(x[0, :, 0, 112], expected, atol=1e-5)
    # Centre row is leaf colour, not padding.
    assert not np.allclose(x[0, :, 112, 112], expected, atol=1e-2)


def test_exif_orientation_is_applied():
    cfg = PreprocessConfig.from_manifest(BASE)
    img = decode_image(jpeg(300, 100, orientation=6), True)  # 6 = rotate 90° CW on display
    assert img.size == (100, 300)
    img_raw = decode_image(jpeg(300, 100, orientation=6), False)
    assert img_raw.size == (300, 100)
    assert to_tensor(img, cfg).shape == (1, 3, 224, 224)


def test_center_crop_mode():
    cfg = PreprocessConfig.from_manifest({**BASE, "resizeMode": "resize_center_crop", "resizeShorterTo": 256})
    assert to_tensor(decode_image(jpeg(640, 480), True), cfg).shape == (1, 3, 224, 224)


@pytest.mark.parametrize("bad", [
    {"inputSize": 8}, {"resizeMode": "zoom"}, {"interpolation": "magic"}, {"std": [0, 1, 1]},
    {"padRGB": [300, 0, 0]}, {"resizeMode": "resize_center_crop", "resizeShorterTo": 100},
])
def test_invalid_config_rejected(bad):
    with pytest.raises(ValueError):
        PreprocessConfig.from_manifest({**BASE, **bad})


def test_missing_key_rejected():
    raw = dict(BASE)
    raw.pop("mean")
    with pytest.raises(ValueError, match="mean"):
        PreprocessConfig.from_manifest(raw)


def test_garbage_and_unsupported_formats():
    with pytest.raises(PreprocessError):
        decode_image(b"not an image", True)
    buf = io.BytesIO()
    Image.new("RGB", (10, 10)).save(buf, "GIF")
    with pytest.raises(PreprocessError, match="unsupported"):
        decode_image(buf.getvalue(), True)


def test_decompression_bomb_rejected():
    buf = io.BytesIO()
    Image.new("L", (9000, 7000)).save(buf, "PNG")  # 63 MP > 60 MP limit, tiny file
    with pytest.raises(PreprocessError, match="too large"):
        decode_image(buf.getvalue(), True)
