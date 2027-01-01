"""The smallest layout of a splitter graph within a time budget.

1. **Boxes by area.** Every box of a smaller area is a model of its own: infeasible closes it with a proof, a layout in the first
   box that is left is the smallest one. Small graphs end here.
2. **Windows.** For a large graph a layout comes from a tall box first, with the outer splitters on the edges. Then one row at a time
   is taken out: a window of a few rows is laid anew one row lower while the rest stays. When no window gives way, the whole graph is
   tried in the lower box for a while, random windows are laid anew at the same height to shake the layout, and the search goes on.
"""

from __future__ import annotations

import random
import time
from collections import Counter
from dataclasses import dataclass, replace
from typing import Callable

from .balancer_layout import (
    BELT, EXIT, NORTH, SOUTH, Found, Layout, LayoutModel, Window, bottom_ports, cleaned, solve, top_ports, transposed, whole, window_of,
    with_window,
)
from .splitter_graph import SplitterGraph
from .splitter_search import has_loop

WINDOW_ROWS = (4, 5, 6, 7, 8, 9, 10, 11)
# Graphs up to this many splitters are also tried as a whole between the windows.
WHOLE_SPLITTERS = 14
# Seconds for a window: a short look, a longer one, and a long one after some rounds without success.
PATIENCE = (0.4, 1.5, 6.0)
CALM_ROUNDS = 4
SHAKES = 6
SHAKE_SECONDS = 0.8
SQUEEZE_SECONDS = 15.0
# A balancer stands in the line of its belts, so a box may be only this much wider than they are.
SPARE_COLUMNS = 2


@dataclass
class Clock:
    end: float

    def left(self) -> float:
        return self.end - time.monotonic()


