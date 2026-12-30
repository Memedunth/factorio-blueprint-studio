# Own item icons: the shape comes from the item's purpose, not from the game's drawing.
# Models stand along the axes, the scene root (TURN) turns them to the camera.
# Usage: blender --background --python hq_own_icons.py -- all | id,id
import math
import os
import sys
import time

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import bpy
import hq_kit as hk
from hq_kit import box, cyl, sph, tor, poly, cham, tube, cut, hex_bolt

BASE_OUT = os.path.join(os.path.dirname(os.path.abspath(__file__)), 'out', 'own')

hk.PALETTE.update({
    'chip_black':  ('#17181a', 0.05, 0.46, 0.0, False, 0.20, 0.30, (10.0, 10.0, 10.0)),
    'board_green': ('#14702a', 0.04, 0.46, 0.0, False, 0.16, 0.34, (12.0, 12.0, 12.0)),
    'board_red':   ('#a01a14', 0.04, 0.46, 0.0, False, 0.16, 0.34, (12.0, 12.0, 12.0)),
    'board_blue':  ('#174fae', 0.04, 0.46, 0.0, False, 0.16, 0.34, (12.0, 12.0, 12.0)),
    'fuel_orange': ('#c8641a', 0.10, 0.46, 0.0, True,  0.52, 0.50, (8.0, 8.0, 8.0)),
    'label_cream': ('#cfc6a8', 0.00, 0.56, 0.0, False, 0.24, 0.40, (9.0, 9.0, 9.0)),
    'concrete_pale': ('#aaa69c', 0.02, 0.88, 0.0, False, 0.30, 0.50, (7.0, 7.0, 7.0)),
    'flame_sign':  ('#ff7a14', 0.00, 0.30, 1.00, False, 0.00, 0.00, (1.0, 1.0, 1.0)),
    'mod_pale':    ('#a9a4b4', 0.22, 0.46, 0.0, True,  0.54, 0.42, (9.0, 9.0, 9.0)),
    'sign_blue':   ('#7fd8ff', 0.00, 0.20, 1.10, False, 0.00, 0.00, (1.0, 1.0, 1.0)),
    'sign_red':    ('#ffb08a', 0.00, 0.20, 1.00, False, 0.00, 0.00, (1.0, 1.0, 1.0)),
    'sign_green':  ('#b4ff8c', 0.00, 0.20, 1.00, False, 0.00, 0.00, (1.0, 1.0, 1.0)),
    'sign_white':  ('#fff4c8', 0.00, 0.20, 1.00, False, 0.00, 0.00, (1.0, 1.0, 1.0)),
})

hk.GLOW_EXTRA.update({
    'flame_sign': (1.0, 0.24, 0.0, 1.20),
    'sign_blue': (0.10, 0.66, 1.0, 1.40),
    'sign_red': (1.0, 0.42, 0.16, 1.40),
    'sign_green': (0.34, 1.0, 0.12, 1.30),
    'sign_white': (1.0, 0.86, 0.46, 1.50),
})
hk.CLEAN_EXTRA.update({
    'chip_black':  ('#101113', '#1f2124', '#060607', '#5a5f66', 0.30, 0.70, 0.40),
    'board_green': ('#04400f', '#0a5c18', '#011d06', '#2fa044', 0.34, 0.70, 0.25),
    'board_red':   ('#5c0705', '#8a100c', '#2a0302', '#d4453a', 0.34, 0.70, 0.25),
    'board_blue':  ('#08296e', '#0f3f9e', '#03123a', '#3f7ce0', 0.34, 0.70, 0.25),
    'label_cream': ('#8f8668', '#c4ba98', '#3a3424', '#e6dfc6', 0.24, 0.90, 0.30),
    'concrete_pale': ('#7a776f', '#b4b0a5', '#2c2a27', '#d2cec4', 0.20, 1.10, 0.22),
    'mod_pale':    ('#66607a', '#9d97b4', '#2a2636', '#d8d2ea', 0.34, 1.05, 0.38),
})


