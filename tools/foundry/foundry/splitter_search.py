"""Search for splitter graphs, in two ways.

**Annealing** over the ways to join a fixed number of splitters, for small graphs. A state joins every belt start (an input, or an
output side of a splitter) to one belt end (an output, or an input side of a splitter); a move swaps the ends of two belts. The energy
is how far the shares are from equal, plus what the narrowest cuts of the graph lack, plus the flow above one belt where the inputs
fit on the outputs. Many chains run side by side in numpy. Everything found is then checked by `splitter_graph.guarantees` over all
sets of ports.

Cuts: split the splitters into a set X and the rest, with `p` inputs leading into X and `q` outputs leaving the rest. Any
min(p, q) of these inputs and outputs need as many belts from X to the rest; if that holds for every X, the belts allow full flow
between any inputs and outputs (maximum flow = minimum cut). Whether splitters also find this flow is for the belt model to say.

**Networks** for large graphs: 2, 4 or 8 lines mixed in stages, where every stage pairs lines that have not met (`log2` stages for an
equal share, and the same stages back again for full flow between any inputs and outputs, as in a Benes network). Lines left
over after the outputs return to free inputs. Then splitters are taken out one by one while the promise holds.
"""

from __future__ import annotations

import time
from dataclasses import dataclass, replace
from itertools import combinations
from typing import Callable, Iterator

import numpy as np

from .splitter_graph import Guarantees, SplitterGraph, guarantees, shares

CHAINS = 384


@dataclass(frozen=True)
class FoundGraph:
    graph: SplitterGraph
    promise: Guarantees


def fingerprint(graph: SplitterGraph) -> tuple:
    """The same for graphs that differ only in numbering; ports of one side are alike."""
    nodes = [("s", index) for index in range(graph.splitters)]
    nodes += [("i", index) for index in range(graph.inputs)] + [("o", index) for index in range(graph.outputs)]
    first = {edge for _, edge in graph.first}
    ends = []
    for index, (source, target) in enumerate(graph.edges):
        start = ("s", source) if source >= 0 else ("i", -1 - source)
        end = ("s", target) if target >= 0 else ("o", -1 - target)
        ends.append((start, end, index in first))
    colour = {node: {"s": 1, "i": 2, "o": 3}[node[0]] for node in nodes}
    for _ in range(graph.splitters + 2):
        colour = {
            node: hash((
                colour[node],
                tuple(sorted((colour[end], mark) for start, end, mark in ends if start == node)),
                tuple(sorted((colour[start], mark) for start, end, mark in ends if end == node)),
            ))
            for node in nodes
        }
    return tuple(sorted(colour.values()))


