# Logistics of the full set: belts, splitters, inserters, chests, pipes.
# Tiers differ in paint (hk.ALIAS), the shape follows from how the mechanism works.
import math

import bpy
import hq_kit as hk
from hq_kit import Vector, box, cyl, sph, tor, poly, cham, tube, hex_bolt, rivet
from hq_pair04 import build_transport_belt_n
from hq_batch_15_24 import build_steel_chest

PI = math.pi

hk.PALETTE.update({
    'belt_red':    ('#c42c1c', 0.10, 0.50, 0.0, True, 0.60, 0.60, (8.0, 8.0, 8.0)),
    'belt_blue':   ('#2c8cd0', 0.10, 0.50, 0.0, True, 0.60, 0.60, (8.0, 8.0, 8.0)),
    'belt_green':  ('#64c02c', 0.10, 0.50, 0.0, True, 0.60, 0.60, (8.0, 8.0, 8.0)),
    'arm_yellow':  ('#d08a10', 0.18, 0.50, 0.0, True, 0.60, 0.60, (8.0, 8.0, 8.0)),
    'arm_red':     ('#b02c1c', 0.18, 0.50, 0.0, True, 0.60, 0.60, (8.0, 8.0, 8.0)),
    'arm_blue':    ('#2470b0', 0.18, 0.50, 0.0, True, 0.60, 0.60, (8.0, 8.0, 8.0)),
    'arm_green':   ('#5c9428', 0.18, 0.50, 0.0, True, 0.60, 0.60, (8.0, 8.0, 8.0)),
    'arm_lime':    ('#d8d4c4', 0.18, 0.50, 0.0, True, 0.60, 0.60, (8.0, 8.0, 8.0)),
    'arm_rust':    ('#6b5a48', 0.40, 0.60, 0.0, True, 0.80, 0.80, (8.0, 8.0, 8.0)),
    'plank':       ('#8a6238', 0.00, 0.80, 0.0, False, 0.30, 0.60, (3.0, 14.0, 14.0)),
    'log_purple':  ('#8a3fb8', 0.15, 0.50, 0.0, True, 0.50, 0.50, (8.0, 8.0, 8.0)),
    'mark':        ('#f0ead8', 0.00, 0.50, 0.0, False, 0.10, 0.20, (8.0, 8.0, 8.0)),
})
hk.CLEAN_EXTRA.update({
    'belt_red':   ('#8c1408', '#e23a22', '#3a0804', '#ff8a70', 0.28, 0.90, 0.40),
    'belt_blue':  ('#0f558c', '#38a4ee', '#062438', '#98d8ff', 0.28, 0.90, 0.40),
    'belt_green': ('#357c0c', '#7ede34', '#143404', '#c8ff94', 0.28, 0.90, 0.40),
    'arm_yellow': ('#8c5808', '#e8a018', '#382404', '#ffd468', 0.34, 1.00, 0.40),
    'arm_red':    ('#6c140a', '#cc3822', '#2c0804', '#f48468', 0.34, 1.00, 0.40),
    'arm_blue':   ('#124470', '#2f88cc', '#081c30', '#88c4ec', 0.34, 1.00, 0.40),
    'arm_green':  ('#305c10', '#74b434', '#122604', '#b4e07c', 0.34, 1.00, 0.40),
    'arm_lime':   ('#8c887c', '#e4e0d2', '#38362e', '#fffdf2', 0.34, 1.00, 0.40),
    'plank':      ('#54361c', '#a0743f', '#20140a', '#c89c64', 0.26, 1.10, 0.24),
    'log_purple': ('#4c1c6c', '#9a4cca', '#1e0a2c', '#d098f0', 0.34, 1.05, 0.38),
    'mark':       ('#c4beac', '#f4efe0', '#6c6858', '#ffffff', 0.20, 0.70, 0.30),
})