# ---------------------------------------------------------------- circuit boards
def chip(x, y, z, w, d, h=0.12, pins=5, m='chip_black'):
    for i in range(pins):
        t = -0.5 + (i + 0.5) / pins
        for s in (-1, 1):
            box(x + t * w * 0.92, y + s * (d / 2 + 0.035), z + 0.025, w / pins * 0.46, 0.09, 0.045, 'chrome', 0.006, seg=1)
            box(x + s * (w / 2 + 0.035), y + t * d * 0.92, z + 0.025, 0.09, d / pins * 0.46, 0.045, 'chrome', 0.006, seg=1)
    box(x, y, z + 0.03 + h / 2, w, d, h, m, 0.016)


def capacitor(x, y, z, r, h, m='batt_blue'):
    cyl(x, y, z + h / 2, r, h, m, 0.02, n=28)
    cyl(x, y, z + h, r * 0.80, 0.02, 'chrome', 0.006, n=28)


def resistor(x, y, z, w=0.17, d=0.09, m='chip_black'):
    box(x, y, z + 0.035, w, d, 0.07, 'chrome', 0.008, seg=1)
    box(x, y, z + 0.04, w * 0.56, d * 1.03, 0.075, m, 0.006, seg=1)


def trace(pts, z, w=0.034):
    for (x0, y0), (x1, y1) in zip(pts, pts[1:]):
        L = math.hypot(x1 - x0, y1 - y0)
        box((x0 + x1) / 2, (y0 + y1) / 2, z, L + w * 0.8, w, 0.018, 'trace_gold', 0.003, rot=(0, 0, math.atan2(y1 - y0, x1 - x0)), seg=1)
    x, y = pts[-1]
    cyl(x, y, z, w * 1.25, 0.022, 'trace_gold', 0.003, n=16, seg=1)


def board(m):
    cham(0, 0, 0.05, 1.72, 1.40, 0.10, 0.09, m, 0.014)
    for sx in (-1, 1):
        for sy in (-1, 1):
            tor(sx * 0.75, sy * 0.59, 0.102, 0.052, 0.016, 'trace_gold', N=24, Q=8)
            cyl(sx * 0.75, sy * 0.59, 0.10, 0.040, 0.012, 'furnace_void', 0, n=18)
    # edge connector along the front edge
    box(0, -0.735, 0.05, 1.16, 0.13, 0.085, m, 0.010)
    for i in range(9):
        box(-0.50 + i * 0.125, -0.715, 0.07, 0.075, 0.17, 0.068, 'trace_gold', 0.008, seg=1)
    return 0.10


def electronic_circuit():
    z = board('board_green')
    for p in ([(-0.28, 0.34), (-0.40, 0.46), (-0.60, 0.46)], [(-0.36, 0.10), (-0.70, 0.10)], [(-0.36, -0.06), (-0.52, -0.22), (-0.70, -0.22)],
              [(0.30, -0.26), (0.40, -0.40), (0.62, -0.40)], [(0.0, -0.30), (0.0, -0.54)], [(-0.16, -0.30), (-0.30, -0.44), (-0.30, -0.56)],
              [(0.34, 0.18), (0.44, 0.28), (0.44, 0.40)]):
        trace(p, z + 0.006, 0.046)
    chip(-0.02, 0.04, z, 0.62, 0.58, 0.15, 5)
    capacitor(0.60, 0.26, z, 0.13, 0.36)
    capacitor(0.62, -0.10, z, 0.10, 0.26)
    resistor(-0.56, -0.44, z)
    resistor(-0.60, 0.30, z)
    resistor(0.16, 0.52, z, m='ceramic_brown')
    resistor(-0.14, 0.52, z)


def advanced_circuit():
    z = board('board_red')
    for p in ([(-0.66, -0.10), (-0.66, -0.46)], [(-0.30, -0.16), (-0.30, -0.54)], [(0.10, -0.30), (0.10, -0.54)], [(0.40, -0.30), (0.40, -0.54)],
              [(0.0, 0.18), (-0.10, 0.18)], [(0.0, 0.32), (-0.10, 0.32)]):
        trace(p, z + 0.006, 0.046)
    chip(-0.44, 0.22, z, 0.50, 0.50, 0.14, 4)
    chip(0.30, -0.06, z, 0.50, 0.40, 0.14, 4)
    # coil on a ferrite ring
    tor(0.40, 0.44, z + 0.10, 0.135, 0.062, 'chip_black', N=36, Q=12)
    for k in range(12):
        a = k * math.pi / 6
        tor(0.40 + 0.135 * math.cos(a), 0.44 + 0.135 * math.sin(a), z + 0.10, 0.072, 0.018, 'copper_wire', rot=(math.pi / 2, 0, a), N=18, Q=6)
    capacitor(0.70, 0.22, z, 0.085, 0.28, 'chip_black')
    capacitor(-0.02, 0.50, z, 0.085, 0.28, 'chip_black')
    resistor(-0.50, -0.34, z)
    resistor(0.68, -0.36, z, 0.14)


