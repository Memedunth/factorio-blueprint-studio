"""Foundry of belt balancers: `python -m foundry.balancers --size 4-4 --minutes 5`, then `--publish`.

For every pair of sizes: graphs of splitters that divide equally (`splitter_search.py`, checked by the belt model in
`splitter_graph.py`), then the smallest layout of each on tiles (`balancer_search.py`). Two kinds of design:

- `plain`: equal outputs for every set of full inputs, and full flow with all inputs full and all outputs open;
- `tu`: full flow for every set of full inputs and open outputs.

The best layouts and the graphs stay in `.work/balancers.json`, so a run can go on where the last one ended. `--publish` checks every
design again from its tiles and writes `packages/data/src/generated/balancerDesigns.json` with the provenance of each.
"""

from __future__ import annotations

import os

# Before numpy: a worker uses one core.
os.environ.setdefault("OPENBLAS_NUM_THREADS", "1")

import argparse
import json
import sys
import time
from dataclasses import asdict, dataclass, field
from functools import lru_cache
from multiprocessing import Pool
from typing import Any

from ortools import __version__ as ortools_version

from .balancer_layout import Layout, drawing, graph_of, turned, with_first_sides
from .balancer_search import Bound, Clock, first_layout, parts_cost, shrink, smallest_box, staged_layout, tidied
from .oracle import FOUNDRY_DIR
from .splitter_graph import SplitterGraph, guarantees
from .splitter_search import FoundGraph, find_graphs, fingerprint, has_loop, keeps, network_graphs

MODEL_VERSION = "balancers-1"
LARGEST = 8
# Splitters up to which every box is tried in order of area.
EXACT_SPLITTERS = 7
STATE = FOUNDRY_DIR / ".work" / "balancers.json"
ROOT = FOUNDRY_DIR.parent.parent
CATALOG = ROOT / "packages" / "data" / "src" / "generated" / "vanilla-base.json"
DESIGNS = ROOT / "packages" / "data" / "src" / "generated" / "balancerDesigns.json"


def slowest_reach() -> int:
    """Distance between the ends of the shortest underground belt: with it a layout works on belts of every colour."""
    entities = json.loads(CATALOG.read_text(encoding="utf-8"))["entities"]
    return min(entity["maxDistance"] for entity in entities if entity["type"] == "underground-belt")


@dataclass
class Design:
    """The best layout of one graph so far, with the area below which that graph has none."""

    graph: SplitterGraph
    layout: Layout
    bound: Bound


@dataclass
class Task:
    """Both directions of a pair of sizes: a layout run backwards serves the other one."""

    small: int
    large: int
    any_throughput: bool
    seconds: float
    seed: int
    reach: int
    graphs: dict[str, list[SplitterGraph]] = field(default_factory=dict)
    designs: dict[str, Design] = field(default_factory=dict)

    @property
    def name(self) -> str:
        return f"{self.small}-{self.large}{'-tu' if self.any_throughput else ''}"


def key_of(inputs: int, outputs: int, any_throughput: bool) -> str:
    return f"{inputs}-{outputs}{'-tu' if any_throughput else ''}"


def graphs_for(inputs: int, outputs: int, any_throughput: bool, seconds: float, seed: int) -> list[SplitterGraph]:
    """The smallest graphs of both searches."""
    clock = Clock(time.monotonic() + seconds)
    found: list[FoundGraph] = []
    largest = max(inputs, outputs)
    if largest > 3:
        found = network_graphs(inputs, outputs, any_throughput=any_throughput, seconds=seconds / 2, seed=seed)
    least = max(1, largest - 1)
    most = min([item.graph.splitters for item in found], default=10 if largest > 4 else 8)
    sizes = [size for size in range(least, most + 1) if size <= 12]
    for index, size in enumerate(sizes):
        if clock.left() <= 0:
            break
        part = clock.left() / (len(sizes) - index)
        more = find_graphs(inputs, outputs, size, any_throughput=any_throughput, seconds=part, seed=seed)
        if more:
            found += more
            break
    return [item.graph for item in sorted(found, key=lambda item: (item.graph.splitters, not item.promise.even_draw))]


promise_of = lru_cache(maxsize=None)(guarantees)


