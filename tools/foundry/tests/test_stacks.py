import json

from conftest import FIXTURES
from foundry.stacks import enumerate_stacks


def test_same_stacks_as_cell_synth():
    """The stack space is the same as `enumerateStacks` of the search (`fixtures/stacks.json` is written from TypeScript)."""
    expected = json.loads((FIXTURES / "stacks.json").read_text(encoding="utf-8"))
    cases = {"class1": (3, [1, 2], 0, False), "class2": (3, [1, 2], 3, False), "class3": (3, [1, 2], 0, True)}
    for name, args in cases.items():
        assert sorted(s.text for s in enumerate_stacks(*args)) == expected[name], name


def test_heights_and_rows():
    stacks = {s.text: s for s in enumerate_stacks(3, [1, 2])}
    stack = stacks["BIMIBBIMIB"]
    assert stack.height == 14
    assert stack.rows == 2
    assert stack.rows_of("M") == [2, 9]
    assert stack.rows_of("B") == [0, 6, 7, 13]