TIER = {'': 'belt_yellow', 'fast-': 'belt_red', 'express-': 'belt_blue', 'turbo-': 'belt_green'}


# ------------------------------------------------------------- belts
def belt():
    build_transport_belt_n()


def _arc(r0, r1, a0, a1, n=10):
    """Ring sector around the tile corner (0.5, -0.5) towards which the belt turns."""
    out = [(r1 * math.cos(a0 + (a1 - a0) * i / n), r1 * math.sin(a0 + (a1 - a0) * i / n)) for i in range(n + 1)]
    inn = [(r0 * math.cos(a0 + (a1 - a0) * i / n), r0 * math.sin(a0 + (a1 - a0) * i / n)) for i in range(n, -1, -1)]
    return out + inn


def belt_turn():
    """Movement from south to east; outside the tile the belt runs straight on so that edges meet the neighbors."""
    c, a0, a1 = (0.5, -0.5), PI / 2, PI
    def ring(r0, r1, z, h, m, b=0.0, parts=1):
        for i in range(parts):
            s = (a1 - a0) / parts
            poly(_arc(r0, r1, a0 + s * i, a0 + s * (i + 1)), z, h, m, b, loc=c, seg=1)
    def runs(off, w, z, h, m, b=0.0):  # straight sections before the entry (south) and after the exit (east)
        box(off, -1.0, z, w, 1.0, h, m, b, seg=1)
        box(1.0, -off, z, 1.0, w, h, m, b, seg=1)
    ring(0.09, 0.91, 0.032, 0.064, 'cast_iron')
    runs(0, 0.82, 0.032, 0.064, 'cast_iron')
    n = 9
    for i in range(n):
        s = (a1 - a0) / n
        poly(_arc(0.14, 0.86, a0 + s * (i + 0.07), a0 + s * (i + 0.93), 3), 0.072, 0.024, 'belt_tread', 0.006, loc=c, seg=1)
    for k in range(1, 6):
        q = 0.5 + k * 0.125
        box(0, -q, 0.072, 0.72, 0.106, 0.024, 'belt_tread', 0.007, seg=1)
        box(q, 0, 0.072, 0.106, 0.72, 0.024, 'belt_tread', 0.007, seg=1)
    pts = [(-0.245, -0.126), (0.0, 0.028), (0.245, -0.126), (0.245, -0.042), (0.0, 0.118), (-0.245, -0.042)]
    for f in (0.25, 0.75):
        t = f * PI / 2
        poly(pts, 0.092, 0.018, 'belt_yellow', 0.004, loc=(0.5 - 0.5 * math.cos(t), -0.5 + 0.5 * math.sin(t)), rot=(0, 0, -t), seg=1)
    poly(pts, 0.092, 0.018, 'belt_yellow', 0.004, loc=(0, -0.75), seg=1)
    poly(pts, 0.092, 0.018, 'belt_yellow', 0.004, loc=(0.75, 0), rot=(0, 0, -PI / 2), seg=1)
    # side rails: outer (radius 0.945) and inner (0.055)
    ring(0.89, 1.0, 0.088, 0.175, 'cast_iron', 0.012)
    ring(0.917, 0.975, 0.180, 0.020, 'belt_yellow', 0.005)
    ring(0.0005, 0.11, 0.088, 0.175, 'cast_iron', 0.008)
    ring(0.025, 0.083, 0.180, 0.020, 'belt_yellow', 0.004)
    for off in (-0.445, 0.445):
        runs(off, 0.11, 0.088, 0.175, 'cast_iron', 0.012)
        runs(off, 0.058, 0.180, 0.020, 'belt_yellow', 0.005)
    for t in (PI / 2 + 0.02, PI * 0.75, PI - 0.02):
        x, y = c[0] + 0.965 * math.cos(t), c[1] + 0.965 * math.sin(t)
        box(x, y, 0.145, 0.092, 0.095, 0.092, 'gunmetal', 0.008, rot=(0, 0, t), seg=1)
        hex_bolt(x, y, 0.198, r=0.020, h=0.018, m='steel')


