# Machines of the full set. Each is recognized by its job: the shape follows the purpose, not the in-game artwork.
import math

import hq_kit as hk
from hq_kit import Vector, box, cyl, sph, tor, poly, cham, tube, cut, hex_bolt, rivet, flanged_pipe, hazard_strip, gear_hq, tapered_frustum
from hq_own_plants import deck, hose, ladder, foundry, electromagnetic_plant, cryogenic_plant
from set_logistics import _beam

PI = math.pi

hk.PALETTE.update({
    'hull_white':  ('#c8ccd0', 0.20, 0.44, 0.0, True, 0.50, 0.60, (8.0, 8.0, 8.0)),
    'hull_blue':   ('#345c84', 0.25, 0.46, 0.0, True, 0.50, 0.60, (8.0, 8.0, 8.0)),
    'bio_green':   ('#5c8c34', 0.05, 0.50, 0.0, True, 0.40, 0.60, (7.0, 7.0, 7.0)),
    'leaf':        ('#4c9424', 0.00, 0.55, 0.0, False, 0.20, 0.40, (7.0, 7.0, 7.0)),
    'flesh':       ('#8c3c48', 0.00, 0.40, 0.0, False, 0.20, 0.60, (5.0, 5.0, 5.0)),
    'bone':        ('#d0c4a0', 0.00, 0.55, 0.0, False, 0.20, 0.50, (7.0, 7.0, 7.0)),
    'firebrick':   ('#8c5038', 0.00, 0.85, 0.0, False, 0.20, 0.60, (7.0, 7.0, 7.0)),
    'kiln_stone':  ('#8c8674', 0.00, 0.88, 0.0, False, 0.20, 0.60, (7.0, 7.0, 7.0)),
    'fusion_violet': ('#6048a0', 0.25, 0.44, 0.0, True, 0.50, 0.60, (8.0, 8.0, 8.0)),
    'goo':         ('#8cff40', 0.0, 0.3, 1.0, False, 0, 0, (1, 1, 1)),
    'plasma':      ('#ff60e0', 0.0, 0.3, 1.0, False, 0, 0, (1, 1, 1)),
    'lamp_lit':    ('#fff0b0', 0.0, 0.3, 1.0, False, 0, 0, (1, 1, 1)),
    'led_green':   ('#60ff80', 0.0, 0.3, 1.0, False, 0, 0, (1, 1, 1)),
})
hk.GLOW_EXTRA.update({
    'goo': (0.22, 0.95, 0.06, 0.95), 'plasma': (0.95, 0.12, 0.85, 1.20), 'lamp_lit': (1.0, 0.78, 0.30, 2.2), 'led_green': (0.12, 1.0, 0.22, 1.2),
})
hk.CLEAN_EXTRA.update({
    'hull_white': ('#7c848c', '#d8dce0', '#30343a', '#ffffff', 0.30, 1.10, 0.42),
    'hull_blue':  ('#1c3450', '#4478a8', '#0a1624', '#88b8e0', 0.34, 1.10, 0.42),
    'bio_green':  ('#2c4c14', '#74a83c', '#101e06', '#b0d878', 0.32, 1.10, 0.36),
    'leaf':       ('#1e4c0c', '#5cae2c', '#0a1e04', '#a0e060', 0.20, 1.00, 0.36),
    'flesh':      ('#4c1420', '#a84c58', '#1c0408', '#e08c94', 0.30, 1.10, 0.50),
    'bone':       ('#8c7c58', '#dcd0ac', '#3c3420', '#fff4d4', 0.26, 1.00, 0.36),
    'firebrick':  ('#54281a', '#a05c40', '#1e0c06', '#c88868', 0.20, 1.20, 0.22),
    'kiln_stone': ('#524e42', '#a09a86', '#1e1c16', '#c8c2ac', 0.20, 1.25, 0.22),
    'fusion_violet': ('#30205c', '#7c5cc4', '#120a26', '#b8a0ec', 0.34, 1.10, 0.42),
})


# ------------------------------------------------------------- shared
def arm(base, elbow, tip, paint, w=0.17):
    """Industrial robot arm: turret, two joints, head."""
    cyl(base[0], base[1], base[2] - 0.10, 0.25, 0.20, 'gunmetal', 0.018, n=30)
    cyl(*base, 0.19, 0.18, paint, 0.022, n=30)
    _beam(base, elbow, w, w * 0.9, paint)
    _beam(elbow, tip, w * 0.78, w * 0.72, paint)
    side = math.atan2(elbow[1] - base[1], elbow[0] - base[0])
    ax = (PI / 2, 0, side)
    cyl(*elbow, w * 0.68, w + 0.10, 'gunmetal', 0.016, axis=ax, n=24)
    cyl(*elbow, w * 0.32, w + 0.16, 'brass', 0.008, axis=ax, n=18, seg=1)
    cyl(tip[0], tip[1], tip[2] - 0.05, 0.085, 0.20, 'gunmetal', 0.014, n=22)
    cyl(tip[0], tip[1], tip[2] - 0.20, 0.045, 0.14, 'steel', 0.008, r2=0.070, n=18)


def bolts_ring(x, y, z, R, n, r=0.045):
    for k in range(n):
        a = 2 * PI * k / n
        hex_bolt(x + R * math.cos(a), y + R * math.sin(a), z, r=r, h=r * 0.8, m='steel')


def panel_front(x, y, z, w, h, m='furnace_void'):
    box(x, y, z, w, 0.05, h, m, 0.006, seg=1)


# ------------------------------------------------------------- assembling
def assembler(tier):
    paint = ('rust_iron', 'paint_blue', 'arm_lime_green')[tier - 1]
    cham(0, 0, 0.10, 2.90, 2.90, 0.20, 0.34, 'cast_iron', 0.028)
    cham(0, 0, 0.40, 2.74, 2.74, 0.46, 0.36, paint, 0.045)
    cham(0, 0, 0.66, 2.50, 2.50, 0.10, 0.32, 'gunmetal', 0.020)
    for f in range(4):  # side walls: ribs and rivets on all sides
        a = f * PI / 2
        for u in (-0.78, -0.39, 0.0, 0.39, 0.78):
            x, y = u * math.cos(a) + 1.385 * math.sin(a), u * math.sin(a) - 1.385 * math.cos(a)
            box(x, y, 0.40, 0.10, 0.05, 0.36, 'gunmetal', 0.012, rot=(0, 0, a), seg=1)
    # workbench with a product
    cyl(0, 0, 0.76, 0.74, 0.14, 'soot_steel', 0.020, n=48)
    tor(0, 0, 0.83, 0.70, 0.045, 'hazard_yellow' if tier > 1 else 'factorio_steel_body', N=48, Q=10)
    gear_hq(0, 0, 0.90, 0.44, 0.085, 12, 0.14, m='steel', bore=0.13, web_holes=0, ph=0.1)
    # gearbox front left
    gear_hq(-0.92, -0.92, 0.80, 0.30, 0.065, 10, 0.12, m='brass', bore=0.08, web_holes=0, ph=0.0)
    gear_hq(-0.47, -1.02, 0.80, 0.20, 0.055, 8, 0.12, m='steel', bore=0.06, web_holes=0, ph=0.2)
    # control panel front right
    cham(0.84, -1.00, 0.86, 0.62, 0.36, 0.32, 0.05, 'soot_steel', 0.020)
    box(0.76, -1.00, 1.03, 0.30, 0.22, 0.02, 'furnace_void', 0.004, seg=1)
    for i in range(3):
        box(0.67 + i * 0.09, -1.02 + i * 0.02, 1.042, 0.055, 0.08 + i * 0.04, 0.012, 'led_green', 0, seg=1)
    for i, m in enumerate(('batt_red', 'belt_yellow')):
        sph(1.02, -1.06 + i * 0.13, 1.03, 0.040, m)
    # arms: as many as the machine tier
    ap = ('arm_yellow', 'arm_yellow', 'arm_yellow')[tier - 1]
    arm((-0.92, 0.84, 0.92), (-0.62, 0.66, 1.62), (-0.24, 0.20, 1.18), ap)
    if tier >= 2:
        arm((0.94, 0.84, 0.92), (0.64, 0.66, 1.62), (0.26, 0.20, 1.18), ap)
    else:
        cyl(0.88, 0.80, 0.98, 0.34, 0.54, 'aged_bronze', 0.028, n=36)
        for z in (0.84, 1.10):
            tor(0.88, 0.80, z, 0.345, 0.030, 'cast_iron', N=36, Q=8)
        cyl(0.88, 0.80, 1.30, 0.11, 0.14, 'cast_iron', 0.014, n=22)
    if tier == 3:
        arm((1.00, -0.22, 0.92), (0.78, -0.14, 1.52), (0.40, -0.14, 1.18), ap)
        for x in (-0.24, 0.0, 0.24):
            cyl(x, 1.08, 1.02, 0.085, 0.62, 'arm_lime_green', 0.016, n=22)
            sph(x, 1.08, 1.35, 0.060, 'led_green')
    else:
        hose([(-0.30, 1.10, 0.76), (0.0, 1.16, 0.92), (0.40, 1.06, 0.88)], 0.075)
    if tier >= 2:
        for x in (-1.12, ):
            tube([(x, -0.55, 0.74), (x, -0.40, 0.92), (x, 0.30, 0.92), (x, 0.45, 0.74)], 0.060, 'copper')


