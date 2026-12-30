import json
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
FIXTURES = Path(__file__).resolve().parent / "fixtures"


@pytest.fixture(scope="session")
def probes():
    """Answers of the `probe` oracle for three classes (to update, see the "Tests" section of the README)."""
    from foundry.probe import Probe

    raw = json.loads((FIXTURES / "probes.json").read_text(encoding="utf-8"))
    return {key: Probe(value) for key, value in raw.items()}