def better(new: Design | None, old: Design | None) -> bool:
    """Less area first, then a narrower box, a better promise and fewer parts."""
    if not new or not old:
        return bool(new)

    def rank(design: Design) -> tuple:
        promise = promise_of(design.graph)
        return design.layout.area, design.layout.width, -round(promise.worst_open, 3), not promise.even_draw, parts_cost(design.layout)

    return rank(new) < rank(old)


def work(task: Task) -> Task:
    """One budget of a task: graphs first if there are none, then layouts."""
    clock = Clock(time.monotonic() + task.seconds)
    sizes = [(task.small, task.large)] + ([(task.large, task.small)] if task.small != task.large else [])
    log = lambda text: print(f"  [{task.name}] {text}", flush=True)
    for inputs, outputs in sizes:
        key = key_of(inputs, outputs, task.any_throughput)
        if not task.graphs.get(key):
            task.graphs[key] = graphs_for(inputs, outputs, task.any_throughput, task.seconds / (3 * len(sizes)), task.seed)
    for inputs, outputs in sizes:
        own, other = task.graphs[key_of(inputs, outputs, task.any_throughput)], task.graphs[key_of(outputs, inputs, task.any_throughput)]
        marks = {fingerprint(graph) for graph in own}
        for graph in other:
            back = graph.reversed()
            if inputs != outputs and not graph.first and fingerprint(back) not in marks and keeps(back, task.any_throughput):
                own.append(back)
                marks.add(fingerprint(back))
        own.sort(key=lambda graph: graph.splitters)
        del own[8:]
        log(f"{inputs} → {outputs}: graphs of {[graph.splitters for graph in own]} splitters")

    tries = [(key_of(*size, task.any_throughput), graph) for size in sizes for graph in task.graphs[key_of(*size, task.any_throughput)]]
    # The smallest graphs of both directions first; a later round begins with others.
    tries.sort(key=lambda item: item[1].splitters)
    turn = task.seed % max(1, min(4, len(tries)))
    tries = tries[turn:] + tries[:turn]
    done: set[tuple] = set()
    for index, (key, graph) in enumerate(tries):
        if clock.left() <= 1:
            break
        if fingerprint(graph) in done:
            continue
        backwards = None if graph.first else key_of(graph.outputs, graph.inputs, task.any_throughput)
        backwards = backwards if backwards in task.graphs and keeps(graph.reversed(), task.any_throughput, 64) else None
        done.add(fingerprint(graph))
        known = task.designs.get(key)
        part = Clock(time.monotonic() + max(clock.left() / max(1, min(3, len(tries) - index)), 10))
        part.end = min(part.end, clock.end)
        design = lay_out(graph, task, part, known)
        if not design:
            continue
        found = {key: design}
        back = turned(design.layout) if backwards and backwards != key else None
        if back:
            found[backwards] = Design(graph.reversed(), back, design.bound)
            done.add(fingerprint(graph.reversed()))
        for name, candidate in found.items():
            if better(candidate, task.designs.get(name)):
                task.designs[name] = candidate
                log(f"{name}: {candidate.layout.width}x{candidate.layout.height} = {candidate.layout.area} with {graph.splitters} splitters, nothing below {candidate.bound.area}")
    return task


def lay_out(graph: SplitterGraph, task: Task, clock: Clock, known: Design | None) -> Design | None:
    """A layout of the graph, smaller than the known one or of the same area."""
    quiet = lambda text: None
    below = known.layout.area + 1 if known else 400
    same = known is not None and fingerprint(known.graph) == fingerprint(graph)
    if graph.splitters <= EXACT_SPLITTERS:
        layout, bound = smallest_box(graph, task.reach, clock, max(20.0, task.seconds / 4), below, task.seed)
        if layout:
            return Design(graph, tidied(layout, graph, task.reach, clock, task.seed), bound)
        if bound.area == below or clock.left() <= 0 or known:
            return None
    layout = known.layout if same and known else None
    if not layout:
        for together in () if has_loop(graph) else (3, 2, 1):
            layout = staged_layout(graph, task.reach, Clock(min(clock.end, time.monotonic() + task.seconds / 4)), task.seed, together)
            if layout:
                break
        layout = layout or first_layout(graph, task.reach, clock, 10.0, task.seed)
    if not layout:
        return None
    clock.end -= 10
    layout = shrink(layout, graph, task.reach, clock, task.seed, quiet)
    clock.end += 10
    return Design(graph, tidied(layout, graph, task.reach, clock, task.seed), Bound(2 * graph.splitters))