class Annealer:
    """`narrow_in` splitters have one input, `narrow_out` one output; the rest have two of each."""

    def __init__(
        self, inputs: int, outputs: int, splitters: int, narrow_in: int, narrow_out: int, seed: int, any_throughput: bool,
    ) -> None:
        self.inputs, self.outputs, self.splitters = inputs, outputs, splitters
        k = splitters
        out_degree = [1 if index >= k - narrow_out else 2 for index in range(k)]
        in_degree = [1 if index < narrow_in else 2 for index in range(k)]
        self.sources = np.array([k + port for port in range(inputs)] + [s for s in range(k) for _ in range(out_degree[s])])
        self.weights = np.array([1.0] * inputs + [1 / out_degree[s] for s in range(k) for _ in range(out_degree[s])])
        self.ends = np.array([k + port for port in range(outputs)] + [s for s in range(k) for _ in range(in_degree[s])])
        assert len(self.sources) == len(self.ends)
        self.random = np.random.default_rng(seed)
        # Membership of every node in every set X: outputs count as outside, inputs as inside.
        sets = ((np.arange(2**k)[:, None] >> np.arange(k)) & 1).astype(np.int8) if any_throughput or inputs > outputs else None
        self.any_throughput = any_throughput
        self.target_in = None if sets is None else np.hstack([sets, np.zeros((2**k, outputs), dtype=np.int8)])
        self.source_in = None if sets is None else np.hstack([sets, np.ones((2**k, inputs), dtype=np.int8)])

    def missing(self, ends: np.ndarray) -> np.ndarray:
        """By chain: the belts that the cuts lack, summed over all sets of splitters."""
        k = self.splitters
        targets = self.target_in[:, ends].astype(np.int8)  # [set][chain][belt]
        starts = self.source_in[:, self.sources][:, None, :]
        from_input, to_output = self.sources >= k, ends >= k
        p = (targets * from_input).sum(axis=2)
        q = ((1 - starts) * to_output).sum(axis=2)
        inner = ~from_input & ~to_output
        crossing = (starts * (1 - targets) * inner).sum(axis=2)
        # With all inputs full and all outputs open only the cuts of all ports count.
        needed = np.minimum(p, q) if self.any_throughput else q - (self.inputs - p)
        return np.maximum(0, needed - crossing).sum(axis=0)

    def energy(self, ends: np.ndarray) -> np.ndarray:
        k, chains = self.splitters, len(ends)
        rows, columns = k + self.outputs, k + self.inputs
        flat = (np.arange(chains)[:, None] * rows + ends) * columns + self.sources
        joined = np.bincount(flat.ravel(), np.tile(self.weights, chains), chains * rows * columns).reshape(chains, rows, columns)
        system = np.eye(k) * (1 + 1e-7) - joined[:, :k, :k]
        flows = np.linalg.solve(system, joined[:, :k, k:])
        share = joined[:, k:, :k] @ flows + joined[:, k:, k:]
        energy = np.abs(share - 1 / self.outputs).sum(axis=(1, 2))
        if self.inputs <= self.outputs or self.any_throughput:
            # As many full inputs as the outputs take, and the worst choice of them for every belt.
            loads = flows if self.inputs <= self.outputs else np.sort(flows, axis=2)[:, :, -self.outputs :]
            full = np.concatenate([loads.sum(axis=2), np.ones((chains, self.inputs))], axis=1)
            edge = np.take_along_axis(full, np.broadcast_to(self.sources, ends.shape), axis=1) * self.weights
            energy += np.maximum(0, edge - 1 - 1e-6).sum(axis=1)
        return energy if self.target_in is None else energy + 0.3 * np.minimum(6, self.missing(ends))

    late: Callable[[], bool] = staticmethod(lambda: False)

    def run(self, steps: int, hot: float = 0.6, cold: float = 0.02) -> Iterator[SplitterGraph]:
        ends = np.array([self.random.permutation(self.ends) for _ in range(CHAINS)])
        energy = self.energy(ends)
        rows = np.arange(CHAINS)
        for step in range(steps):
            if step % 50 == 49 and self.late():
                return
            heat = hot * (cold / hot) ** (step / steps)
            a, b = self.random.integers(0, ends.shape[1], (2, CHAINS))
            moved = ends.copy()
            moved[rows, a], moved[rows, b] = ends[rows, b], ends[rows, a]
            next_energy = self.energy(moved)
            accept = self.random.random(CHAINS) < np.exp(np.minimum(0, (energy - next_energy) / heat))
            ends[accept] = moved[accept]
            energy = np.where(accept, next_energy, energy)
            done = np.flatnonzero(energy < 1e-5)
            for chain in done:
                yield self.graph(ends[chain])
            if len(done):
                ends[done] = np.array([self.random.permutation(self.ends) for _ in done])
                energy[done] = self.energy(ends[done])

    def graph(self, ends: np.ndarray) -> SplitterGraph:
        k = self.splitters
        name = lambda index: int(index) if index < k else int(k - 1 - index)
        return SplitterGraph(self.inputs, self.outputs, k, tuple((name(s), name(e)) for s, e in zip(self.sources, ends)))


def has_loop(graph: SplitterGraph) -> bool:
    left = set(range(graph.splitters))
    while True:
        gone = {node for node in left if not any(source in left and target == node for source, target in graph.edges)}
        if not gone:
            return bool(left)
        left -= gone


def with_first_inputs(graph: SplitterGraph, most: int = 2) -> Iterator[SplitterGraph]:
    """The graph with up to `most` splitters that take one of their belts first."""
    sources = lambda s: [max(graph.edges[edge][0], -1) for edge in graph.into(s)]
    # Two belts from one place, or two inputs, are alike: neither can go first.
    choices = [(s, edge) for s in range(graph.splitters) if len(set(sources(s))) == 2 for edge in graph.into(s)]
    for count in range(1, most + 1):
        for chosen in combinations(choices, count):
            if len({s for s, _ in chosen}) == count:
                yield replace(graph, first=chosen)


def degree_plans(inputs: int, outputs: int, splitters: int, spare: int) -> Iterator[tuple[int, int]]:
    """Counts of splitters with one input and with one output; `spare` more of both than the port numbers need."""
    for extra in range(spare + 1):
        narrow_in, narrow_out = max(0, outputs - inputs) + extra, max(0, inputs - outputs) + extra
        if narrow_in <= splitters and narrow_out <= splitters:
            yield narrow_in, narrow_out


