"""check_parity.py: PASS on self-generated references, FAIL when the references disagree."""
import csv
import shutil
import sys
from pathlib import Path

import numpy as np
from PIL import Image

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "tools"))
from check_parity import main as check  # noqa: E402

from app.bundle import load_bundle  # noqa: E402
from app.preprocess import decode_image, to_tensor  # noqa: E402


def _bundle_with_reference(src, dst, perturb=0.0):
    shutil.copytree(src, dst)
    (dst / "parity").mkdir()
    b = load_bundle(dst, allow_dummy=True)
    rows = []
    for i, colour in enumerate([(30, 160, 40), (200, 180, 40), (90, 60, 30)]):
        name = f"{i:03d}.jpg"
        Image.new("RGB", (300 + 40 * i, 220), colour).save(dst / "parity" / name, "JPEG")
        x = to_tensor(decode_image((dst / "parity" / name).read_bytes(), True), b.preprocess)
        row = {"file": name, "source": name}
        for m in b.members:
            p = m.predict(x)[0]
            p = np.clip(p + perturb, 0, None)
            for c, v in zip(b.class_order, p / p.sum()):
                row[f"p_{m.name}_{c}"] = f"{v:.8f}"
        rows.append(row)
    with (dst / "parity" / "parity_reference.csv").open("w", newline="") as fh:
        w = csv.DictWriter(fh, fieldnames=list(rows[0]))
        w.writeheader()
        w.writerows(rows)
    return dst


def test_parity_pass(profiled_bundle, tmp_path):
    d = _bundle_with_reference(profiled_bundle, tmp_path / "ok")
    assert check([str(d), "--allow-dummy"]) == 0


def test_parity_fail(profiled_bundle, tmp_path):
    d = _bundle_with_reference(profiled_bundle, tmp_path / "bad", perturb=0.2)
    assert check([str(d), "--allow-dummy"]) == 1