def processing_unit():
    z = board('board_blue')
    for s in (-1, 1):
        for q in (-0.30, -0.10, 0.10, 0.30):
            trace([(s * 0.54, q), (s * 0.72, q)], z + 0.006, 0.040)
    cham(0, 0.06, z + 0.045, 1.06, 1.02, 0.09, 0.06, 'pcb_green', 0.010)
    for i in range(9):
        t = -0.42 + i * 0.105
        for s in (-1, 1):
            box(t, 0.06 + s * 0.455, z + 0.094, 0.055, 0.055, 0.016, 'trace_gold', 0.004, seg=1)
            box(s * 0.475, 0.06 + t, z + 0.094, 0.055, 0.055, 0.016, 'trace_gold', 0.004, seg=1)
    cham(0, 0.06, z + 0.14, 0.82, 0.78, 0.12, 0.07, 'steel', 0.030)
    cham(0, 0.06, z + 0.22, 0.60, 0.56, 0.07, 0.05, 'chrome', 0.024)
    resistor(-0.68, 0.46, z, 0.14)
    resistor(0.68, 0.46, z, 0.14)
    capacitor(-0.68, -0.46, z, 0.07, 0.20, 'chip_black')
    capacitor(0.68, -0.46, z, 0.07, 0.20, 'chip_black')


# ---------------------------------------------------------------- modules
def module(case, sign, kind, tier):
    cham(0, 0, 0.15, 1.36, 1.36, 0.30, 0.16, 'soot_steel', 0.030)
    cham(0, 0, 0.35, 1.26, 1.26, 0.16, 0.16, case, 0.040)
    cham(0, 0.10, 0.44, 0.94, 0.88, 0.05, 0.10, 'chip_black', 0.012)
    for sx in (-1, 1):
        for sy in (-1, 1):
            hex_bolt(sx * 0.53, sy * 0.53, 0.44, r=0.046, h=0.030, m='steel')
    for i in range(7):
        box(-0.42 + i * 0.14, -0.72, 0.13, 0.085, 0.14, 0.10, 'trace_gold', 0.010, seg=1)
    for s in (-1, 1):
        box(s * 0.70, 0, 0.20, 0.10, 0.54, 0.16, 'steel', 0.016)
    z, y = 0.485, 0.10
    if kind == 'speed':  # double forward arrow
        for ox in (-0.20, 0.14):
            poly([(-0.14, -0.28), (0.02, -0.28), (0.22, 0.0), (0.02, 0.28), (-0.14, 0.28), (0.06, 0.0)], z, 0.06, sign, 0.012, loc=(ox, y))
    elif kind == 'productivity':  # growing bars: more production
        for i, h in enumerate((0.22, 0.40, 0.60)):
            box(-0.24 + i * 0.24, y - 0.30 + h / 2, z, 0.17, h, 0.06, sign, 0.012)
    elif kind == 'efficiency':  # leaf
        n = 14
        up = [(-0.32 + 0.64 * i / n, 0.23 * math.sin(math.pi * i / n) ** 0.80) for i in range(n + 1)]
        dn = [(x, -v) for x, v in up[1:-1]][::-1]
        leaf = [(x * 0.80 - v * 0.60, x * 0.60 + v * 0.80) for x, v in up + dn]
        poly(leaf, z, 0.06, sign, 0.010, loc=(0.02, y))
        tube([(-0.34, y - 0.27, z + 0.02), (-0.20, y - 0.15, z + 0.045), (0.16, y + 0.11, z + 0.045)], 0.020, case)
    else:  # quality: star
        pts = []
        for i in range(10):
            a, r = math.pi / 2 + i * math.pi / 5, 0.34 if i % 2 == 0 else 0.15
            pts.append((r * math.cos(a), r * math.sin(a)))
        poly(pts, z, 0.06, sign, 0.010, loc=(0, y))
    # module tier: 1–3 transverse ribs in front
    for i in range(tier):
        cyl((i - (tier - 1) / 2) * 0.24, -0.49, 0.45, 0.070, 0.06, sign, 0.012, n=20)


