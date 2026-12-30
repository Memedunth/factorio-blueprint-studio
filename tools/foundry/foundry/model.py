"""CP-SAT model of a machine row cell for one bucket: stack, period (`k`, gap) and number of machines.

Inside the model is everything the `tools/cell-synth` search decides by branching and everything `analyzeCell` checks:

- contents and direction of each belt (one item, an item pair, the product);
- inserters of each face: column, type (by reach), role and belt, the same for all machines of a row;
- Hall condition for inserter rates (`mixedInserterEfficiency` for a pair), number of output ones;
- lane loads of raw material and product, with the busy lane (`busyLane*`) taken into account for machines per row;
- poles in `P` rows, free `I` slots, beacon rows and gap columns, covering a strip of three periods without
  help from outside; wire connectivity by lazy cuts (`pole_cuts`);
- beacons with an exact count per machine, counting neighbouring periods;
- head and tail margins (T junction of a pair, straight inputs and outputs, pipes) and their width;
- number of stacks and the lower bound of port fan-out beyond `⌈flow / belt⌉`.

The area in the model is a lower bound of the area of the block the engine builds: fan-out may add spacer columns, and edge
beacons add width. What the model does not describe is checked by the oracle (`oracle.py`).
"""

from __future__ import annotations

import math
from dataclasses import dataclass, field
from itertools import combinations

from ortools.sat.python import cp_model

from .probe import Arm, Probe
from .stacks import Stack

SCALE = 1_000_000
EPS = 1e-9
MAX_POLES_PER_PERIOD = 6
OBJECTIVE_AREA_WEIGHT = 1000