def stone_furnace():
    """Round brick furnace: courses of stone, an arch with embers, a short chimney."""
    cyl(0, 0, 0.08, 0.96, 0.16, 'kiln_stone', 0.030, n=20)
    rows = ((0.86, 0.27), (0.80, 0.51), (0.72, 0.75), (0.60, 0.98))
    for j, (r, z) in enumerate(rows):
        cyl(0, 0, z, r - 0.10, 0.25, 'cast_iron', 0, n=32, seg=1)
        n = 14 - j
        for k in range(n):
            a = 2 * PI * (k + (j % 2) / 2) / n - PI / 2
            if j < 2 and abs(math.sin((a + PI / 2) / 2)) < 0.21:
                continue
            q = 0.94 + 0.10 * ((k * 7 + j * 5) % 5) / 5
            box((r - 0.08) * math.cos(a), (r - 0.08) * math.sin(a), z, 0.25, 2 * PI * r / n * 0.92, 0.225 * q, 'kiln_stone' if (k * 3 + j) % 4 else 'stone_grey', 0.040, rot=(0, 0, a))
    cyl(0, 0, 1.12, 0.50, 0.08, 'kiln_stone', 0.026, n=24)
    for k in range(8):
        a = k * PI / 4
        box(0.30 * math.cos(a), 0.30 * math.sin(a), 1.26, 0.17, 0.235, 0.26, 'kiln_stone' if k % 3 else 'firebrick', 0.034, rot=(0, 0, a))
    cyl(0, 0, 1.34, 0.21, 0.04, 'furnace_void', 0, n=28)
    cyl(0, 0, 1.25, 0.20, 0.03, 'melt', 0, n=28)
    # furnace arch
    box(0, -0.74, 0.34, 0.50, 0.24, 0.44, 'furnace_void', 0, seg=1)
    box(0, -0.87, 0.27, 0.42, 0.02, 0.28, 'melt', 0, seg=1)
    for k in range(7):
        a = PI * k / 6
        box(0.31 * math.cos(a), -0.86, 0.36 + 0.27 * math.sin(a), 0.15, 0.20, 0.15, 'firebrick', 0.024, rot=(0, -a, 0))
    for s in (-1, 1):
        box(s * 0.31, -0.86, 0.20, 0.15, 0.20, 0.24, 'firebrick', 0.024)


def steel_furnace():
    """Steel shaft furnace: welded body, two dampers with embers, twin chimneys at the back."""
    cham(0, 0, 0.09, 1.90, 1.90, 0.18, 0.20, 'cast_iron', 0.024)
    cham(0, -0.04, 0.60, 1.66, 1.58, 0.90, 0.16, 'factorio_steel_body', 0.040)
    for z in (0.32, 0.92):
        cham(0, -0.04, z, 1.72, 1.64, 0.09, 0.17, 'soot_steel', 0.014)
    tapered_frustum(1.04, 1.34, 1.50, 1.42, 0.86, 0.80, c0=0.14, c1=0.10, m='soot_steel', b=0.024)
    for s in (-1, 1):
        x = s * 0.38
        box(x, -0.86, 0.60, 0.56, 0.10, 0.50, 'cast_iron', 0.026)
        box(x, -0.915, 0.60, 0.40, 0.02, 0.34, 'melt', 0, seg=1)
        for i in range(3):
            box(x, -0.935, 0.50 + i * 0.10, 0.42, 0.03, 0.030, 'soot_steel', 0.006, seg=1)
        cyl(x, 0.34, 1.26, 0.23, 0.80, 'rust_iron', 0.018, n=32)
        for z in (1.24, 1.60):
            tor(x, 0.34, z, 0.235, 0.036, 'cast_iron', N=32, Q=8)
        cyl(x, 0.34, 1.665, 0.18, 0.02, 'furnace_void', 0, n=28)
    # loading funnel
    tapered_frustum(1.28, 1.46, 0.40, 0.36, 0.60, 0.46, c0=0.05, c1=0.07, m='hazard_yellow', b=0.018).location.y -= 0.16
    box(0, -0.16, 1.46, 0.44, 0.32, 0.03, 'coal_black', 0.012, seg=1)
    for s in (-1, 1):
        flanged_pipe([(s * 0.84, -0.46, 0.46), (s * 0.94, -0.10, 0.62), (s * 0.84, 0.36, 0.90)], 0.070, m='blast_pipe', flange_m='cast_iron')
        for y in (-0.66, 0.58):
            hex_bolt(s * 0.80, y, 0.20, r=0.055, h=0.05)


def electric_furnace():
    """Arc furnace: round bath of melt, three graphite electrodes, a transformer at the back."""
    deck(2.90, 2.90)
    cyl(0, -0.28, 0.62, 1.02, 0.66, 'factorio_steel_body', 0.040, r2=1.10, n=52)
    for z in (0.40, 0.92):
        tor(0, -0.28, z, 1.07, 0.055, 'cast_iron', N=56, Q=10)
    for k in range(16):
        a = k * PI / 8
        rivet(1.10 * math.cos(a), -0.28 + 1.10 * math.sin(a), 0.66, r=0.035, m='cast_iron', normal=(math.cos(a), math.sin(a), 0))
    tor(0, -0.28, 0.98, 0.94, 0.120, 'firebrick', N=56, Q=12)
    cyl(0, -0.28, 0.96, 0.88, 0.05, 'melt', 0, n=48)
    cyl(0, -0.28, 0.98, 0.50, 0.04, 'melt_core', 0, n=40)
    box(0, -1.36, 0.94, 0.42, 0.40, 0.13, 'firebrick', 0.022)
    box(0, -1.38, 1.01, 0.22, 0.38, 0.03, 'melt', 0, seg=1)
    for k in range(3):
        a = PI / 2 + k * 2 * PI / 3
        x, y = 0.34 * math.cos(a), -0.28 + 0.34 * math.sin(a)
        cyl(x, y, 1.52, 0.120, 1.10, 'soot_steel', 0.014, n=26)
        cyl(x, y, 1.02, 0.105, 0.10, 'arc_blue', 0, n=22)
        cyl(x, y, 1.72, 0.175, 0.20, 'copper', 0.018, n=28)
        tube([(x, y + 0.12, 1.74), (x * 0.9, 0.46, 1.90), (-0.60 + 0.60 * k if k else 0.0, 1.04, 1.44)], 0.045, 'copper_wire')
    cham(0, 1.10, 0.76, 2.10, 0.62, 0.92, 0.08, 'slate_teal', 0.034)
    for i in range(7):
        box(-0.90 + i * 0.30, 0.78, 0.72, 0.08, 0.06, 0.70, 'gunmetal', 0.012, seg=1)
    for x in (-0.60, 0.0, 0.60):
        for i in range(3):
            cyl(x, 1.10, 1.26 + i * 0.075, 0.105 - i * 0.016, 0.05, 'ceramic_brown', 0.012, n=22)
        sph(x, 1.10, 1.50, 0.060, 'brass')
    for s in (-1, 1):
        cham(s * 1.18, -1.12, 0.52, 0.42, 0.46, 0.46, 0.06, 'hazard_yellow', 0.022)


# ------------------------------------------------------------- circuits
def _posts(y, z):
    for x, m in ((-0.27, 'batt_red'), (0.27, 'pcb_green')):
        cyl(x, y, z, 0.085, 0.10, 'soot_steel', 0.012, n=22)
        cyl(x, y, z + 0.10, 0.058, 0.14, m, 0.014, n=20)
        cyl(x, y, z + 0.19, 0.026, 0.06, 'brass', 0.006, n=14)


def _glyph(kind, x, y, z, s, m='led_green'):
    b = lambda dx, dy, w, h, r=0.0: box(x + dx * s, y + dy * s, z, w * s, h * s, 0.02, m, 0.004, rot=(0, 0, r), seg=1)
    if kind == 'arithmetic':  # plus and multiplication
        b(-0.22, 0, 0.34, 0.09); b(-0.22, 0, 0.09, 0.34)
        b(0.24, 0, 0.36, 0.09, PI / 4); b(0.24, 0, 0.36, 0.09, -PI / 4)
    elif kind == 'decider':  # less than / greater than
        for sg, dx in ((1, -0.24), (-1, 0.24)):
            b(dx, 0.085, 0.34, 0.085, sg * 0.50); b(dx, -0.085, 0.34, 0.085, -sg * 0.50)
    elif kind == 'selector':  # list with a selected row
        for i, w in enumerate((0.52, 0.52, 0.52)):
            b(0.10, 0.20 - i * 0.20, w, 0.085)
        b(-0.36, 0.0, 0.16, 0.16, PI / 4)
    else:  # constant value: sliders
        for i, q in enumerate((0.10, -0.12, 0.04)):
            b(-0.24 + i * 0.24, 0, 0.05, 0.46); b(-0.24 + i * 0.24, q, 0.16, 0.10)