# ---------------------------------------------------------------- components
def battery():
    box(0, 0, 0.42, 1.36, 0.80, 0.84, 'chip_black', 0.045)
    for i in range(6):
        box(-0.55 + i * 0.22, 0, 0.10, 0.10, 0.85, 0.14, 'soot_steel', 0.012, seg=1)
    box(0, 0, 0.88, 1.42, 0.86, 0.13, 'gunmetal', 0.030)
    box(0, 0.02, 0.97, 0.72, 0.38, 0.08, 'soot_steel', 0.020)
    for x, m in ((-0.51, 'batt_red'), (0.51, 'batt_blue')):
        cyl(x, -0.06, 0.98, 0.155, 0.09, m, 0.016, n=30)
        cyl(x, -0.06, 1.08, 0.085, 0.20, 'brass', 0.014, n=24)
    box(0, -0.405, 0.48, 1.06, 0.04, 0.54, 'belt_yellow', 0.010)
    bolt = [(0.10, 0.25), (-0.20, -0.05), (-0.03, -0.05), (-0.10, -0.25), (0.20, 0.06), (0.03, 0.06)]
    poly(bolt, 0, 0.03, 'chip_black', 0.003, loc=(0, 0), rot=(math.pi / 2, 0, 0), seg=1).location = (0, -0.435, 0.48)


def engine_unit():
    # inline four-cylinder engine: block, sump, valve cover, manifold, flywheel
    box(0, 0, 0.16, 1.16, 0.56, 0.22, 'soot_steel', 0.050)
    box(0, 0, 0.52, 1.30, 0.66, 0.54, 'factorio_steel_body', 0.040)
    for i in range(5):
        box(-0.52 + i * 0.26, -0.34, 0.50, 0.05, 0.05, 0.42, 'gunmetal', 0.010, seg=1)
    box(0, 0, 0.88, 1.32, 0.60, 0.18, 'gunmetal', 0.026)
    box(0, 0.04, 1.05, 1.18, 0.38, 0.20, 'valve_red', 0.060)
    for i in range(4):
        x = -0.42 + i * 0.28
        cyl(x, 0.04, 1.20, 0.055, 0.14, 'label_cream', 0.012, n=18)
        cyl(x, 0.04, 1.28, 0.034, 0.06, 'chrome', 0.006, n=14)
        tube([(x, -0.28, 0.86), (x, -0.48, 0.80), (x + 0.03, -0.54, 0.62), (x + 0.08, -0.54, 0.48)], 0.062, 'blast_pipe')
    tube([(-0.48, -0.54, 0.44), (0.40, -0.54, 0.44), (0.70, -0.52, 0.34), (0.94, -0.46, 0.20)], 0.090, 'blast_pipe')
    cyl(-0.76, 0, 0.46, 0.38, 0.12, 'forged_gear_iron', 0.020, axis='x', n=44)
    cyl(-0.84, 0, 0.46, 0.24, 0.08, 'soot_steel', 0.012, axis='x', n=36)
    cyl(-0.88, 0, 0.46, 0.09, 0.10, 'chrome', 0.012, axis='x', n=24)
    cyl(-0.76, 0.06, 0.98, 0.17, 0.10, 'forged_gear_iron', 0.014, axis='x', n=30)
    for y in (-0.36, 0.20):
        tube([(-0.76, y, 0.52), (-0.76, 0.06 + (-0.17 if y < 0 else 0.17), 0.98)], 0.030, 'rubber')