def ceil_div(a: int, b: int) -> int:
    return -(-a // b)


@dataclass(frozen=True)
class StackChoice:
    stacks: int
    per_row: int
    periods: int


@dataclass(frozen=True)
class Bucket:
    stack: Stack
    k: int
    gap: int
    machines: int
    machine_width: int

    @property
    def pitch(self) -> int:
        return self.machine_width + self.gap

    @property
    def width(self) -> int:
        return self.k * self.pitch

    def stack_choices(self) -> list[StackChoice]:
        result: list[StackChoice] = []
        seen: set[int] = set()
        for stacks in range(1, ceil_div(self.machines, self.stack.rows) + 1):
            per_row = ceil_div(self.machines, self.stack.rows * stacks)
            if per_row in seen:
                continue
            seen.add(per_row)
            result.append(StackChoice(stacks, per_row, ceil_div(per_row, self.k)))
        return result

    def static_bound(self) -> int:
        """Lower area bound without margins and fan-out."""
        return min(c.stacks * self.stack.height * c.periods * self.width for c in self.stack_choices())

    @property
    def key(self) -> str:
        return f"{self.stack.text}|g{self.gap}k{self.k}|n{self.machines}"


def row_counts(machines: int, rows: int, stacks: int) -> list[int]:
    """Machines in each machine row of the block, as `buildStacks` in the engine."""
    total = rows * stacks
    return [machines // total + (1 if row < machines % total else 0) for row in range(total)]


def fluid_layout(stack: Stack, probe: Probe, machine_height: int) -> tuple[list[str], list[int]] | None:
    """Machine rotation of each row and the pipe rows, as `fluidLayout` in the search."""
    dirs: list[str] = []
    used: set[int] = set()
    ports = probe.fluid_ports
    for index, token in enumerate(stack.tokens):
        if token != "M":
            continue
        if probe.fluid_inputs == 0:
            dirs.append("N")
            continue
        assert ports is not None
        for direction in ("N", "S"):
            port = ports[direction][0]
            sy = {"N": -1, "S": 1, "E": 0, "W": 0}[port["side"]]
            neighbour = index - 1 if sy < 0 else index + 1
            if port["dy"] != (0 if sy < 0 else machine_height - 1):
                continue
            if not (0 <= neighbour < len(stack.tokens)) or stack.tokens[neighbour] != "F":
                continue
            used.add(stack.ys[neighbour])
            dirs.append(direction)
            break
    if len(dirs) != stack.rows:
        return None
    pipes = stack.rows_of("F")
    if any(y not in used for y in pipes):
        return None
    return dirs, pipes


@dataclass(frozen=True)
class ArmOption:
    row: int
    face: str
    column: int
    belt: int
    distance: int
    arm: Arm
    role: str  # 'in' | 'out'
    arm_y: int


@dataclass
class Decoded:
    skeleton: dict
    model_area: int
    stacks: int
    poles: list[tuple[int, int]]
    key_literals: list
    exact_literals: list
    signature: tuple


@dataclass
class CellModel:
    probe: Probe
    bucket: Bucket
    bound_area: int
    model: cp_model.CpModel = field(default_factory=cp_model.CpModel)

    def __post_init__(self) -> None:
        self.feasible_layout = True
        self._build()

    # ------------------------------------------------------------------ construction
    def _build(self) -> None:  # noqa: C901 — one model, sections below
        probe, bucket, m = self.probe, self.bucket, self.model
        stack = bucket.stack
        mw, mh = probe.machine_size
        W, pitch, k = bucket.width, bucket.pitch, bucket.k
        H = stack.height
        n = probe.solid_inputs
        inputs, output = probe.rates(bucket.machines)
        layout = fluid_layout(stack, probe, mh)
        if layout is None:
            self.feasible_layout = False
            m.AddBoolOr([])
            return
        self.dirs, self.pipes = layout
        self.machine_rows = stack.rows_of("M")
        R = stack.rows
        belts = stack.rows_of("B")
        self.belts = belts
        belt_index = {y: b for b, y in enumerate(belts)}
        arms = probe.arms

        # Faces and reachable belts.
        faces: list[tuple[int, str, int, list[tuple[int, int]]]] = []
        row = 0
        for index, token in enumerate(stack.tokens):
            if token != "M":
                continue
            for face, step in (("N", -1), ("S", 1)):
                arm_index = index + step
                if not (0 <= arm_index < len(stack.tokens)) or stack.tokens[arm_index] != "I":
                    continue
                arm_y = stack.ys[arm_index]
                reach = [(belt_index[arm_y + step * d], d) for d in (1, 2) if (arm_y + step * d) in belt_index]
                faces.append((row, face, arm_y, reach))
            row += 1
        self.faces = faces

        # --- belt contents
        pairs = [(i, j) for i in range(n) for j in range(n) if i != j]
        self.c_out = [m.NewBoolVar(f"out_b{b}") for b in range(len(belts))]
        self.c_single = [[m.NewBoolVar(f"single_b{b}_{i}") for i in range(n)] for b in range(len(belts))]
        self.c_pair = [{p: m.NewBoolVar(f"pair_b{b}_{p[0]}_{p[1]}") for p in pairs} for b in range(len(belts))]
        self.east = [m.NewBoolVar(f"east_b{b}") for b in range(len(belts))]
        carries = []
        is_pair = []
        for b in range(len(belts)):
            m.AddExactlyOne([self.c_out[b], *self.c_single[b], *self.c_pair[b].values()])
            carries.append([self.c_single[b][i] + sum(v for p, v in self.c_pair[b].items() if i in p) for i in range(n)])
            is_pair.append(sum(self.c_pair[b].values()))
            # The T junction of a pair needs rows above and below the belt.
            if belts[b] == 0 or belts[b] == H - 1:
                for v in self.c_pair[b].values():
                    m.Add(v == 0)
        self.carries = carries
        self.is_pair_expr = is_pair

        # --- inserters
        options: list[ArmOption] = []
        self.option_vars: dict[ArmOption, cp_model.IntVar] = {}
        slot_options: dict[tuple[int, str, int], list[ArmOption]] = {}
        for row, face, arm_y, reach in faces:
            for column in range(mw):
                for belt, distance in reach:
                    for arm in arms:
                        if arm.reach != distance:
                            continue
                        for role in ("in", "out"):
                            option = ArmOption(row, face, column, belt, distance, arm, role, arm_y)
                            options.append(option)
                            slot_options.setdefault((row, face, column), []).append(option)
        for option in options:
            var = m.NewBoolVar(f"arm_r{option.row}{option.face}c{option.column}_b{option.belt}_{option.arm.id}_{option.role}")
            self.option_vars[option] = var
            if option.role == "in":
                m.AddImplication(var, self.c_out[option.belt].Not())
            else:
                m.AddImplication(var, self.c_out[option.belt])
        self.options = options
        self.arm_at: dict[tuple[int, str, int], cp_model.LinearExpr] = {}
        for slot, opts in slot_options.items():
            m.AddAtMostOne([self.option_vars[o] for o in opts])
            self.arm_at[slot] = sum(self.option_vars[o] for o in opts)
        # A belt no inserter works with only takes up a row.
        for b in range(len(belts)):
            m.AddBoolOr([self.option_vars[o] for o in options if o.belt == b])

        # --- inserter rates: Hall condition and outputs
        cap = {a.id: round(a.belt_rate * SCALE) for a in arms}
        cap_pair = {a.id: round(a.belt_rate * probe.model_constants["mixedInserterEfficiency"] * SCALE) for a in arms}
        subsets = [[i for i in range(n) if mask & (1 << i)] for mask in range(1, 1 << n)]
        single_hit: dict[tuple[int, int], cp_model.IntVar] = {}
        pair_hit: dict[tuple[int, int], cp_model.IntVar] = {}
        for b in range(len(belts)):
            for s_index, subset in enumerate(subsets):
                sh = m.NewBoolVar(f"sh_b{b}_s{s_index}")
                m.Add(sh == sum(self.c_single[b][i] for i in subset))
                ph = m.NewBoolVar(f"ph_b{b}_s{s_index}")
                m.Add(ph == sum(v for p, v in self.c_pair[b].items() if p[0] in subset or p[1] in subset))
                single_hit[b, s_index] = sh
                pair_hit[b, s_index] = ph
        max_out_cap = max(a.belt_rate for a in arms)
        max_out = probe.raw["extraOutputArms"] + max(1, math.ceil(output / max_out_cap - EPS))
        self.out_count: list[cp_model.IntVar] = []
        self.out_value: list[dict[int, cp_model.IntVar]] = []
        for r in range(R):
            row_in = [o for o in options if o.row == r and o.role == "in"]
            for s_index, subset in enumerate(subsets):
                demand = sum(inputs[i] for i in subset)
                terms = []
                for o in row_in:
                    y = m.NewIntVar(0, cap[o.arm.id], f"hall_{o.row}{o.face}{o.column}{o.belt}{o.arm.id}_s{s_index}")
                    m.Add(y <= cap[o.arm.id] * self.option_vars[o])
                    m.Add(y <= cap[o.arm.id] * single_hit[o.belt, s_index] + cap_pair[o.arm.id] * pair_hit[o.belt, s_index])
                    terms.append(y)
                m.Add(sum(terms) >= math.ceil(demand * SCALE - 1e-3))
            row_out = [o for o in options if o.row == r and o.role == "out"]
            count = m.NewIntVar(1, max_out, f"outs_r{r}")
            m.Add(count == sum(self.option_vars[o] for o in row_out))
            m.Add(sum(cap[o.arm.id] * self.option_vars[o] for o in row_out) >= math.ceil(output * SCALE - 1e-3))
            values = {v: m.NewBoolVar(f"outs_r{r}_is{v}") for v in range(1, max_out + 1)}
            m.AddExactlyOne(values.values())
            for v, var in values.items():
                m.Add(count == v).OnlyEnforceIf(var)
            self.out_count.append(count)
            self.out_value.append(values)

        # --- number of stacks
        choices = [c for c in bucket.stack_choices() if c.stacks * H * c.periods * W <= self.bound_area]
        if not choices:
            m.AddBoolOr([])
            self.choices = []
            return
        self.choices = choices
        self.sel = {c.stacks: m.NewBoolVar(f"stacks{c.stacks}") for c in choices}
        m.AddExactlyOne(self.sel.values())

        # --- raw material lane load
        lane_cap = probe.lane_capacity
        throughput = probe.throughput
        unit_single = {a.id: round(a.belt_rate * 2000) for a in arms}
        unit_pair = {a.id: round(a.belt_rate * probe.model_constants["mixedInserterEfficiency"] * 1000) for a in arms}
        max_per_row = max(c.per_row for c in choices)
        for i in range(n):
            if max_per_row * R * inputs[i] <= lane_cap + EPS:
                continue  # the load cannot exceed the lane
            w: dict[tuple[int, int], cp_model.IntVar] = {}
            Wt: dict[int, cp_model.IntVar] = {}
            tops: dict[int, int] = {}
            for r in range(R):
                row_in = [o for o in options if o.row == r and o.role == "in"]
                top = sum(max(unit_single[o.arm.id], unit_pair[o.arm.id]) for o in row_in)
                for b in range(len(belts)):
                    terms = []
                    for o in row_in:
                        if o.belt != b:
                            continue
                        a_s = m.NewBoolVar("")
                        a_p = m.NewBoolVar("")
                        sv = self.c_single[b][i]
                        pv = m.NewBoolVar("")
                        m.Add(pv == sum(v for p, v in self.c_pair[b].items() if i in p))
                        for aux, src in ((a_s, sv), (a_p, pv)):
                            m.AddBoolAnd([self.option_vars[o], src]).OnlyEnforceIf(aux)
                            m.AddBoolOr([self.option_vars[o].Not(), src.Not()]).OnlyEnforceIf(aux.Not())
                        terms.append(unit_single[o.arm.id] * a_s + unit_pair[o.arm.id] * a_p)
                    var = m.NewIntVar(0, top, f"w_r{r}_b{b}_i{i}")
                    m.Add(var == sum(terms))
                    w[r, b] = var
                tops[r] = max(top, 1)
                total = m.NewIntVar(1, tops[r], f"W_r{r}_i{i}")
                m.Add(total == sum(w[r, b] for b in range(len(belts))))
                Wt[r] = total
            for b in range(len(belts)):
                pv = m.NewBoolVar("")
                m.Add(pv == sum(v for p, v in self.c_pair[b].items() if i in p))
                for choice in choices:
                    coef = choice.per_row * inputs[i]
                    for pair_flag, capacity in ((pv, lane_cap), (pv.Not(), throughput)):
                        enforce = [self.sel[choice.stacks], pair_flag]
                        if R == 1:
                            # m · d · w / W ≤ cap
                            m.Add(round(coef * SCALE) * w[0, b] <= round(capacity * (1 + 1e-9) * SCALE) * Wt[0]).OnlyEnforceIf(enforce)
                        else:
                            p1 = self._product(w[0, b], Wt[1], tops[0] * tops[1])
                            p2 = self._product(w[1, b], Wt[0], tops[0] * tops[1])
                            p3 = self._product(Wt[0], Wt[1], tops[0] * tops[1])
                            m.Add(round(coef * 1000) * (p1 + p2) <= round(capacity * (1 + 1e-9) * 1000) * p3).OnlyEnforceIf(enforce)

        # --- product lane load and the busy lane
        busy_share = probe.model_constants["busyLaneShare"]
        lanes: dict[tuple[int, str], list[ArmOption]] = {}
        for o in options:
            if o.role == "out":
                lanes.setdefault((o.belt, "north" if o.face == "N" else "south"), []).append(o)
        for lane, lane_options in lanes.items():
            per_row_q = []
            for r in range(R):
                mine = [o for o in lane_options if o.row == r]
                if not mine:
                    continue
                q = m.NewIntVar(0, len(mine) * round(output * SCALE), f"q_{lane}_{r}")
                c = sum(self.option_vars[o] for o in mine)
                for v, var in self.out_value[r].items():
                    m.Add(q == round(output / v * SCALE) * c).OnlyEnforceIf(var)
                per_row_q.append(q)
            load = sum(per_row_q)
            for choice in choices:
                mm = choice.per_row
                m.Add(mm * load <= round(lane_cap * SCALE) + 1).OnlyEnforceIf(self.sel[choice.stacks])
                for o in lane_options:
                    for v, var in self.out_value[o.row].items():
                        rate = output / v
                        if rate <= probe.busy_rate(o.arm) + EPS:
                            continue
                        m.Add(mm * load - round(rate * SCALE) <= round(busy_share * lane_cap * SCALE) + 1).OnlyEnforceIf(
                            [self.sel[choice.stacks], self.option_vars[o], var])

        # --- beacons
        self.beacons: dict[tuple[int, int], cp_model.IntVar] = {}
        beacon_tiles: dict[tuple[int, int], list[cp_model.IntVar]] = {}
        beacon_size = probe.beacon_size
        k_rows = stack.rows_of("K")
        if probe.beacons_per_machine > 0:
            assert beacon_size is not None
            bw, bh = beacon_size
            radius = probe.facts["beacon"]["supplyRadius"]
            for yk in k_rows:
                row_vars = []
                for x in range(W):
                    var = m.NewBoolVar(f"beacon_{x}_{yk}")
                    self.beacons[x, yk] = var
                    row_vars.append(var)
                    for dx in range(bw):
                        for dy in range(bh):
                            beacon_tiles.setdefault(((x + dx) % W, yk + dy), []).append(var)
                m.AddBoolOr(row_vars)
                for x1, x2 in combinations(range(W), 2):
                    if min(x2 - x1, W - (x2 - x1)) < bw:
                        m.AddBoolOr([self.beacons[x1, yk].Not(), self.beacons[x2, yk].Not()])
            for tile, vars_ in beacon_tiles.items():
                if len(vars_) > 1:
                    m.AddAtMostOne(vars_)
            reach = math.ceil((radius * 2 + bw + mw) / W) + 1
            for r, ym in enumerate(self.machine_rows):
                for j in range(k):
                    mx = j * pitch
                    terms = []
                    for (x, yk), var in self.beacons.items():
                        count = 0
                        for q in range(-reach, reach + 1):
                            left = q * W + x - radius
                            right = q * W + x + bw + radius
                            top = yk - radius
                            bottom = yk + bh + radius
                            if mx < right and mx + mw > left and ym < bottom and ym + mh > top:
                                count += 1
                        if count:
                            terms.append(count * var)
                    m.Add(sum(terms) == probe.beacons_per_machine)
        elif k_rows:
            m.AddBoolOr([])

        # --- poles
        pole = probe.facts["pole"]
        candidates: list[tuple[int, int]] = []
        for token, y in zip(stack.tokens, stack.ys):
            if token in ("P", "I"):
                candidates.extend((x, y) for x in range(W))
            elif token == "K":
                assert beacon_size is not None
                candidates.extend((x, y + dy) for dy in range(beacon_size[1]) for x in range(W))
            elif token == "M" and bucket.gap > 0:
                candidates.extend((x, y + dy) for dy in range(mh) for x in range(W) if x % pitch >= mw)
        candidates.sort(key=lambda t: (t[1], t[0]))
        self.pole_vars = {c: m.NewBoolVar(f"pole_{c[0]}_{c[1]}") for c in candidates}
        m.Add(sum(self.pole_vars.values()) >= 1)
        m.Add(sum(self.pole_vars.values()) <= MAX_POLES_PER_PERIOD)
        for (row, face, column), expr in self.arm_at.items():
            arm_y = next(f[2] for f in faces if f[0] == row and f[1] == face)
            for j in range(k):
                tile = (j * pitch + column, arm_y)
                if tile in self.pole_vars:
                    m.Add(self.pole_vars[tile] + expr <= 1)
        for tile, vars_ in beacon_tiles.items():
            if tile in self.pole_vars:
                m.Add(self.pole_vars[tile] + sum(vars_) <= 1)
        # Coverage of a strip of three periods without help from outside (`checkPower`), in doubled coordinates.
        R2 = 2 * pole["supplyRadius"]
        pw, ph = pole["width"], pole["height"]

        def covering(ex: int, ey: int, ew: int, eh: int) -> list[cp_model.IntVar]:
            result = []
            for (px, py), var in self.pole_vars.items():
                for q in range(3):
                    cx = 2 * (q * W + px) + pw
                    cy = 2 * py + ph
                    if 2 * ex < cx + R2 and 2 * (ex + ew) > cx - R2 and 2 * ey < cy + R2 and 2 * (ey + eh) > cy - R2:
                        result.append(var)
                        break
            return result

        for p in range(3):
            if not probe.raw["burner"]:
                for ym in self.machine_rows:
                    for j in range(k):
                        m.AddBoolOr(covering(p * W + j * pitch, ym, mw, mh))
            for (row, face, column), expr in self.arm_at.items():
                arm_y = next(f[2] for f in faces if f[0] == row and f[1] == face)
                for j in range(k):
                    cover = covering(p * W + j * pitch + column, arm_y, 1, 1)
                    present = m.NewBoolVar("")
                    m.Add(present == expr)
                    m.AddBoolOr(cover).OnlyEnforceIf(present)
            if beacon_size:
                for (x, yk), var in self.beacons.items():
                    m.AddBoolOr(covering(p * W + x, yk, beacon_size[0], beacon_size[1])).OnlyEnforceIf(var)
        self.wire_reach = pole["wireReach"]

        # --- head and tail margins (`buildCellMargin`)
        pair_e: list[cp_model.IntVar] = []
        pair_w: list[cp_model.IntVar] = []
        for b in range(len(belts)):
            pe = m.NewBoolVar(f"pairE_b{b}")
            pwv = m.NewBoolVar(f"pairW_b{b}")
            pb = m.NewBoolVar(f"pair_b{b}")
            m.Add(pb == is_pair[b])
            m.AddBoolAnd([pb, self.east[b]]).OnlyEnforceIf(pe)
            m.AddBoolOr([pb.Not(), self.east[b].Not()]).OnlyEnforceIf(pe.Not())
            m.AddBoolAnd([pb, self.east[b].Not()]).OnlyEnforceIf(pwv)
            m.AddBoolOr([pb.Not(), self.east[b]]).OnlyEnforceIf(pwv.Not())
            pair_e.append(pe)
            pair_w.append(pwv)
        self.margin_left = m.NewBoolVar("marginLeft")
        self.margin_right = m.NewBoolVar("marginRight")
        m.AddMaxEquality(self.margin_left, pair_e) if pair_e else m.Add(self.margin_left == 0)
        m.AddMaxEquality(self.margin_right, pair_w) if pair_w else m.Add(self.margin_right == 0)
        # The dead end of a raw material belt does not face another belt (`CELL_BELT_END`): the belt is cut off after the last
        # pickup, and if that is in the outer body column, the next tile is the margin mouth that the neighbouring belt's T junction uses.
        for b, y in enumerate(belts):
            neighbours_e = [pair_e[o] for o, yo in enumerate(belts) if abs(yo - y) == 1]
            neighbours_w = [pair_w[o] for o, yo in enumerate(belts) if abs(yo - y) == 1]
            for choice in choices:
                counts = row_counts(bucket.machines, R, choice.stacks)
                # West: the first body tile is column 0 of the slot 0 machine of the first period of a row that has a machine.
                first = [self.option_vars[o] for o in options if o.belt == b and o.column == 0
                         and any(counts[st * R + o.row] >= 1 for st in range(choice.stacks))]
                # East: the last body tile is the last column of the machine of the last slot, if there is no gap and the slot exists.
                last = [self.option_vars[o] for o in options if o.belt == b and bucket.gap == 0 and o.column == mw - 1
                        and any(counts[st * R + o.row] == choice.periods * k for st in range(choice.stacks))]
                for arms_at_end, upstream_dir, merges in ((first, self.east[b].Not(), neighbours_e), (last, self.east[b], neighbours_w)):
                    for arm_var in arms_at_end:
                        for merge in merges:
                            m.AddBoolOr([self.sel[choice.stacks].Not(), upstream_dir.Not(), self.c_out[b], arm_var.Not(), merge.Not()])
        for side, merges, margin in (("left", pair_e, self.margin_left), ("right", pair_w, self.margin_right)):
            mouth = 1 if side == "left" else 0
            usage: dict[tuple[int, int], list] = {}
            for b, y in enumerate(belts):
                for yy in (y - 1, y + 1):
                    for c in (0, 1):
                        usage.setdefault((c, yy), []).append(merges[b])
                usage.setdefault((mouth, y), []).append(merges[b])
                # Straight input or output on this side: one item belt against the flow, or the product along it.
                upstream = self.east[b] if side == "left" else self.east[b].Not()
                downstream = upstream.Not()
                single = m.NewBoolVar("")
                m.Add(single == sum(self.c_single[b]))
                s_in = m.NewBoolVar("")
                m.AddBoolAnd([single, upstream]).OnlyEnforceIf(s_in)
                m.AddBoolOr([single.Not(), downstream]).OnlyEnforceIf(s_in.Not())
                s_out = m.NewBoolVar("")
                m.AddBoolAnd([self.c_out[b], downstream]).OnlyEnforceIf(s_out)
                m.AddBoolOr([self.c_out[b].Not(), upstream]).OnlyEnforceIf(s_out.Not())
                placed = m.NewBoolVar("")
                m.Add(placed >= s_in + s_out + margin - 1)
                m.Add(placed <= margin)
                m.Add(placed <= s_in + s_out)
                for c in (0, 1):
                    usage.setdefault((c, y), []).append(placed)
            if side == "left":
                for y in self.pipes:
                    for c in (0, 1):
                        usage.setdefault((c, y), []).append(margin)
            for tile, vars_ in usage.items():
                if len(vars_) > 1:
                    m.Add(sum(vars_) <= 1)

        # --- area: stacks, margins and the lower bound of port fan-out
        block_inputs = probe.raw["blockRates"]["inputs"]
        block_output = probe.raw["blockRates"]["output"]
        resources: list[tuple[cp_model.LinearExpr | int, int, int]] = []
        for i in range(n):
            limit = max(1, math.ceil(block_inputs[i] / throughput - EPS))
            resources.append((sum(carries[b][i] for b in range(len(belts))), limit, 2))
        out_limit = max(1, math.ceil(block_output / throughput - EPS))
        if R == 2:
            out_limit = max(2, out_limit)
        resources.append((sum(self.c_out), out_limit, 1))
        if self.pipes:
            resources.append((len(self.pipes), 1, 1))
        self.area = m.NewIntVar(0, self.bound_area, "area")
        for choice in choices:
            s = choice.stacks
            route_cols = []
            for count, limit, cols in resources:
                threshold = limit // s + 1
                if isinstance(count, int):
                    if count >= threshold:
                        route_cols.append(cols)
                    continue
                excess = m.NewBoolVar("")
                m.Add(count <= threshold - 1 + 10 * excess)
                route_cols.append(cols * excess)
            width = 2 * self.margin_left + 2 * self.margin_right + choice.periods * W + sum(route_cols)
            m.Add(self.area >= s * H * width).OnlyEnforceIf(self.sel[s])
        self.arm_total = sum(self.option_vars.values())
        self.pole_total = sum(self.pole_vars.values())
        m.Minimize(OBJECTIVE_AREA_WEIGHT * self.area + k * self.arm_total + self.pole_total)

    def _product(self, a: cp_model.IntVar, b: cp_model.IntVar, ub: int) -> cp_model.IntVar:
        cache = self.__dict__.setdefault("_products", {})
        key = (a.Index(), b.Index())
        if key not in cache:
            var = self.model.NewIntVar(0, ub, "")
            self.model.AddMultiplicationEquality(var, [a, b])
            cache[key] = var
        return cache[key]

    # ------------------------------------------------------------------ solving
    def tighten(self, bound_area: int) -> None:
        self.model.Add(self.area <= bound_area)
        self.bound_area = bound_area

    def decode(self, solver: cp_model.CpSolver) -> Decoded:
        probe, bucket = self.probe, self.bucket
        stack = bucket.stack
        mw, mh = probe.machine_size
        pitch, k = bucket.pitch, bucket.k
        body: list[dict] = []
        for r, y in enumerate(self.machine_rows):
            for j in range(k):
                body.append({"kind": "machine", "dx": j * pitch, "dy": y, "dir": self.dirs[r], "row": r, "slot": j})
        chosen = [o for o, v in self.option_vars.items() if solver.Value(v)]
        for o in chosen:
            direction = o.face if o.role == "in" else ("S" if o.face == "N" else "N")
            for j in range(k):
                body.append({"kind": "arm", "prototypeId": o.arm.id, "dx": j * pitch + o.column, "dy": o.arm_y, "dir": direction,
                             "row": o.row, "slot": j})
        poles = [c for c, v in self.pole_vars.items() if solver.Value(v)]
        for x, y in poles:
            body.append({"kind": "pole", "prototypeId": probe.facts["pole"]["id"], "dx": x, "dy": y, "dir": "N"})
        for (x, y), v in self.beacons.items():
            if solver.Value(v):
                body.append({"kind": "beacon", "prototypeId": probe.facts["beacon"]["id"], "dx": x, "dy": y, "dir": "N"})
        belts = []
        n = probe.solid_inputs
        for b, y in enumerate(self.belts):
            if solver.Value(self.c_out[b]):
                content = {"kind": "out"}
            else:
                single = [i for i in range(n) if solver.Value(self.c_single[b][i])]
                if single:
                    content = {"kind": "single", "slot": f"in{single[0]}"}
                else:
                    (i, j), = [p for p, v in self.c_pair[b].items() if solver.Value(v)]
                    content = {"kind": "pair", "north": f"in{i}", "south": f"in{j}"}
            belts.append({"y": y, "dir": "E" if solver.Value(self.east[b]) else "W", "content": content})
        pipes = [{"y": y, "slot": "f0", "side": "left"} for y in self.pipes]
        stacks = next(s for s, v in self.sel.items() if solver.Value(v))
        skeleton = {
            "machines": bucket.machines,
            "stackText": stack.text,
            "height": stack.height,
            "machineRows": self.machine_rows,
            "period": {"width": bucket.width, "machines": k, "gap": bucket.gap},
            "belts": belts,
            "pipes": pipes,
            "body": body,
        }
        # Structure: belt contents and directions, number of stacks, which rows use which belts and how, beacons.
        structural = [*self.c_out, *[v for row in self.c_single for v in row], *[v for d in self.c_pair for v in d.values()],
                      *self.east, *self.sel.values(), *self.beacons.values()]
        key = [v if solver.Value(v) else v.Not() for v in structural]
        signature: list = [solver.Value(v) for v in structural]
        for r in range(stack.rows):
            for b in range(len(self.belts)):
                for role in ("in", "out"):
                    opts = [self.option_vars[o] for o in self.options if o.row == r and o.belt == b and o.role == role]
                    if not opts:
                        continue
                    used = any(solver.Value(v) for v in opts)
                    signature.append(used)
                    if used:
                        key.append(self.model.NewBoolVar(""))
                        self.model.AddBoolOr(opts).OnlyEnforceIf(key[-1])
                        self.model.AddBoolAnd([v.Not() for v in opts]).OnlyEnforceIf(key[-1].Not())
                    else:
                        for v in opts:
                            key.append(v.Not())
        exact = [v if solver.Value(v) else v.Not() for v in [*structural, *self.option_vars.values(), *self.pole_vars.values()]]
        return Decoded(skeleton, solver.Value(self.area), stacks, poles, key, exact, tuple(signature))

    def forbid(self, literals: list) -> None:
        self.model.AddBoolOr([lit.Not() for lit in literals])

    def pole_cuts(self, poles: list[tuple[int, int]]) -> int:
        """Wire connectivity (`checkPower`): components of pole orbits; a cut for each extra component."""
        W = self.bucket.width
        reach2 = self.wire_reach ** 2
        assert W <= self.wire_reach, "pole copies in neighbouring periods must be connected"

        def linked(a: tuple[int, int], b: tuple[int, int]) -> bool:
            return any((b[0] + q * W - a[0]) ** 2 + (b[1] - a[1]) ** 2 <= reach2 for q in range(-2, 3))

        components: list[list[tuple[int, int]]] = []
        for pole in poles:
            joined = [c for c in components if any(linked(pole, other) for other in c)]
            merged = [pole] + [p for c in joined for p in c]
            components = [c for c in components if c not in joined] + [merged]
        if len(components) <= 1:
            return 0
        for component in components:
            outside = [p for p in poles if p not in component]
            neighbours = [v for c, v in self.pole_vars.items() if c not in component and any(linked(c, p) for p in component)]
            enforce = [self.pole_vars[p] for p in component] + [self.pole_vars[outside[0]]]
            self.model.AddBoolOr(neighbours).OnlyEnforceIf(enforce)
        return len(components) - 1