def underground(out=False):
    """Sloped tunnel: entry from the south, the roof falls to the north. The renderer draws the belt under it."""
    for s in (-1, 1):
        box(s * 0.455, -0.02, 0.13, 0.085, 0.94, 0.26, 'cast_iron', 0.012, seg=1)
        box(s * 0.455, 0.12, 0.34, 0.085, 0.62, 0.26, 'cast_iron', 0.014, seg=1)
        box(s * 0.455, -0.32, 0.27, 0.055, 0.32, 0.03, 'belt_yellow', 0.006, seg=1)
    box(0, 0.10, 0.10, 0.84, 0.56, 0.20, 'furnace_void', 0, seg=1)
    # sloped roof of three panels and a direction arrow
    tilt = -0.36
    def on_roof(y, dz=0.0):
        return 0.44 + (0.12 - y) * math.tan(-tilt) + dz
    box(0, 0.12, on_roof(0.12), 0.98, 0.70, 0.07, 'soot_steel', 0.018, rot=(tilt, 0, 0), seg=1)
    box(0, 0.12, on_roof(0.12, 0.045), 0.86, 0.60, 0.035, 'belt_yellow', 0.012, rot=(tilt, 0, 0), seg=1)
    f = -1 if out else 1
    for q in (-0.13, 0.11):
        pts = [(-0.27, -0.13 * f), (0.0, 0.03 * f), (0.27, -0.13 * f), (0.27, -0.02 * f), (0.0, 0.14 * f), (-0.27, -0.02 * f)]
        if f < 0:
            pts = pts[::-1]
        o = poly(pts, 0, 0.02, 'chip_black', 0.003, rot=(tilt, 0, 0), seg=1)
        o.location = (0, 0.12 + q, on_roof(0.12 + q, 0.075))
    box(0, -0.215, on_roof(-0.215, -0.01), 1.0, 0.08, 0.11, 'gunmetal', 0.014, seg=1)
    for s in (-1, 1):
        hex_bolt(s * 0.40, -0.215, on_roof(-0.215, 0.05), r=0.030, h=0.022, m='steel')
        hex_bolt(s * 0.45, 0.40, on_roof(0.40, 0.045), r=0.026, h=0.020, m='steel')


def splitter():
    """Bridge over two belts: a distributor rotor in the center, hoods with forked direction marks."""
    for x in (-0.95, 0.0, 0.95):
        box(x, 0, 0.15, 0.09 if x else 0.14, 0.72, 0.30, 'cast_iron', 0.014, seg=1)
    box(0, 0, 0.30, 1.98, 0.60, 0.12, 'soot_steel', 0.022)
    box(0, -0.29, 0.22, 1.90, 0.05, 0.12, 'gunmetal', 0.008, seg=1)
    for s in (-1, 1):
        cham(s * 0.62, 0, 0.385, 0.68, 0.54, 0.08, 0.07, 'belt_yellow', 0.016)
        pts = [(-0.16, -0.15), (0.0, -0.01), (0.16, -0.15), (0.16, -0.04), (0.0, 0.12), (-0.16, -0.04)]
        poly(pts, 0.435, 0.02, 'chip_black', 0.003, loc=(s * 0.62, 0.02), seg=1)
        for q in (-0.20, 0.20):
            hex_bolt(s * 0.90, q, 0.43, r=0.026, h=0.020, m='steel')
    cyl(0, 0, 0.38, 0.24, 0.10, 'gunmetal', 0.014, n=32)
    cyl(0, 0, 0.435, 0.19, 0.03, 'chip_black', 0.004, n=32, seg=1)
    for k in range(4):
        a = k * PI / 2 + PI / 4
        box(0.10 * math.cos(a), 0.10 * math.sin(a), 0.465, 0.17, 0.060, 0.045, 'steel', 0.010, rot=(0, 0, a), seg=1)
    cyl(0, 0, 0.49, 0.060, 0.05, 'brass', 0.010, n=20)


