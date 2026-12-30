"""Search for a class cell: buckets (stack × period × machine count) by lower area bound, CP-SAT in each.

The oracle assembles every model solution into a block with engine code. The model promises that `analyzeCell` and the margins
give no issues (otherwise it is a model defect) and that the block area is at least its area. What the engine adds beyond the
model (port fan-out, edge beacons, the full validator) returns into the model as a cut:

- a structure (belt contents and directions, number of stacks, which rows use which belts, beacons) is not considered
  again after evaluation: inserter slots and poles of one structure are considered equal in area, as in the
  search (`tools/cell-synth`: slots of one structure are assembled only when they give fewer poles);
- a validator refusal not determined by the structure removes only this solution (up to `MAX_NOGOODS_PER_STRUCTURE` times).
"""

from __future__ import annotations

import time
from dataclasses import dataclass, field
from multiprocessing import Pool
from typing import Any, Callable

from ortools.sat.python import cp_model

from .model import OBJECTIVE_AREA_WEIGHT, Bucket, CellModel, fluid_layout
from .oracle import Oracle
from .probe import Probe
from .stacks import enumerate_stacks

STRUCTURAL_CODES = {"CELL_PORT_LIMIT", "CELL_ROUTE", "CELL_LANE_RATE", "CELL_PORT", "CELL_OVERLAP", "CELL_BEACON_COUNT"}
MAX_NOGOODS_PER_STRUCTURE = 5
PRESOLVE_PROBING_LIMIT = 1.0


@dataclass
class Options:
    machine_rows: list[int] | None = None
    time_limit: float = 60.0
    # Budget of the sequential phase per bucket: when the model is too weak (the engine rejects structure after structure), the
    # bucket stays open with the model's lower bound, and the class status is no higher than `feasible`.
    bucket_time: float = 120.0
    workers: int = 8
    initial_bound: int | None = None
    ties: bool = True
    log: Callable[[str], None] = print


@dataclass
class Candidate:
    cost: tuple
    cell: dict[str, Any]
    ascii: str | None = None


@dataclass
class SearchResult:
    best: Candidate | None
    status: str  # optimal | feasible | infeasible | unknown
    lower_bound: int | None
    initial_bound: int
    seconds: float
    stats: dict[str, Any] = field(default_factory=dict)


def cost_of(cell: dict[str, Any]) -> tuple:
    objective = cell["objective"]
    machines = objective["probeMachines"]
    return (objective["area"], objective["ports"], round(objective["entitiesPerMachine"] * machines),
            round(objective["polesPerMachine"] * machines), objective["canonical"])


def make_buckets(probe: Probe, rows: list[int], gaps: list[int], periods: list[int]) -> list[Bucket]:
    mw, mh = probe.machine_size
    beacon = probe.beacon_size
    stacks = enumerate_stacks(mh, rows, beacon[1] if beacon and probe.beacons_per_machine else 0, probe.fluid_inputs > 0)
    buckets = []
    for stack in stacks:
        if probe.beacons_per_machine > 0 and "K" not in stack.tokens:
            continue
        if "B" not in stack.tokens or fluid_layout(stack, probe, mh) is None:
            continue
        for machines in probe.machine_counts:
            for k in periods:
                for gap in gaps:
                    buckets.append(Bucket(stack, k, gap, machines, mw))
    buckets.sort(key=lambda b: (b.static_bound(), b.stack.height, b.stack.rows, b.stack.text, b.k, b.gap, b.machines))
    return buckets


