"""Cells of the engine library (`library.generated.ts`) as data: for tests and comparison with the foundry."""

from __future__ import annotations

import json
from typing import Any

from ortools.sat.python import cp_model

from .model import CellModel
from .oracle import REPO_ROOT

LIBRARY = REPO_ROOT / "packages" / "engine" / "src" / "stamps" / "cells" / "library.generated.ts"


def load_library() -> dict[str, Any]:
    source = LIBRARY.read_text(encoding="utf-8")
    start = source.index("{", source.index("cellLibrary"))
    return json.loads(source[start:].rstrip().rstrip(";"))


def library_cell(class_id: str) -> dict[str, Any]:
    return next(cell for cell in load_library()["cells"] if cell["id"] == class_id)


def assume_cell(model: CellModel, cell: dict[str, Any]) -> list:
    """Model assumptions that reproduce the cell: belt contents and directions, inserters, poles, beacons."""
    m = model.model
    literals = []
    for b, belt in enumerate(cell["belts"]):
        content = belt["content"]
        if content["kind"] == "out":
            literals.append(model.c_out[b])
        elif content["kind"] == "single":
            literals.append(model.c_single[b][int(content["slot"][2:])])
        else:
            literals.append(model.c_pair[b][(int(content["north"][2:]), int(content["south"][2:]))])
        literals.append(model.east[b] if belt["dir"] == "E" else model.east[b].Not())
    for entity in cell["body"]:
        if entity["kind"] == "arm" and entity["slot"] == 0:
            matches = [v for o, v in model.option_vars.items()
                       if o.row == entity["row"] and o.arm_y == entity["dy"] and o.column == entity["dx"] and o.arm.id == entity["prototypeId"]
                       and ((o.role == "in") == (entity["dir"] == o.face))]
            if len(matches) != 1:
                raise ValueError(f"arm {entity} has {len(matches)} model options")
            literals.append(matches[0])
        elif entity["kind"] == "pole":
            literals.append(model.pole_vars[entity["dx"], entity["dy"]])
        elif entity["kind"] == "beacon":
            literals.append(model.beacons[entity["dx"], entity["dy"]])
    assumptions = []
    for literal in literals:
        flag = m.NewBoolVar("")
        m.AddImplication(flag, literal)
        assumptions.append(flag)
    m.AddAssumptions(assumptions)
    return assumptions


def solve_assumed(model: CellModel) -> tuple[str, int | None]:
    solver = cp_model.CpSolver()
    solver.parameters.num_workers = 1
    status = solver.Solve(model.model)
    if status in (cp_model.OPTIMAL, cp_model.FEASIBLE):
        return solver.StatusName(status), solver.Value(model.area)
    return solver.StatusName(status), None
