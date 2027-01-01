"""Place and route a splitter graph on tiles with CP-SAT.

A tile holds a belt, one end of an underground belt or half a splitter, and the label of the flow that leaves it: the splitter
that the flow goes to, or `EXIT` for an output. So two belts to one splitter share a label, and the model needs no numbers for
belts. Each belt has exactly one feeder: nothing is side-loaded, and the two lanes of a belt never meet. Inputs come from the
south into neighbouring columns of the bottom row, outputs leave to the north from neighbouring columns of the top row.

No end of another underground belt may stand on the same line between an entrance and its exit, whatever its direction: then the
layout does not depend on how the game pairs them, and a faster belt with a longer reach cannot pair them in another way.

`LayoutModel` lays a whole graph, or only a window of rows of an existing layout: what crosses the edge of the window is fixed.
"""

from __future__ import annotations

from dataclasses import dataclass, field, replace

from ortools.sat.python import cp_model

from .splitter_graph import SplitterGraph

NORTH, EAST, SOUTH, WEST = range(4)
STEPS = ((0, -1), (1, 0), (0, 1), (-1, 0))
BELT, UNDERGROUND, SPLITTER = range(3)
EXIT = -1

Tile = tuple[int, int]
Entity = tuple[int, ...]


def step(tile: Tile, direction: int, distance: int = 1) -> Tile:
    dx, dy = STEPS[direction]
    return tile[0] + dx * distance, tile[1] + dy * distance


def halves(tile: Tile, direction: int) -> tuple[Tile, Tile]:
    """Both tiles of a splitter; `tile` is its top left one."""
    return tile, ((tile[0] + 1, tile[1]) if direction in (NORTH, SOUTH) else (tile[0], tile[1] + 1))


@dataclass(frozen=True)
class Layout:
    """`entities` as in `packages/data/src/generated/balancers.json`; `names[i]` is the splitter of the graph in `entities[i]`."""

    width: int
    height: int
    inputs: tuple[Tile, ...]
    outputs: tuple[Tile, ...]
    entities: tuple[Entity, ...]
    names: tuple[int | None, ...]
    # Where the belts of the player go: north, or west in a transposed layout (`transposed`).
    heading: int = NORTH

    @property
    def area(self) -> int:
        return self.width * self.height


class Trace:
    """What the belts of a layout join: the next tile of every flow and where it ends up."""

    def __init__(self, layout: Layout) -> None:
        self.layout = layout
        self.at: dict[Tile, tuple[Entity, int | None]] = {}
        for entity, name in zip(layout.entities, layout.names):
            kind, x, y, d, *_ = entity
            for tile in halves((x, y), d) if kind == SPLITTER else ((x, y),):
                self.at[tile] = entity, name

    def other_end(self, entity: Entity) -> Tile:
        """The exit of an entrance: the next underground belt on its line."""
        _, x, y, d, _ = entity
        tile = step((x, y), d)
        while not (tile in self.at and self.at[tile][0][0] == UNDERGROUND and self.at[tile][0][3] % 2 == d % 2):
            tile = step(tile, d)
        return tile

    def after(self, tile: Tile) -> Tile:
        entity, _ = self.at[tile]
        return self.other_end(entity) if entity[0] == UNDERGROUND and entity[4] == 0 else step(tile, entity[3])

    def sends(self, tile: Tile) -> bool:
        """Whether anything takes what leaves this tile: a side of a splitter may be closed."""
        entity, _ = self.at[tile]
        d = entity[3]
        to = step(tile, d)
        if to not in self.at:
            return d == self.layout.heading and tile in self.layout.outputs
        kind, _, _, side, *rest = self.at[to][0]
        return side != (d + 2) % 4 if kind == BELT else side == d and (kind == SPLITTER or rest[0] == 0)

    def target(self, tile: Tile) -> int:
        """The splitter that the flow leaving this tile goes to, or `EXIT`."""
        while True:
            tile = self.after(tile)
            if tile not in self.at:
                return EXIT
            entity, name = self.at[tile]
            if entity[0] == SPLITTER:
                assert name is not None
                return name

    def label(self, tile: Tile) -> int:
        """The splitter that the flow coming into this tile goes to, or `EXIT`."""
        name = self.at[tile][1]
        return self.target(tile) if name is None else name

    def reached(self) -> dict[Tile, int]:
        """Tiles that the inputs feed, each with the splitter its flow comes from (-1 for an input)."""
        origin: dict[Tile, int] = {}
        queue = [(tile, -1) for tile in self.layout.inputs]
        while queue:
            tile, source = queue.pop()
            if tile not in self.at or tile in origin:
                continue
            origin[tile] = source
            entity, name = self.at[tile]
            if entity[0] != SPLITTER:
                queue.append((self.after(tile), source))
                continue
            for half in halves((entity[1], entity[2]), entity[3]):
                if self.sends(half):
                    queue.append((step(half, entity[3]), name))
        return origin