def electric_engine_unit():
    # electric motor with open copper winding
    cyl(0.16, 0, 0.60, 0.46, 0.86, 'gunmetal', 0.020, axis='x', n=48)
    for k in range(20):
        a = k * math.pi / 10
        box(0.16, 0.47 * math.sin(a), 0.60 + 0.47 * math.cos(a), 0.82, 0.045, 0.12, 'factorio_steel_body', 0.008, rot=(-a, 0, 0), seg=1)
    cyl(0.66, 0, 0.60, 0.53, 0.16, 'valve_red', 0.040, axis='x', n=48)
    cyl(-0.46, 0, 0.60, 0.34, 0.40, 'cast_iron', 0.010, axis='x', n=40)
    for k in range(12):
        a = k * math.pi / 6
        tor(-0.46, 0.36 * math.sin(a), 0.60 + 0.36 * math.cos(a), 0.115, 0.050, 'copper_wire', rot=(-a, 0, 0), N=24, Q=10)
    for x in (-0.70, -0.27):
        cyl(x, 0, 0.60, 0.53, 0.09, 'valve_red', 0.026, axis='x', n=48)
    cyl(-0.80, 0, 0.60, 0.20, 0.16, 'gunmetal', 0.020, axis='x', n=32)
    cyl(-1.00, 0, 0.60, 0.085, 0.42, 'chrome', 0.014, axis='x', n=28)
    box(0.18, 0, 1.13, 0.46, 0.34, 0.20, 'soot_steel', 0.026)
    box(0.18, 0, 1.24, 0.34, 0.24, 0.03, 'hazard_yellow', 0.008)
    box(0, 0, 0.05, 1.30, 0.92, 0.10, 'cast_iron', 0.022)
    for x in (-0.46, 0.46):
        box(x, 0, 0.16, 0.16, 0.72, 0.20, 'gunmetal', 0.016)


def flying_robot_frame():
    # quadcopter frame: body, four arms, propellers in rings
    cham(0, 0, 0.34, 0.62, 0.82, 0.24, 0.14, 'factorio_steel_body', 0.040)
    cham(0, 0.02, 0.49, 0.42, 0.56, 0.10, 0.10, 'slate_teal', 0.030)
    sph(0, -0.40, 0.36, 0.115, 'acc_cyan')
    tor(0, -0.40, 0.36, 0.125, 0.030, 'soot_steel', rot=(math.pi / 2, 0, 0), N=28, Q=8)
    for sx in (-1, 1):
        for sy in (-1, 1):
            hx, hy = sx * 0.74, sy * 0.70
            tube([(sx * 0.20, sy * 0.24, 0.34), (hx, hy, 0.40)], 0.062, 'gunmetal')
            tor(hx, hy, 0.46, 0.43, 0.050, 'hazard_yellow' if sy < 0 else 'factorio_steel_body', N=48, Q=10)
            cyl(hx, hy, 0.42, 0.115, 0.22, 'soot_steel', 0.014, n=26)
            for k in range(3):
                a = k * 2 * math.pi / 3 + 0.4 * sx * sy
                box(hx + 0.21 * math.cos(a), hy + 0.21 * math.sin(a), 0.50, 0.36, 0.11, 0.022, 'label_cream', 0.006, rot=(0.30, 0, a), seg=1)
            cyl(hx, hy, 0.55, 0.060, 0.06, 'brass', 0.012, n=20)
        tube([(sx * 0.24, -0.34, 0.24), (sx * 0.34, -0.36, 0.02), (sx * 0.34, 0.36, 0.02), (sx * 0.24, 0.34, 0.24)], 0.036, 'gunmetal', smooth=False)


def low_density_structure():
    # sandwich panel: copper honeycomb between two sheets, top sheet cut away
    box(0, 0, 0.04, 1.76, 1.30, 0.08, 'steel', 0.014)
    r, wall = 0.150, 0.026
    dx, dy = r * math.sqrt(3), r * 1.5
    hexo = lambda q: [(q * math.cos(math.pi / 6 + k * math.pi / 3), q * math.sin(math.pi / 6 + k * math.pi / 3)) for k in range(6)]
    for j in range(-2, 3):
        for i in range(-4, 5):
            x, y = i * dx + (dx / 2 if j % 2 else 0), j * dy
            if abs(x) > 0.76 or abs(y) > 0.56:
                continue
            poly(hexo(r + 0.004), 0.25, 0.34, 'copper', 0.006, hole=hexo(r - wall), loc=(x, y), seg=1)
    poly([(-0.88, -0.65), (-0.26, -0.65), (0.20, 0.65), (-0.88, 0.65)], 0.46, 0.08, 'steel', 0.014)
    for x, y in ((-0.76, -0.53), (-0.42, -0.53), (-0.76, 0.0), (-0.76, 0.53), (-0.02, 0.53)):
        hex_bolt(x, y, 0.51, r=0.048, h=0.034, m='brass')