def combinator(kind, paint):
    """Electronic unit on a rail: screen with the operation symbol, input terminals south, output terminals north."""
    long = kind != 'constant'
    L = 1.66 if long else 0.86
    cham(0, 0, 0.05, 0.86, L, 0.10, 0.08, 'cast_iron', 0.014)
    B = 1.08 if long else 0.52
    yb = 0.0 if long else -0.12
    cham(0, yb, 0.27, 0.82, B, 0.36, 0.07, paint, 0.034)
    cham(0, yb, 0.46, 0.70, B - 0.12, 0.05, 0.05, 'soot_steel', 0.012)
    sc = 0.62 if long else 0.40
    cham(0, yb + (0.10 if long else 0), 0.49, 0.62, sc, 0.03, 0.04, 'chip_black', 0.006)
    _glyph(kind, 0, yb + (0.10 if long else 0), 0.512, 0.72 if long else 0.66)
    if long:
        for i in range(5):
            box(-0.22 + i * 0.11, -0.40, 0.49, 0.045, 0.13, 0.03, 'furnace_void', 0, seg=1)
        for s in (-1, 1):
            box(0, s * 0.68, 0.16, 0.80, 0.26, 0.14, 'gunmetal', 0.016)
            _posts(s * 0.68, 0.27)
    else:
        box(0, 0.29, 0.16, 0.80, 0.24, 0.14, 'gunmetal', 0.016)
        _posts(0.29, 0.27)
    for sx in (-1, 1):
        for sy in (-1, 1):
            hex_bolt(sx * 0.335, yb + sy * (B / 2 - 0.10), 0.485, r=0.026, h=0.018, m='steel')


def small_lamp():
    cham(0, 0, 0.06, 0.74, 0.74, 0.12, 0.12, 'cast_iron', 0.018)
    cyl(0, 0, 0.18, 0.29, 0.14, 'gunmetal', 0.020, n=36)
    tor(0, 0, 0.26, 0.265, 0.034, 'brass', N=40, Q=10)
    sph(0, 0, 0.27, 0.235, 'lamp_lit', (1, 1, 1.05))
    for k in range(3):
        a = k * PI / 3
        tube([(0.27 * math.cos(a), 0.27 * math.sin(a), 0.26), (0.20 * math.cos(a), 0.20 * math.sin(a), 0.48), (0, 0, 0.56), (-0.20 * math.cos(a), -0.20 * math.sin(a), 0.48), (-0.27 * math.cos(a), -0.27 * math.sin(a), 0.26)], 0.018, 'soot_steel')
    for sx in (-1, 1):
        for sy in (-1, 1):
            hex_bolt(sx * 0.27, sy * 0.27, 0.125, r=0.032, h=0.024, m='steel')


# ------------------------------------------------------------- mining
def _auger(x, y, z0, z1, r, m='steel'):
    cyl(x, y, (z0 + z1) / 2, r * 0.36, z1 - z0, 'soot_steel', 0.010, n=22)
    n = int((z1 - z0) / 0.045)
    for k in range(n):
        a = k * 0.55
        q = min(1.0, 0.45 + k / n)
        box(x + r * 0.52 * q * math.cos(a), y + r * 0.52 * q * math.sin(a), z0 + k * 0.045, r * 1.0 * q, r * 0.62, 0.035, m, 0.008, rot=(0.25, 0, a), seg=1)


def electric_drill():
    """Drill frame over an open face: auger seen from above, motor at the side, output chute with ore to the north."""
    cham(0, 0, 0.10, 2.80, 2.80, 0.20, 0.42, 'cast_iron', 0.030)
    cyl(0, -0.10, 0.215, 1.06, 0.03, 'stone_tan', 0, n=60)
    for k in range(26):
        a = k * 2 * PI / 26 + 0.1 * math.sin(k * 5)
        R = 0.90 + 0.10 * math.sin(k * 3.1)
        q = 0.10 + 0.045 * math.sin(k * 7.3)
        cham(R * math.cos(a), -0.10 + R * math.sin(a), 0.26, q * 2, q * 1.6, q * 1.5, q * 0.6, 'stone_tan' if k % 3 else 'rust_iron', 0.02, seg=1)
    tor(0, -0.10, 0.26, 1.13, 0.085, 'soot_steel', N=64, Q=12)
    _auger(0, -0.10, 0.10, 0.92, 0.80)
    for sx in (-1, 1):
        for sy in (-1, 1):
            cham(sx * 1.16, sy * 1.16, 0.24, 0.44, 0.44, 0.34, 0.12, 'gunmetal', 0.022)
            _beam((sx * 1.12, sy * 1.10, 0.38), (sx * 0.26, sy * 0.24 - 0.10, 1.10), 0.17, 0.15, 'factorio_ochre_paint')
            hex_bolt(sx * 1.16, sy * 1.16, 0.42, r=0.055, h=0.045, m='steel')
    cyl(0, -0.10, 1.14, 0.40, 0.24, 'soot_steel', 0.030, n=40)
    cyl(0, -0.10, 1.30, 0.30, 0.12, 'factorio_ochre_paint', 0.026, n=40)
    gear_hq(0, -0.10, 1.38, 0.24, 0.050, 14, 0.07, m='steel', bore=0.07, web_holes=0, ph=0.0)
    # Motor on the south and a cable to the head
    cyl(0, -1.16, 0.50, 0.25, 0.96, 'slate_teal', 0.024, axis='x', n=32)
    for x in (-0.28, 0.0, 0.28):
        cyl(x, -1.16, 0.50, 0.272, 0.08, 'copper', 0.010, axis='x', n=32)
    for s in (-1, 1):
        cyl(s * 0.52, -1.16, 0.50, 0.20, 0.10, 'cast_iron', 0.014, axis='x', n=26)
    tube([(0.40, -1.00, 0.70), (0.44, -0.72, 1.06), (0.26, -0.36, 1.24)], 0.050, 'cast_iron')
    # Chute: sides, a belt floor and a few lumps
    box(0, 1.14, 0.42, 0.74, 0.68, 0.08, 'gunmetal', 0.014, rot=(-0.16, 0, 0))
    for s in (-1, 1):
        box(s * 0.40, 1.14, 0.50, 0.09, 0.72, 0.22, 'factorio_ochre_paint', 0.016, rot=(-0.16, 0, 0))
    for x, y, q in ((-0.16, 0.98, 0.20), (0.14, 1.12, 0.17), (-0.06, 1.30, 0.15)):
        cham(x, y, 0.54, q, q * 0.85, q * 0.8, q * 0.3, 'stone_tan', 0.02)


def burner_drill():
    """Machine with a drill in a shaft: portal frame, furnace with embers and chimney at the side, output chute north."""
    for s in (-1, 1):
        box(s * 0.78, 0, 0.09, 0.24, 1.84, 0.18, 'cast_iron', 0.022)
        box(0, s * 0.82, 0.08, 1.60, 0.20, 0.16, 'cast_iron', 0.022)
    cyl(0, -0.05, 0.04, 0.62, 0.06, 'furnace_void', 0, n=40)
    tor(0, -0.05, 0.10, 0.62, 0.060, 'rust_iron', N=44, Q=10)
    _auger(0, -0.05, 0.05, 1.00, 0.44)
    for sx in (-1, 1):
        for sy in (-1, 1):
            _beam((sx * 0.74, sy * 0.66 - 0.04, 0.16), (sx * 0.40, sy * 0.30 - 0.04, 1.02), 0.13, 0.13, 'soot_steel')
    cham(0, -0.05, 1.08, 1.02, 0.84, 0.18, 0.10, 'factorio_bronze_dark', 0.028)
    cyl(-0.06, -0.05, 1.28, 0.28, 0.24, 'gunmetal', 0.022, n=34)
    gear_hq(-0.06, -0.05, 1.44, 0.36, 0.070, 14, 0.09, m='brass', bore=0.08, web_holes=0, ph=0.0)
    cham(0.62, 0.44, 0.62, 0.62, 0.66, 0.80, 0.08, 'rust_iron', 0.028)
    box(0.62, 0.095, 0.56, 0.38, 0.03, 0.30, 'melt', 0, seg=1)
    for i in range(4):
        box(0.485 + i * 0.09, 0.075, 0.56, 0.028, 0.03, 0.34, 'cast_iron', 0.004, seg=1)
    cyl(0.70, 0.56, 1.28, 0.12, 0.62, 'soot_steel', 0.016, n=26)
    tor(0.70, 0.56, 1.57, 0.125, 0.030, 'cast_iron', N=28, Q=8)
    cyl(0.70, 0.56, 1.59, 0.09, 0.02, 'furnace_void', 0, n=22)
    box(-0.42, 0.74, 0.36, 0.44, 0.50, 0.10, 'hazard_yellow', 0.018, rot=(-0.30, 0, 0))