@dataclass(frozen=True)
class Found:
    """A solution: entities with their splitters, the tiles of the inputs and the outputs, and what goes on over an open top edge."""

    entities: list[tuple[Entity, int | None]]
    inputs: list[Tile]
    outputs: list[Tile]
    onward: dict[int, int]


@dataclass(frozen=True)
class Ports:
    """Belts of the player at one edge: their labels, and the sets of tiles that they may take, one set of them."""

    direction: int
    labels: tuple[int, ...]
    choices: tuple[tuple[Tile, ...], ...]


def neighbours(line: list[Tile], count: int) -> tuple[tuple[Tile, ...], ...]:
    return tuple(tuple(line[start : start + count]) for start in range(len(line) - count + 1))


def input_labels(graph: SplitterGraph) -> tuple[int, ...]:
    return tuple(max(target, EXIT) for source, target in graph.edges if source < 0)


def row_of(width: int, y: int) -> list[Tile]:
    return [(x, y) for x in range(width)]


def bottom_ports(graph: SplitterGraph, width: int, height: int) -> Ports:
    return Ports(NORTH, input_labels(graph), neighbours(row_of(width, height - 1), graph.inputs))


def top_ports(graph: SplitterGraph, width: int) -> Ports:
    return Ports(NORTH, (EXIT,) * graph.outputs, neighbours(row_of(width, 0), graph.outputs))


@dataclass(frozen=True)
class Window:
    """Rows `top … top + rows - 1` of a layout as a task: which splitters stand in them and what crosses their edges.

    Tiles are counted from the window. `arrivals` and `departures` are flows by belt: `(tile, direction) → label`. A tunnel is an
    underground belt with one end outside: `(column, direction, tiles from the outside end to the edge, label)`.
    """

    splitters: tuple[int, ...]
    entries: Ports | None = None
    exits: Ports | None = None
    arrivals: dict[tuple[Tile, int], int] = field(default_factory=dict)
    departures: dict[tuple[Tile, int], int] = field(default_factory=dict)
    tunnels_in: tuple[tuple[int, int, int, int], ...] = ()
    tunnels_out: tuple[tuple[int, int, int, int], ...] = ()
    # Columns under which an underground belt runs from edge to edge.
    passed: frozenset[int] = frozenset()
    # Where a closed side of a splitter outside faces: nothing may take its items.
    closed: tuple[tuple[Tile, int], ...] = ()


