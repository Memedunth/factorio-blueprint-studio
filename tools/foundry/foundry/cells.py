"""Foundry of machine row cells: `python -m foundry.cells --class chem-pack-yellow-am2`.

Looks for the cell of a class from `tools/cell-synth/classes.json` with a CP-SAT model (`model.py`), checks every solution with
engine code through the oracle and writes the artifact `artifacts/<class>.json`: a `CellDefinition` with a `provenance` field.
The foundry does not change the engine library (`library.generated.ts`): entries go there after the in-game test stand.
"""

from __future__ import annotations

import argparse
import json
import platform
import sys
from pathlib import Path
from typing import Any

from ortools import __version__ as ortools_version

from . import MODEL_VERSION
from .oracle import FOUNDRY_DIR, Oracle
from .probe import Probe
from .search import Options, SearchResult, search_class

ARTIFACTS = FOUNDRY_DIR / "artifacts"


def artifact_name(class_id: str, rows: list[int] | None) -> str:
    return class_id if rows is None else f"{class_id}-rows{''.join(map(str, rows))}"


def provenance(probe: Probe, result: SearchResult, options: Options, rows: list[int]) -> dict[str, Any]:
    lower = result.lower_bound
    machines = result.best.cell["objective"]["probeMachines"] if result.best else None
    return {
        "tool": "tools/foundry",
        "modelVersion": MODEL_VERSION,
        "solver": f"OR-Tools CP-SAT {ortools_version}",
        "python": platform.python_version(),
        "catalogVersion": probe.raw["catalogVersion"],
        "status": result.status,
        "lowerBoundArea": lower,
        "lowerBoundTilesPerMachine": (lower / machines) if (lower is not None and machines) else None,
        "optimality": "area (the first criterion of CellObjective); the other criteria are the best among the evaluated candidates "
                      "of the smallest area; inserter slots and poles of one structure are considered equal in area",
        "initialBoundArea": result.initial_bound,
        "referenceAreas": {
            "currentStamp": probe.raw["currentArea"],
            "library": probe.raw["library"]["objective"]["area"] if probe.raw["library"] else None,
        },
        "space": {**probe.raw["space"], "machineRows": rows, "inputArms": "any number (the search uses only the smallest)"},
        "seconds": round(result.seconds, 2),
        "workers": options.workers,
        "timeLimit": options.time_limit,
        "bucketTime": options.bucket_time,
        "ties": options.ties,
        "search": result.stats,
        "stand": "pending",
    }


def run(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(prog="python -m foundry.cells", description=__doc__.splitlines()[0])
    parser.add_argument("--class", dest="classes", action="append", required=True, help="class from classes.json (can be repeated)")
    parser.add_argument("--rows", help="machine rows instead of the class ones, e.g. 2 or 1,2")
    parser.add_argument("--bound", type=int, help="initial block area bound (by default the larger of the stamp and library areas)")
    parser.add_argument("--time-limit", type=float, default=120.0, help="time limit of one CP-SAT solve, s")
    parser.add_argument("--bucket-time", type=float, default=120.0, help="budget of the sequential phase per bucket, s")
    parser.add_argument("--workers", type=int, default=8, help="screening processes and CP-SAT threads")
    parser.add_argument("--no-ties", action="store_true", help="do not enumerate ties on area")
    parser.add_argument("--out", type=Path, default=ARTIFACTS, help="artifact folder")
    parser.add_argument("--dry-run", action="store_true", help="report only, without writing the artifact")
    parser.add_argument("--ascii", action="store_true", help="ASCII of the found block")
    args = parser.parse_args(argv)
    rows = [int(r) for r in args.rows.split(",")] if args.rows else None
    exit_code = 0
    with Oracle() as oracle:
        for class_id in args.classes:
            probe = Probe(oracle.probe(class_id))
            options = Options(machine_rows=rows, time_limit=args.time_limit, bucket_time=args.bucket_time,
                              workers=args.workers, initial_bound=args.bound, ties=not args.no_ties, log=lambda line: print(line, flush=True))
            result = search_class(probe, oracle, options)
            used_rows = rows or probe.raw["space"]["machineRows"]
            record = provenance(probe, result, options, used_rows)
            name = artifact_name(class_id, rows)
            print(f"{class_id}: {result.status}, lower bound {result.lower_bound}, {result.seconds:.1f} s, "
                  f"model defects {result.stats['modelErrors']}")
            if result.best is None:
                exit_code = 1
                document: dict[str, Any] = {"id": class_id, "kind": "no-cell", "provenance": record}
            else:
                cell = result.best.cell
                objective = cell["objective"]
                cell["search"] = {
                    "complete": result.status == "optimal",
                    "nodes": result.stats["branches"],
                    "nodeLimit": 0,
                    "bestBoundTilesPerMachine": (result.lower_bound or objective["area"]) / objective["probeMachines"],
                    "candidates": result.stats["evaluations"],
                    "rejectedByValidation": result.stats["rejectedByValidation"],
                    "poleSubproblems": {"calls": result.stats["poleCuts"], "nodes": 0, "truncated": 0},
                }
                document = {**cell, "provenance": record}
                print(f"  block {objective['width']}×{objective['height']} = {objective['area']}, ports {objective['ports']}, "
                      f"{objective['tilesPerMachine']:.2f} tiles/machine\n  {objective['canonical'].split('|')[0]}")
                if args.ascii and result.best.ascii:
                    print(result.best.ascii)
            if not args.dry_run:
                args.out.mkdir(parents=True, exist_ok=True)
                path = args.out / f"{name}.json"
                path.write_text(json.dumps(document, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
                print(f"  artifact: {path.relative_to(FOUNDRY_DIR) if path.is_relative_to(FOUNDRY_DIR) else path}")
    return exit_code


if __name__ == "__main__":
    sys.exit(run())
