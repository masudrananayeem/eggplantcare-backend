import shutil
import sys
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
sys.path.insert(0, str(ROOT / "tools"))


@pytest.fixture(scope="session")
def dummy_bundle(tmp_path_factory) -> Path:
    from make_dummy_bundle import main
    out = tmp_path_factory.mktemp("bundle")
    main(str(out), profiles=False)  # v8-style manifest without profiles (back-compat)
    return out


@pytest.fixture(scope="session")
def profiled_bundle(tmp_path_factory) -> Path:
    from make_dummy_bundle import main
    out = tmp_path_factory.mktemp("profiled")
    main(str(out), profiles=True)
    return out


@pytest.fixture()
def bundle_copy(dummy_bundle, tmp_path) -> Path:
    dst = tmp_path / "b"
    shutil.copytree(dummy_bundle, dst)
    return dst