def window_of(layout: Layout, top: int, rows: int, new_rows: int) -> Window | None:
    """The window as a task for `new_rows` rows. None if a splitter stands across an edge, or its closed side faces one from inside."""
    trace = Trace(layout)
    within = lambda tile: top <= tile[1] < top + rows
    splitters = []
    arrivals: dict[tuple[Tile, int], int] = {}
    departures: dict[tuple[Tile, int], int] = {}
    tunnels_in, tunnels_out, passed, closed = [], [], set(), []
    # What crosses an edge does so in the first or the last row of the new window.
    at_edge = lambda tile, edge: (tile[0], 0 if edge == "top" else new_rows - 1)
    for entity, name in zip(layout.entities, layout.names):
        kind, x, y, d, *rest = entity
        tiles = halves((x, y), d) if kind == SPLITTER else ((x, y),)
        if len({within(tile) for tile in tiles}) == 2:
            return None
        if kind == SPLITTER and within(tiles[0]):
            splitters.append(name)
        if kind == UNDERGROUND and rest[0] == 0:
            start, end = (x, y), trace.other_end(entity)
            # Distance from the outside end to the first tile of the window, in tiles.
            if within(start) and not within(end):
                tunnels_out.append((x, d, abs(end[1] - (top if d == NORTH else top + rows - 1)), trace.target(end)))
            elif within(end) and not within(start):
                tunnels_in.append((x, d, abs(start[1] - (top + rows - 1 if d == NORTH else top)), trace.target(start)))
            elif not within(start) and (start[1] < top) != (end[1] < top):
                passed.add(x)
            continue
        for tile in tiles:
            to = step(tile, d)
            if within(tile) == within(to):
                continue
            if not trace.sends(tile):
                if within(tile):
                    return None
                closed.append((at_edge(to, "bottom" if d == NORTH else "top"), d))
                continue
            if within(tile) and to in trace.at:
                departures[at_edge(tile, "top" if d == NORTH else "bottom"), d] = trace.target(tile)
            elif within(to):
                arrivals[at_edge(to, "bottom" if d == NORTH else "top"), d] = trace.target(tile)
    assert all(name is not None for name in splitters)
    ports = []
    for tiles, along_edge in ((layout.inputs, layout.height - 1), (layout.outputs, 0)):
        inner = sorted(tile for tile in tiles if within(tile))
        labels = tuple(trace.label(tile) for tile in inner) if tiles is layout.inputs else (EXIT,) * len(inner)
        if not inner:
            ports.append(None)
        elif layout.heading == NORTH:
            ports.append(Ports(NORTH, labels, neighbours(row_of(layout.width, new_rows - 1 if along_edge else 0), len(inner))))
        else:
            # The player's belts stand at the side; they have to stay neighbours of those outside the window.
            line = [(inner[0][0], y) for y in range(new_rows)]
            before, after = (any(tile[1] == y for tile in tiles) for y in (top - 1, top + rows))
            if len(inner) > new_rows or before and after:
                return None
            sets = neighbours(line, len(inner))
            ports.append(Ports(layout.heading, labels, sets[:1] if before else sets[-1:] if after else sets))
    return Window(
        tuple(splitters), ports[0], ports[1], arrivals, departures, tuple(tunnels_in), tuple(tunnels_out), frozenset(passed), tuple(closed),
    )