def prove(task: Task) -> Task:
    """Raise the area bound of a finished design: boxes in order of area, each closed by an infeasible model."""
    for key, design in task.designs.items():
        clock = Clock(time.monotonic() + task.seconds / len(task.designs))
        layout, bound = smallest_box(design.graph, task.reach, clock, task.seconds, design.layout.area, task.seed)
        if layout:
            task.designs[key] = Design(design.graph, tidied(layout, design.graph, task.reach, clock, task.seed), bound)
        elif bound.area > design.bound.area:
            design.bound = bound
    return task


# State on disk.


def to_json(task: Task) -> dict[str, Any]:
    return {
        "graphs": {key: [asdict(graph) for graph in graphs] for key, graphs in task.graphs.items()},
        "designs": {
            key: {"graph": asdict(design.graph), "layout": asdict(design.layout), "bound": asdict(design.bound)}
            for key, design in task.designs.items()
        },
    }


def graph_from(value: dict[str, Any]) -> SplitterGraph:
    pairs = lambda items: tuple(tuple(item) for item in items)
    return SplitterGraph(value["inputs"], value["outputs"], value["splitters"], pairs(value["edges"]), pairs(value["first"]))


def layout_from(value: dict[str, Any]) -> Layout:
    pairs = lambda items: tuple(tuple(item) for item in items)
    return Layout(value["width"], value["height"], pairs(value["inputs"]), pairs(value["outputs"]), pairs(value["entities"]), tuple(value["names"]))


def load_state() -> dict[str, Any]:
    return json.loads(STATE.read_text(encoding="utf-8")) if STATE.exists() else {"seconds": 0, "tasks": {}}


def save_state(state: dict[str, Any]) -> None:
    STATE.parent.mkdir(exist_ok=True)
    part = STATE.with_suffix(".part")
    part.write_text(json.dumps(state), encoding="utf-8")
    part.replace(STATE)


def task_from(state: dict[str, Any], small: int, large: int, any_throughput: bool, seconds: float, seed: int, reach: int) -> Task:
    task = Task(small, large, any_throughput, seconds, seed, reach)
    known = state["tasks"].get(task.name, {"graphs": {}, "designs": {}})
    task.graphs = {key: [graph_from(graph) for graph in graphs] for key, graphs in known["graphs"].items()}
    task.designs = {
        key: Design(graph_from(value["graph"]), layout_from(value["layout"]), Bound(**value["bound"])) for key, value in known["designs"].items()
    }
    return task


def in_order() -> list[tuple[int, int]]:
    """Sizes up to 4 first, then the ones of trains and full buses, then the rest. 1 → 1 needs no balancer, 1 → 2 and 2 → 1 exist."""
    pairs = [(a, b) for b in range(2, LARGEST + 1) for a in range(1, b + 1) if (a, b) != (1, 2)]
    early = [(8, 8), (4, 8), (6, 8)]
    return [pair for pair in pairs if pair[1] <= 4] + early + [pair for pair in pairs if pair[1] > 4 and pair not in early]


# Publishing.


def published(task: Task, key: str, design: Design) -> dict[str, Any]:
    """The record for the site and the engine, checked from the tiles alone."""
    layout = with_first_sides(design.layout, design.graph)
    graph = graph_of(layout)
    promise = guarantees(graph)
    assert fingerprint(graph) == fingerprint(design.graph), key
    assert promise.balanced and promise.full_throughput and (promise.any_throughput or not task.any_throughput), key
    share = lambda value: 1 if value > 1 - 1e-6 else int(value * 1000) / 1000
    return {
        "id": key, "inputs": graph.inputs, "outputs": graph.outputs, "throughputUnlimited": promise.any_throughput, "laneBalancer": False,
        "minTier": "yellow", "width": layout.width, "height": layout.height,
        "in": [[*tile, 2] for tile in layout.inputs], "out": [[*tile, 0] for tile in layout.outputs],
        "evenInputs": promise.even_draw, "worstOpen": share(promise.worst_open), "worstAny": share(promise.worst_any),
        "found": {
            "model": MODEL_VERSION, "solver": f"OR-Tools CP-SAT {ortools_version}", "splitters": graph.splitters,
            "status": "optimal" if design.bound.area >= layout.area else "feasible", "areaBound": min(design.bound.area, layout.area),
        },
        "entities": [list(entity) for entity in layout.entities],
    }


