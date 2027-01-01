"""Belt model of a balancer without tiles: a graph of splitters joined by belts.

Flow is a fraction of one belt. Lanes do not appear: a splitter divides each lane on its own and a curve keeps both, so a layout
without side-loading is the same graph twice, once per lane.

Two views of one graph:

- `shares` solves the linear system of a graph in which no belt is full: which part of each input reaches each output;
- `steady_flows` fills the belts step by step until the flows repeat, with back pressure: a belt holds at most two steps of flow,
  sends what it has and accepts what it has room for. A splitter moves as much as both sides allow, and divides it equally on both
  sides as far as the belts allow.
"""

from __future__ import annotations

from dataclasses import dataclass
from itertools import product

import numpy as np

# Flow per step is 1, so a belt with room for two steps can pass a full flow and can also be jammed.
BELT_ROOM = 2.0
TOLERANCE = 1e-6


@dataclass(frozen=True)
class SplitterGraph:
    """`edges[i] = (source, target)`: a splitter by its number, `-1 - i` for the outside port `i` (an input or an output)."""

    inputs: int
    outputs: int
    splitters: int
    edges: tuple[tuple[int, int], ...]
    # Edge that a splitter takes first, by splitter; only for loops, so that a return never holds back new items.
    first: tuple[tuple[int, int], ...] = ()

    def into(self, splitter: int) -> list[int]:
        return [index for index, (_, target) in enumerate(self.edges) if target == splitter]

    def out_of(self, splitter: int) -> list[int]:
        return [index for index, (source, _) in enumerate(self.edges) if source == splitter]

    def input_edge(self, port: int) -> int:
        return next(index for index, (source, _) in enumerate(self.edges) if source == -1 - port)

    def output_edge(self, port: int) -> int:
        return next(index for index, (_, target) in enumerate(self.edges) if target == -1 - port)

    def reversed(self) -> "SplitterGraph":
        return SplitterGraph(self.outputs, self.inputs, self.splitters, tuple((target, source) for source, target in self.edges))


def shares(graph: SplitterGraph) -> np.ndarray | None:
    """`[input][output]`: part of the input that leaves at the output while no belt is full; None if a loop never lets go."""
    k = graph.splitters
    degree = [len(graph.out_of(splitter)) for splitter in range(k)]
    if not all(degree):
        return None
    matrix = np.eye(k)
    for source, target in graph.edges:
        if source >= 0 and target >= 0:
            matrix[target, source] -= 1 / degree[source]
    if abs(np.linalg.det(matrix)) < 1e-9:
        return None
    entry = np.zeros((k, graph.inputs))
    for source, target in graph.edges:
        if source < 0:
            entry[target, -1 - source] += 1
    flows = np.linalg.solve(matrix, entry)
    result = np.zeros((graph.inputs, graph.outputs))
    for source, target in graph.edges:
        if target < 0:
            result[:, -1 - target] += flows[source] / degree[source]
    return result


def all_sets(count: int) -> np.ndarray:
    return np.array(list(product((0.0, 1.0), repeat=count)))


@dataclass
class SteadyFlows:
    drawn: np.ndarray  # [case][input]
    delivered: np.ndarray  # [case][output]
    settled: np.ndarray  # [case]