class LayoutModel:
    """A box for the whole graph, or a window of `height` rows."""

    def __init__(
        self, graph: SplitterGraph, width: int, height: int, reach: int, window: Window | None = None, onward: dict[int, int] | None = None,
    ) -> None:
        """`onward` leaves the top edge open: so many flows of each label go north from any columns."""
        self.graph, self.width, self.height, self.reach = graph, width, height, reach
        self.window = window or Window(tuple(range(graph.splitters)), bottom_ports(graph, width, height), top_ports(graph, width))
        self.sends = {s: [max(graph.edges[edge][1], EXIT) for edge in graph.out_of(s)] for s in self.window.splitters}
        self.degree_in = {s: len(graph.into(s)) for s in self.window.splitters}
        self.entry_labels = self.window.entries.labels if self.window.entries else ()
        crossing = [*self.window.arrivals.values(), *self.window.departures.values()]
        crossing += [tunnel[3] for tunnel in self.window.tunnels_in + self.window.tunnels_out]
        self.onward = onward or {}
        sent = [label for sends in self.sends.values() for label in sends]
        self.labels = sorted({*self.onward, *crossing, *self.entry_labels, *self.window.splitters, *sent})
        self.model = model = cp_model.CpModel()
        boolean = model.new_bool_var
        self.tiles = tiles = [(x, y) for y in range(height) for x in range(width)]
        self.belt = {(t, d): boolean("") for t in tiles for d in range(4)}
        self.label = {(t, e): boolean("") for t in tiles for e in self.labels}
        self.leaves = {(t, d): boolean("") for t in tiles for d in range(4)}
        self.pair = {
            (t, d, k): boolean("") for t in tiles for d in range(4) for k in range(2, reach + 1)
            if self.inside(step(t, d, k)) and not (d in (NORTH, SOUTH) and t[0] in self.window.passed)
        }
        self.place = {
            (s, t, d): boolean("")
            for s in self.window.splitters for t in tiles for d in range(4) if all(self.inside(half) for half in halves(t, d))
        }
        # Tiles where a belt of the player comes in or leaves.
        self.entry, self.exit = (
            {tile: boolean("") for choice in ports.choices for tile in choice} if ports else {} for ports in (self.window.entries, self.window.exits)
        )
        self.going = {(x, e): boolean("") for x in range(width) for e in self.onward}
        self.entry_label = {(t, e): boolean("") for t in self.entry for e in sorted(set(self.entry_labels))}
        # The inner end of an underground belt that comes from outside or goes there, by row.
        self.inner: list[tuple[tuple[int, int, int, int], bool, dict[int, cp_model.IntVar]]] = []
        for tunnels, comes in ((self.window.tunnels_in, True), (self.window.tunnels_out, False)):
            for tunnel in tunnels:
                _, d, outside, _ = tunnel
                from_bottom = (d == NORTH) == comes
                rows = {y: outside + (height - 1 - y if from_bottom else y) for y in range(height)}
                self.inner.append((tunnel, comes, {y: boolean("") for y, distance in rows.items() if 2 <= distance <= reach}))
        self._build()

    def inside(self, tile: Tile) -> bool:
        return 0 <= tile[0] < self.width and 0 <= tile[1] < self.height

    def _build(self) -> None:
        model, tiles, sends, degree_in, window = self.model, self.tiles, self.sends, self.degree_in, self.window
        enters: dict[tuple[Tile, int], list] = {(t, d): [] for t in tiles for d in range(4)}
        exits: dict[tuple[Tile, int], list] = {(t, d): [] for t in tiles for d in range(4)}
        parts: dict[tuple[Tile, int], list] = {(t, d): [] for t in tiles for d in range(4)}
        for (t, d, k), variable in self.pair.items():
            enters[t, d].append(variable)
            exits[step(t, d, k), d].append(variable)
        for (x, d, _, e), comes, rows in self.inner:
            model.add_exactly_one(rows.values())
            for y, variable in rows.items():
                (exits if comes else enters)[(x, y), d].append(variable)
                model.add_implication(variable, self.label[(x, y), e])
        for (s, t, d), variable in self.place.items():
            for half in halves(t, d):
                parts[half, d].append((s, variable))
        for s in window.splitters:
            model.add_exactly_one(v for (splitter, _, _), v in self.place.items() if splitter == s)

        for t in self.entry:
            model.add(sum(self.entry_label[t, e] for e in set(self.entry_labels)) == self.entry[t])
        for e in set(self.entry_labels):
            model.add(sum(self.entry_label[t, e] for t in self.entry) == self.entry_labels.count(e))
        for variables, ports in ((self.entry, window.entries), (self.exit, window.exits)):
            if ports:
                chosen = [model.new_bool_var("") for _ in ports.choices]
                model.add_exactly_one(chosen)
                for t, variable in variables.items():
                    model.add(variable == sum(v for v, tiles in zip(chosen, ports.choices) if t in tiles))
        entry_side = window.entries.direction if window.entries else None
        exit_side = window.exits.direction if window.exits else None
        for e, count in self.onward.items():
            model.add(sum(self.going[x, e] for x in range(self.width)) == count)

        for t in tiles:
            belts = [self.belt[t, d] for d in range(4)]
            entrances = [v for d in range(4) for v in enters[t, d]]
            ends = [v for d in range(4) for v in exits[t, d]]
            split = [(s, v) for d in range(4) for s, v in parts[t, d]]
            model.add_at_most_one(belts + entrances + ends + [v for _, v in split])

            arrivals: list = []
            # (presence, label → presence of the label) by direction.
            coming: dict[int, tuple] = {}
            for d in range(4):
                leaves, to, feeder = self.leaves[t, d], step(t, d), step(t, d, -1)
                sure = [self.belt[t, d], *exits[t, d], *(v for s, v in parts[t, d] if len(sends[s]) == 2)]
                # One output side of such a splitter stays empty.
                maybe = [v for s, v in parts[t, d] if len(sends[s]) == 1]
                model.add_bool_or([leaves.negated(), *sure, *maybe])
                for variable in sure:
                    model.add_implication(variable, leaves)
                if self.inside(to):
                    accepts = [self.belt[to, side] for side in range(4) if side != (d + 2) % 4]
                    model.add_bool_or([leaves.negated(), *accepts, *enters[to, d], *(v for _, v in parts[to, d])])
                elif (t, d) in window.departures:
                    model.add(leaves == 1)
                    model.add(self.label[t, window.departures[t, d]] == 1)
                elif d == exit_side and t in self.exit:
                    model.add(leaves == self.exit[t])
                    model.add_implication(leaves, self.label[t, EXIT])
                elif d == NORTH and self.onward:
                    model.add(leaves == sum(self.going[t[0], e] for e in self.onward))
                    for e in self.onward:
                        model.add_implication(self.going[t[0], e], self.label[t, e])
                else:
                    model.add(leaves == 0)

                if self.inside(feeder):
                    coming[d] = self.leaves[feeder, d], {e: self.label[feeder, e] for e in self.labels}
                elif (t, d) in window.arrivals:
                    coming[d] = model.new_constant(1), {window.arrivals[t, d]: model.new_constant(1)}
                elif d == entry_side and t in self.entry:
                    coming[d] = self.entry[t], {e: self.entry_label[t, e] for e in set(self.entry_labels)}
                if d in coming and not self.inside(feeder):
                    accepts = [self.belt[t, side] for side in range(4) if side != (d + 2) % 4]
                    model.add_bool_or([coming[d][0].negated(), *accepts, *enters[t, d], *(v for _, v in parts[t, d])])
            arrivals = [arrival for arrival, _ in coming.values()]
            model.add_at_most_one(arrivals)
            fed = belts + entrances + [v for s, v in split if degree_in[s] == 2]
            model.add(sum(arrivals) >= sum(fed))
            model.add(sum(arrivals) <= sum(fed) + sum(v for s, v in split if degree_in[s] == 1))

            labels = [self.label[t, e] for e in self.labels]
            model.add_at_most_one(labels)
            named = belts + entrances + ends + [v for s, v in split if len(sends[s]) == 2]
            model.add(sum(labels) >= sum(named))
            model.add(sum(labels) <= sum(named) + sum(v for s, v in split if len(sends[s]) == 1))

            # A belt and an entrance pass on what comes in.
            carries = model.new_bool_var("")
            model.add(sum(belts + entrances) == carries)
            for arrival, arriving in coming.values():
                for e, named_so in arriving.items():
                    model.add_bool_or([carries.negated(), arrival.negated(), named_so.negated(), self.label[t, e]])

            for d in range(4):
                for s, variable in parts[t, d]:
                    if d not in coming:
                        if degree_in[s] == 2:
                            model.add(variable == 0)
                        continue
                    arrival, arriving = coming[d]
                    model.add_bool_or([variable.negated(), arrival.negated(), *([arriving[s]] if s in arriving else [])])

        for (t, d, k), variable in self.pair.items():
            end = step(t, d, k)
            for e in self.labels:
                model.add_bool_or([variable.negated(), self.label[t, e].negated(), self.label[end, e]])
                model.add_bool_or([variable.negated(), self.label[t, e], self.label[end, e].negated()])
            self._clear(variable, [step(t, d, distance) for distance in range(1, k)], d, enters, exits)
        for (x, d, _, _), comes, rows in self.inner:
            from_bottom = (d == NORTH) == comes
            for y, variable in rows.items():
                between = [(x, row) for row in (range(y + 1, self.height) if from_bottom else range(y))]
                self._clear(variable, between, d, enters, exits)

        for tile, d in window.closed:
            for taker in self._takers(tile, d, enters, exits, parts):
                model.add(taker == 0)

        for (s, t, d), variable in self.place.items():
            both = halves(t, d)
            if len(sends[s]) == 2 and sends[s][0] == sends[s][1]:
                for half in both:
                    model.add_implication(variable, self.label[half, sends[s][0]])
            elif len(sends[s]) == 2:
                for e in sends[s]:
                    model.add_bool_or([variable.negated(), *(self.label[half, e] for half in both)])
            else:
                model.add(sum(self.leaves[half, d] for half in both) == 1).only_enforce_if(variable)
                for half in both:
                    label = self.label[half, sends[s][0]]
                    model.add_bool_or([variable.negated(), self.leaves[half, d].negated(), label])
                    model.add_bool_or([variable.negated(), self.leaves[half, d], label.negated()])
                    # The closed side must face something that takes nothing, or items would leave there too.
                    to = step(half, d)
                    if not self.inside(to):
                        model.add_implication(variable, self.leaves[half, d])
                        continue
                    for taker in self._takers(to, d, enters, exits, parts):
                        model.add_bool_or([variable.negated(), self.leaves[half, d], taker.negated()])
            if degree_in[s] == 1:
                arrivals = []
                for half in both:
                    feeder = step(half, d, -1)
                    if self.inside(feeder):
                        arrivals.append(self.leaves[feeder, d])
                    elif (half, d) in window.arrivals:
                        arrivals.append(1)
                    elif d == entry_side and half in self.entry:
                        arrivals.append(self.entry[half])
                model.add(sum(arrivals) == 1).only_enforce_if(variable)

    def _takers(self, tile: Tile, direction: int, enters, exits, parts) -> list:
        """What would take items that come into the tile in this direction; an underground belt takes them from the side too."""
        sides = [side for side in range(4) if side != (direction + 2) % 4]
        taken = [self.belt[tile, side] for side in sides] + [v for side in sides for v in enters[tile, side] + exits[tile, side]]
        return taken + [v for _, v in parts[tile, direction]]

    def _clear(self, variable, between: list[Tile], direction: int, enters, exits) -> None:
        for tile in between:
            for side in (direction, (direction + 2) % 4):
                for other in enters[tile, side] + exits[tile, side]:
                    self.model.add_implication(variable, other.negated())

    def anchor(self) -> None:
        """A start for large graphs: splitters that only take what comes from below stand in the bottom row, and those that only send
        over the top edge stand in the top one."""
        graph, names = self.graph, self.window.splitters
        bottom, top = self.height - 1, 0
        for s in names:
            into = [graph.edges[edge][0] for edge in graph.into(s)]
            columns = [x for ((x, y), d), label in self.window.arrivals.items() if (y, d, label) == (bottom, NORTH, s)]
            if len(into) == 2 and (len(columns) == 2 and abs(columns[0] - columns[1]) == 1 or self.entry and max(into) < 0):
                self.model.add_exactly_one(self.place[s, (x, bottom), NORTH] for x in range(self.width - 1))
            if len(self.sends[s]) == 2 and (self.exit or self.onward) and not any(label in names for label in self.sends[s]):
                self.model.add_exactly_one(self.place[s, (x, top), NORTH] for x in range(self.width - 1))

    def read(self, value) -> Found:
        found: list[tuple[Entity, int | None]] = []
        for (t, d), variable in self.belt.items():
            if value(variable):
                found.append(((BELT, *t, d), None))
        for (t, d, k), variable in self.pair.items():
            if value(variable):
                found.append(((UNDERGROUND, *t, d, 0), None))
                found.append(((UNDERGROUND, *step(t, d, k), d, 1), None))
        for (x, d, _, _), comes, rows in self.inner:
            for y, variable in rows.items():
                if value(variable):
                    found.append(((UNDERGROUND, x, y, d, 1 if comes else 0), None))
        for (s, t, d), variable in self.place.items():
            if value(variable):
                found.append(((SPLITTER, *t, d), s))
        return Found(
            found, [t for t, v in self.entry.items() if value(v)], [t for t, v in self.exit.items() if value(v)],
            {x: e for (x, e), v in self.going.items() if value(v)},
        )


