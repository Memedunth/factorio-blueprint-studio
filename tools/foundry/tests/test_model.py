import pytest
from ortools.sat.python import cp_model

from foundry.library import assume_cell, library_cell, solve_assumed
from foundry.model import Bucket, CellModel, row_counts
from foundry.stacks import enumerate_stacks


def bucket_for(probe, text, k, gap, machines):
    mw, mh = probe.machine_size
    beacon = probe.beacon_size[1] if probe.beacon_size and probe.beacons_per_machine else 0
    stack = next(s for s in enumerate_stacks(mh, [1, 2], beacon, probe.fluid_inputs > 0) if s.text == text)
    return Bucket(stack, k, gap, machines, mw)


@pytest.mark.parametrize("class_id, expected_bound", [
    ("chem-pack-yellow-am2", 364),   # body, margins and fan-out bound give exactly the block area
    ("plastic-yellow-chem", 494),    # 16×26 of body + comb (2 columns) + pipe column
    ("ac-red-am3-b4", 594),          # 792 in the engine: the model does not count fan-out beyond the bound and edge beacons
])
def test_library_cell_lies_in_model_space(probes, class_id, expected_bound):
    """The foundry space contains the library cell, and the model area is a lower bound of its block area."""
    probe = probes[class_id]
    cell = library_cell(class_id)
    model = CellModel(probe, bucket_for(probe, cell["objective"]["canonical"].split("|")[0], cell["period"]["machines"],
                                        cell["period"]["gap"], cell["objective"]["probeMachines"]), 10**6)
    assume_cell(model, cell)
    status, area = solve_assumed(model)
    assert status == "OPTIMAL"
    assert area == expected_bound
    assert area <= cell["objective"]["area"]


def test_belt_end_rule_matches_engine(probes):
    """The model rejects a dead end of a raw material belt in the T junction mouth of a neighbouring belt (`CELL_BELT_END`)."""
    probe = probes["chem-pack-yellow-am2"]
    model = CellModel(probe, bucket_for(probe, "BIMIBBIMIB", 2, 0, 16), 10**6)
    # Belt y=6 is raw material heading west with a pickup in column 0; the neighbouring y=7 is a pair merging from the left.
    m = model.model
    m.Add(model.c_out[1] == 0)
    m.Add(model.east[1] == 0)
    m.Add(sum(model.c_pair[2].values()) == 1)
    m.Add(model.east[2] == 1)
    solver = cp_model.CpSolver()
    solver.parameters.num_workers = 1
    assert solver.Solve(m) in (cp_model.OPTIMAL, cp_model.FEASIBLE)
    m.Add(sum(v for o, v in model.option_vars.items() if o.belt == 1 and o.column == 0) >= 1)
    assert solver.Solve(m) == cp_model.INFEASIBLE


def test_class3_bucket_optimum(probes):
    """The bucket of the class 3 cell the foundry found: model optimum 456 (19×24)."""
    probe = probes["plastic-yellow-chem"]
    model = CellModel(probe, bucket_for(probe, "FMIBBIMF", 2, 1, 16), 10**6)
    solver = cp_model.CpSolver()
    solver.parameters.num_workers = 4
    assert solver.Solve(model.model) == cp_model.OPTIMAL
    assert solver.Value(model.area) == 456


def test_row_counts_like_engine():
    assert row_counts(16, 2, 1) == [8, 8]
    assert row_counts(15, 2, 2) == [4, 4, 4, 3]
    assert row_counts(11, 1, 1) == [11]


def test_stack_choices():
    from foundry.stacks import Stack
    stack = Stack(("M",), (0,), 3, 2)
    bucket = Bucket(stack, 2, 0, 16, 3)
    assert [(c.stacks, c.per_row, c.periods) for c in bucket.stack_choices()][:3] == [(1, 8, 4), (2, 4, 2), (3, 3, 2)]