def big_mining_drill():
    """Heavy drill: caterpillar tracks, rotating turret, a ring with three roller bits over a black pit."""
    for s in (-1, 1):
        cham(s * 2.02, 0, 0.42, 0.80, 4.70, 0.76, 0.16, 'soot_steel', 0.034)
        for i in range(17):
            box(s * 2.02, -2.18 + i * 0.272, 0.82, 0.86, 0.17, 0.09, 'gunmetal', 0.016, seg=1)
        for y in (-1.75, 1.75):
            cyl(s * 2.44, y, 0.44, 0.30, 0.06, 'factorio_steel_body', 0.014, axis='x', n=30)
    cyl(0, -0.46, 0.05, 1.52, 0.08, 'furnace_void', 0, n=60)
    tor(0, -0.46, 0.34, 1.54, 0.150, 'cast_iron', N=64, Q=12)
    for k in range(3):
        a = PI / 2 + k * 2 * PI / 3 + 0.35
        x, y = 0.82 * math.cos(a), -0.46 + 0.82 * math.sin(a)
        cyl(x, y, 0.42, 0.52, 0.62, 'factorio_steel_body', 0.030, axis=(0.45 * math.sin(a), -0.45 * math.cos(a), 0), r2=0.30, n=26)
        for j in range(3):
            for q in range(10 - j * 2):
                b = 2 * PI * q / (10 - j * 2)
                R = 0.52 - j * 0.07
                cyl(x + R * math.cos(b), y + R * math.sin(b), 0.26 + j * 0.18, 0.060, 0.12, 'steel', 0.008, axis=(0, PI / 2, b), r2=0.028, n=10, seg=1)
    cyl(0, -0.46, 0.92, 0.44, 0.50, 'gunmetal', 0.028, n=36)
    for k in range(3):
        a = PI / 2 + k * 2 * PI / 3 + 0.35 + PI / 3
        _beam((0.30 * math.cos(a), -0.46 + 0.30 * math.sin(a), 1.02), (1.60 * math.cos(a), -0.46 + 1.60 * math.sin(a), 0.72), 0.30, 0.26, 'foundry_terracotta')
    cyl(0, -0.46, 1.28, 0.30, 0.36, 'hazard_yellow', 0.030, n=32)
    gear_hq(0, -0.46, 1.50, 0.52, 0.080, 18, 0.12, m='brass', bore=0.12, web_holes=5, ph=0.0)
    cham(0, 1.62, 0.92, 3.00, 1.28, 1.12, 0.18, 'foundry_terracotta', 0.048)
    cham(0, 1.62, 1.52, 2.60, 0.96, 0.14, 0.14, 'soot_steel', 0.020)
    for x in (-0.80, 0.0):
        cyl(x, 1.62, 1.62, 0.36, 0.08, 'cast_iron', 0.014, n=40)
        cyl(x, 1.62, 1.665, 0.30, 0.01, 'furnace_void', 0, n=36)
        for q in range(5):
            b = q * 2 * PI / 5
            box(x + 0.15 * math.cos(b), 1.62 + 0.15 * math.sin(b), 1.68, 0.27, 0.10, 0.02, 'steel', 0.004, rot=(0.4, 0, b), seg=1)
    for y in (1.44, 1.80):
        cyl(0.84, y, 1.84, 0.13, 0.58, 'soot_steel', 0.016, n=26)
        cyl(0.84, y, 2.14, 0.095, 0.02, 'furnace_void', 0, n=22)
    for s in (-1, 1):
        hose([(s * 1.02, 0.96, 0.96), (s * 0.90, 0.40, 1.26), (s * 0.34, -0.20, 1.14)], 0.105)
        box(s * 1.34, 0.985, 0.96, 0.24, 0.05, 0.50, 'hazard_yellow', 0.014, seg=1)


# ------------------------------------------------------------- Gleba
def _plant(x, y, z, s, n=5, m='leaf', fruit=None):
    """Bush with broad rounded leaves and, if needed, fruit."""
    for ring, (q, tilt, k0) in enumerate(((1.0, -0.30, n), (0.66, -0.75, n - 1))):
        for k in range(k0):
            a = 2 * PI * k / k0 + x + ring * 0.6
            pts = [(0.02 + 0.17 * (1 - math.cos(t)), 0.105 * math.sin(t)) for t in [2 * PI * i / 12 for i in range(12)]]
            o = poly([(px * s * q, py * s * q) for px, py in pts], 0, 0.022 * s, m, 0.006, rot=(0, tilt, a), seg=1)
            o.location = (x, y, z + ring * 0.05 * s)
    if fruit:
        for k in range(3):
            a = 2 * PI * k / 3 + 0.4 + y
            sph(x + 0.13 * s * math.cos(a), y + 0.13 * s * math.sin(a), z + 0.17 * s, 0.075 * s, fruit)


def biochamber():
    """Glass bioreactor: green broth under a dome, root pipes around it."""
    cham(0, 0, 0.10, 2.86, 2.86, 0.20, 0.60, 'cast_iron', 0.030)
    cyl(0, 0, 0.42, 1.24, 0.50, 'bio_green', 0.060, r2=1.10, n=40)
    tor(0, 0, 0.70, 1.06, 0.085, 'brass', N=56, Q=12)
    cyl(0, 0, 0.72, 0.98, 0.05, 'goo', 0, n=48)
    for x, y, r in ((0.30, 0.25, 0.16), (-0.34, -0.05, 0.21), (0.12, -0.42, 0.13), (-0.05, 0.50, 0.12), (0.55, -0.20, 0.10)):
        sph(x, y, 0.74, r, 'bio_green', (1, 1, 0.7))
    _plant(-0.10, 0.10, 0.80, 1.35, 6)
    for k in range(4):  # dome ribs
        a = k * PI / 4
        pts = [(1.05 * math.cos(b) * math.cos(a), 1.05 * math.cos(b) * math.sin(a), 0.70 + 0.86 * math.sin(b)) for b in [PI * i / 10 for i in range(11)]]
        tube(pts, 0.034, 'brass')
    cyl(0, 0, 1.58, 0.17, 0.10, 'brass', 0.016, n=28)
    for k in range(6):
        a = k * PI / 3 + PI / 6
        c, s = math.cos(a), math.sin(a)
        hose([(1.02 * c, 1.02 * s, 0.62), (1.26 * c, 1.26 * s, 0.56), (1.32 * c, 1.32 * s, 0.22)], 0.095, 'bio_green')
    for sx in (-1, 1):
        cyl(sx * 1.12, -1.10, 0.50, 0.21, 0.62, 'hull_white', 0.024, n=28)
        cyl(sx * 1.12, -1.10, 0.52, 0.215, 0.22, 'goo', 0, n=28)


def biolab():
    """Greenhouse laboratory: glass octagon with plants, a microscope and flasks on the roof."""
    deck(4.86, 4.86, 'bio_green')
    cyl(0, 0, 0.62, 2.02, 0.66, 'hull_white', 0.050, n=8)
    cyl(0, 0, 0.98, 1.86, 0.06, 'bio_green', 0.012, n=8)
    for k in range(8):
        a = k * PI / 4 + PI / 8
        x, y = 1.42 * math.cos(a), 1.42 * math.sin(a)
        cyl(x, y, 1.10, 0.27, 0.22, 'firebrick', 0.022, r2=0.32, n=24)
        cyl(x, y, 1.21, 0.27, 0.02, 'pit_dark', 0, n=24)
        _plant(x, y, 1.22, 0.95, 5, fruit=('batt_red', 'belt_yellow', None)[k % 3])
        box(1.90 * math.cos(a - PI / 8) , 1.90 * math.sin(a - PI / 8), 0.62, 0.05, 0.70, 0.30, 'acc_cyan', 0.010, rot=(0, 0, a - PI / 8), seg=1)
    # large flask with broth in the center
    cyl(0, 0, 1.14, 0.88, 0.28, 'factorio_steel_body', 0.034, n=44)
    tor(0, 0, 1.28, 0.80, 0.060, 'brass', N=52, Q=10)
    cyl(0, 0, 1.70, 0.68, 0.84, 'goo', 0.0, r2=0.36, n=40)
    cyl(0, 0, 2.30, 0.24, 0.42, 'hull_white', 0.020, n=30)
    tor(0, 0, 2.52, 0.24, 0.050, 'hull_white', N=32, Q=10)
    for k in range(4):
        a = k * PI / 2 + PI / 4
        tube([(0.84 * math.cos(a), 0.84 * math.sin(a), 1.24), (0.60 * math.cos(a), 0.60 * math.sin(a), 1.90), (0.25 * math.cos(a), 0.25 * math.sin(a), 2.24)], 0.050, 'factorio_steel_body')
    for sx in (-1, 1):
        for sy in (-1, 1):
            cham(sx * 1.92, sy * 1.92, 0.60, 0.62, 0.62, 0.62, 0.10, 'hull_white', 0.030)
            sph(sx * 1.92, sy * 1.92, 0.98, 0.17, 'goo')