def solve(model: LayoutModel, *, seconds: float, seed: int = 1) -> tuple[str, Found | None]:
    """`optimal` or `feasible` with entities, `infeasible` (a proof for this graph, box and reach) or `unknown`.

    One thread without the linear relaxation: the model is all clauses, and several tasks side by side use the machine better.
    """
    solver = cp_model.CpSolver()
    solver.parameters.max_time_in_seconds = max(0.1, seconds)
    solver.parameters.num_workers = 1
    solver.parameters.linearization_level = 0
    solver.parameters.random_seed = seed
    status = solver.solve(model.model)
    if status in (cp_model.OPTIMAL, cp_model.FEASIBLE):
        return ("optimal" if status == cp_model.OPTIMAL else "feasible"), model.read(solver.value)
    return ("infeasible" if status == cp_model.INFEASIBLE else "unknown"), None


def whole(found: Found, width: int, height: int) -> Layout:
    """The layout of a whole box; rings of belts that nothing feeds are left out."""
    return cleaned(Layout(
        width, height, tuple(sorted(found.inputs)), tuple(sorted(found.outputs)),
        tuple(entity for entity, _ in found.entities), tuple(name for _, name in found.entities),
    ))


def trimmed(layout: Layout) -> Layout:
    """Without empty columns at the sides. Rows at the ends cannot be empty: the ports stand there."""
    columns = [x for kind, tx, ty, d, *_ in layout.entities for x, _ in (halves((tx, ty), d) if kind == SPLITTER else [(tx, ty)])]
    left = min(columns)
    moved = lambda tiles: tuple((x - left, y) for x, y in tiles)
    return replace(
        layout, width=max(columns) - left + 1, inputs=moved(layout.inputs), outputs=moved(layout.outputs),
        entities=tuple((kind, x - left, *rest) for kind, x, *rest in layout.entities),
    )


