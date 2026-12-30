"""Updates `tests/fixtures/probes.json`: the answers of the `probe` oracle for the classes the pytest tests use."""

from __future__ import annotations

import json

from .oracle import FOUNDRY_DIR, Oracle

CLASSES = ["chem-pack-yellow-am2", "plastic-yellow-chem", "ac-red-am3-b4"]


def main() -> None:
    with Oracle() as oracle:
        probes = {class_id: oracle.probe(class_id) for class_id in CLASSES}
    path = FOUNDRY_DIR / "tests" / "fixtures" / "probes.json"
    path.write_text(json.dumps(probes, ensure_ascii=False, indent=1) + "\n", encoding="utf-8")
    print(f"written {path}")


if __name__ == "__main__":
    main()