def boxes(graph: SplitterGraph, below: int) -> list[tuple[int, int]]:
    """Boxes of a smaller area that could hold the splitters, by area, then the narrower one first."""
    narrowest = max(graph.inputs, graph.outputs, 2)
    fits = lambda width, height: width * height >= 2 * graph.splitters
    widths = range(narrowest, narrowest + SPARE_COLUMNS + 1)
    found = [(w, h) for w in widths for h in range(1, below // w + 1) if w * h < below and fits(w, h)]
    return sorted(found, key=lambda box: (box[0] * box[1], box[0]))


@dataclass
class Bound:
    """No box of the graph with a smaller area than `area` is possible; `closed` counts the proofs."""

    area: int
    closed: int = 0


def smallest_box(graph: SplitterGraph, reach: int, clock: Clock, per_box: float, below: int, seed: int) -> tuple[Layout | None, Bound]:
    """Boxes in order of area until one holds a layout or one stays open."""
    bound = Bound(2 * graph.splitters)
    for width, height in boxes(graph, below):
        if clock.left() <= 0:
            return None, bound
        bound.area = width * height
        status, found = solve(LayoutModel(graph, width, height, reach), seconds=min(per_box, clock.left()), seed=seed)
        if found:
            return whole(found, width, height), bound
        if status != "infeasible":
            return None, bound
        bound.closed += 1
    bound.area = below
    return None, bound


def first_layout(graph: SplitterGraph, reach: int, clock: Clock, per_box: float, seed: int) -> Layout | None:
    """Any layout as narrow as the ports allow, or a little wider."""
    narrowest = max(graph.inputs, graph.outputs, 2)
    lowest = max(3, 2 * graph.splitters // narrowest + 2)
    while clock.left() > 0:
        for width in range(narrowest, narrowest + SPARE_COLUMNS + 1):
            for height in range(lowest, lowest + 12, 2):
                for anchored in (True, False):
                    if clock.left() <= 0:
                        return None
                    model = LayoutModel(graph, width, height, reach)
                    if anchored:
                        model.anchor()
                    _, found = solve(model, seconds=min(per_box, clock.left()), seed=seed)
                    if found:
                        return whole(found, width, height)
        per_box *= 2
    return None


@dataclass
class Opened:
    """A graph with its loops cut: a belt that returns becomes an output and an input. In `graph` a return leads to `splitters + i`, a
    splitter that stands nowhere, and `returns[i]` is where it really goes. `width` belts cross the busiest line between stages."""

    graph: SplitterGraph
    stage: dict[int, int]
    returns: list[int]
    width: int


def opened(graph: SplitterGraph, seed: int) -> Opened:
    """The best of some ways to cut the loops: few returns, few belts side by side, few stages."""
    rng = random.Random(seed)
    ways = (opened_once(graph, rng) for _ in range(1 if not has_loop(graph) else 200))
    return min(ways, key=lambda way: (way.width + len(way.returns), len(way.returns), max(way.stage.values())))


def opened_once(graph: SplitterGraph, rng: random.Random) -> Opened:
    stage: dict[int, int] = {}
    cut: list[int] = []
    sources = lambda s: [(index, graph.edges[index][0]) for index in graph.into(s) if graph.edges[index][0] >= 0 and index not in cut]
    while len(stage) < graph.splitters:
        left = [s for s in range(graph.splitters) if s not in stage]
        waits = {s: [index for index, source in sources(s) if source not in stage] for s in left}
        # Without a free splitter the one that waits for the fewest belts goes on.
        s = min(left, key=lambda s: (len(waits[s]), rng.random()))
        cut += waits[s]
        stage[s] = max((stage[source] + 1 for _, source in sources(s)), default=0)
    edges = [edge for index, edge in enumerate(graph.edges) if index not in cut]
    edges += [(graph.edges[index][0], graph.splitters + number) for number, index in enumerate(cut)]
    edges += [(-1 - graph.inputs - number, graph.edges[index][1]) for number, index in enumerate(cut)]
    # Inputs start below all stages; outputs and returns end above them.
    starts = [stage.get(source, -1) for source, _ in edges]
    ends = [stage.get(target, graph.splitters) for _, target in edges]
    crossing = [sum(start <= level < end for start, end in zip(starts, ends)) for level in range(-1, max(stage.values()) + 1)]
    return Opened(
        SplitterGraph(graph.inputs + len(cut), graph.outputs, graph.splitters, tuple(edges)), stage,
        [graph.edges[index][1] for index in cut], max(graph.inputs, graph.outputs, 2, *crossing),
    )


def start_layout(graph: SplitterGraph, reach: int, clock: Clock, seed: int) -> Layout | None:
    """The best of some tall layouts after the first rows have gone out of each."""
    best: Layout | None = None
    for together, spare in ((3, 0), (2, 0), (1, 0), (2, 1), (1, 1)):
        if clock.left() <= 0 or best and spare:
            break
        part = Clock(min(clock.end, time.monotonic() + clock.left() / 2))
        layout = staged_layout(graph, reach, part, seed, together, spare, 8.0)
        if layout:
            squeeze = Clock(min(part.end, time.monotonic() + SQUEEZE_SECONDS))
            layout = shrink(layout, graph, reach, squeeze, seed, lambda text: None, least=2)
            best = layout if not best or layout.area < best.area else best
    return best


def staged_layout(
    graph: SplitterGraph, reach: int, clock: Clock, seed: int, together: int = 1, spare: int = 0, per_box: float = 15.0,
) -> Layout | None:
    """A layout made from the bottom to the top: some stages together, each group in a window of its own on top of the last one.

    Belts that return run down in columns of their own on the right, and a window above and below the stages joins them.
    """
    way = opened(graph, seed)
    cut, stage, returns, width = way.graph, way.stage, way.returns, way.width + spare
    last = max(stage.values())
    # Belts to one splitter stand side by side.
    flows = dict(enumerate(sorted(max(target, EXIT) for source, target in cut.edges if source < 0)))
    first_flows = flows
    floors: list[tuple[int, list]] = []

    def laid(
        window: Window, of: SplitterGraph, columns: int, onward: dict[int, int] | None, heights: range, anchored: bool,
    ) -> Found | None:
        """The window in the lowest box that holds it; its height is not known before, so what crosses the edges moves with it."""
        for height in heights:
            if clock.left() <= 0:
                return None
            at_edge = lambda flows, bottom: {((x, height - 1 if d == bottom else 0), d): label for ((x, _), d), label in flows.items()}
            at_edges = replace(
                window, arrivals=at_edge(window.arrivals, NORTH), departures=at_edge(window.departures, SOUTH),
                entries=bottom_ports(of, columns, height) if window.entries else None,
            )
            model = LayoutModel(of, columns, height, reach, at_edges, onward)
            if anchored:
                model.anchor()
            _, found = solve(model, seconds=min(per_box, clock.left()), seed=seed)
            if found:
                floors.append((height, found.entities))
                return found
        return None

    is_open = bool(returns)
    for level in range(0, last + 1, together):
        names = tuple(s for s in stage if level <= stage[s] < level + together)
        is_last = level + together > last and not is_open
        onward = Counter(label for label in flows.values() if label not in names)
        onward.update(max(target, EXIT) for source, target in cut.edges if source in names and target not in names)
        arrivals = {((x, 0), NORTH): label for x, label in flows.items()}
        window = Window(names, exits=top_ports(graph, width) if is_last else None, arrivals=arrivals)
        found = laid(window, cut, width, None if is_last else dict(onward), range(1, 20), together > 1)
        if not found:
            return None
        flows, outputs = found.onward, found.outputs
    total = width + len(returns)
    if is_open:
        columns = [width + number for number in range(len(returns))]
        # The return that starts furthest to the right takes the nearest column.
        order = sorted((x for x, label in flows.items() if label >= graph.splitters), reverse=True)
        sides = {column: flows[x] - graph.splitters for column, x in zip(columns, order)}
        height = sum(height for height, _ in floors)
        lowest, entities = floors[0]
        returning = [((BELT, column, y + lowest - height, SOUTH), None) for column in columns for y in range(height)]
        floors[0] = lowest, entities + returning
        above = Window(
            (), exits=top_ports(graph, total), arrivals={((x, 0), NORTH): label for x, label in flows.items()},
            departures={((column, 0), SOUTH): graph.splitters + number for column, number in sides.items()},
        )
        found = laid(above, cut, total, None, range(2, 9), False)
        if not found:
            return None
        outputs = found.outputs
        below = Window(
            (), entries=bottom_ports(graph, total, 1), arrivals={((column, 0), SOUTH): returns[number] for column, number in sides.items()},
            departures={((x, 0), NORTH): label for x, label in first_flows.items()},
        )
        found = laid(below, graph, total, None, range(2, 9), False)
        if not found:
            return None
        inputs = [x for x, _ in found.inputs]
        floors.insert(0, floors.pop())
    else:
        inputs = list(range(graph.inputs))
    rows = sum(height for height, _ in floors)
    entities = []
    top = rows
    for height, part in floors:
        top -= height
        entities += [((kind, x, y + top, *rest), name) for (kind, x, y, *rest), name in part]
    return cleaned(Layout(
        total, rows, tuple((x, rows - 1) for x in inputs), tuple(sorted((x, 0) for x, _ in outputs)),
        tuple(entity for entity, _ in entities), tuple(name for _, name in entities),
    ))


def without_rows(
    layout: Layout, graph: SplitterGraph, reach: int, clock: Clock, patience: float, rng: random.Random, tried: dict[str, float], less: int,
) -> Layout | None:
    """The layout `less` rows lower, from the first window that gives way within `patience` seconds.

    `tried` remembers how long each window was looked at, for ever if it was proved closed.
    """
    windows = [(rows, top) for rows in WINDOW_ROWS if less + 1 < rows <= layout.height for top in range(layout.height - rows + 1)]
    rng.shuffle(windows)
    windows.sort(key=lambda window: window[0])
    for rows, top in windows:
        if clock.left() <= 0:
            return None
        window = window_of(layout, top, rows, rows - less)
        key = f"{layout.width} {rows} {less} {window}"
        if not window or tried.get(key, 0) >= patience:
            continue
        model = LayoutModel(graph, layout.width, rows - less, reach, window)
        status, found = solve(model, seconds=min(patience, clock.left()), seed=rng.randrange(1 << 30))
        if found:
            return with_window(layout, top, rows, found, rows - less)
        tried[key] = float("inf") if status == "infeasible" else patience
    return None


def shaken(layout: Layout, graph: SplitterGraph, reach: int, clock: Clock, rng: random.Random) -> Layout:
    """Another layout of the same size: a random window is laid anew with as little as possible in one of its rows."""
    rows = min(layout.height, rng.choice(WINDOW_ROWS))
    top = rng.randrange(layout.height - rows + 1)
    window = window_of(layout, top, rows, rows)
    if not window:
        return layout
    model = LayoutModel(graph, layout.width, rows, reach, window)
    sparse = rng.randrange(rows)
    model.model.minimize(
        4 * sum(v for ((_, y), _), v in model.belt.items() if y == sparse)
        + sum(rng.randrange(3) * v for v in model.belt.values())
        + sum(rng.randrange(4) * v for v in model.pair.values())
    )
    _, found = solve(model, seconds=min(SHAKE_SECONDS, clock.left()), seed=rng.randrange(1 << 30))
    return with_window(layout, top, rows, found, rows) if found else layout


def shrink(
    layout: Layout, graph: SplitterGraph, reach: int, clock: Clock, seed: int, log: Callable[[str], None], most: int = 4, least: int = 1,
) -> Layout:
    """Takes out rows and columns, `most` at a time and then fewer, until the time is over or `least` at a time no longer go."""
    rng = random.Random(seed)
    best = layout
    tried: dict[str, float] = {}
    whole_seconds = 8.0
    # A first layout is loose: many rows at a time go out of it in a moment. Most windows that give way do so at once, so all of
    # them get a short look before any gets a long one.
    looks = [(less, PATIENCE[0]) for less in range(most, 1, -1) if less >= least] + [(1, patience) for patience in PATIENCE[:2] if least == 1]
    look = calm = 0
    while clock.left() > 0:
        if look == len(looks):
            if least > 1:
                break
            calm += 1
            lower = without_either(layout, graph, reach, clock, PATIENCE[2], rng, tried, 1) if calm % CALM_ROUNDS == 0 else None
            if not lower and graph.splitters <= WHOLE_SPLITTERS and calm % CALM_ROUNDS == 1 and clock.left() > 0:
                model = LayoutModel(graph, layout.width, layout.height - 1, reach)
                model.anchor()
                _, found = solve(model, seconds=min(whole_seconds, clock.left()), seed=rng.randrange(1 << 30))
                lower = whole(found, layout.width, layout.height - 1) if found else None
                whole_seconds *= 1.3
            if not lower:
                for _ in range(SHAKES):
                    if clock.left() > 0:
                        turn = rng.random() < 0.5
                        other = shaken(transposed(layout) if turn else layout, graph, reach, clock, rng)
                        layout = transposed(other) if turn else other
                look = max(0, len(looks) - 2)
                continue
        else:
            less, patience = looks[look]
            lower = without_either(layout, graph, reach, clock, patience, rng, tried, less)
            if not lower:
                look += 1
                continue
        layout = lower
        calm = 0
        look = min(look, max(0, len(looks) - 2))
        if layout.area < best.area:
            best = layout
            log(f"{best.width}x{best.height} = {best.area}, {clock.left():.0f} s left")
    return best


def without_either(
    layout: Layout, graph: SplitterGraph, reach: int, clock: Clock, patience: float, rng: random.Random, tried: dict[str, float], less: int,
) -> Layout | None:
    """Fewer rows or fewer columns; the longer side first, because a long thin box is of little use."""
    for turn in (False, True) if layout.height >= layout.width else (True, False):
        lower = without_rows(transposed(layout) if turn else layout, graph, reach, clock, patience, rng, tried, less)
        if lower:
            return transposed(lower) if turn else lower
    return None


def tidied(layout: Layout, graph: SplitterGraph, reach: int, clock: Clock, seed: int) -> Layout:
    """The same box with fewer belts and underground belts: window by window, from the top to the bottom."""
    rows = min(layout.height, 6)
    for top in [*range(0, layout.height - rows, 3), layout.height - rows]:
        if clock.left() <= 0:
            break
        window = window_of(layout, top, rows, rows)
        if not window:
            continue
        model = LayoutModel(graph, layout.width, rows, reach, window)
        model.model.minimize(sum(model.belt.values()) + 3 * sum(model.pair.values()))
        _, found = solve(model, seconds=min(5.0, clock.left()), seed=seed)
        other = found and with_window(layout, top, rows, found, rows)
        if other and parts_cost(other) < parts_cost(layout):
            layout = other
    return layout


def parts_cost(layout: Layout) -> int:
    """An underground pair costs a player more than the belts it replaces; here as much as three belts."""
    return sum({0: 2, 1: 3, 2: 0}[entity[0]] for entity in layout.entities)