def rocket_fuel():
    # fuel cylinder with valve and pressure gauge
    cyl(0, 0, 0.78, 0.50, 1.08, 'fuel_orange', 0.040, n=56)
    sph(0, 0, 1.30, 0.50, 'fuel_orange', (1, 1, 0.56))
    cyl(0, 0, 0.14, 0.45, 0.28, 'soot_steel', 0.030, n=48)
    for z in (0.34, 1.20):
        tor(0, 0, z, 0.505, 0.040, 'gunmetal', N=56, Q=10)
    cyl(0, 0, 0.80, 0.512, 0.72, 'chip_black', 0.004, n=56)
    # rocket sign: body, fins, flame
    def sign(pts, m, z=0.76):
        poly(pts, 0, 0.05, m, 0.003, rot=(math.pi / 2, 0, 0), seg=1).location = (0, -0.520, z)
    sign([(-0.11, -0.14), (-0.24, -0.30), (-0.24, -0.12), (-0.11, 0.06)], 'label_cream', 0.90)
    sign([(0.11, -0.14), (0.11, 0.06), (0.24, -0.12), (0.24, -0.30)], 'label_cream', 0.90)
    sign([(-0.11, -0.18), (0.11, -0.18), (0.11, 0.12), (0.07, 0.23), (0.0, 0.32), (-0.07, 0.23), (-0.11, 0.12)], 'label_cream', 0.90)
    sign([(0.0, -0.44), (0.09, -0.22), (-0.09, -0.22)], 'flame_sign', 0.90)
    cyl(0, 0, 1.64, 0.13, 0.20, 'steel', 0.016, n=28)
    tor(0, 0, 1.78, 0.20, 0.036, 'valve_red', N=36, Q=10)
    for k in range(2):
        box(0, 0, 1.78, 0.38, 0.045, 0.04, 'valve_red', 0.008, rot=(0, 0, k * math.pi / 2 + 0.4), seg=1)
    tube([(0.10, -0.02, 1.64), (0.34, -0.10, 1.64), (0.40, -0.12, 1.50)], 0.050, 'brass')
    for k in range(4):
        a = k * math.pi / 2 + math.pi / 4
        tube([(0.40 * math.cos(a), 0.40 * math.sin(a), 1.40), (0.40 * math.cos(a), 0.40 * math.sin(a), 1.84)], 0.034, 'gunmetal')
    tor(0, 0, 1.86, 0.40, 0.042, 'gunmetal', N=48, Q=10)


def uranium_fuel_cell():
    # fuel rod assembly: seven rods in spacer grids
    spots = [(0, 0)] + [(0.31 * math.cos(k * math.pi / 3), 0.31 * math.sin(k * math.pi / 3)) for k in range(6)]
    for x, y in spots:
        cyl(x, y, 0.88, 0.120, 1.36, 'uranium_glow', 0.010, n=26)
        cyl(x, y, 1.64, 0.125, 0.18, 'steel', 0.022, n=26)
        sph(x, y, 1.73, 0.120, 'chrome', (1, 1, 0.7))
    hexo = lambda q: [(q * math.cos(k * math.pi / 3), q * math.sin(k * math.pi / 3)) for k in range(6)]
    for z, h in ((0.12, 0.24), (0.66, 0.09), (1.10, 0.09), (1.52, 0.15)):
        poly(hexo(0.56), z, h, 'factorio_steel_body' if h > 0.1 else 'gunmetal', 0.018)
    for k in range(6):
        a = k * math.pi / 3
        cyl(0.50 * math.cos(a), 0.50 * math.sin(a), 0.84, 0.032, 1.40, 'steel', 0.004, n=14)


def concrete():
    # two hollow concrete blocks
    for ox, oy, z, a in ((0.0, 0.0, 0.30, 0.0), (0.10, 0.04, 0.89, 0.16)):
        b = box(ox, oy, z, 1.50, 0.74, 0.56, 'concrete_pale', 0.026)
        b.rotation_euler = (0, 0, a)
        for s in (-1, 1):
            hx, hy = ox + s * 0.35 * math.cos(a), oy + s * 0.35 * math.sin(a)
            c = box(hx, hy, z, 0.46, 0.44, 0.80, None, 0.0)
            c.rotation_euler = (0, 0, a)
            cut(b, c)
            box(hx, hy, z - 0.24, 0.45, 0.43, 0.04, 'furnace_void', 0, rot=(0, 0, a), seg=1)