def agricultural_tower():
    """Harvester tower: tall mast with a boom and a grabber over the beds."""
    cham(0, 0, 0.10, 2.86, 2.86, 0.20, 0.30, 'cast_iron', 0.028)
    for sx in (-1, 1):
        for sy in (-1, 1):
            box(sx * 0.92, sy * 0.92, 0.26, 0.86, 0.86, 0.16, 'plank', 0.024)
            box(sx * 0.92, sy * 0.92, 0.35, 0.70, 0.70, 0.03, 'pit_dark', 0, seg=1)
            _plant(sx * 0.92, sy * 0.92, 0.38, 1.10, 6, fruit='batt_red' if sx * sy > 0 else 'belt_yellow')
    cyl(0, 0, 0.42, 0.52, 0.46, 'gunmetal', 0.034, n=36)
    cyl(0, 0, 1.36, 0.27, 1.60, 'bio_green', 0.024, r2=0.21, n=30)
    for z in (0.80, 1.30, 1.80):
        tor(0, 0, z, 0.26, 0.036, 'cast_iron', N=32, Q=8)
    cyl(0, 0, 2.20, 0.34, 0.22, 'hazard_yellow', 0.030, n=32)
    _beam((-0.70, 0.36, 2.30), (1.10, -0.60, 2.30), 0.20, 0.18, 'hazard_yellow')
    box(-0.66, 0.34, 2.24, 0.42, 0.42, 0.34, 'soot_steel', 0.030, rot=(0, 0, -0.49))
    tube([(1.02, -0.56, 2.24), (1.02, -0.56, 1.30)], 0.030, 'steel')
    cyl(1.02, -0.56, 1.22, 0.13, 0.16, 'gunmetal', 0.016, n=24)
    for k in range(3):
        a = k * 2 * PI / 3
        tube([(1.02 + 0.08 * math.cos(a), -0.56 + 0.08 * math.sin(a), 1.18), (1.02 + 0.28 * math.cos(a), -0.56 + 0.28 * math.sin(a), 1.00), (1.02 + 0.14 * math.cos(a), -0.56 + 0.14 * math.sin(a), 0.78)], 0.034, 'steel')
    sph(0, 0, 2.38, 0.12, 'goo')


def captive_spawner():
    """Living nest in a cage: fleshy cocoon with bone spikes, a steel hoop and drips."""
    deck(4.86, 4.86)
    for x, y, r, z in ((0, 0.1, 1.42, 0.80), (-1.05, 0.62, 0.72, 0.55), (1.10, 0.52, 0.78, 0.60), (0.62, -1.02, 0.74, 0.52), (-0.82, -0.92, 0.78, 0.55), (0.05, 1.30, 0.62, 0.62)):
        sph(x, y, z, r, 'flesh', (1, 1, 0.80))
    for x, y, r in ((0.10, -0.30, 0.42), (-0.62, 0.34, 0.24), (0.66, 0.42, 0.26), (0.16, 0.86, 0.20)):
        z = 0.80 + 1.12 * math.sqrt(max(0.05, 1 - (x * x + (y - 0.1) ** 2) / 2.0))
        tor(x, y, z, r, r * 0.30, 'flesh', rot=(0.15, 0.1 * x, 0), N=36, Q=10)
        cyl(x, y, z, r * 0.85, 0.04, 'goo' if r > 0.3 else 'furnace_void', 0, n=30)
    for k in range(9):
        a = k * 2 * PI / 9 + 0.2
        c, s = math.cos(a), math.sin(a)
        cyl(1.52 * c, 1.52 * s + 0.05, 1.02, 0.115, 0.92, 'bone', 0.006, axis=(-0.75 * s, 0.75 * c, 0), r2=0.010, n=16, seg=1)
    # containment cage
    tor(0, 0, 0.44, 2.06, 0.085, 'hazard_yellow', N=64, Q=10)
    for k in range(4):
        a = k * PI / 2 + PI / 4
        c, s = math.cos(a), math.sin(a)
        cham(2.02 * c, 2.02 * s, 0.62, 0.56, 0.56, 0.72, 0.10, 'soot_steel', 0.030)
        sph(2.02 * c, 2.02 * s, 1.06, 0.13, 'goo')
        hose([(1.92 * c, 1.92 * s, 0.98), (1.52 * c, 1.52 * s, 1.60), (0.92 * c, 0.92 * s + 0.08, 1.62)], 0.095)


# ------------------------------------------------------------- Fulgora, Aquilo, space
def recycler():
    """Shredder: funnel with two toothed shafts, output belt to the north."""
    box(0, 0, 0.10, 1.88, 3.88, 0.20, 'cast_iron', 0.028)
    cham(0, -0.46, 0.60, 1.76, 2.70, 0.82, 0.14, 'soot_steel', 0.040)
    cham(0, -0.62, 1.04, 1.72, 2.04, 0.18, 0.10, 'hazard_yellow', 0.030)
    box(0, -0.62, 1.06, 1.34, 1.66, 0.20, 'furnace_void', 0, seg=1)
    for s in (-1, 1):
        x = s * 0.33
        cyl(x, -0.62, 1.02, 0.16, 1.62, 'gunmetal', 0.010, axis='y', n=22)
        for j in range(7):
            y = -0.62 - 0.69 + j * 0.23 + (0.05 if s > 0 else -0.05)
            for q in range(6):
                b = q * PI / 3 + j * 0.35 * s
                box(x + 0.21 * math.sin(b), y, 1.02 + 0.21 * math.cos(b), 0.13, 0.115, 0.17, 'steel', 0.010, rot=(0, b, 0), seg=1)
    for s in (-1, 1):
        cyl(s * 0.93, -0.62, 0.70, 0.27, 0.08, 'factorio_steel_body', 0.014, axis='x', n=30)
        for y in (-1.50, 0.26):
            hex_bolt(s * 0.72, y, 1.14, r=0.055, h=0.04, m='steel')
    cham(0, 0.62, 0.86, 1.62, 0.46, 0.60, 0.08, 'foundry_terracotta', 0.030)
    for i in range(5):
        box(-0.52 + i * 0.26, 0.62, 1.18, 0.12, 0.34, 0.04, 'furnace_void', 0, seg=1)
    box(0, 1.40, 0.34, 1.10, 1.02, 0.24, 'soot_steel', 0.022)
    for i in range(7):
        box(0, 0.98 + i * 0.14, 0.47, 0.94, 0.11, 0.04, 'belt_tread', 0.008, seg=1)
    for s in (-1, 1):
        box(s * 0.56, 1.40, 0.46, 0.10, 1.04, 0.14, 'hazard_yellow', 0.014)
    for x, y, m in ((-0.24, 1.18, 'copper'), (0.18, 1.42, 'steel'), (-0.12, 1.66, 'iron_ore')):
        box(x, y, 0.55, 0.20, 0.16, 0.12, m, 0.030, rot=(0.1, 0.2, x * 3))


def crusher():
    """Jaw crusher for asteroids: a boulder between two plates, flywheels at the sides."""
    box(0, 0, 0.10, 1.90, 2.90, 0.20, 'gunmetal', 0.028)
    cham(0, 0, 0.50, 1.50, 2.70, 0.62, 0.12, 'hull_blue', 0.038)
    box(0, 0.10, 0.90, 1.24, 1.66, 0.22, 'soot_steel', 0.026)
    box(0, 0.10, 0.98, 1.02, 1.42, 0.14, 'furnace_void', 0, seg=1)
    for s in (-1, 1):
        box(0, 0.10 + s * 0.66, 1.08, 1.06, 0.24, 0.42, 'factorio_steel_body', 0.022, rot=(s * 0.30, 0, 0))
        for i in range(5):
            box(-0.42 + i * 0.21, 0.10 + s * 0.53, 1.08, 0.10, 0.09, 0.38, 'steel', 0.018, rot=(s * 0.30, 0, 0), seg=1)
    sph(0.0, 0.10, 1.12, 0.34, 'stone_grey', (1.1, 0.9, 0.9))
    sph(0.26, 0.22, 1.06, 0.20, 'stone_tan')
    sph(-0.28, -0.04, 1.06, 0.18, 'iron_ore')
    for s in (-1, 1):
        cyl(s * 0.86, 0.10, 0.76, 0.50, 0.12, 'gunmetal', 0.020, axis='x', n=40)
        cyl(s * 0.93, 0.10, 0.76, 0.34, 0.04, 'hazard_yellow', 0.010, axis='x', n=36)
        cyl(s * 0.95, 0.10, 0.76, 0.10, 0.08, 'steel', 0.012, axis='x', n=22)
    cham(0, -1.10, 0.96, 1.20, 0.44, 0.34, 0.07, 'hull_white', 0.028)
    for i in range(3):
        sph(-0.30 + i * 0.30, -1.16, 1.15, 0.055, ('led_green', 'belt_yellow', 'batt_red')[i])
    hazard_strip(0, -1.38, 0.24, 1.50, 0.12, count=8)
    box(0, 1.24, 0.72, 1.00, 0.34, 0.22, 'factorio_steel_body', 0.024, rot=(-0.3, 0, 0))