def find_graphs(
    inputs: int, outputs: int, splitters: int, *, any_throughput: bool, seconds: float, seed: int = 1, wanted: int = 6, steps: int = 1500,
) -> list[FoundGraph]:
    """Different graphs of this size that keep the promise; an empty list means none was found in the time, not that none exists."""
    found: dict[tuple, FoundGraph] = {}
    # Graphs with enough belts for full flow whose loops hold it back.
    held_back: dict[tuple, SplitterGraph] = {}
    seen: set[tuple] = set()
    end = time.monotonic() + seconds
    late = lambda: time.monotonic() > end
    round_ = 0
    while not late() and len(found) < wanted:
        for narrow_in, narrow_out in degree_plans(inputs, outputs, splitters, 1):
            annealer = Annealer(inputs, outputs, splitters, narrow_in, narrow_out, seed * 1000 + round_ * 10 + narrow_in, any_throughput)
            annealer.late = late
            for graph in annealer.run(steps):
                mark = fingerprint(graph)
                if mark in seen:
                    continue
                seen.add(mark)
                promise = guarantees(graph)
                if promise.balanced and promise.full_throughput and (promise.any_throughput or not any_throughput):
                    found[mark] = FoundGraph(graph, promise)
                elif has_loop(graph):
                    held_back[mark] = graph
                if late() or len(found) >= wanted:
                    break
        round_ += 1
        if any_throughput and not found:
            first_end = max(end, time.monotonic() + 3)
            for graph in held_back.values():
                for option in with_first_inputs(graph):
                    if time.monotonic() > first_end:
                        break
                    promise = guarantees(option)
                    if promise.balanced and promise.any_throughput:
                        found[fingerprint(option)] = FoundGraph(option, promise)
                        break
            held_back.clear()
    return list(found.values())