def copper_cable():
    # wire coil tied with two ties
    for r in range(3):
        for k in range(3):
            tor(0, 0, 0.09 + r * 0.150, 0.54 + k * 0.150, 0.080, 'copper_wire', N=72, Q=14)
    tube([(0.84, 0.0, 0.40), (0.98, -0.34, 0.34), (0.94, -0.72, 0.16), (0.66, -0.98, 0.09)], 0.078, 'copper_wire')
    for a in (0.9, 2.6, 4.45):
        tor(0.69 * math.cos(a), 0.69 * math.sin(a), 0.24, 0.285, 0.034, 'chip_black', rot=(math.pi / 2, 0, a), N=32, Q=8)


def steel_plate():
    # I-beam
    hw, hh, t, w = 0.42, 0.44, 0.13, 0.065
    pts = [(-hw, -hh), (hw, -hh), (hw, -hh + t), (w, -hh + t), (w, hh - t), (hw, hh - t), (hw, hh), (-hw, hh), (-hw, hh - t), (-w, hh - t), (-w, -hh + t), (-hw, -hh + t)]
    o = poly(pts, 0, 2.0, 'steel_beam', 0.020, rot=(math.pi / 2, 0, 0))
    o.location = (0, 0, hh)


def mods():
    out = {}
    for kind, case, sign in (('speed', 'mod_blue', 'sign_blue'), ('productivity', 'mod_red', 'sign_red'), ('efficiency', 'mod_green', 'sign_green'), ('quality', 'mod_pale', 'sign_white')):
        for tier in (1, 2, 3):
            out[f'{kind}-module' + (f'-{tier}' if tier > 1 else '')] = (lambda c=case, s=sign, k=kind, t=tier: module(c, s, k, t), 0.42, 2.10, 0.22, (0, -0.72, 1.0))
    return out


# id: (model, turn to camera, scale, center height, direction to camera)
ICONS = {
    'electronic-circuit': (electronic_circuit, 0.42, 2.14, 0.12, (0, -0.66, 1.0)),
    'advanced-circuit': (advanced_circuit, 0.42, 2.14, 0.12, (0, -0.66, 1.0)),
    'processing-unit': (processing_unit, 0.42, 2.14, 0.12, (0, -0.66, 1.0)),
    'battery': (battery, 0.50, 2.10, 0.52, (0, -0.88, 0.70)),
    'engine-unit': (engine_unit, 0.55, 2.30, 0.62, (0, -0.88, 0.62)),
    'electric-engine-unit': (electric_engine_unit, 0.60, 2.30, 0.58, (0, -0.88, 0.62)),
    'flying-robot-frame': (flying_robot_frame, 0.35, 2.60, 0.34, (0, -0.70, 0.92)),
    'low-density-structure': (low_density_structure, 0.45, 2.16, 0.24, (0, -0.72, 0.92)),
    'rocket-fuel': (rocket_fuel, 0.30, 2.30, 0.94, (0, -0.92, 0.46)),
    'uranium-fuel-cell': (uranium_fuel_cell, 0.26, 2.20, 0.88, (0, -0.90, 0.56)),
    'concrete': (concrete, 0.55, 2.10, 0.56, (0, -0.80, 0.76)),
    'copper-cable': (copper_cable, 0.0, 2.30, 0.20, (0, -0.74, 0.86)),
    'steel-plate': (steel_plate, -0.80, 2.20, 0.42, (0, -0.84, 0.70)),
    **mods(),
}


def main():
    a = sys.argv[sys.argv.index('--') + 1:] if '--' in sys.argv else ['all']
    ids = list(ICONS) if not a or a[0] == 'all' else a[0].split(',')
    os.makedirs(BASE_OUT, exist_ok=True)
    for ic in ids:
        t0 = time.time()
        fn, turn, scale, zc, direction = ICONS[ic]
        hk.clear()
        s = hk.setup_hq_scene(384, 384, asp=1.0, spp=112, is_icon=True)
        hk.ROOT = bpy.data.objects.new('root', None)
        s.collection.objects.link(hk.ROOT)
        fn()
        hk.ROOT.rotation_euler = (0, 0, turn)
        hk.setup_icon_camera(s, scale=scale * 1.15, target=(0, 0, zc), direction=direction)
        s.render.filepath = os.path.join(BASE_OUT, f'i-{ic}-raw.png')
        bpy.ops.render.render(write_still=True)
        print(f'DONE {ic} {time.time() - t0:.1f}s', flush=True)


if __name__ == '__main__':
    main()