def cleaned(layout: Layout) -> Layout:
    reached = Trace(layout).reached()
    kept = [(entity, name) for entity, name in zip(layout.entities, layout.names) if (entity[1], entity[2]) in reached or name is not None]
    kept.sort(key=lambda item: (item[0][2], item[0][1]))
    return replace(layout, entities=tuple(entity for entity, _ in kept), names=tuple(name for _, name in kept))


def with_window(layout: Layout, top: int, rows: int, found: Found, new_rows: int) -> Layout:
    """The layout with the rows of a window replaced by `new_rows` rows."""
    shift = new_rows - rows
    within = lambda y: top <= y < top + rows
    moved = lambda y: y + shift if y >= top + rows else y
    entities = [((kind, x, moved(y), *rest), name) for (kind, x, y, *rest), name in zip(layout.entities, layout.names) if not within(y)]
    entities += [((kind, x, y + top, *rest), name) for (kind, x, y, *rest), name in found.entities]
    ports = lambda outside, inside: tuple(sorted([(x, moved(y)) for x, y in outside if not within(y)] + [(x, y + top) for x, y in inside]))
    return cleaned(replace(
        layout, height=layout.height + shift, inputs=ports(layout.inputs, found.inputs), outputs=ports(layout.outputs, found.outputs),
        entities=tuple(entity for entity, _ in entities), names=tuple(name for _, name in entities),
    ))


