"""Deployment-equivalence check (run before connecting a real bundle to the app).

Compares this service's preprocessing + ONNX inference with reference probabilities
that the export script computed with the *training code* (PyTorch checkpoints and the
deterministic evaluation transform). Reference images must be SOURCE validation images
(never internal-test or field-test images).

The reference CSV (parity/parity_reference.csv) may contain
  p_<member>_<class>   per-member probabilities  → every member is checked, and every
                        profile is re-derived from them
  fused_<class>         fused probabilities of the default profile (v8 exports)

Usage:
    python tools/check_parity.py BUNDLE_DIR [--atol 0.002] [--allow-dummy]
Exit code 0 = PASS, 1 = FAIL.
"""
from __future__ import annotations

import argparse
import csv
import sys
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from app.bundle import load_bundle  # noqa: E402
from app.preprocess import decode_image, to_tensor  # noqa: E402


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("bundle_dir")
    ap.add_argument("--atol", type=float, default=2e-3, help="max allowed absolute probability difference")
    ap.add_argument("--allow-dummy", action="store_true")
    args = ap.parse_args(argv)

    root = Path(args.bundle_dir)
    ref_path = root / "parity" / "parity_reference.csv"
    if not ref_path.is_file():
        print(f"FAIL: {ref_path} not found — export the bundle with parity images first")
        return 1
    bundle = load_bundle(root, allow_dummy=args.allow_dummy)
    classes = bundle.class_order
    member_names = [m.name for m in bundle.members]

    worst, mismatched, n, checked = 0.0, [], 0, set()
    with ref_path.open(newline="") as fh:
        reader = csv.DictReader(fh)
        cols = set(reader.fieldnames or [])
        has_members = all(f"p_{m}_{c}" in cols for m in member_names for c in classes)
        has_fused = all(f"fused_{c}" in cols for c in classes)
        if not has_members and not has_fused:
            print("FAIL: reference CSV has neither p_<member>_<class> nor fused_<class> columns")
            return 1
        for row in reader:
            image = decode_image((root / "parity" / row["file"]).read_bytes(), bundle.preprocess.exif_transpose)
            x = to_tensor(image, bundle.preprocess)
            if has_members:
                refs = {m: np.asarray([float(row[f"p_{m}_{c}"]) for c in classes]) for m in member_names}
                for member in bundle.members:
                    got = member.predict(x)[0]
                    diff = float(np.abs(got - refs[member.name]).max())
                    worst = max(worst, diff)
                    checked.add(f"member:{member.name}")
                    if int(np.argmax(got)) != int(np.argmax(refs[member.name])):
                        mismatched.append(f"{row['file']}:{member.name}")
                for pid, prof in bundle.profiles.items():
                    fused, _ = bundle.predict(x, pid)
                    ref = np.tensordot(prof.weights, np.stack([refs[m] for m in prof.member_names]), axes=1)
                    ref = ref / ref.sum()
                    diff = float(np.abs(fused[0] - ref).max())
                    worst = max(worst, diff)
                    checked.add(f"profile:{pid}")
                    if int(np.argmax(fused[0])) != int(np.argmax(ref)):
                        mismatched.append(f"{row['file']}:{pid}")
            if has_fused:
                fused, _ = bundle.predict(x)
                ref = np.asarray([float(row[f"fused_{c}"]) for c in classes])
                diff = float(np.abs(fused[0] - ref).max())
                worst = max(worst, diff)
                checked.add(f"profile:{bundle.default_profile} (fused column)")
                if int(np.argmax(fused[0])) != int(np.argmax(ref)):
                    mismatched.append(f"{row['file']}:fused")
            n += 1

    print(f"images checked: {n}")
    print(f"checked: {', '.join(sorted(checked))}")
    print(f"max |p_service - p_reference|: {worst:.6f} (tolerance {args.atol})")
    print(f"argmax disagreements: {len(mismatched)} {mismatched[:10]}")
    ok = n > 0 and worst <= args.atol and not mismatched
    print("PASS" if ok else "FAIL — fix preprocessing/export before using this bundle in the app")
    return 0 if ok else 1


if __name__ == "__main__":
    raise SystemExit(main())