# ---------------------------------------------------------- inserters
def _beam(p0, p1, w, t, m):
    a, b = Vector(p0), Vector(p1)
    d = b - a
    box(*((a + b) / 2), w, d.length, t, m, 0.014, rot=d.normalized().to_track_quat('Y', 'Z').to_euler())


def inserter(paint, reach=0.86, lift=0.86, w=0.15, claw='two', burner=False):
    cham(0, 0, 0.05, 0.80, 0.80, 0.10, 0.17, 'cast_iron', 0.018)
    for sx in (-1, 1):
        for sy in (-1, 1):
            hex_bolt(sx * 0.27, sy * 0.27, 0.11, r=0.034, h=0.026, m='oily_steel')
    cyl(0, 0, 0.15, 0.29, 0.12, 'gunmetal', 0.016, n=30)
    cyl(0, 0, 0.27, 0.225, 0.16, paint, 0.022, n=30)
    if burner:  # furnace with embers instead of an electric motor
        box(0.0, -0.27, 0.27, 0.36, 0.22, 0.34, 'soot_steel', 0.024)
        box(0.0, -0.385, 0.25, 0.22, 0.02, 0.16, 'melt', 0, seg=1)
        for i in range(3):
            box(-0.06 + i * 0.06, -0.40, 0.25, 0.018, 0.02, 0.18, 'cast_iron', 0.002, seg=1)
        cyl(0.25, -0.16, 0.42, 0.055, 0.50, 'rust_iron', 0.010, n=18)
        cyl(0.25, -0.16, 0.68, 0.040, 0.02, 'furnace_void', 0, n=16)
    p0, p1, p2 = (0, -0.03, 0.36), (0, reach * 0.36, lift), (0, reach - 0.06, 0.42)
    _beam(p0, p1, w, 0.115, paint)
    _beam(p1, p2, w * 0.82, 0.095, paint)
    for s in (-1, 1):
        _beam((s * w * 0.62, p0[1], p0[2] - 0.02), (s * w * 0.62, p1[1], p1[2] - 0.02), 0.028, 0.05, 'steel')
    cyl(*p0, 0.115, w + 0.10, 'gunmetal', 0.016, axis='x', n=24)
    cyl(*p1, 0.100, w + 0.08, 'gunmetal', 0.016, axis='x', n=24)
    cyl(*p1, 0.050, w + 0.13, 'brass', 0.008, axis='x', n=18, seg=1)
    tube([(-w * 0.8, 0, 0.36), (-w * 1.2, p1[1] * 0.6, lift * 0.78), (-w * 0.75, p1[1] + 0.06, lift + 0.05), (-w * 0.6, reach * 0.72, 0.62)], 0.019, 'rubber')
    cyl(p2[0], p2[1], p2[2], 0.080, 0.13, 'gunmetal', 0.012, n=22)
    x, y, z = p2
    if claw == 'two':
        box(x, y + 0.03, z - 0.07, 0.30, 0.10, 0.07, 'soot_steel', 0.012, seg=1)
        for s in (-1, 1):
            box(x + s * 0.13, y + 0.10, z - 0.13, 0.050, 0.20, 0.13, 'steel', 0.012, rot=(0, 0, s * 0.12), seg=1)
            box(x + s * 0.095, y + 0.20, z - 0.15, 0.080, 0.055, 0.10, 'steel', 0.010, seg=1)
    elif claw == 'wide':  # scoop grabber for a batch of items
        box(x, y + 0.02, z - 0.06, 0.56, 0.13, 0.09, 'soot_steel', 0.016)
        for s in (-1, 1):
            box(x + s * 0.26, y + 0.12, z - 0.13, 0.055, 0.30, 0.17, 'steel', 0.012, seg=1)
            box(x + s * 0.18, y + 0.27, z - 0.15, 0.17, 0.050, 0.12, 'steel', 0.010, seg=1)
    else:  # fork holding a stack
        box(x, y - 0.02, z + 0.02, 0.60, 0.08, 0.28, paint, 0.016)
        for i in range(4):
            box(x - 0.24 + i * 0.16, y + 0.15, z - 0.15, 0.065, 0.34, 0.045, 'steel', 0.010, seg=1)
        box(x, y + 0.05, z + 0.16, 0.60, 0.17, 0.040, 'steel', 0.010, seg=1)