def transposed(layout: Layout) -> Layout:
    """Rows and columns swapped, so what works on rows can work on columns; twice gives the layout back."""
    swap = lambda tile: (tile[1], tile[0])
    entities = [((kind, y, x, 3 - d, *rest), name) for (kind, x, y, d, *rest), name in zip(layout.entities, layout.names)]
    entities.sort(key=lambda item: (item[0][2], item[0][1]))
    return Layout(
        layout.height, layout.width, tuple(sorted(map(swap, layout.inputs))), tuple(sorted(map(swap, layout.outputs))),
        tuple(entity for entity, _ in entities), tuple(name for _, name in entities), 3 - layout.heading,
    )


def with_first_sides(layout: Layout, graph: SplitterGraph) -> Layout:
    """Splitters that take one belt first get its side: 1 left, 2 right of the direction of travel."""
    first = {s: max(graph.edges[edge][0], -1) for s, edge in graph.first}
    origin = Trace(layout).reached()
    entities = []
    for entity, name in zip(layout.entities, layout.names):
        if name in first:
            _, x, y, d, *_ = entity
            smaller, larger = (origin[half] for half in halves((x, y), d))
            # Two belts from one splitter, or two inputs, are alike: either may be the one that goes first.
            assert first[name] in (smaller, larger)
            # Left is the smaller coordinate for north and east, the larger one for south and west.
            entity = (SPLITTER, x, y, d, 1 if (first[name] == smaller) == (d in (NORTH, EAST)) else 2)
        entities.append(entity)
    return replace(layout, entities=tuple(entities))


def turned(layout: Layout) -> Layout | None:
    """The same belts run backwards and turned half round: a layout of the reversed graph, M → N from N → M.

    None if a free input side of a splitter, which becomes a closed output side, would then send items somewhere.
    """
    flip = lambda tile: (layout.width - 1 - tile[0], layout.height - 1 - tile[1])
    trace = Trace(layout)
    feeds: dict[Tile, int] = {tile: NORTH for tile in layout.inputs}
    for tile, (entity, _) in trace.at.items():
        if not (entity[0] == UNDERGROUND and entity[4] == 0) and trace.sends(tile):
            feeds[step(tile, entity[3])] = entity[3]
    entities = []
    for (kind, x, y, d, *rest), name in zip(layout.entities, layout.names):
        assert kind != SPLITTER or not rest, "a side that goes first has no mirror here"
        if kind == BELT:
            # Backwards the belt points to its feeder, and the half turn points it back again.
            entities.append(((BELT, *flip((x, y)), feeds[x, y]), name))
        elif kind == UNDERGROUND:
            entities.append(((UNDERGROUND, *flip((x, y)), d, 1 - rest[0]), name))
        else:
            entities.append(((SPLITTER, *flip(halves((x, y), d)[1]), d), name))
    entities.sort(key=lambda item: (item[0][2], item[0][1]))
    back = Layout(
        layout.width, layout.height, tuple(sorted(map(flip, layout.outputs))), tuple(sorted(map(flip, layout.inputs))),
        tuple(entity for entity, _ in entities), tuple(name for _, name in entities),
    )
    return back if closed_sides_hold(back, layout) else None


