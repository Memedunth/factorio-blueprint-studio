"""Stacks of cell tracks: the same space as `enumerateStacks` in `tools/cell-synth/src/search.ts`.

A stack is a cross-section of a row from top to bottom: machine rows (`M`), inserter rows (`I`), belts (`B`), pole
rows (`P`), beacon rows (`K`, as high as a beacon) and pipe rows (`F`). Zone constraints (length, number of `P`, `K`, `F`,
belt reach) and dropping of mirrored copies are as in the search.
"""

from __future__ import annotations

from dataclasses import dataclass
from itertools import product

MAX_OUTER = 3
MAX_MIDDLE = 4
MAX_BEACON_ROWS = 3


@dataclass(frozen=True)
class Stack:
    tokens: tuple[str, ...]
    ys: tuple[int, ...]
    height: int
    rows: int

    @property
    def text(self) -> str:
        return "".join(self.tokens)

    def rows_of(self, token: str) -> list[int]:
        """Top rows of the `token` tokens."""
        return [y for t, y in zip(self.tokens, self.ys) if t == token]


def zones(max_len: int, beacons: bool, fluids: bool) -> list[tuple[str, ...]]:
    alphabet = ["B", "P"] + (["K"] if beacons else []) + (["F"] if fluids else [])
    out: list[tuple[str, ...]] = [()]
    for length in range(1, max_len + 1):
        # Order as in the search: layer by layer, within a layer alphabetically from left to right.
        for zone in product(alphabet, repeat=length):
            if zone.count("P") <= 1 and zone.count("K") <= 1 and zone.count("F") <= 2:
                out.append(zone)
    return out


def _distances(zone: tuple[str, ...], beacon_height: int) -> list[int]:
    offset = 1
    result = []
    for token in zone:
        result.append(offset)
        offset += beacon_height if token == "K" else 1
    return result


def outer_side(zone: tuple[str, ...], beacon_height: int) -> tuple[str, ...] | None:
    if "F" in zone:
        ok = zone[0] == "F" and "F" not in zone[1:] and "B" not in zone and len(zone) <= 2
        return zone if ok else None
    reach = _distances(zone, beacon_height)
    belts = [i for i, t in enumerate(zone) if t == "B"]
    if not belts:
        return zone if len(zone) <= 2 else None
    if any(reach[i] > 2 for i in belts):
        return None
    return ("I",) + zone


def middle(zone: tuple[str, ...], beacon_height: int) -> tuple[str, ...] | None:
    if "F" in zone:
        if len(zone) == 1:
            return ("F",)
        top_f = zone[0] == "F"
        bottom_f = zone[-1] == "F"
        inner = zone[1 if top_f else 0: len(zone) - 1 if bottom_f else len(zone)]
        if "F" in inner or len(inner) == 0:
            return None
        rest = middle(inner, beacon_height)
        if rest is None:
            return None
        if (top_f and rest[0] == "I") or (bottom_f and rest[-1] == "I"):
            return None
        return (("F",) if top_f else ()) + rest + (("F",) if bottom_f else ())
    from_top = _distances(zone, beacon_height)
    from_bottom = list(reversed(_distances(tuple(reversed(zone)), beacon_height)))
    belts = [i for i, t in enumerate(zone) if t == "B"]
    if not belts:
        return zone if len(zone) <= 2 else None
    top = any(from_top[i] <= 2 for i in belts)
    bottom = any(from_bottom[i] <= 2 for i in belts)
    if any(from_top[i] > 2 and from_bottom[i] > 2 for i in belts):
        return None
    return (("I",) if top else ()) + zone + (("I",) if bottom else ())


def enumerate_stacks(machine_height: int, machine_rows: list[int], beacon_height: int = 0, fluids: bool = False) -> list[Stack]:
    beacons = beacon_height > 0
    outer = [z for z in (outer_side(zone, beacon_height) for zone in zones(MAX_OUTER, beacons, fluids)) if z is not None]
    inner = [z for z in (middle(zone, beacon_height) for zone in zones(MAX_MIDDLE, beacons, fluids)) if z is not None]
    stacks: list[Stack] = []

    def build(tokens: tuple[str, ...], rows: int) -> None:
        if tokens.count("K") > MAX_BEACON_ROWS:
            return
        text = "".join(tokens)
        if "".join(reversed(tokens)) < text:
            return
        ys = []
        y = 0
        for token in tokens:
            ys.append(y)
            y += machine_height if token == "M" else beacon_height if token == "K" else 1
        stacks.append(Stack(tokens, tuple(ys), y, rows))

    for rows in machine_rows:
        for top in outer:
            for bottom in outer:
                above = tuple(reversed(top))
                if rows == 1:
                    build(above + ("M",) + bottom, 1)
                    continue
                for mid in inner:
                    build(above + ("M",) + mid + ("M",) + bottom, 2)
    stacks.sort(key=lambda s: (s.height, s.rows, s.text))
    # The same text can come from different splits into zones (an empty zone below and above, etc.).
    unique: list[Stack] = []
    seen: set[str] = set()
    for stack in stacks:
        if stack.text not in seen:
            seen.add(stack.text)
            unique.append(stack)
    return unique