def heating_tower():
    """Heating tower: furnace at the bottom, heat fins around the shaft, a wide-mouthed chimney."""
    deck(2.86, 2.86)
    cyl(0, 0, 0.62, 1.10, 0.66, 'firebrick', 0.040, n=28)
    tor(0, 0, 0.94, 1.08, 0.070, 'cast_iron', N=52, Q=10)
    cyl(0, 0, 1.46, 0.80, 1.06, 'soot_steel', 0.030, r2=0.62, n=36)
    for k in range(12):
        a = k * PI / 6
        c, s = math.cos(a), math.sin(a)
        box(0.84 * c, 0.84 * s, 1.36, 0.42, 0.070, 0.80, 'copper', 0.014, rot=(0, 0, a), seg=1)
        box(0.90 * math.cos(a + PI / 12), 0.90 * math.sin(a + PI / 12), 1.06, 0.12, 0.26, 0.16, 'melt', 0, rot=(0, 0, a + PI / 12), seg=1)
    cyl(0, 0, 2.12, 0.64, 0.30, 'firebrick', 0.034, r2=0.78, n=32)
    tor(0, 0, 2.28, 0.72, 0.075, 'cast_iron', N=44, Q=10)
    cyl(0, 0, 2.25, 0.62, 0.04, 'melt', 0, n=40)
    box(0, -1.10, 0.56, 0.66, 0.22, 0.52, 'cast_iron', 0.030)
    box(0, -1.22, 0.54, 0.46, 0.02, 0.34, 'melt', 0, seg=1)
    for i in range(4):
        box(-0.15 + i * 0.10, -1.24, 0.54, 0.030, 0.03, 0.38, 'cast_iron', 0.004, seg=1)
    for s in (-1, 1):
        flanged_pipe([(s * 1.30, 0.60, 0.40), (s * 1.24, 0.40, 1.00), (s * 0.74, 0.20, 1.20)], 0.090, m='copper', flange_m='cast_iron')


def fusion_reactor():
    """Tokamak: ring chamber with plasma inside magnetic coils."""
    deck(5.86, 5.86, 'fusion_violet', 0.80)
    cyl(0, 0, 0.56, 2.46, 0.50, 'fusion_violet', 0.050, n=12)
    tor(0, 0, 1.02, 1.62, 0.46, 'plasma', N=80, Q=20)
    for k in range(12):
        a = k * PI / 6
        tor(1.62 * math.cos(a), 1.62 * math.sin(a), 1.02, 0.52, 0.125, 'hull_white' if k % 3 else 'hazard_yellow', rot=(PI / 2, 0, a), N=36, Q=10)
        b = a + PI / 12
        box(2.28 * math.cos(b), 2.28 * math.sin(b), 0.90, 0.22, 0.42, 0.34, 'soot_steel', 0.024, rot=(0, 0, b))
    cyl(0, 0, 1.10, 0.80, 1.00, 'factorio_steel_body', 0.040, n=44)
    for i in range(6):
        tor(0, 0, 0.80 + i * 0.15, 0.82, 0.050, 'copper_wire', N=52, Q=8)
    cyl(0, 0, 1.68, 0.62, 0.20, 'fusion_violet', 0.036, n=12)
    cyl(0, 0, 1.80, 0.34, 0.06, 'plasma', 0, n=36)
    tor(0, 0, 1.80, 0.37, 0.050, 'brass', N=40, Q=10)
    for sx in (-1, 1):
        for sy in (-1, 1):
            cham(sx * 2.38, sy * 2.38, 0.70, 0.76, 0.76, 0.84, 0.14, 'hull_white', 0.040)
            cyl(sx * 2.38, sy * 2.38, 1.16, 0.21, 0.12, 'arc_blue', 0.0, n=28)
            tor(sx * 2.38, sy * 2.38, 1.20, 0.23, 0.045, 'gunmetal', N=32, Q=8)


def fusion_generator():
    """MHD generator: plasma channel along the machine between copper windings."""
    deck(2.86, 4.86, 'fusion_violet', 0.40)
    box(0, 0, 0.62, 1.30, 4.40, 0.56, 'soot_steel', 0.036)
    box(0, 0, 0.94, 0.52, 4.30, 0.10, 'plasma', 0, seg=1)
    for i in range(6):
        y = -1.80 + i * 0.72
        box(0, y, 1.00, 1.10, 0.26, 0.22, 'hull_white', 0.030)
        for s in (-1, 1):
            box(s * 0.62, y, 0.74, 0.24, 0.30, 0.66, 'hull_white', 0.030)
    for s in (-1, 1):
        for y in (-1.30, 0.0, 1.30):
            cham(s * 1.10, y, 0.60, 0.50, 1.06, 0.50, 0.08, 'fusion_violet', 0.030)
            for j in range(5):
                tor(s * 1.10, y - 0.36 + j * 0.18, 0.88, 0.17, 0.050, 'copper_wire', rot=(PI / 2, 0, 0), N=28, Q=8)
            cyl(s * 1.10, y, 0.88, 0.11, 0.98, 'gunmetal', 0.010, axis='y', n=20)
    cyl(0, 0, 1.18, 0.30, 0.16, 'brass', 0.024, n=32)
    cyl(0, 0, 1.27, 0.20, 0.03, 'arc_blue', 0, n=28)


def lightning_rod():
    cham(0, 0, 0.09, 0.84, 0.84, 0.18, 0.18, 'cast_iron', 0.022)
    cyl(0, 0, 0.30, 0.25, 0.26, 'soot_steel', 0.020, r2=0.18, n=28)
    for i in range(5):
        cyl(0, 0, 0.50 + i * 0.13, 0.17 - i * 0.012, 0.065, 'ceramic_brown', 0.018, n=28)
    cyl(0, 0, 1.52, 0.058, 1.00, 'copper', 0.006, r2=0.030, n=18)
    tor(0, 0, 1.44, 0.22, 0.034, 'brass', N=36, Q=8)
    for k in range(4):
        a = k * PI / 2 + PI / 4
        tube([(0.04 * math.cos(a), 0.04 * math.sin(a), 1.30), (0.22 * math.cos(a), 0.22 * math.sin(a), 1.44), (0.30 * math.cos(a), 0.30 * math.sin(a), 1.76)], 0.020, 'copper')
    sph(0, 0, 2.04, 0.085, 'arc_blue')
    for sx in (-1, 1):
        hex_bolt(sx * 0.30, -0.30, 0.19, r=0.035, h=0.03, m='steel')


def lightning_collector():
    cham(0, 0, 0.10, 1.88, 1.88, 0.20, 0.30, 'cast_iron', 0.028)
    cyl(0, 0, 0.44, 0.70, 0.50, 'hull_blue', 0.040, n=36)
    for k in range(4):
        a = k * PI / 2 + PI / 4
        x, y = 0.68 * math.cos(a), 0.68 * math.sin(a)
        for i in range(3):
            cyl(x, y, 0.32 + i * 0.13, 0.17 - i * 0.02, 0.07, 'ceramic_brown', 0.016, n=24)
        tube([(x, y, 0.66), (x * 0.9, y * 0.9, 1.34), (x * 0.34, y * 0.34, 1.94)], 0.052, 'copper')
        sph(x, y, 0.70, 0.085, 'brass')
    for i in range(7):
        tor(0, 0, 0.78 + i * 0.095, 0.40 - i * 0.012, 0.050, 'copper_wire', N=44, Q=8)
    cyl(0, 0, 1.10, 0.32, 0.90, 'soot_steel', 0.012, n=30)
    tor(0, 0, 1.98, 0.42, 0.105, 'factorio_steel_body', N=48, Q=14)
    cyl(0, 0, 1.98, 0.38, 0.07, 'gunmetal', 0.012, n=36)
    cyl(0, 0, 2.30, 0.050, 0.60, 'copper', 0.006, r2=0.020, n=16)
    sph(0, 0, 2.62, 0.105, 'arc_blue')