def steady_flows(graph: SplitterGraph, supply: np.ndarray, room: np.ndarray, jammed: bool = False, steps: int = 6000) -> SteadyFlows:
    """Flows at the ports for every case: `supply[case][input]` is offered, `room[case][output]` is accepted.

    `jammed` starts from full belts instead of empty ones: a balancer must come back after its outputs were blocked.
    """
    cases = len(supply)
    edges = len(graph.edges)
    held = np.full((edges, cases), BELT_ROOM if jammed else 0.0)
    nodes = []
    first = dict(graph.first)
    for splitter in range(graph.splitters):
        into, out = graph.into(splitter), graph.out_of(splitter)
        if first.get(splitter) in into:
            into.sort(key=lambda edge: edge != first[splitter])
        nodes.append((into, out, splitter in first))
    sources = [(index, -1 - source) for index, (source, _) in enumerate(graph.edges) if source < 0]
    sinks = [(index, -1 - target) for index, (_, target) in enumerate(graph.edges) if target < 0]
    drawn = np.zeros((cases, graph.inputs))
    delivered = np.zeros((cases, graph.outputs))
    window = 64
    previous = None
    settled = np.zeros(cases, dtype=bool)
    nothing = np.zeros(cases)
    for step in range(1, steps + 1):
        send = np.minimum(1.0, held)
        accept = np.minimum(1.0, BELT_ROOM - held)
        change = np.zeros_like(held)
        for into, out, prefers in nodes:
            a = send[into[0]]
            b = send[into[1]] if len(into) > 1 else nothing
            c = accept[out[0]]
            d = accept[out[1]] if len(out) > 1 else nothing
            total = np.minimum(a + b, c + d)
            taken = np.minimum(a, total) if prefers else np.minimum(a, np.maximum(total - b, total / 2))
            given = np.minimum(c, np.maximum(total - d, total / 2))
            change[into[0]] -= taken
            if len(into) > 1:
                change[into[1]] -= total - taken
            change[out[0]] += given
            if len(out) > 1:
                change[out[1]] += total - given
        for index, port in sources:
            flow = np.minimum(accept[index], supply[:, port])
            change[index] += flow
            drawn[:, port] += flow
        for index, port in sinks:
            flow = np.minimum(send[index], room[:, port])
            change[index] -= flow
            delivered[:, port] += flow
        held = np.clip(held + change, 0.0, BELT_ROOM)
        if step % window:
            continue
        current = np.hstack([drawn, delivered]) / window
        drawn[:] = 0
        delivered[:] = 0
        if previous is not None:
            settled = np.abs(current - previous).max(axis=1) < TOLERANCE * 1e-2
        previous = current
        if settled.all():
            break
    assert previous is not None
    return SteadyFlows(previous[:, : graph.inputs], previous[:, graph.inputs :], settled)


@dataclass
class Guarantees:
    """What a graph promises; every field is checked over all sets of full inputs and open outputs."""

    balanced: bool  # Every output gets an equal share for every set of full inputs, all outputs open.
    full_throughput: bool  # The smaller number of belts passes with all inputs full and all outputs open.
    even_draw: bool  # All inputs are drawn equally for every set of open outputs, all inputs full.
    stops_input: bool  # With all inputs full one of them stands still for some set of open outputs.
    # The smallest part of the possible flow: over all sets of inputs with all outputs open, and over all sets of both.
    worst_open: float
    worst_any: float

    @property
    def open_throughput(self) -> bool:
        return self.worst_open > 1 - TOLERANCE

    @property
    def any_throughput(self) -> bool:
        return self.worst_any > 1 - TOLERANCE


def guarantees(graph: SplitterGraph, sample: int | None = None) -> Guarantees:
    """Over all sets of ports, or for a quick refusal over about `sample` of them and all that a balancer must pass whole."""
    supply_sets, room_sets = all_sets(graph.inputs)[1:], all_sets(graph.outputs)[1:]
    supply = np.repeat(supply_sets, len(room_sets), axis=0)
    room = np.tile(room_sets, (len(supply_sets), 1))
    if sample is not None and len(supply) > sample:
        whole = supply.all(axis=1) & room.all(axis=1)
        chosen = whole | (np.arange(len(supply)) % (len(supply) // sample) == 0) | (room.all(axis=1) & (supply.sum(axis=1) == 1))
        supply, room = supply[chosen], room[chosen]
    possible = np.minimum(supply.sum(axis=1), room.sum(axis=1))
    all_open, all_full = room.all(axis=1), supply.all(axis=1)
    balanced = even = full = True
    slowest = 1.0
    worst_open = worst_any = 1.0
    for jammed in (False, True):
        flows = steady_flows(graph, supply, room, jammed)
        passed = flows.delivered.sum(axis=1) / possible
        worst_any = min(worst_any, float(passed.min()))
        worst_open = min(worst_open, float(passed[all_open].min()))
        full = full and bool(passed[all_open & all_full].min() > 1 - TOLERANCE)
        balanced = balanced and bool((np.ptp(flows.delivered[all_open], axis=1) < TOLERANCE).all())
        even = even and bool((np.ptp(flows.drawn[all_full], axis=1) < TOLERANCE).all())
        slowest = min(slowest, float(flows.drawn[all_full].min()))
    return Guarantees(balanced, full, even, slowest < TOLERANCE, worst_open, worst_any)
