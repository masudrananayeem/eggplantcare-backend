"""Loads and verifies a frozen BI-EDE model bundle (manifest + ONNX members).

A bundle holds one or more ONNX members and one or more *profiles*. A profile is
a named way of combining members, for example:

    t3_uniform     all three backbones, uniform soft voting (thesis primary method)
    t3_weighted    all three backbones, frozen validation-fitted weights
    t3_convnext    ConvNeXt-Tiny alone (single backbone)

Profiles let one deployed service serve several registered "models" from the
same frozen checkpoints; the admin console chooses which one is active.
Manifests without a "profiles" list (v8 bundles) get one implicit profile
called "default" built from the top-level "fusion" block.
"""
from __future__ import annotations

import hashlib
import json
import math
import os
import re
from dataclasses import dataclass
from pathlib import Path

import numpy as np
import onnxruntime as ort

from .preprocess import PreprocessConfig

MANIFEST_SCHEMA = "bi-ede-model-bundle/1"
STUDY_CLASS_ORDER = ["healthy", "fungal", "mosaic_virus"]
FUSION_METHODS = {"uniform_soft_voting", "weighted_soft_voting", "single_model"}
PROFILE_ID = re.compile(r"^[a-z0-9][a-z0-9_-]{0,39}$")


class BundleError(RuntimeError):
    """The bundle is incomplete, tampered with or inconsistent with the study protocol."""