def _screen(job: tuple) -> tuple[str, int, int, float]:
    """A bucket without the oracle: infeasible, with a solution (optimum of the model area) or not closed in time."""
    raw, bucket, bound, time_limit = job
    model = CellModel(Probe(raw), bucket, bound)
    if not model.feasible_layout:
        return "infeasible", 0, 0, 0.0
    solver = cp_model.CpSolver()
    solver.parameters.max_time_in_seconds = time_limit
    solver.parameters.num_workers = 1
    status = solver.Solve(model.model)
    if status == cp_model.INFEASIBLE:
        return "infeasible", 0, solver.NumBranches(), solver.WallTime()
    if status == cp_model.OPTIMAL:
        return "solved", solver.Value(model.area), solver.NumBranches(), solver.WallTime()
    lower = max(bucket.static_bound(), int(solver.BestObjectiveBound()) // OBJECTIVE_AREA_WEIGHT)
    return "unknown", lower, solver.NumBranches(), solver.WallTime()


def search_class(probe: Probe, oracle: Oracle, options: Options) -> SearchResult:
    started = time.perf_counter()
    space = probe.raw["space"]
    rows = options.machine_rows or space["machineRows"]
    buckets = make_buckets(probe, rows, space["gaps"], space["periods"])
    library = probe.raw["library"]
    # The initial bound is the area of the library cell (gate: no worse than it), and without a library the area of the current
    # stamp. The bound only prunes buckets: a tighter bound makes screening faster, and proofs refer only to it.
    initial = options.initial_bound or (library["objective"]["area"] if library else probe.raw["currentArea"])
    incumbent_area = initial
    best: Candidate | None = None
    stats: dict[str, Any] = {
        "buckets": len(buckets), "bucketsSolved": 0, "bucketsPrunedByBound": 0, "bucketsInfeasible": 0, "bucketsOpen": 0, "bucketsOverBudget": 0, "bucketsClosed": 0,
        "solves": 0, "branches": 0, "evaluations": 0, "structureCuts": 0, "nogoods": 0, "modelErrors": 0,
        "rejectedByEngine": 0, "rejectedByValidation": 0, "poleCuts": 0, "lowerBoundViolations": 0, "stackMismatches": 0,
        "modelErrorDetails": [], "solverSeconds": 0.0, "engineCodes": {},
    }
    open_bounds: list[int] = []
    # Evaluation that removed the solution without a proof (limit of refusals per structure): its model area.
    unproven: list[int] = []
    log = options.log
    log(f"{probe.class_id}: {len(buckets)} buckets (rows {rows}), initial bound {initial}")

    # Screening: every bucket under the initial bound is solved separately (one CP-SAT thread per process). An infeasible
    # bucket is closed by proof; for the rest the model optimum is a tighter lower bound than the geometric one.
    screened = [b for b in buckets if b.static_bound() <= initial]
    stats["bucketsPrunedByBound"] = len(buckets) - len(screened)
    screen_started = time.perf_counter()
    bounds: dict[int, int] = {}
    jobs = [(probe.raw, bucket, initial, options.time_limit) for bucket in screened]
    with Pool(options.workers) as pool:
        for index, (status, value, branches, wall) in enumerate(pool.imap(_screen, jobs, chunksize=4)):
            stats["solves"] += 1
            stats["branches"] += branches
            stats["solverSeconds"] += wall
            if status == "infeasible":
                stats["bucketsInfeasible"] += 1
            elif status == "unknown":
                stats["bucketsOpen"] += 1
                open_bounds.append(value)
            else:
                bounds[index] = value
            if (index + 1) % 2000 == 0:
                log(f"  screened {index + 1}/{len(screened)} ({time.perf_counter() - screen_started:.0f} s)")
    stats["screenSeconds"] = round(time.perf_counter() - screen_started, 2)
    log(f"  screened {len(screened)} buckets in {stats['screenSeconds']} s: {len(bounds)} have a model solution, "
        f"{stats['bucketsInfeasible']} infeasible, {stats['bucketsOpen']} not closed")

    for index in sorted(bounds, key=lambda i: (bounds[i], i)):
        bucket = screened[index]
        bound = bounds[index]
        if bound > incumbent_area or (bound == incumbent_area and not options.ties):
            continue
        stats["bucketsSolved"] += 1
        log(f"  bucket {bucket.key}: model bound {bound}, best area {incumbent_area} "
            f"({time.perf_counter() - started:.1f} s)")
        model = CellModel(probe, bucket, incumbent_area if options.ties else incumbent_area - 1)
        if not model.feasible_layout:
            stats["bucketsInfeasible"] += 1
            continue
        rejected_by_structure: dict[tuple, int] = {}
        bucket_started = time.perf_counter()
        bucket_lower = bound
        while True:
            if time.perf_counter() - bucket_started > options.bucket_time:
                stats["bucketsOpen"] += 1
                stats["bucketsOverBudget"] += 1
                open_bounds.append(bucket_lower)
                log(f"  {bucket.key}: budget {options.bucket_time:.0f} s exhausted, model bound {bucket_lower}")
                break
            solver = cp_model.CpSolver()
            solver.parameters.max_time_in_seconds = options.time_limit
            solver.parameters.num_workers = options.workers
            # After every cut the model is solved anew; full presolve probing (one thread) on two-row models
            # took minutes per solution, so its time is limited.
            solver.parameters.presolve_probing_deterministic_time_limit = PRESOLVE_PROBING_LIMIT
            status = solver.Solve(model.model)
            stats["solves"] += 1
            stats["branches"] += solver.NumBranches()
            stats["solverSeconds"] += solver.WallTime()
            if status == cp_model.INFEASIBLE:
                stats["bucketsClosed"] += 1
                break
            if status not in (cp_model.OPTIMAL, cp_model.FEASIBLE):
                stats["bucketsOpen"] += 1
                open_bounds.append(max(bound, int(solver.BestObjectiveBound()) // 1000))
                log(f"  {bucket.key}: no solution within {options.time_limit} s")
                break
            # After cuts the model optimum is a lower bound of the not yet evaluated part of the bucket.
            bucket_lower = max(bucket_lower, int(solver.BestObjectiveBound()) // OBJECTIVE_AREA_WEIGHT)
            if status == cp_model.FEASIBLE:
                # Time limit: take the found solution and remember the bucket bound.
                open_bounds.append(max(bound, int(solver.BestObjectiveBound()) // 1000))
            decoded = model.decode(solver)
            cuts = model.pole_cuts(decoded.poles)
            if cuts:
                stats["poleCuts"] += cuts
                continue
            stats["evaluations"] += 1
            evaluation = oracle.evaluate(probe.class_id, decoded.skeleton, validate=False)
            key_id = decoded.signature
            if evaluation["modelIssues"]:
                stats["modelErrors"] += 1
                if len(stats["modelErrorDetails"]) < 20:
                    stats["modelErrorDetails"].append({"bucket": bucket.key, "issues": evaluation["modelIssues"][:5]})
                log(f"  MODEL DEFECT {bucket.key}: {evaluation['modelIssues'][:3]}")
                model.forbid(decoded.exact_literals)
                stats["nogoods"] += 1
                continue
            if evaluation["blockIssues"]:
                stats["rejectedByEngine"] += 1
                codes = {issue.split(":")[0] for issue in evaluation["blockIssues"]}
                for code in codes:
                    stats["engineCodes"][code] = stats["engineCodes"].get(code, 0) + 1
                if codes <= STRUCTURAL_CODES:
                    model.forbid(decoded.key_literals)
                    stats["structureCuts"] += 1
                else:
                    count = rejected_by_structure.get(key_id, 0) + 1
                    rejected_by_structure[key_id] = count
                    if count >= MAX_NOGOODS_PER_STRUCTURE:
                        unproven.append(decoded.model_area)
                        model.forbid(decoded.key_literals)
                        stats["structureCuts"] += 1
                    else:
                        model.forbid(decoded.exact_literals)
                        stats["nogoods"] += 1
                continue
            cell = evaluation["cell"]
            area = cell["objective"]["area"]
            if area < decoded.model_area:
                stats["lowerBoundViolations"] += 1
                log(f"  MODEL DEFECT {bucket.key}: block area {area} is less than the model bound {decoded.model_area}")
            if cell["objective"]["height"] != decoded.stacks * bucket.stack.height:
                stats["stackMismatches"] += 1
            cost = cost_of(cell)
            if (best is None or cost < best.cost) and area <= incumbent_area:
                validated = oracle.evaluate(probe.class_id, decoded.skeleton, validate=True, ascii=True)
                if validated["validationErrors"]:
                    stats["rejectedByValidation"] += 1
                    count = rejected_by_structure.get(key_id, 0) + 1
                    rejected_by_structure[key_id] = count
                    if count >= MAX_NOGOODS_PER_STRUCTURE:
                        unproven.append(decoded.model_area)
                        model.forbid(decoded.key_literals)
                        stats["structureCuts"] += 1
                    else:
                        model.forbid(decoded.exact_literals)
                        stats["nogoods"] += 1
                    continue
                best = Candidate(cost, validated["cell"], validated.get("ascii"))
                log(f"  {bucket.key}: block {cell['objective']['width']}×{cell['objective']['height']} = {area}, "
                    f"ports {cost[1]}, entities {cost[2]}, poles {cost[3]} ({time.perf_counter() - started:.1f} s)")
                if area < incumbent_area:
                    incumbent_area = area
                    model.tighten(incumbent_area if options.ties else incumbent_area - 1)
            model.forbid(decoded.key_literals)
            stats["structureCuts"] += 1

    seconds = time.perf_counter() - started
    pending = [b for b in open_bounds + unproven if b <= incumbent_area]
    if best is None:
        if pending:
            status, lower = "unknown", min(pending)
        else:
            status, lower = "infeasible", None
    elif pending and min(pending) < best.cost[0]:
        status, lower = "feasible", min(pending)
    else:
        status, lower = "optimal", best.cost[0]
    stats["oracleCalls"] = oracle.calls
    return SearchResult(best, status, lower, initial, seconds, stats)