def joined(
    inputs: int, outputs: int, lines: int, stages: list[int], order: list[int], ends: list[int], returns_first: bool,
) -> SplitterGraph | None:
    """A network of `lines` lines; `stages` are the distances between the lines that meet, `ends[line]` is the output of a line or -1
    for a line that returns. Inputs take the lines of `order` in turn, then the returning lines do.

    More inputs and returns than lines: two of them share a line through a splitter with one output. Either two inputs share, or a
    return shares with an input and goes first (`returns_first`): a return that waits would leave its neighbour output too much."""
    edges: list[tuple[int, int]] = []
    first: list[tuple[int, int]] = []
    count = 0
    returns = [line for line in range(lines) if ends[line] < 0]
    arrivals = [-1 - port for port in range(inputs)]
    # Placeholders for the returning lines: their splitters have no number yet.
    back = [-1000 - index for index in range(len(returns))]
    shared = max(0, inputs + len(returns) - lines)
    if shared > min(len(returns), inputs) or (shared * 2 > inputs and not returns_first):
        return None
    at: list[int | None] = [None] * lines
    for line in order:
        if shared:
            shared -= 1
            pair = [back.pop(), arrivals.pop()] if returns_first else [arrivals.pop(), arrivals.pop()]
            if returns_first:
                first.append((count, len(edges)))
            edges += [(source, count) for source in pair]
            at[line] = count
            count += 1
        elif arrivals or back:
            at[line] = (arrivals or back).pop()
    for distance in stages:
        for line in range(lines):
            if (line // distance) % 2:
                continue
            arriving = [at[other] for other in (line, line + distance) if at[other] is not None]
            if arriving:
                edges += [(source, count) for source in arriving]
                at[line] = at[line + distance] = count
                count += 1
    for port in range(outputs):
        arriving = [at[line] for line in range(lines) if ends[line] == port]
        if len(arriving) == 2:
            edges += [(source, count) for source in arriving]
            arriving = [count]
            count += 1
        edges += [(source, -1 - port) for source in arriving]
    returning = {-1000 - index: at[line] for index, line in enumerate(returns)}
    edges = [(returning.get(source, source), target) for source, target in edges]
    if any(source is None or source <= -1000 for source, _ in edges):
        return None
    return SplitterGraph(inputs, outputs, count, tuple(edges), tuple(first))


def without(graph: SplitterGraph, splitter: int, crossed: bool) -> SplitterGraph | None:
    """The graph with the belts of a splitter joined straight through it."""
    into, out = graph.into(splitter), graph.out_of(splitter)
    if len(into) != len(out):
        return None
    if crossed:
        out.reverse()
    first = {edge for _, edge in graph.first}
    edges = [(*edge, index in first) for index, edge in enumerate(graph.edges) if splitter not in edge]
    for before, after in zip(into, out):
        source, target = graph.edges[before][0], graph.edges[after][1]
        if source == splitter or target == splitter or (source < 0 and target < 0):
            return None
        edges.append((source, target, after in first))
    renumber = lambda node: node - 1 if node > splitter else node
    return SplitterGraph(
        graph.inputs, graph.outputs, graph.splitters - 1, tuple((renumber(s), renumber(t)) for s, t, _ in edges),
        tuple((renumber(target), index) for index, (_, target, goes_first) in enumerate(edges) if goes_first),
    )


def keeps(graph: SplitterGraph, any_throughput: bool, sample: int | None = None) -> Guarantees | None:
    """The promise of a graph if it is good enough, over about `sample` sets of ports or all of them; cheap refusals come first."""
    part = shares(graph)
    if part is None or np.abs(part - 1 / graph.outputs).max() > 1e-6:
        return None
    if any_throughput and not has_wide_cuts(graph):
        return None
    for cases in (32, sample):
        promise = guarantees(graph, cases)
        if not (promise.balanced and promise.full_throughput and (promise.any_throughput or not any_throughput)):
            return None
    return promise


def has_wide_cuts(graph: SplitterGraph) -> bool:
    """The cut rule of the module text for every set X of splitters."""
    k = graph.splitters
    sets = np.arange(2**k)
    member = lambda node: ((sets >> node) & 1).astype(np.int16)
    p = q = crossing = np.zeros(2**k, dtype=np.int16)
    for source, target in graph.edges:
        if source < 0:
            p = p + member(target)
        elif target < 0:
            q = q + 1 - member(source)
        else:
            crossing = crossing + (member(source) & (1 - member(target)))
    return bool((crossing >= np.minimum(p, q)).all())


def network_graphs(
    inputs: int, outputs: int, *, any_throughput: bool, seconds: float, seed: int = 1, wanted: int = 6,
) -> list[FoundGraph]:
    """Small graphs made from networks; the fewest splitters first."""
    random = np.random.default_rng(seed)
    found: dict[tuple, FoundGraph] = {}
    end = time.monotonic() + seconds
    smallest = 1000
    while time.monotonic() < end:
        lines = int(random.choice([size for size in (2, 4, 8) if size >= max(outputs, (inputs + 1) // 2)]))
        rising = [1 << bit for bit in range(lines.bit_length() - 1)]
        stages = rising + rising[-2::-1] if any_throughput else rising
        per_output = int(random.choice([count for count in (1, 2) if count * outputs <= lines]))
        ends = [-1] * lines
        places = list(random.permutation(lines))
        for port in range(outputs):
            # Two lines that have just met in the last stage, if there are such, meet again at once.
            whole = [line for line in places if ends[line] < 0 and ends[line ^ stages[-1]] < 0] if per_output == 2 and random.random() < 0.7 else []
            if whole:
                ends[whole[0]] = ends[whole[0] ^ stages[-1]] = port
                continue
            for _ in range(per_output):
                ends[next(line for line in places if ends[line] < 0)] = port
        order = [int(line) for line in random.permutation(lines)]
        graph = joined(inputs, outputs, lines, stages, order, ends, bool(random.random() < 0.5))
        if graph is None or graph.splitters > smallest + 8 or graph.splitters > 24:
            continue
        if keeps(graph, any_throughput, 200) is None:
            continue
        shrinking = True
        while shrinking and time.monotonic() < end:
            shrinking = False
            for splitter in random.permutation(graph.splitters):
                for crossed in (False, True):
                    smaller = without(graph, int(splitter), crossed)
                    if smaller and keeps(smaller, any_throughput, 200):
                        graph, shrinking = smaller, True
                        break
                if shrinking:
                    break
        mark = fingerprint(graph)
        promise = None if mark in found or graph.splitters > smallest + 1 else keeps(graph, any_throughput)
        if promise is None:
            continue
        found[mark] = FoundGraph(graph, promise)
        smallest = min(smallest, graph.splitters)
        if sum(item.graph.splitters == smallest for item in found.values()) >= wanted:
            break
    return sorted(found.values(), key=lambda item: (item.graph.splitters, not item.promise.even_draw))[:wanted]