class UnknownProfile(KeyError):
    """The requested profile does not exist in this bundle."""


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as fh:
        for chunk in iter(lambda: fh.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def softmax(logits: np.ndarray) -> np.ndarray:
    z = logits.astype(np.float64)
    z = z - z.max(axis=-1, keepdims=True)
    e = np.exp(z)
    return e / e.sum(axis=-1, keepdims=True)


@dataclass
class Member:
    name: str
    sha256: str
    session: ort.InferenceSession
    input_name: str
    output_name: str
    output_type: str  # "logits" | "probabilities"

    def predict(self, x: np.ndarray) -> np.ndarray:
        out = self.session.run([self.output_name], {self.input_name: x})[0]
        out = np.asarray(out, dtype=np.float64).reshape(x.shape[0], -1)
        probs = softmax(out) if self.output_type == "logits" else out
        if not np.all(np.isfinite(probs)):
            raise BundleError(f"member {self.name} produced non-finite output")
        return probs


@dataclass
class Profile:
    id: str
    label: str
    member_names: list[str]
    method: str
    weights: np.ndarray  # aligned with member_names

    def public(self) -> dict:
        return {
            "id": self.id,
            "label": self.label,
            "members": list(self.member_names),
            "fusion": {"method": self.method, "weights": dict(zip(self.member_names, self.weights.round(6).tolist()))},
        }


@dataclass
class Bundle:
    manifest: dict
    manifest_sha256: str
    class_order: list[str]
    preprocess: PreprocessConfig
    members: list[Member]
    profiles: dict[str, Profile]
    default_profile: str

    @property
    def bundle_id(self) -> str:
        return str(self.manifest["bundleId"])

    @property
    def dummy(self) -> bool:
        return bool(self.manifest.get("dummy", False))

    # Back-compat helpers (v8 API): the default profile's fusion.
    @property
    def fusion_method(self) -> str:
        return self.profiles[self.default_profile].method

    @property
    def weights(self) -> np.ndarray:
        return self.profiles[self.default_profile].weights

    def profile(self, profile_id: str | None = None) -> Profile:
        pid = profile_id or self.default_profile
        if pid not in self.profiles:
            raise UnknownProfile(pid)
        return self.profiles[pid]

    def profile_members(self, profile_id: str | None = None) -> list[Member]:
        by_name = {m.name: m for m in self.members}
        return [by_name[n] for n in self.profile(profile_id).member_names]

    def predict(self, x: np.ndarray, profile_id: str | None = None) -> tuple[np.ndarray, list[np.ndarray]]:
        prof = self.profile(profile_id)
        member_probs = [m.predict(x) for m in self.profile_members(prof.id)]
        fused = np.tensordot(prof.weights, np.stack(member_probs, axis=0), axes=1)
        fused = fused / fused.sum(axis=-1, keepdims=True)
        return fused, member_probs

    def public_info(self, profile_id: str | None = None) -> dict:
        """Public model card. Top-level fusion/members describe the requested profile."""
        m = self.manifest
        prof = self.profile(profile_id)
        sha = {mm.name: mm.sha256 for mm in self.members}
        return {
            "schema": m.get("schema"),
            "bundleId": self.bundle_id,
            "dummy": self.dummy,
            "regime": m.get("regime"),
            "checkpointPolicy": m.get("checkpointPolicy"),
            "seed": m.get("seed"),
            "classOrder": self.class_order,
            "preprocessing": m.get("preprocessing"),
            "profile": prof.id,
            "profileLabel": prof.label,
            "fusion": prof.public()["fusion"],
            "members": [{"name": n, "sha256": sha[n]} for n in prof.member_names],
            "profiles": [p.public() for p in self.profiles.values()],
            "defaultProfile": self.default_profile,
            "manifestSha256": self.manifest_sha256,
            "freezeRecordSha256": m.get("freezeRecordSha256"),
            "createdAt": m.get("createdAt"),
        }


def _build_profile(raw: dict, member_names: list[str], *, implicit_id: str | None = None) -> Profile:
    pid = implicit_id or str(raw.get("id") or "")
    if not PROFILE_ID.match(pid):
        raise BundleError(f"profile id {pid!r} must match {PROFILE_ID.pattern}")
    names = list(raw.get("members") or member_names)
    if not names or len(set(names)) != len(names) or any(n not in member_names for n in names):
        raise BundleError(f"profile {pid}: members must be a non-empty list of unique bundle member names")
    fusion = raw.get("fusion") or {}
    method = fusion.get("method")
    if method not in FUSION_METHODS:
        raise BundleError(f"profile {pid}: fusion.method must be one of {sorted(FUSION_METHODS)}")
    if method == "single_model" and len(names) != 1:
        raise BundleError(f"profile {pid}: single_model needs exactly one member")
    if method == "weighted_soft_voting":
        w = fusion.get("weights") or {}
        if set(w) != set(names):
            raise BundleError(f"profile {pid}: weighted fusion needs one weight per member name")
        weights = np.asarray([float(w[n]) for n in names], dtype=np.float64)
        if np.any(weights < 0) or not math.isclose(weights.sum(), 1.0, abs_tol=1e-6):
            raise BundleError(f"profile {pid}: fusion weights must be non-negative and sum to 1")
    else:
        weights = np.full(len(names), 1.0 / len(names))
        if len(names) == 1:
            method = "single_model"
    label = str(raw.get("label") or pid)[:120]
    return Profile(pid, label, names, method, weights)


def load_bundle(bundle_dir: str | os.PathLike, *, allow_dummy: bool = False, expected_class_order: list[str] | None = None,
                intra_op_threads: int | None = None) -> Bundle:
    root = Path(bundle_dir)
    manifest_path = root / "model_manifest.json"
    if not manifest_path.is_file():
        raise BundleError(f"{manifest_path} not found")
    raw_bytes = manifest_path.read_bytes()
    manifest = json.loads(raw_bytes)
    manifest_sha256 = hashlib.sha256(raw_bytes).hexdigest()

    if manifest.get("schema") != MANIFEST_SCHEMA:
        raise BundleError(f"manifest schema must be {MANIFEST_SCHEMA!r}")
    if not manifest.get("bundleId"):
        raise BundleError("manifest.bundleId is required")
    if manifest.get("dummy") and not allow_dummy:
        raise BundleError("refusing to serve a DUMMY bundle (set ALLOW_DUMMY_BUNDLE=1 only for plumbing tests)")

    class_order = list(manifest.get("classOrder") or [])
    expected = expected_class_order or STUDY_CLASS_ORDER
    if class_order != expected:
        raise BundleError(f"classOrder {class_order} does not match the study order {expected}")

    preprocess = PreprocessConfig.from_manifest(manifest.get("preprocessing") or {})

    members_raw = manifest.get("members") or []
    if not members_raw:
        raise BundleError("manifest.members is empty")
    names = [m.get("name") for m in members_raw]
    if len(set(names)) != len(names) or not all(names):
        raise BundleError("member names must be unique and non-empty")

    options = ort.SessionOptions()
    options.graph_optimization_level = ort.GraphOptimizationLevel.ORT_ENABLE_ALL
    if intra_op_threads:
        options.intra_op_num_threads = intra_op_threads

    members: list[Member] = []
    for m in members_raw:
        file_path = (root / str(m["file"])).resolve()
        if root.resolve() not in file_path.parents:
            raise BundleError(f"member file escapes the bundle directory: {m['file']}")
        if not file_path.is_file():
            raise BundleError(f"member file missing: {m['file']}")
        actual = sha256_file(file_path)
        if actual != m.get("sha256"):
            raise BundleError(f"SHA-256 mismatch for {m['file']}: manifest {m.get('sha256')} vs file {actual}")
        session = ort.InferenceSession(str(file_path), sess_options=options, providers=["CPUExecutionProvider"])
        input_name = m.get("inputName") or session.get_inputs()[0].name
        output_name = m.get("outputName") or session.get_outputs()[0].name
        output_type = m.get("outputType", "logits")
        if output_type not in {"logits", "probabilities"}:
            raise BundleError(f"member {m['name']}: outputType must be logits or probabilities")
        members.append(Member(m["name"], actual, session, input_name, output_name, output_type))

    profiles: dict[str, Profile] = {}
    raw_profiles = manifest.get("profiles")
    if raw_profiles:
        if not isinstance(raw_profiles, list):
            raise BundleError("manifest.profiles must be a list")
        for raw in raw_profiles:
            prof = _build_profile(raw or {}, names)
            if prof.id in profiles:
                raise BundleError(f"duplicate profile id {prof.id}")
            profiles[prof.id] = prof
    else:
        profiles["default"] = _build_profile({"fusion": manifest.get("fusion") or {}, "label": "Default"}, names, implicit_id="default")
    default_profile = str(manifest.get("defaultProfile") or next(iter(profiles)))
    if default_profile not in profiles:
        raise BundleError(f"defaultProfile {default_profile!r} is not one of {list(profiles)}")

    bundle = Bundle(manifest, manifest_sha256, class_order, preprocess, members, profiles, default_profile)

    # Self-test: a neutral image must produce a finite probability vector of the right size for every profile.
    s = preprocess.input_size
    probe = np.zeros((1, 3, s, s), dtype=np.float32)
    for pid in profiles:
        fused, member_probs = bundle.predict(probe, pid)
        for name, p in zip(profiles[pid].member_names, member_probs):
            if p.shape != (1, len(class_order)):
                raise BundleError(f"member {name} returned shape {p.shape}, expected (1, {len(class_order)})")
            if not math.isclose(float(p.sum()), 1.0, abs_tol=1e-4):
                raise BundleError(f"member {name} probabilities do not sum to 1 — check outputType")
        if not np.all(np.isfinite(fused)):
            raise BundleError(f"profile {pid}: fused output is not finite")
    return bundle