def closed_sides_hold(back: Layout, layout: Layout) -> bool:
    """Every splitter side of `back` sends exactly if the belts of `layout` came in there."""
    forward, trace = Trace(layout), Trace(back)
    flip = lambda tile: (layout.width - 1 - tile[0], layout.height - 1 - tile[1])
    for tile, (entity, name) in trace.at.items():
        if name is None:
            continue
        d, to = entity[3], step(tile, entity[3])
        source = step(flip(tile), d, -1)
        fed = flip(tile) in layout.inputs or source in forward.at and forward.at[source][0][3] == d and forward.sends(source)
        sideways = to in trace.at and trace.at[to][0][0] == UNDERGROUND and trace.at[to][0][3] % 2 != d % 2
        if trace.sends(tile) != fed or not fed and (sideways or to not in trace.at and not inside_box(back, to)):
            return False
    return True


def inside_box(layout: Layout, tile: Tile) -> bool:
    return 0 <= tile[0] < layout.width and 0 <= tile[1] < layout.height


def graph_of(layout: Layout) -> SplitterGraph:
    """The splitter graph read back from the tiles; splitters keep their names."""
    trace = Trace(layout)
    origin = trace.reached()
    edges: list[tuple[int, int]] = []
    first: list[tuple[int, int]] = []
    ports = {tile: index for index, tile in enumerate(layout.inputs)}
    exits = {tile: index for index, tile in enumerate(layout.outputs)}

    def follow(tile: Tile) -> tuple[int, Tile | None]:
        while tile in trace.at:
            entity, name = trace.at[tile]
            if entity[0] == SPLITTER:
                return name, tile
            last, tile = tile, trace.after(tile)
        return -1 - exits[last], None

    sides: dict[Tile, int] = {}

    def join(source: int, tile: Tile, last: Tile | None = None) -> None:
        if tile not in trace.at:
            assert last is not None
            edges.append((source, -1 - exits[last]))
            return
        target, side = follow(tile)
        if side:
            sides[side] = len(edges)
        edges.append((source, target))

    for tile, index in ports.items():
        join(-1 - index, tile)
    for entity, name in zip(layout.entities, layout.names):
        if name is None:
            continue
        _, x, y, d, *rest = entity
        for half in halves((x, y), d):
            if trace.sends(half):
                join(name, step(half, d), half)
    for entity, name in zip(layout.entities, layout.names):
        if name is not None and len(entity) > 4 and entity[4]:
            _, x, y, d, side = entity
            smaller = (side == 1) == (d in (NORTH, EAST))
            first.append((name, sides[halves((x, y), d)[0 if smaller else 1]]))
    assert origin
    splitters = sum(name is not None for name in layout.names)
    return SplitterGraph(len(layout.inputs), len(layout.outputs), splitters, tuple(edges), tuple(first))


def drawing(layout: Layout) -> str:
    """For the console: arrows for belts, `A E V W` for entrances, `a e v w` for exits, pairs of equal signs for splitters."""
    rows = [["."] * layout.width for _ in range(layout.height)]
    for (kind, x, y, d, *rest), name in zip(layout.entities, layout.names):
        if kind == SPLITTER:
            for tile_x, tile_y in halves((x, y), d):
                rows[tile_y][tile_x] = "0123456789bcdfghijklmnopqrstuxyz"[name or 0]
        else:
            rows[y][x] = "^>v<"[d] if kind == BELT else ("AEVW" if rest[0] == 0 else "aevw")[d]
    return "\n".join("".join(row) for row in rows)