# ---------------------------------------------------------------- chests
def wooden_chest():
    box(0, 0, 0.32, 0.74, 0.68, 0.56, 'furnace_void', 0, seg=1)
    for i in range(4):
        z = 0.12 + i * 0.145
        for s in (-1, 1):
            box(0, s * 0.35, z, 0.78, 0.055, 0.130, 'plank', 0.012, seg=1)
            box(s * 0.38, 0, z, 0.055, 0.70, 0.130, 'plank', 0.012, seg=1)
    for sx in (-1, 1):
        for sy in (-1, 1):
            box(sx * 0.37, sy * 0.35, 0.33, 0.12, 0.12, 0.66, 'plank', 0.014, seg=1)
    for i in range(5):
        box(-0.328 + i * 0.164, 0, 0.695, 0.150, 0.82, 0.060, 'plank', 0.014, seg=1)
    for y in (-0.25, 0.25):
        box(0, y, 0.745, 0.82, 0.10, 0.045, 'plank', 0.012, seg=1)
        for x in (-0.33, 0.0, 0.33):
            cyl(x, y, 0.772, 0.018, 0.012, 'cast_iron', 0, n=10)


def iron_chest():
    cham(0, 0, 0.33, 0.80, 0.74, 0.56, 0.05, 'gunmetal', 0.020)
    cham(0, 0, 0.67, 0.86, 0.80, 0.16, 0.06, 'factorio_steel_body', 0.030)
    box(0, 0, 0.76, 0.52, 0.46, 0.035, 'gunmetal', 0.012, seg=1)
    for s in (-1, 1):
        box(s * 0.26, -0.385, 0.33, 0.07, 0.03, 0.52, 'factorio_steel_body', 0.008, seg=1)
        for x in (-0.34, -0.12, 0.12, 0.34):
            rivet(x, -0.402, 0.67 + 0.045 * s, r=0.018, m='cast_iron', normal=(0, -1, 0))
    box(0, -0.41, 0.58, 0.15, 0.05, 0.15, 'cast_iron', 0.012, seg=1)
    tube([(-0.12, 0, 0.78), (-0.10, 0, 0.86), (0.10, 0, 0.86), (0.12, 0, 0.78)], 0.024, 'cast_iron')


def logistic_chest(paint, kind):
    """Steel chest with a symbol on the lid: arrow up means it provides, down means it requests."""
    cham(0, 0, 0.05, 0.88, 0.82, 0.10, 0.08, 'cast_iron', 0.014)
    cham(0, 0, 0.33, 0.80, 0.74, 0.50, 0.07, 'soot_steel', 0.020)
    cham(0, 0, 0.48, 0.835, 0.775, 0.12, 0.08, paint, 0.014)
    cham(0, 0, 0.68, 0.88, 0.82, 0.18, 0.10, paint, 0.034)
    cham(0, 0, 0.775, 0.64, 0.58, 0.02, 0.06, 'chip_black', 0.006)
    z = 0.79
    def arrow(x, y, f, s=1.0):
        pts = [(-0.045, -0.15), (0.045, -0.15), (0.045, 0.0), (0.135, 0.0), (0.0, 0.16), (-0.135, 0.0), (-0.045, 0.0)]
        pts = [(px * s, py * s * f) for px, py in pts]
        poly(pts if f > 0 else pts[::-1], z, 0.024, 'mark', 0.004, loc=(x, y), seg=1)
    if kind == 'passive':
        arrow(0, 0, 1, 1.25)
    elif kind == 'active':
        arrow(-0.14, 0, 1)
        arrow(0.14, 0, 1)
    elif kind == 'requester':
        arrow(0, 0, -1, 1.25)
    elif kind == 'buffer':
        arrow(-0.13, 0, 1)
        arrow(0.13, 0, -1)
    else:
        for i in range(3):
            box(0, -0.15 + i * 0.15, z, 0.40, 0.080, 0.024, 'mark', 0.006, seg=1)
    cyl(0.36, 0.33, 0.90, 0.018, 0.30, 'steel', 0.003, n=10, seg=1)
    sph(0.36, 0.33, 1.05, 0.042, paint)
    box(0, -0.40, 0.56, 0.16, 0.05, 0.12, 'steel', 0.012, seg=1)