def publish(state: dict[str, Any], reach: int) -> list[dict[str, Any]]:
    records = []
    for small, large in sorted(in_order()):
        plain, full = (task_from(state, small, large, kind, 0, 1, reach) for kind in (False, True))
        for key in sorted({*(key.removesuffix("-tu") for key in full.designs), *plain.designs}):
            tu = full.designs.get(f"{key}-tu")
            simple = plain.designs.get(key)
            if tu:
                records.append(published(full, f"{key}-tu", tu))
            # A plain design is worth a place only if it is smaller than the one that promises more.
            if simple and not (tu and tu.layout.area <= simple.layout.area):
                record = published(plain, key, simple)
                records.append({**record, "id": f"{key}-tu"} if record["throughputUnlimited"] else record)
    records.sort(key=lambda record: (record["inputs"], record["outputs"], not record["throughputUnlimited"]))
    return records


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--size", action="append", help="a pair such as 4-8, both directions; all pairs by default")
    parser.add_argument("--kind", choices=("plain", "tu"), help="one kind of design; both by default")
    parser.add_argument("--minutes", type=float, default=0.0, help="wall time of the search")
    parser.add_argument("--task-seconds", type=float, default=90.0, help="budget of a pair in the first round; it grows by half in every next one")
    parser.add_argument("--workers", type=int, default=2, help="processes, one solver thread each")
    parser.add_argument("--prove", action="store_true", help="raise the area bounds of the known designs instead of searching")
    parser.add_argument("--publish", action="store_true", help="check every design from its tiles and write the data of the packages")
    parser.add_argument("--ascii", action="store_true", help="draw the known designs")
    options = parser.parse_args()
    state, reach = load_state(), slowest_reach()
    wanted = [tuple(sorted(map(int, size.split("-")))) for size in options.size] if options.size else None
    pairs = [pair for pair in in_order() if not wanted or pair in wanted]
    kinds = [kind for kind in (False, True) if options.kind is None or kind == (options.kind == "tu")]
    start = time.monotonic()
    end = start + options.minutes * 60
    round_ = 0
    while time.monotonic() < end - 5:
        round_ += 1
        budget = options.task_seconds * 1.5 ** (round_ - 1)
        seed = state.setdefault("rounds", 0) + 1
        state["rounds"] = seed
        tasks = [
            task_from(state, *pair, kind, budget * (1 if pair[1] <= 4 else 2 if pair[1] < 8 else 3), seed, reach)
            for pair in pairs for kind in kinds
        ]
        if options.prove:
            tasks = [task for task in tasks if any(design.bound.area < design.layout.area for design in task.designs.values())]
        if not tasks:
            break
        with Pool(options.workers, maxtasksperchild=4) as pool:
            waiting = [(task, pool.apply_async(prove if options.prove else work, (task,))) for task in tasks]
            while waiting:
                for item in [item for item in waiting if item[1].ready()]:
                    waiting.remove(item)
                    done = item[1].get()
                    state["tasks"][done.name] = to_json(done)
                    save_state(state)
                    best = ", ".join(f"{key} {d.layout.width}x{d.layout.height}" for key, d in done.designs.items())
                    print(f"{(time.monotonic() - start) / 60:6.1f} min  {done.name}: {best or 'nothing'}", flush=True)
                if time.monotonic() > end:
                    pool.terminate()
                    break
                time.sleep(0.2)
    if round_:
        state["seconds"] += round(time.monotonic() - start)
        save_state(state)
    if options.ascii:
        for name, value in state["tasks"].items():
            for key, design in value["designs"].items():
                print(f"\n{key}\n{drawing(layout_from(design['layout']))}")
    if options.publish:
        records = publish(state, reach)
        DESIGNS.write_text("[\n" + ",\n".join(json.dumps(record, separators=(",", ":")) for record in records) + "\n]\n", encoding="utf-8")
        print(f"{len(records)} designs in {DESIGNS}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
