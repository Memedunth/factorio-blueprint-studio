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
from dataclasses import dataclass
from typing import Callable

from .balancer_layout import EXIT, NORTH, Layout, LayoutModel, Window, cleaned, solve, whole, window_of, with_window
from .splitter_graph import SplitterGraph

WINDOW_ROWS = (4, 5, 6, 7, 8, 9, 10, 11)
# Graphs up to this many splitters are also tried as a whole between the windows.
WHOLE_SPLITTERS = 14
SHAKES = 8
SHAKE_SECONDS = 1.5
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
    found = [(w, h) for w in range(narrowest, narrowest + SPARE_COLUMNS + 1) for h in range(1, below // w + 1) if w * h < below and fits(w, h)]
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


def staged_layout(graph: SplitterGraph, reach: int, clock: Clock, seed: int, together: int = 1, per_box: float = 15.0) -> Layout | None:
    """A layout of a graph without loops: some stages together, each group in a window of its own on top of the last one."""
    stage: dict[int, int] = {}
    while len(stage) < graph.splitters:
        before = {s: [source for source, target in graph.edges if target == s and source >= 0] for s in range(graph.splitters) if s not in stage}
        ready = {s: max((stage[source] for source in sources), default=-1) + 1 for s, sources in before.items() if all(source in stage for source in sources)}
        if not ready:
            return None
        stage.update(ready)
    width = max(graph.inputs, graph.outputs, 2)
    flows = {x: max(target, EXIT) for x, target in enumerate(target for source, target in graph.edges if source < 0)}
    floors: list[tuple[int, list]] = []
    last = max(stage.values())
    for level in range(0, last + 1, together):
        names = tuple(s for s in stage if level <= stage[s] < level + together)
        is_last = level + together > last
        onward = Counter(label for label in flows.values() if label not in names)
        onward.update(max(target, EXIT) for source, target in graph.edges if source in names and target not in names)
        for height in range(1, 20):
            if clock.left() <= 0:
                return None
            window = Window(names, False, is_last, {((x, height - 1), NORTH): label for x, label in flows.items()})
            model = LayoutModel(graph, width, height, reach, window, None if is_last else dict(onward))
            if together > 1:
                model.anchor()
            _, found = solve(model, seconds=min(per_box, clock.left()), seed=seed)
            if found:
                break
        else:
            return None
        floors.append((height, found.entities))
        flows = found.onward
        outputs = found.outputs
    total = sum(height for height, _ in floors)
    entities = []
    top = total
    for height, part in floors:
        top -= height
        entities += [((kind, x, y + top, *rest), name) for (kind, x, y, *rest), name in part]
    return cleaned(Layout(
        width, total, tuple((x, total - 1) for x in range(graph.inputs)), tuple((x, 0) for x in outputs),
        tuple(entity for entity, _ in entities), tuple(name for _, name in entities),
    ))


def without_row(
    layout: Layout, graph: SplitterGraph, reach: int, clock: Clock, per_window: float, rng: random.Random, closed: set[str],
) -> Layout | None:
    """The layout one row lower, from the first window that gives way; `closed` remembers the windows that did not."""
    windows = [(rows, top) for rows in WINDOW_ROWS if rows <= layout.height for top in range(layout.height - rows + 1)]
    rng.shuffle(windows)
    windows.sort(key=lambda window: window[0])
    for rows, top in windows:
        if clock.left() <= 0:
            return None
        window = window_of(layout, top, rows, rows - 1)
        if not window or f"{rows} {window}" in closed:
            continue
        model = LayoutModel(graph, layout.width, rows - 1, reach, window)
        _, found = solve(model, seconds=min(per_window * (1 if rows < 8 else 2), clock.left()), seed=rng.randrange(1 << 30))
        if found:
            return with_window(layout, top, rows, found, rows - 1)
        closed.add(f"{rows} {window}")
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


def shrink(layout: Layout, graph: SplitterGraph, reach: int, clock: Clock, seed: int, log: Callable[[str], None], per_window: float = 4.0) -> Layout:
    rng = random.Random(seed)
    best = layout
    closed: set[str] = set()
    whole_seconds = 8.0
    while clock.left() > 0:
        lower = without_row(layout, graph, reach, clock, per_window, rng, closed)
        if not lower and graph.splitters <= WHOLE_SPLITTERS and clock.left() > 0:
            model = LayoutModel(graph, layout.width, layout.height - 1, reach)
            model.anchor()
            status, found = solve(model, seconds=min(whole_seconds, clock.left()), seed=rng.randrange(1 << 30))
            lower = whole(found, layout.width, layout.height - 1) if found else None
            whole_seconds *= 1.3
        if lower:
            layout = lower
            if layout.area < best.area:
                best = layout
                log(f"    {best.width}x{best.height} = {best.area}, {clock.left():.0f} s left")
            continue
        for _ in range(SHAKES):
            if clock.left() > 0:
                layout = shaken(layout, graph, reach, clock, rng)
    return best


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