# ----------------------------------------------------------------- pipes
PZ, PR = 0.26, 0.19
WAYS = {'N': (0, 1), 'E': (1, 0), 'S': (0, -1), 'W': (-1, 0)}


def pipe(mask):
    arms = [] if mask == '0' else list(mask)
    through = mask in ('NS', 'EW')
    for d in arms:
        x, y = WAYS[d]
        ax = 'y' if y else 'x'
        cyl(x * 0.25, y * 0.25, PZ, PR, 0.50, 'duct_steel', 0.0, axis=ax, n=36)
        cyl(x * 0.455, y * 0.455, PZ, PR + 0.065, 0.09, 'gunmetal', 0.014, axis=ax, n=36)
    if through:
        cyl(0, 0, PZ, PR + 0.030, 0.14, 'rust_iron', 0.014, axis='y' if mask == 'NS' else 'x', n=36)
        box(0, 0, 0.06, 0.40, 0.40, 0.12, 'cast_iron', 0.016, seg=1)
        return
    if len(arms) == 2:  # elbow
        sph(0, 0, PZ, PR + 0.012, 'duct_steel')
    else:
        sph(0, 0, PZ, PR + 0.050, 'duct_steel')
        cyl(0, 0, PZ + PR + 0.02, 0.10, 0.07, 'rust_iron', 0.012, n=24)
        hex_bolt(0, 0, PZ + PR + 0.07, r=0.05, h=0.03, m='steel')
    if len(arms) <= 1:
        for d in ('N', 'S') if not arms else ():
            y = WAYS[d][1]
            cyl(0, y * 0.18, PZ, PR, 0.30, 'duct_steel', 0.010, axis='y', n=36)
            cyl(0, y * 0.33, PZ, PR + 0.050, 0.08, 'gunmetal', 0.014, axis='y', n=36)
    box(0, 0, 0.05, 0.36, 0.36, 0.10, 'cast_iron', 0.016, seg=1)


def pipe_to_ground():
    """A pipe from the north dives into a hatch on the south side of the tile."""
    cyl(0, 0.26, PZ, PR, 0.44, 'duct_steel', 0.0, axis='y', n=36)
    cyl(0, 0.455, PZ, PR + 0.065, 0.09, 'gunmetal', 0.014, axis='y', n=36)
    cham(0, -0.10, 0.06, 0.84, 0.78, 0.12, 0.20, 'cast_iron', 0.022)
    cyl(0, -0.10, 0.122, 0.33, 0.02, 'furnace_void', 0, n=40)
    tor(0, -0.10, 0.13, 0.335, 0.045, 'rust_iron', N=44, Q=10)
    tube([(0, 0.12, PZ), (0, 0.0, PZ), (0, -0.10, PZ - 0.04), (0, -0.16, 0.12), (0, -0.17, -0.10)], PR, 'duct_steel')
    for k in range(6):
        a = k * PI / 3
        hex_bolt(0.39 * math.cos(a) * 0.95, -0.10 + 0.36 * math.sin(a), 0.125, r=0.030, h=0.024, m='steel')