def rail_support():
    """Elevated rail support: four sloped legs, a crossbeam with a rail on top."""
    for sx in (-1, 1):
        for sy in (-1, 1):
            cham(sx * 1.08, sy * 1.02, 0.14, 0.72, 0.72, 0.28, 0.12, 'concrete_pale', 0.034)
            _beam((sx * 1.06, sy * 1.00, 0.24), (sx * 0.62, sy * 0.72, 1.86), 0.30, 0.26, 'factorio_steel_body')
        _beam((sx * 0.98, -0.94, 0.54), (sx * 0.74, 0.80, 1.44), 0.10, 0.10, 'soot_steel')
        _beam((sx * 0.98, 0.94, 0.54), (sx * 0.74, -0.80, 1.44), 0.10, 0.10, 'soot_steel')
    box(0, 0, 1.96, 1.90, 2.30, 0.24, 'soot_steel', 0.036)
    for i in range(6):
        box(0, -0.92 + i * 0.368, 2.13, 1.84, 0.20, 0.12, 'plank', 0.018)
    for s in (-1, 1):
        box(s * 0.52, 0, 2.27, 0.10, 2.36, 0.13, 'steel', 0.018)
        box(s * 0.94, 0, 2.02, 0.05, 2.30, 0.16, 'hazard_yellow', 0.010, seg=1)


def _hull(w, d, z0, h, c, m='hull_white'):
    cham(0, 0, z0 + h / 2, w, d, h, c, m, 0.050)


def cargo_bay(cargo=False):
    """Cargo bay: hatch with leaves; the landing pad variant has output rollers."""
    _hull(3.88, 3.88, 0.0, 0.30, 0.50, 'gunmetal')
    _hull(3.66, 3.66, 0.26, 0.66, 0.46, 'hull_white' if not cargo else 'factorio_steel_body')
    cham(0, 0, 0.96, 2.70, 2.70, 0.12, 0.30, 'soot_steel', 0.022)
    for s in (-1, 1):
        box(s * 0.62, 0, 1.05, 1.16, 2.40, 0.12, 'hull_blue' if not cargo else 'foundry_terracotta', 0.028)
        for j in range(4):
            box(s * 0.62, -0.84 + j * 0.56, 1.125, 0.92, 0.10, 0.04, 'soot_steel', 0.010, seg=1)
        for y in (-1.0, 1.0):
            cyl(s * 1.36, y, 1.06, 0.10, 0.44, 'steel', 0.012, axis='y', n=20)
    box(0, 0, 1.10, 0.06, 2.42, 0.10, 'hazard_yellow', 0.008, seg=1)
    for sx in (-1, 1):
        for sy in (-1, 1):
            cyl(sx * 1.50, sy * 1.50, 0.98, 0.17, 0.14, 'gunmetal', 0.018, n=28)
            sph(sx * 1.50, sy * 1.50, 1.06, 0.095, 'acc_cyan' if not cargo else 'lamp_lit')
    if cargo:
        box(0, -1.66, 0.76, 2.30, 0.46, 0.20, 'soot_steel', 0.022)
        for i in range(8):
            cyl(-0.98 + i * 0.28, -1.68, 0.88, 0.085, 0.42, 'steel', 0.010, axis='y', n=20)


def platform_hub():
    """Platform hub: multi-tier hull, a bridge with windows, an antenna, docking nodes."""
    _hull(7.84, 7.84, 0.0, 0.40, 1.10, 'gunmetal')
    _hull(7.40, 7.40, 0.36, 0.70, 1.10, 'hull_white')
    for f in range(4):
        a = f * PI / 2
        c, s = math.cos(a), math.sin(a)
        for u in (-1.9, 0.0, 1.9):
            x, y = u * c + 3.66 * s, u * s - 3.66 * c
            box(x, y, 0.70, 1.30, 0.16, 0.46, 'soot_steel', 0.028, rot=(0, 0, a))
            box(x + 0.07 * s, y - 0.07 * c, 0.70, 0.96, 0.06, 0.24, 'hazard_yellow' if u else 'acc_cyan', 0.010, rot=(0, 0, a), seg=1)
    _hull(5.40, 5.40, 1.02, 0.56, 0.90, 'hull_blue')
    _hull(4.90, 4.90, 1.54, 0.10, 0.80, 'soot_steel')
    for sx in (-1, 1):
        for sy in (-1, 1):
            cyl(sx * 2.72, sy * 2.72, 1.24, 0.62, 0.50, 'hull_white', 0.040, n=36)
            sph(sx * 2.72, sy * 2.72, 1.48, 0.60, 'hull_white', (1, 1, 0.46))
            tor(sx * 2.72, sy * 2.72, 1.44, 0.62, 0.050, 'hull_blue', N=40, Q=8)
    # bridge
    cham(0, -0.70, 2.02, 2.90, 2.30, 0.90, 0.50, 'hull_white', 0.060)
    for i in range(5):
        box(-0.96 + i * 0.48, -1.86, 2.10, 0.38, 0.08, 0.40, 'acc_cyan', 0.014, seg=1)
    cham(0, -0.60, 2.54, 2.10, 1.50, 0.16, 0.36, 'hull_blue', 0.030)
    # cargo lock hatch
    cyl(0, 1.52, 1.66, 0.98, 0.16, 'factorio_steel_body', 0.030, n=52)
    tor(0, 1.52, 1.74, 0.92, 0.075, 'hazard_yellow', N=56, Q=10)
    for k in range(6):
        a = k * PI / 3
        poly([(0.0, 0.0), (0.80, -0.44), (0.80, 0.44)], 1.76, 0.05, 'soot_steel' if k % 2 else 'gunmetal', 0.010, loc=(0, 1.52), rot=(0, 0, a), seg=1)
    # communications dish
    cyl(1.96, 1.70, 1.90, 0.10, 0.70, 'gunmetal', 0.014, n=22)
    cyl(1.96, 1.66, 2.36, 0.56, 0.16, 'hull_white', 0.020, axis=(0.6, 0.2, 0), r2=0.30, n=40)
    cyl(1.90, 1.50, 2.52, 0.035, 0.46, 'steel', 0.004, axis=(0.6, 0.2, 0), n=12)
    for i in range(4):
        box(-1.98, 1.10 + i * 0.36, 1.74, 0.90, 0.22, 0.30, 'factorio_steel_body', 0.024)


def cargo_landing_pad():
    """Landing pad: marked target circle, beacons in the corners, a storehouse with side hatches."""
    _hull(7.84, 7.84, 0.0, 0.34, 0.90, 'gunmetal')
    _hull(7.50, 7.50, 0.30, 0.22, 0.84, 'concrete_pale')
    cyl(0, 0.40, 0.55, 2.76, 0.08, 'soot_steel', 0.016, n=80)
    tor(0, 0.40, 0.60, 2.60, 0.090, 'hazard_yellow', N=96, Q=8)
    tor(0, 0.40, 0.60, 1.50, 0.060, 'mark', N=80, Q=8)
    for k in range(8):
        a = k * PI / 4
        box(2.06 * math.cos(a), 0.40 + 2.06 * math.sin(a), 0.61, 0.70, 0.16, 0.04, 'mark', 0.006, rot=(0, 0, a), seg=1)
    box(0, 0.40, 0.61, 0.30, 1.60, 0.04, 'mark', 0.006, seg=1)
    box(0, 0.40, 0.61, 1.60, 0.30, 0.04, 'mark', 0.006, seg=1)
    for sx in (-1, 1):
        for sy in (-1, 1):
            x, y = sx * 3.10, sy * 3.10
            cham(x, y, 0.72, 0.96, 0.96, 0.50, 0.18, 'hull_blue', 0.040)
            cyl(x, y, 1.24, 0.13, 0.64, 'gunmetal', 0.016, n=24)
            sph(x, y, 1.62, 0.20, 'lamp_lit')
            tor(x, y, 1.52, 0.20, 0.036, 'hazard_yellow', N=32, Q=8)
    cham(0, -3.06, 0.86, 4.20, 1.04, 0.72, 0.16, 'factorio_steel_body', 0.044)
    for i in range(4):
        x = -1.50 + i * 1.0
        box(x, -3.60, 0.82, 0.72, 0.08, 0.46, 'soot_steel', 0.018)
        for j in range(3):
            box(x, -3.65, 0.70 + j * 0.13, 0.62, 0.04, 0.05, 'hazard_yellow' if j % 2 else 'gunmetal', 0.006, seg=1)
        box(x, -3.06, 1.24, 0.74, 0.72, 0.06, 'hull_blue', 0.016)