def heat_pipe(mask):
    arms = list('NS') if mask == '0' else list(mask)
    z = 0.13
    L = 0.36 if mask == '0' else 0.50
    for d in arms:
        x, y = WAYS[d]
        for o in (-0.085, 0.085):
            cx, cy = x * L / 2 + (o if y else 0), y * L / 2 + (o if x else 0)
            cyl(cx, cy, z, 0.082, L, 'copper', 0.0, axis='y' if y else 'x', n=22)
        for q in (0.20, 0.34):
            if q < L:
                box(x * q, y * q, z, 0.40 if y else 0.065, 0.065 if y else 0.40, 0.21, 'soot_steel', 0.014, seg=1)
    cham(0, 0, z, 0.38, 0.38, 0.22, 0.09, 'soot_steel', 0.020)
    cyl(0, 0, z + 0.12, 0.105, 0.03, 'heat_coil', 0.006, n=24)


CHEST = {'passive-provider-chest': ('arm_red', 'passive'), 'active-provider-chest': ('log_purple', 'active'), 'storage-chest': ('arm_yellow', 'storage'),
         'buffer-chest': ('arm_green', 'buffer'), 'requester-chest': ('arm_blue', 'requester')}
MASKS = ['N', 'E', 'S', 'W', 'NS', 'EW', 'NE', 'ES', 'SW', 'NW', 'NES', 'ESW', 'NSW', 'NEW', 'NESW', '0']


def registry():
    P = {}
    for pre, m in TIER.items():
        al = {'belt_yellow': m}
        b = pre + 'transport-belt'
        P[b] = dict(fn=belt, alias=al, tile=1, flat=1)
        P[b + '-right'] = dict(fn=belt_turn, alias=al, tile=1, flat=1)
        P[b + '-left'] = dict(fn=belt_turn, alias=al, tile=1, flat=1, mirror=1)
        P[pre + 'underground-belt-in'] = dict(fn=underground, alias=al, H=0.7, icon=pre + 'underground-belt')
        P[pre + 'underground-belt-out'] = dict(fn=lambda: underground(True), alias=al, H=0.7)
        P[pre + 'splitter'] = dict(fn=splitter, alias=al, size=(2, 1), H=0.6)
    ins = lambda **k: dict(fn=lambda: inserter(**k), H=1.1, mx=max(0.0, k.get('reach', 0.86) - 0.2))
    P['burner-inserter'] = ins(paint='arm_rust', burner=True)
    P['inserter'] = ins(paint='arm_yellow')
    P['long-handed-inserter'] = ins(paint='arm_red', reach=1.62, lift=1.04)
    P['fast-inserter'] = ins(paint='arm_blue')
    P['bulk-inserter'] = ins(paint='arm_green', w=0.19, claw='wide')
    P['stack-inserter'] = ins(paint='arm_lime', w=0.19, claw='fork')
    P['wooden-chest'] = dict(fn=wooden_chest, H=0.8, dirs=1)
    P['iron-chest'] = dict(fn=iron_chest, H=0.9, dirs=1)
    P['steel-chest'] = dict(fn=build_steel_chest, H=0.9, dirs=1)
    for k, (m, kind) in CHEST.items():
        P[k] = dict(fn=lambda m=m, kind=kind: logistic_chest(m, kind), H=1.1, dirs=1)
    for m in MASKS:
        P['pipe-' + m] = dict(fn=lambda m=m: pipe(m), H=0.5, dirs=1, icon='pipe' if m == 'NS' else None)
        P['heat-pipe-' + m] = dict(fn=lambda m=m: heat_pipe(m), H=0.3, dirs=1, flat=1, icon='heat-pipe' if m == 'NS' else None)
    P['pipe-to-ground'] = dict(fn=pipe_to_ground, H=0.5)
    return P