def asteroid_collector():
    """Asteroid collector: open maw with petals to the north, storage at the back."""
    cham(0, -0.60, 0.40, 2.70, 1.60, 0.70, 0.24, 'hull_white', 0.050)
    cham(0, -0.66, 0.80, 2.10, 1.10, 0.14, 0.16, 'hull_blue', 0.026)
    for x in (-0.60, 0.0, 0.60):
        cyl(x, -0.66, 0.92, 0.23, 0.14, 'gunmetal', 0.018, n=32)
        cyl(x, -0.66, 1.00, 0.17, 0.02, 'acc_cyan', 0, n=28)
    # funnel opening to the north and four curved claws around it
    cyl(0, 0.52, 0.70, 1.08, 0.86, 'factorio_steel_body', 0.0, axis='y', r2=0.66, n=48)
    cyl(0, 0.955, 0.70, 0.98, 0.02, 'furnace_void', 0, axis='y', n=48)
    tor(0, 0.95, 0.70, 1.05, 0.085, 'hazard_yellow', rot=(PI / 2, 0, 0), N=60, Q=10)
    for k in range(4):
        a = k * PI / 2 + PI / 4
        c, s = math.cos(a), math.sin(a)
        tube([(1.05 * c, 0.80, 0.70 + 1.05 * s), (1.24 * c, 1.10, 0.70 + 1.16 * s), (1.02 * c, 1.42, 0.70 + 0.94 * s)], 0.095, 'gunmetal')
        cyl(0.86 * c, 1.50, 0.70 + 0.78 * s, 0.10, 0.34, 'steel', 0.006, axis=tuple(Vector((-c, 0.35, -s)).to_track_quat('Z', 'Y').to_euler()), r2=0.015, n=18, seg=1)
    sph(0.18, 1.06, 0.80, 0.34, 'stone_grey', (1.1, 0.9, 0.9))
    sph(-0.36, 1.02, 0.52, 0.20, 'iron_ore')
    for s in (-1, 1):
        cyl(s * 1.18, 0.16, 0.42, 0.15, 0.80, 'steel', 0.016, axis='y', n=24)
        cham(s * 1.20, -0.60, 0.40, 0.30, 1.00, 0.46, 0.08, 'soot_steel', 0.024)


def thruster():
    """Platform thruster: combustion chamber, nozzle bell to the south, blue flame."""
    cham(0, 1.72, 0.46, 3.70, 1.40, 0.90, 0.26, 'hull_white', 0.056)
    cham(0, 1.76, 0.98, 2.90, 0.96, 0.16, 0.18, 'hull_blue', 0.028)
    for s in (-1, 1):
        cyl(s * 1.02, 1.76, 1.14, 0.40, 0.90, 'factorio_steel_body', 0.040, axis='x', n=36)
        tor(s * 1.02, 1.76, 1.14, 0.41, 0.045, 'copper', rot=(0, PI / 2, 0), N=40, Q=8)
    cyl(0, 0.86, 0.96, 0.66, 0.80, 'gunmetal', 0.040, axis='y', n=44)
    for y in (0.62, 0.86, 1.10):
        tor(0, y, 0.96, 0.68, 0.055, 'copper', rot=(PI / 2, 0, 0), N=48, Q=8)
    # bell: cones widening to the south
    prof = [(0.44, 0.44), (0.62, 0.20), (0.92, -0.20), (1.16, -0.66), (1.32, -1.14), (1.40, -1.60)]
    for (r0, y0), (r1, y1) in zip(prof, prof[1:]):
        cyl(0, (y0 + y1) / 2, 0.96, r0, abs(y1 - y0) + 0.01, 'soot_steel', 0.0, axis=(PI / 2, 0, 0), r2=r1, n=56, seg=1)
        tor(0, y1, 0.96, r1, 0.045, 'factorio_steel_body', rot=(PI / 2, 0, 0), N=60, Q=8)
    cyl(0, -1.62, 0.96, 1.30, 0.03, 'furnace_void', 0, axis='y', n=52)
    cyl(0, -1.66, 0.96, 1.02, 0.03, 'arc_blue', 0, axis='y', n=48)
    cyl(0, -1.70, 0.96, 0.56, 0.03, 'hull_white', 0, axis='y', n=40)
    for k in range(8):
        a = k * PI / 8
        tube([(0.68 * math.cos(a), 0.50, 0.96 + 0.68 * math.sin(a)), (1.00 * math.cos(a), -0.20, 0.96 + 1.00 * math.sin(a)), (1.42 * math.cos(a), -1.20, 0.96 + 1.38 * math.sin(a))], 0.035, 'copper')
    for s in (-1, 1):
        flanged_pipe([(s * 1.50, 1.30, 0.80), (s * 1.46, 0.60, 1.00), (s * 0.70, 0.40, 1.06)], 0.130, m='factorio_steel_body', flange_m='cast_iron')


def registry():
    from hq_batch_05_14 import build_medium_electric_pole, build_chemical_plant, build_oil_refinery, build_lab, build_beacon, build_storage_tank
    from hq_batch_15_24 import build_electric_mining_drill, build_substation, build_solar_panel, build_accumulator, build_roboport, build_pump, build_boiler
    from hq_batch_25_34 import (build_steam_engine, build_steam_turbine, build_nuclear_reactor, build_heat_exchanger, build_centrifuge, build_pumpjack,
                                build_offshore_pump, build_big_electric_pole, build_small_electric_pole, build_rocket_silo)
    d = lambda fn, H, dirs=1, **k: dict(fn=fn, H=H, dirs=dirs, **k)
    lime = {'arm_lime_green': 'factorio_ochre_paint'}
    P = {f'assembling-machine-{t}': d(lambda t=t: assembler(t), 1.8, 4 if t > 1 else 1, alias=lime, ports=1) for t in (1, 2, 3)}
    P.update({
        'stone-furnace': d(stone_furnace, 1.4), 'steel-furnace': d(steel_furnace, 1.3, zs=0.70), 'electric-furnace': d(electric_furnace, 1.7, zs=0.78),
        'arithmetic-combinator': d(lambda: combinator('arithmetic', 'combinator_blue'), 0.6, 4),
        'decider-combinator': d(lambda: combinator('decider', 'combinator_yellow'), 0.6, 4),
        'selector-combinator': d(lambda: combinator('selector', 'combinator_green'), 0.6, 4),
        'constant-combinator': d(lambda: combinator('constant', 'combinator_red'), 0.6, 4),
        'small-lamp': d(small_lamp, 0.6), 'burner-mining-drill': d(burner_drill, 1.7, 4), 'big-mining-drill': d(big_mining_drill, 2.2, 4, ports=1),
        'foundry': d(foundry, 2.8, 4, ports=1), 'electromagnetic-plant': d(electromagnetic_plant, 2.2, 4, ports=1), 'cryogenic-plant': d(cryogenic_plant, 3.3, 4, ports=1),
        'biochamber': d(biochamber, 1.7, 4, ports=1), 'biolab': d(biolab, 2.6), 'agricultural-tower': d(agricultural_tower, 2.6), 'captive-biter-spawner': d(captive_spawner, 2.2),
        'recycler': d(recycler, 1.4, 4), 'crusher': d(crusher, 1.5, 4), 'heating-tower': d(heating_tower, 2.4),
        'fusion-reactor': d(fusion_reactor, 2.0, 4, ports=1), 'fusion-generator': d(fusion_generator, 1.4, 4, ports=1),
        'lightning-rod': d(lightning_rod, 2.2), 'lightning-collector': d(lightning_collector, 2.8), 'rail-support': d(rail_support, 2.4),
        'space-platform-hub': d(platform_hub, 3.0), 'cargo-bay': d(cargo_bay, 1.3), 'landing-pad-unloading-bay': d(lambda: cargo_bay(True), 1.3),
        'cargo-landing-pad': d(cargo_landing_pad, 1.9), 'asteroid-collector': d(asteroid_collector, 1.6, 4, iturn=math.pi - 0.45), 'thruster': d(thruster, 2.5, 4),
        'medium-electric-pole': d(build_medium_electric_pole, 3.4), 'big-electric-pole': d(build_big_electric_pole, 4.6), 'small-electric-pole': d(build_small_electric_pole, 3.0),
        'substation': d(build_substation, 3.4), 'chemical-plant': d(build_chemical_plant, 2.6, 4), 'oil-refinery': d(build_oil_refinery, 4.0, 4),
        'lab': d(build_lab, 1.8), 'beacon': d(build_beacon, 2.2), 'storage-tank': d(build_storage_tank, 2.2, 4), 'electric-mining-drill': d(electric_drill, 1.5, 4),
        'solar-panel': d(build_solar_panel, 0.9), 'accumulator': d(build_accumulator, 1.7, zs=0.74), 'roboport': d(build_roboport, 2.4), 'pump': d(build_pump, 1.2, 4),
        'boiler': d(build_boiler, 2.4, 4), 'heat-exchanger': d(build_heat_exchanger, 2.4, 4), 'steam-engine': d(build_steam_engine, 2.4, 4), 'steam-turbine': d(build_steam_turbine, 2.6, 4),
        'nuclear-reactor': d(build_nuclear_reactor, 2.6), 'centrifuge': d(build_centrifuge, 2.4), 'pumpjack': d(build_pumpjack, 3.2, 4, alias={'pumpjack_green': 'bio_green'}), 'offshore-pump': d(build_offshore_pump, 1.4, 4, mx=0.8),
        'rocket-silo': d(build_rocket_silo, 2.0),
    })
    return P
