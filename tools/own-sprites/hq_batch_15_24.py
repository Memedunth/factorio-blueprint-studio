# Batch Pairs #15 - #24 (Factorio-faithful hand-painted 3D industrial style)
# Usage: blender --background --python hq_batch_15_24.py -- all
#    or: blender --background --python hq_batch_15_24.py -- 15,17,22
import math
import os
import sys
import time

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import bpy
import bmesh
from mathutils import Vector
import hq_kit as hk
from hq_kit import (
    box, cyl, sph, tor, poly, cham, tapered_frustum, cut, tube,
    hex_bolt, rivet, flanged_pipe, hazard_strip,
)

BASE_OUT = os.path.join(os.path.dirname(os.path.abspath(__file__)), 'out', 'hq')


def parse_only():
    if '--' not in sys.argv:
        return None
    a = sys.argv[sys.argv.index('--') + 1:]
    if not a or a[0] == 'all':
        return None
    return {int(x) for x in a[0].split(',') if x.strip().isdigit()}


def _det_disp(p, seed):
    # Strictly deterministic faceted rock displacement (no random/Date)
    s1 = math.sin(p.x * 4.7 + seed * 1.3) * math.cos(p.y * 5.3 - seed * 0.9)
    s2 = math.sin(p.z * 6.1 + p.x * 3.1 + seed * 2.1)
    s3 = math.cos(p.y * 7.4 - p.z * 4.9 + seed * 0.5)
    return 0.84 + 0.16 * s1 + 0.11 * s2 + 0.08 * s3


def _make_ore_chunk(cx, cy, cz, rx, ry, rz, m, seed):
    bm = bmesh.new()
    bmesh.ops.create_icosphere(bm, subdivisions=3, radius=1.0)
    for v in bm.verts:
        d = _det_disp(v.co, seed)
        # Flatten bottom slightly so chunks feel heavy and grounded
        vz = v.co.z * (0.72 if v.co.z < 0 else 1.0)
        v.co = Vector((v.co.x * rx * d, v.co.y * ry * d, vz * rz * d))
    bmesh.ops.recalc_face_normals(bm, faces=bm.faces)
    me = bpy.data.meshes.new('ore')
    bm.to_mesh(me)
    bm.free()
    o = hk.link(me, 'ore', m, (cx, cy, cz), (seed * 0.25, seed * 0.18, seed * 0.9), 0.0)
    return o


def build_ore_cluster(mat, seed):
    specs = [
        (-0.46,  0.34, 0.28, 0.36, 0.32, 0.30, seed + 1.1),
        ( 0.36,  0.36, 0.24, 0.33, 0.30, 0.26, seed + 2.7),
        (-0.40, -0.34, 0.20, 0.25, 0.24, 0.22, seed + 4.3),
        ( 0.22, -0.34, 0.30, 0.42, 0.34, 0.30, seed + 5.9),
    ]
    for cx, cy, cz, rx, ry, rz, sd in specs:
        _make_ore_chunk(cx, cy, cz, rx, ry, rz, mat, sd)


def _add_valve_wheel(x, y, z, r=0.11, axis='y', m='valve_red'):
    rot = {'z': (0, 0, 0), 'x': (0, math.pi / 2, 0), 'y': (math.pi / 2, 0, 0)}[axis]
    tor(x, y, z, r, r * 0.24, m, rot=rot, N=18, Q=8)
    cyl(x, y, z, r * 0.32, r * 0.40, 'cast_iron', 0.005, axis=axis, n=12, seg=1)
    box(x, y, z, r * 1.9, r * 0.16, r * 0.16, m, 0.003, rot=rot, seg=1)
    box(x, y, z, r * 0.16, r * 1.9, r * 0.16, m, 0.003, rot=rot, seg=1)


def _add_gear_ring(cx, cy, cz, r_out, thickness, n_teeth=10, m='steel', rot=(0, 0, 0)):
    pts = []
    r_in = r_out * 0.78
    step = 2 * math.pi / n_teeth
    for i in range(n_teeth):
        a0 = i * step
        pts.append((r_in * math.cos(a0), r_in * math.sin(a0)))
        pts.append((r_out * math.cos(a0 + step * 0.18), r_out * math.sin(a0 + step * 0.18)))
        pts.append((r_out * math.cos(a0 + step * 0.44), r_out * math.sin(a0 + step * 0.44)))
        pts.append((r_in * math.cos(a0 + step * 0.62), r_in * math.sin(a0 + step * 0.62)))
    poly(pts, cz, thickness, m, b=0.005, loc=(cx, cy), rot=rot, seg=1)


# ============================================================
# PAIR #15: stone-furnace (2x2) + stone-brick
# ============================================================
def build_stone_furnace():
    # Iconic Factorio sharply tapered 4-sided rough-hewn dark charcoal & mossy-ochre pyramid kiln
    cham(0, 0, 0.05, 1.82, 1.82, 0.10, 0.16, 'stone_kiln_dark', 0.020, seg=2)
    # Truncated 4-sided pyramid masonry core (1.74x1.74 -> 0.78x0.78, z = 0.08 .. 1.26)
    tapered_frustum(0.08, 1.26, 1.74, 1.74, 0.78, 0.78, c0=0.14, c1=0.06, m='stone_kiln_dark', b=0.020, seg=2)

    # 4 staggered courses of dark weathered stone & mossy-ochre blocks tilted along the pyramid slope
    z0, z1 = 0.10, 1.18
    w0, w1 = 0.84, 0.39
    slope_ang = math.atan2(w0 - w1, z1 - z0)  # inward tilt angle
    courses = [(0.20, 4), (0.46, 3), (0.72, 3), (0.98, 2)]
    for ci, (zc, n_side) in enumerate(courses):
        t = (zc - z0) / (z1 - z0)
        half_w = w0 + (w1 - w0) * t
        bw = (half_w * 1.82) / n_side
        bh = 0.24
        for side in range(4):
            ang = side * math.pi / 2 + math.pi / 2  # local -Y faces outward
            ca, sa = math.cos(ang), math.sin(ang)
            for k in range(n_side):
                u = -0.5 + (k + 0.5) / n_side
                off = u * half_w * 1.80 + (0.025 if (ci + k) % 2 else -0.025)
                # Leave space on south face (side == 3, ang == 2*pi -> outward (0, -1))
                if side == 3 and ci < 2 and abs(off) < 0.34:
                    continue
                lx = off * ca - (-half_w) * sa
                ly = off * sa + (-half_w) * ca
                # Outward normal tilts inward around local X by -slope_ang
                m_b = 'stone_kiln_moss' if (ci < 3 and (ci + k + side) % 2 == 0) else 'stone_kiln_dark'
                rot_b = (-slope_ang, 0.0, ang)
                box(lx, ly, zc, bw * 0.90, 0.14 + 0.02 * ((k + ci) % 2), bh * 0.88, m_b, 0.022, rot=rot_b, seg=2)

    # Corner stone quoins stabilizing the 4 sloping pyramid ridges
    for ci, (zc, _) in enumerate(courses):
        t = (zc - z0) / (z1 - z0)
        hw = w0 + (w1 - w0) * t
        for sx in (-1, 1):
            for sy in (-1, 1):
                box(sx * hw * 0.90, sy * hw * 0.90, zc, 0.19, 0.19, 0.22, 'stone_kiln_dark', 0.022, rot=(0, 0, math.pi / 4), seg=2)

    # Protruding front stone hearth portal on south face (deep dark mouth, subtle ember glow, lintel & doorstep)
    box(0, -0.82, 0.07, 0.90, 0.38, 0.12, 'stone_kiln_dark', 0.018, seg=2)
    box(0, -0.78, 0.34, 0.48, 0.34, 0.44, 'furnace_void', 0.0, seg=1)
    box(0, -0.80, 0.17, 0.42, 0.22, 0.07, 'ember_deep', 0.0, seg=1)
    for sx in (-1, 1):
        box(sx * 0.31, -0.78, 0.34, 0.18, 0.30, 0.48, 'stone_kiln_dark', 0.020, seg=2)
    box(0, -0.76, 0.62, 0.82, 0.30, 0.16, 'stone_kiln_dark', 0.022, seg=2)

    # Thick square beveled stone chimney rim & pitch-black hollow bore at top
    outer_sq = [(0.39, -0.39), (0.39, 0.39), (-0.39, 0.39), (-0.39, -0.39)]
    inner_sq = [(0.23, -0.23), (0.23, 0.23), (-0.23, 0.23), (-0.23, -0.23)]
    poly(outer_sq, 1.32, 0.16, 'stone_kiln_dark', b=0.022, hole=inner_sq, loc=(0, 0), seg=2)
    box(0, 0, 1.24, 0.48, 0.48, 0.08, 'furnace_void', 0.0, seg=1)


def build_stone_brick_icon():
    # Single weathered grey-beige chamfered rectangular stone block angled NE-SW
    ang = math.radians(32.0)
    box(0, 0, 0.28, 1.48, 0.92, 0.54, 'stone_grey', 0.075, rot=(0, 0, ang), seg=3)
    # Slight chipped tan stone strata patch integrated cleanly on top corner
    box(0.28, 0.16, 0.52, 0.52, 0.42, 0.04, 'stone_tan', 0.02, rot=(0, 0, ang + 0.08), seg=2)


# ============================================================
# PAIR #16: electric-mining-drill (3x3) + iron-ore
# ============================================================
def build_electric_mining_drill():
    # Heavy bolted 3x3 mining frame with hollow central pit & corner stabilizer feet
    outer = [(-1.38, -1.38), (1.38, -1.38), (1.38, 1.38), (-1.38, 1.38)]
    inner = [(-0.88, -0.88), (0.88, -0.88), (0.88, 0.88), (-0.88, 0.88)]
    poly(inner, 0.06, 0.10, 'furnace_void', b=0.0, loc=(0, 0), seg=1)
    poly(outer, 0.18, 0.34, 'cast_iron', b=0.022, hole=inner, loc=(0, 0), seg=2)

    # Corner heavy bolted stabilizer feet
    for sx in (-1, 1):
        for sy in (-1, 1):
            cham(sx * 1.18, sy * 1.18, 0.26, 0.62, 0.62, 0.48, 0.10, 'slate_steel_blue', 0.018, seg=2)
            hex_bolt(sx * 1.18, sy * 1.18, 0.52, r=0.045, h=0.036, m='steel')

    # Central dark pit housing a heavy ribbed conical steel drilling drum / auger
    cyl(0, -0.06, 0.34, 0.56, 0.56, 'soot_steel', 0.02, r2=0.34, n=24, seg=2)
    for rz, rr in ((0.18, 0.62), (0.34, 0.54), (0.50, 0.46), (0.64, 0.38)):
        _add_gear_ring(0, -0.06, rz, rr, 0.075, n_teeth=12, m='duct_steel')
    cyl(0, -0.06, 0.72, 0.24, 0.18, 'rust_iron', 0.016, n=20, seg=1)

    # Overhead arched yellow-and-gunmetal gantry bridge spanning E-W over drill drum
    for sx in (-1, 1):
        box(sx * 0.96, -0.06, 0.62, 0.28, 0.72, 0.68, 'gunmetal', 0.018, seg=2)
        box(sx * 0.96, -0.06, 0.96, 0.32, 0.66, 0.14, 'belt_yellow', 0.014, seg=2)
    box(0, -0.06, 1.02, 2.24, 0.58, 0.26, 'belt_yellow', 0.022, seg=2)
    cham(0, -0.06, 1.18, 1.24, 0.48, 0.16, 0.08, 'gunmetal', 0.016, seg=2)
    cyl(0, -0.06, 1.32, 0.26, 0.18, 'cast_iron', 0.014, n=22, seg=1)
    cyl(0, -0.06, 1.44, 0.14, 0.10, 'brass', 0.01, n=16, seg=1)
    hazard_strip(0, -0.35, 1.02, 1.56, 0.06, 0.032, count=8)

    # Twin side electric drive motors with copper coil wraps
    for sx in (-1, 1):
        cyl(sx * 1.14, -0.06, 0.66, 0.26, 0.86, 'slate_teal', 0.022, axis='y', n=24, seg=2)
        for ry in (-0.34, 0.22):
            cyl(sx * 1.14, ry, 0.66, 0.285, 0.09, 'copper', 0.01, axis='y', n=24, seg=1)
        cyl(sx * 1.14, -0.52, 0.66, 0.16, 0.10, 'cast_iron', 0.01, axis='y', n=18, seg=1)

    # North-facing sloped ore output chute with dark trough & hazard collar
    box(0, 1.08, 0.34, 0.88, 0.72, 0.28, 'cast_iron', 0.018, rot=(-0.18, 0, 0), seg=2)
    box(0, 1.10, 0.46, 0.66, 0.68, 0.10, 'furnace_void', 0.0, rot=(-0.18, 0, 0), seg=1)
    hazard_strip(0, 1.38, 0.34, 0.90, 0.10, 0.03, count=5)
    for sx in (-1, 1):
        box(sx * 0.40, 1.08, 0.48, 0.10, 0.74, 0.24, 'belt_yellow', 0.012, rot=(-0.18, 0, 0), seg=1)


def build_iron_ore_icon():
    build_ore_cluster('iron_ore', 1.0)


# ============================================================
# PAIR #17: substation (2x2) + copper-ore
# ============================================================
def build_substation():
    # Heavy bolted 2x2 concrete/iron plinth
    cham(0, 0, 0.07, 1.88, 1.88, 0.14, 0.24, 'cast_iron', 0.02, seg=2)
    cham(0, 0, 0.18, 1.66, 1.66, 0.12, 0.20, 'gunmetal', 0.016, seg=2)
    for sx in (-1, 1):
        for sy in (-1, 1):
            hex_bolt(sx * 0.76, sy * 0.76, 0.16, r=0.036, h=0.028, m='steel')

    # Lower ribbed transformer tank with cooling fins & side ceramic bushings
    cham(0, 0, 0.48, 1.34, 1.24, 0.56, 0.14, 'slate_steel_blue', 0.022, seg=2)
    for rx in (-0.48, -0.24, 0.0, 0.24, 0.48):
        box(rx, -0.66, 0.48, 0.07, 0.12, 0.44, 'gunmetal', 0.008, seg=1)
        box(rx, 0.66, 0.48, 0.07, 0.12, 0.44, 'gunmetal', 0.008, seg=1)
    for sx in (-1, 1):
        cyl(sx * 0.72, 0, 0.54, 0.14, 0.24, 'rust_iron', 0.01, axis='x', n=18, seg=1)
        for cy in (-0.28, 0.28):
            cyl(sx * 0.78, cy, 0.76, 0.055, 0.26, 'ceramic_brown', 0.006, n=14, seg=1)

    # Tall tapered open steel lattice pylon rising z = 0.72 .. 3.05
    z_bot, z_top = 0.72, 3.05
    r_bot, r_top = 0.56, 0.26
    for sx in (-1, 1):
        for sy in (-1, 1):
            tube([(sx * r_bot, sy * r_bot, z_bot), (sx * r_top, sy * r_top, z_top)], 0.038, 'gunmetal', smooth=False)
    levels = 4
    for i in range(levels):
        t0, t1 = i / levels, (i + 1) / levels
        za, zb = z_bot + (z_top - z_bot) * t0, z_bot + (z_top - z_bot) * t1
        ra, rb = r_bot + (r_top - r_bot) * t0, r_bot + (r_top - r_bot) * t1
        ca = [(-ra, -ra, za), (ra, -ra, za), (ra, ra, za), (-ra, ra, za)]
        cb = [(-rb, -rb, zb), (rb, -rb, zb), (rb, rb, zb), (-rb, rb, zb)]
        for k in range(4):
            kn = (k + 1) % 4
            tube([cb[k], cb[kn]], 0.024, 'cast_iron', smooth=False)
            tube([ca[k], cb[kn]], 0.018, 'oily_steel', smooth=False)
            tube([ca[kn], cb[k]], 0.018, 'oily_steel', smooth=False)

    # Mid copper busbar deck (z = 1.92)
    cham(0, 0, 1.92, 1.12, 0.72, 0.10, 0.08, 'cast_iron', 0.014, seg=2)
    for bx in (-0.36, 0.0, 0.36):
        cyl(bx, -0.22, 2.02, 0.042, 0.16, 'copper', 0.006, n=14, seg=1)

    # Broad upper H-frame crossarm crown with 6 tall ribbed ceramic insulators
    cham(0, 0, z_top + 0.06, 0.68, 0.68, 0.16, 0.10, 'cast_iron', 0.016, seg=2)
    for cy in (-0.22, 0.22):
        box(0, cy, z_top + 0.08, 1.66, 0.12, 0.12, 'gunmetal', 0.014, seg=2)
        for ix in (-0.68, 0.0, 0.68):
            cyl(ix, cy, z_top + 0.28, 0.056, 0.32, 'ceramic_brown', 0.008, n=18, seg=1)
            for rz in (z_top + 0.20, z_top + 0.28, z_top + 0.36):
                tor(ix, cy, rz, 0.072, 0.020, 'ceramic_brown', N=16, Q=8)
            cyl(ix, cy, z_top + 0.46, 0.038, 0.08, 'copper', 0.006, n=14, seg=1)
    # Copper jumper bus linking left-to-right insulators
    for cy in (-0.22, 0.22):
        tube([(-0.68, cy, z_top + 0.46), (0.0, cy, z_top + 0.46), (0.68, cy, z_top + 0.46)], 0.022, 'copper', smooth=False)


def build_copper_ore_icon():
    build_ore_cluster('copper_ore', 3.4)


# ============================================================
# PAIR #18: pipe (1x1, straight_vertical) + coal
# ============================================================
def build_pipe():
    # Horizontal N-S riveted industrial iron/steel pipe with end flange collars & saddle feet
    cyl(0, 0, 0.26, 0.22, 1.00, 'duct_steel', 0.012, axis='y', n=32, seg=2)
    # Bolted end flanges
    for sy in (-1, 1):
        cyl(0, sy * 0.45, 0.26, 0.30, 0.09, 'cast_iron', 0.014, axis='y', n=28, seg=2)
        for k in range(6):
            a = k * math.pi / 3
            hex_bolt(math.cos(a) * 0.25, sy * 0.40, 0.26 + math.sin(a) * 0.25, r=0.022, h=0.024, m='rust_iron', axis='y')
    # Central reinforcement band & low cast-iron saddle feet
    cyl(0, 0, 0.26, 0.25, 0.14, 'rust_iron', 0.014, axis='y', n=32, seg=2)
    for sy in (-0.28, 0.28):
        box(0, sy, 0.09, 0.50, 0.12, 0.18, 'cast_iron', 0.012, seg=1)


def build_coal_icon():
    build_ore_cluster('coal_black', 7.2)


# ============================================================
# PAIR #19: steel-chest (1x1) + stone
# ============================================================
def build_steel_chest():
    # Sturdy beveled steel strongbox with cast-iron corner brackets, recessed lid seam & brass clasp
    cham(0, 0, 0.05, 0.86, 0.80, 0.10, 0.08, 'cast_iron', 0.012, seg=2)
    cham(0, 0, 0.34, 0.82, 0.76, 0.48, 0.07, 'steel_beam', 0.018, seg=2)
    # Recessed dark lid seam
    cham(0, 0, 0.59, 0.80, 0.74, 0.04, 0.06, 'furnace_void', 0.0, seg=1)
    # Heavy domed/chamfered top lid
    cham(0, 0, 0.70, 0.84, 0.78, 0.19, 0.08, 'duct_steel', 0.022, seg=2)
    # Horizontal reinforcing iron ribs & corner brackets
    for rz in (0.20, 0.48):
        box(0, -0.39, rz, 0.76, 0.04, 0.055, 'gunmetal', 0.006, seg=1)
    for sx in (-1, 1):
        for sy in (-1, 1):
            box(sx * 0.38, sy * 0.35, 0.42, 0.12, 0.12, 0.72, 'cast_iron', 0.012, seg=1)
            hex_bolt(sx * 0.35, sy * 0.32, 0.81, r=0.022, h=0.018, m='oily_steel')
    # Central top ribs & brass lock clasp on front face
    for rx in (-0.20, 0.20):
        box(rx, 0, 0.805, 0.06, 0.66, 0.035, 'cast_iron', 0.006, seg=1)
    box(0, -0.405, 0.56, 0.16, 0.06, 0.16, 'brass', 0.010, seg=2)
    cyl(0, -0.44, 0.54, 0.032, 0.03, 'cast_iron', 0.004, axis='y', n=12, seg=1)


def build_stone_icon():
    build_ore_cluster('stone_tan', 11.4)


# ============================================================
# PAIR #20: solar-panel (3x3) + electric-engine-unit
# ============================================================
def build_solar_panel():
    # Low 3x3 cast-iron mounting frame + angled 4x4 cobalt photovoltaic cell grid
    cham(0, 0, 0.07, 2.86, 2.86, 0.14, 0.20, 'cast_iron', 0.018, seg=2)
    # Rear steel inverter & junction box
    cham(0, 0.92, 0.26, 1.36, 0.44, 0.34, 0.06, 'gunmetal', 0.014, seg=2)
    # Support brace struts under tilted panel
    for sx in (-1.0, 0.0, 1.0):
        box(sx, -0.82, 0.22, 0.16, 0.26, 0.28, 'rust_iron', 0.012, seg=1)
        box(sx, 0.78, 0.38, 0.16, 0.28, 0.58, 'rust_iron', 0.012, seg=1)

    # Tilted solar array plane (pitched toward south camera by +0.16 rad around X)
    tilt = 0.16
    ct, st = math.cos(tilt), math.sin(tilt)
    z0 = 0.52

    def panel_pt(lx, ly, lz=0.0):
        return (lx, ly * ct - lz * st, z0 + ly * st + lz * ct)

    # Outer heavy aluminum/steel bezel frame
    box(*panel_pt(0, 0, -0.04), 2.74, 2.66, 0.10, 'duct_steel', 0.016, rot=(tilt, 0, 0), seg=2)
    # Dark backing substrate
    box(*panel_pt(0, 0, 0.015), 2.58, 2.50, 0.04, 'cast_iron', 0.0, rot=(tilt, 0, 0), seg=1)

    # 4x4 grid of deep glossy cobalt-blue photovoltaic cells separated by crisp steel mullions
    n_cells = 4
    span_x, span_y = 2.50, 2.42
    step_x, step_y = span_x / n_cells, span_y / n_cells
    for ix in range(n_cells):
        for iy in range(n_cells):
            cx = -span_x / 2 + (ix + 0.5) * step_x
            cy = -span_y / 2 + (iy + 0.5) * step_y
            box(*panel_pt(cx, cy, 0.042), step_x * 0.87, step_y * 0.87, 0.028, 'solar_cell_blue', 0.005, rot=(tilt, 0, 0), seg=1)
            # Subtle silver micro-busbars across each cell
            for bx in (-step_x * 0.16, step_x * 0.16):
                box(*panel_pt(cx + bx, cy, 0.058), 0.018, step_y * 0.84, 0.008, 'duct_steel', 0.0, rot=(tilt, 0, 0), seg=1)

    # Raised metallic frame divider strips
    for i in range(n_cells + 1):
        gx = -span_x / 2 + i * step_x
        gy = -span_y / 2 + i * step_y
        box(*panel_pt(gx, 0, 0.048), 0.055, 2.52, 0.036, 'duct_steel', 0.006, rot=(tilt, 0, 0), seg=1)
        box(*panel_pt(0, gy, 0.048), 2.60, 0.055, 0.036, 'duct_steel', 0.006, rot=(tilt, 0, 0), seg=1)


def build_electric_engine_unit_icon():
    # Iconic Factorio cylindrical electric motor angled NE-SW with twin bold red rings & longitudinal cooling fins
    ang = math.radians(38.0)
    ca, sa = math.cos(ang), math.sin(ang)
    rot = (0, 0, ang)

    def local(lx, ly, lz):
        return (lx * ca - ly * sa, lx * sa + ly * ca, lz)

    # Bolted flat mounting foot pad under motor (visible bottom-right)
    box(*local(0.02, -0.10, 0.09), 0.88, 0.98, 0.12, 'gunmetal', 0.018, rot=rot, seg=2)
    for bx in (-0.28, 0.30):
        hex_bolt(*local(bx, -0.46, 0.165), r=0.042, h=0.032, m='steel_beam')

    # Main horizontal steel motor barrel along local X (front shaft toward -X bottom-left)
    cyl(*local(0.0, 0.0, 0.56), 0.44, 0.96, 'gunmetal', 0.024, axis=(0, math.pi / 2, ang), n=32, seg=2)
    # Rear rounded endbell
    sph(*local(0.46, 0.0, 0.56), 0.42, 'cast_iron', (0.48, 1.0, 1.0))

    # 2 bold Factorio red stator collar rings framing both ends!
    for rx in (-0.42, 0.40):
        tor(*local(rx, 0.0, 0.56), 0.44, 0.068, 'batt_red', rot=(0, math.pi / 2, ang), N=32, Q=12)

    # Longitudinal brushed-steel cooling fins around lower & side flanks
    for k in range(12):
        a = k * (2 * math.pi / 12)
        if math.sin(a) > 0.52:
            continue  # Leave clean top plate zone
        fy, fz = math.cos(a) * 0.46, 0.56 + math.sin(a) * 0.46
        box(*local(-0.01, fy, fz), 0.72, 0.06, 0.075, 'steel_beam', 0.008, rot=(a, 0, ang), seg=1)

    # Riveted smooth brushed-steel top nameplate curved shield
    box(*local(0.0, 0.0, 0.98), 0.68, 0.52, 0.075, 'steel_beam', 0.016, rot=rot, seg=2)
    for bx in (-0.24, 0.24):
        for by in (-0.18, 0.18):
            hex_bolt(*local(bx, by, 1.03), r=0.032, h=0.026, m='cast_iron')

    # Front stepped bearing housing & gleaming hollow drive shaft jutting bottom-left
    cyl(*local(-0.54, 0.0, 0.56), 0.30, 0.16, 'cast_iron', 0.018, axis=(0, math.pi / 2, ang), n=24, seg=2)
    cyl(*local(-0.68, 0.0, 0.56), 0.115, 0.22, 'chrome', 0.010, axis=(0, math.pi / 2, ang), n=20, seg=1)
    cyl(*local(-0.79, 0.0, 0.56), 0.06, 0.03, 'furnace_void', 0.0, axis=(0, math.pi / 2, ang), n=16)


# ============================================================
# PAIR #21: accumulator (2x2) + flying-robot-frame
# ============================================================
def build_accumulator():
    # Heavy 2x2 bolted octagonal base with corner copper lugs
    cham(0, 0, 0.07, 1.88, 1.88, 0.14, 0.30, 'cast_iron', 0.02, seg=2)
    cham(0, 0, 0.17, 1.66, 1.66, 0.10, 0.24, 'gunmetal', 0.016, seg=2)

    # 2x2 cluster of tall vertical ribbed capacitor banks with glowing cyan charge slits
    for sx in (-1, 1):
        for sy in (-1, 1):
            cx, cy = sx * 0.42, sy * 0.42
            cyl(cx, cy, 0.68, 0.36, 0.96, 'slate_steel_blue', 0.024, n=28, seg=2)
            for rz in (0.34, 0.68, 1.02):
                cyl(cx, cy, rz, 0.39, 0.075, 'copper', 0.010, n=28, seg=1)
            # Glowing vertical charge indicator bar on front faces
            if sy < 0:
                box(cx, cy - 0.365, 0.68, 0.11, 0.05, 0.56, 'acc_cyan', 0.008, seg=1)
            # Corner copper ground lug cable
            tube([(sx * 0.72, sy * 0.72, 0.20), (sx * 0.66, sy * 0.66, 0.38), (cx + sx * 0.22, cy + sy * 0.22, 0.38)], 0.032, 'copper')

    # Top heavy cast-iron busbar frame + 4 ribbed ceramic insulators + central dome
    cham(0, 0, 1.22, 1.38, 1.38, 0.14, 0.24, 'cast_iron', 0.018, seg=2)
    for sx in (-1, 1):
        for sy in (-1, 1):
            cyl(sx * 0.42, sy * 0.42, 1.48, 0.085, 0.38, 'ceramic_brown', 0.010, n=18, seg=1)
            for rz in (1.38, 1.48, 1.58):
                tor(sx * 0.42, sy * 0.42, rz, 0.105, 0.024, 'ceramic_brown', N=18, Q=8)
            cyl(sx * 0.42, sy * 0.42, 1.70, 0.058, 0.09, 'copper', 0.008, n=14, seg=1)
    sph(0, 0, 1.36, 0.28, 'gunmetal', (1.0, 1.0, 0.68))
    cyl(0, 0, 1.56, 0.12, 0.12, 'acc_cyan', 0.01, n=20, seg=1)


def build_flying_robot_frame_icon():
    # Vertical hollow cylindrical rotor shroud with blue upper ring, 4 steel legs & 4-blade propeller!
    N = 40
    outer_hi = [(0.66 * math.cos(2 * math.pi * k / N), 0.66 * math.sin(2 * math.pi * k / N)) for k in range(N)]
    inner_hi = [(0.55 * math.cos(2 * math.pi * k / N), 0.55 * math.sin(2 * math.pi * k / N)) for k in range(N)]
    # Upper teal-blue riveted shroud band
    poly(outer_hi, 0.94, 0.34, 'slate_teal', b=0.022, hole=inner_hi, loc=(0, 0), seg=2)
    tor(0, 0, 1.11, 0.605, 0.048, 'duct_steel', N=40, Q=10)
    tor(0, 0, 0.77, 0.605, 0.042, 'rust_iron', N=40, Q=10)

    # Lower bolted iron base ring
    outer_lo = [(0.64 * math.cos(2 * math.pi * k / N), 0.64 * math.sin(2 * math.pi * k / N)) for k in range(N)]
    inner_lo = [(0.54 * math.cos(2 * math.pi * k / N), 0.54 * math.sin(2 * math.pi * k / N)) for k in range(N)]
    poly(outer_lo, 0.14, 0.16, 'rust_iron', b=0.016, hole=inner_lo, loc=(0, 0), seg=2)

    # 4 sturdy vertical brushed-steel support legs linking upper shroud & lower ring
    for k in range(4):
        a = k * math.pi / 2 + math.pi / 4
        lx, ly = math.cos(a) * 0.59, math.sin(a) * 0.59
        cyl(lx, ly, 0.48, 0.068, 0.66, 'steel_beam', 0.012, n=16, seg=1)

    # Central domed dark hub & 4 pitched propeller blades (2 brass, 2 brushed-steel!)
    cyl(0, 0, 0.88, 0.16, 0.22, 'cast_iron', 0.014, n=24, seg=1)
    sph(0, 0, 0.98, 0.16, 'gunmetal', (1.0, 1.0, 0.82))
    for k in range(4):
        a = k * math.pi / 2 + 0.35
        bx, by = math.cos(a) * 0.32, math.sin(a) * 0.32
        mat_b = 'brass' if k % 2 == 0 else 'steel_beam'
        box(bx, by, 0.90, 0.42, 0.18, 0.032, mat_b, 0.014, rot=(0.36, 0.0, a), seg=2)


# ============================================================
# PAIR #22: roboport (4x4) + low-density-structure
# ============================================================
def build_roboport():
    # Iconic Factorio circular-iris hub roboport: cool weathered machine-steel + dusty mustard-ochre collar + bright silver iris
    cham(0, 0, 0.09, 3.76, 3.76, 0.18, 0.52, 'cast_iron', 0.024, seg=2)
    cham(0, -0.10, 0.32, 3.44, 3.30, 0.32, 0.48, 'factorio_steel_body', 0.022, seg=2)

    # Dense front mechanical docking bay (y = -1.78 .. -0.65)
    cham(0, -1.16, 0.54, 2.52, 1.24, 0.54, 0.20, 'factorio_steel_body', 0.022, seg=2)
    # Recessed bay door pit & ribbed steel shutters
    box(0, -1.70, 0.46, 1.38, 0.32, 0.48, 'furnace_void', 0.0, seg=1)
    for rx in (-0.42, 0.0, 0.42):
        box(rx, -1.72, 0.48, 0.34, 0.10, 0.42, 'steel_beam', 0.010, seg=1)
    hazard_strip(0, -1.80, 0.19, 1.56, 0.14, 0.032, count=7)
    box(0, -1.68, 0.78, 1.72, 0.36, 0.16, 'gunmetal', 0.016, seg=2)
    # Side front weathered steel utility drums & pipes
    for sx in (-1, 1):
        cyl(sx * 1.02, -1.32, 0.56, 0.28, 0.58, 'factorio_steel_body', 0.018, n=22, seg=2)
        cyl(sx * 1.02, -1.32, 0.88, 0.16, 0.12, 'gunmetal', 0.010, n=18, seg=1)
        flanged_pipe([(sx * 0.92, -1.04, 0.62), (sx * 0.92, -0.52, 0.96)], 0.068, m='duct_steel', flange_m='cast_iron')

    # Central rounded dusty mustard-ochre & machine-steel armored turret drum (y = +0.18, R = 1.36)
    cy = 0.18
    cyl(0, cy, 0.70, 1.36, 0.92, 'factorio_ochre_paint', 0.032, n=36, seg=2)
    cyl(0, cy, 0.64, 1.40, 0.16, 'factorio_steel_body', 0.016, n=36, seg=1)
    cyl(0, cy, 1.04, 1.28, 0.24, 'factorio_steel_body', 0.024, r2=1.12, n=36, seg=2)
    for k in range(12):
        a = k * math.pi / 6
        rivet(math.cos(a) * 1.24, cy + math.sin(a) * 1.24, 1.06, r=0.032, m='gunmetal', normal=(math.cos(a), math.sin(a), 0.35))

    # LARGE CIRCULAR RECESSED MECHANICAL IRIS SHUTTER HATCH (bright cool silver blades!)
    N = 40
    iris_outer = [(0.88 * math.cos(2 * math.pi * k / N), 0.88 * math.sin(2 * math.pi * k / N)) for k in range(N)]
    iris_inner = [(0.66 * math.cos(2 * math.pi * k / N), 0.66 * math.sin(2 * math.pi * k / N)) for k in range(N)]
    cyl(0, cy, 1.12, 0.68, 0.10, 'furnace_void', 0.0, n=36)
    poly(iris_outer, 1.22, 0.16, 'factorio_steel_body', b=0.020, hole=iris_inner, loc=(0, cy), seg=2)
    tor(0, cy, 1.28, 0.78, 0.055, 'chrome', N=40, Q=10)
    # 8 overlapping bright cool silver angled iris blades
    for k in range(8):
        a = k * (2 * math.pi / 8)
        ca, sa = math.cos(a), math.sin(a)
        bx = ca * 0.42
        by = cy + sa * 0.42
        bz = 1.175 + (k % 2) * 0.014
        box(bx, by, bz, 0.56, 0.24, 0.032, 'chrome' if k % 2 == 0 else 'steel_beam', 0.008, rot=(0.08, -0.05, a + 0.62), seg=1)

    # 4 diagonal corner charging arms with red/blue conduit loops & cyan twin tips
    for sx in (-1, 1):
        for sy in (-1, 1):
            ang = math.atan2(sy, sx)
            ax, ay = sx * 1.48, sy * 1.44
            box(sx * 1.28, sy * 1.22, 0.84, 0.74, 0.28, 0.22, 'factorio_steel_body', 0.016, rot=(0, 0, ang), seg=2)
            cyl(ax, ay, 0.66, 0.20, 0.96, 'gunmetal', 0.016, n=18, seg=2)
            cyl(ax, ay, 1.18, 0.15, 0.16, 'duct_steel', 0.010, n=18, seg=1)
            tor(ax, ay, 1.26, 0.16, 0.026, 'acc_cyan', N=20, Q=8)
            sph(ax, ay, 1.32, 0.09, 'acc_cyan')
            tube([(sx * 0.98, sy * 0.88, 0.88), (sx * 1.42, sy * 1.10, 0.96), (ax, ay, 0.92)], 0.038, 'valve_red' if sx < 0 else 'paint_blue')
            tube([(sx * 1.04, sy * 0.80, 0.68), (sx * 1.48, sy * 1.02, 0.76), (ax, ay, 0.72)], 0.034, 'paint_blue' if sx < 0 else 'valve_red')

    # Rear-left tall vertical antenna / beacon mast (z = 2.05)
    cyl(-1.08, 1.18, 1.38, 0.14, 1.24, 'factorio_steel_body', 0.012, n=18, seg=2)
    cyl(-1.08, 1.18, 1.98, 0.06, 0.34, 'duct_steel', 0.006, r2=0.025, n=14, seg=1)
    sph(-1.08, 1.18, 2.16, 0.065, 'acc_cyan')


def build_low_density_structure_icon():
    # Iconic isometric 6-cell golden-champagne honeycomb lattice with real hexagonal punch-through holes!
    R = 0.34
    dx = R * math.sqrt(3)
    dy = R * 1.5
    centers_qr = [(0, 0), (1, 0), (-1, 0), (0, 1), (0, -1), (1, -1)]
    ang = math.radians(14.0)
    ca, sa = math.cos(ang), math.sin(ang)

    for q, r in centers_qr:
        hx = dx * (q + r * 0.5)
        hy = dy * r
        wx = hx * ca - hy * sa
        wy = hx * sa + hy * ca
        outer = [(R * 1.05 * math.cos(math.pi / 6 + k * math.pi / 3), R * 1.05 * math.sin(math.pi / 6 + k * math.pi / 3)) for k in range(6)]
        inner = [(R * 0.62 * math.cos(math.pi / 6 + k * math.pi / 3), R * 0.62 * math.sin(math.pi / 6 + k * math.pi / 3)) for k in range(6)]
        poly(outer, 0.14, 0.24, 'lds_champagne', b=0.028, hole=inner, loc=(wx, wy), rot=(0, 0, ang), seg=3)


# ============================================================
# PAIR #23: pump (1x2) + rocket-fuel
# ============================================================
def _add_ribbed_hose(pts, r, m='copper', rib_m='rust_iron', ribs_per_seg=3):
    tube(pts, r, m)
    for i in range(len(pts) - 1):
        p0, p1 = Vector(pts[i]), Vector(pts[i + 1])
        d = p1 - p0
        if d.length > 0.10:
            rot = d.normalized().to_track_quat('Z', 'Y').to_euler()
            for k in range(1, ribs_per_seg + 1):
                t = k / (ribs_per_seg + 1)
                p = p0 + d * t
                cyl(p.x, p.y, p.z, r * 1.24, 0.028, rib_m, 0.004, axis=rot, n=14, seg=1)


def build_pump():
    # Dense Factorio-faithful 1x2 inline fluid booster:
    # Weathered olive-iron / cool patina-steel body + muted dark oxidized bronze corrugated hoses
    cham(0, 0, 0.055, 0.78, 1.78, 0.11, 0.16, 'cast_iron', 0.016, seg=2)

    # Wide riveted flared circular intake (S) & outlet (N) pipe collars
    for sy in (-1, 1):
        cyl(0, sy * 0.74, 0.28, 0.24, 0.34, 'factorio_olive_iron', 0.014, axis='y', n=28, seg=2)
        cyl(0, sy * 0.89, 0.28, 0.30, 0.085, 'factorio_steel_body', 0.012, axis='y', n=28, seg=2)
        cyl(0, sy * 0.62, 0.28, 0.285, 0.075, 'gunmetal', 0.010, axis='y', n=28, seg=1)
        for k in range(8):
            a = k * math.pi / 4
            hex_bolt(math.cos(a) * 0.255, sy * 0.84, 0.28 + math.sin(a) * 0.255, r=0.018, h=0.020, m='steel', axis='y')

    # Dark recessed central inline channel housing the twin reciprocating pistons
    box(0, 0.02, 0.26, 0.64, 1.06, 0.34, 'furnace_void', 0.0, seg=1)
    for sx in (-1, 1):
        box(sx * 0.32, 0.02, 0.30, 0.10, 1.06, 0.42, 'factorio_olive_iron', 0.012, seg=2)
        box(sx * 0.33, 0.02, 0.50, 0.11, 0.86, 0.09, 'factorio_steel_body', 0.010, seg=1)
        for ry in (-0.34, 0.02, 0.38):
            hex_bolt(sx * 0.34, ry, 0.56, r=0.020, h=0.018, m='steel')

    box(0, 0.02, 0.36, 0.10, 1.04, 0.48, 'factorio_steel_body', 0.012, seg=2)
    box(0, 0.06, 0.57, 0.72, 0.18, 0.10, 'factorio_steel_body', 0.012, seg=2)
    box(0, -0.34, 0.52, 0.66, 0.13, 0.08, 'factorio_olive_iron', 0.010, seg=1)
    box(0, 0.44, 0.52, 0.66, 0.13, 0.08, 'factorio_olive_iron', 0.010, seg=1)

    for sx, py_off in ((-1, -0.06), (1, 0.08)):
        px = sx * 0.165
        cyl(px, 0.24, 0.38, 0.115, 0.40, 'factorio_steel_body', 0.012, axis='y', n=20, seg=2)
        cyl(px, 0.04, 0.38, 0.13, 0.06, 'cast_iron', 0.008, axis='y', n=20, seg=1)
        cyl(px, -0.14 + py_off * 0.4, 0.38, 0.048, 0.48, 'chrome', 0.005, axis='y', n=16, seg=1)
        cyl(px, -0.12 + py_off, 0.38, 0.095, 0.11, 'factorio_bronze_dark', 0.008, axis='y', n=18, seg=1)
        cyl(px, -0.38, 0.38, 0.115, 0.09, 'cast_iron', 0.008, axis='y', n=18, seg=1)

    # Twin signature curved corrugated muted dark-bronze manifold hoses
    for sx in (-1, 1):
        front_hose = [
            (sx * 0.16, -0.60, 0.36),
            (sx * 0.34, -0.50, 0.48),
            (sx * 0.36, -0.26, 0.58),
            (sx * 0.20, -0.06, 0.54),
        ]
        _add_ribbed_hose(front_hose, 0.088, m='factorio_bronze_dark', rib_m='cast_iron', ribs_per_seg=3)
        rear_elbow = [
            (sx * 0.18, 0.30, 0.54),
            (sx * 0.31, 0.46, 0.50),
            (sx * 0.19, 0.62, 0.38),
        ]
        _add_ribbed_hose(rear_elbow, 0.072, m='factorio_bronze_dark', rib_m='cast_iron', ribs_per_seg=2)

    cyl(0, 0.06, 0.65, 0.095, 0.07, 'factorio_steel_body', 0.008, n=16, seg=1)
    cyl(0, 0.06, 0.695, 0.048, 0.03, 'cast_iron', 0.004, n=12, seg=1)


def build_rocket_fuel_icon():
    # Iconic Factorio cool steel-grey fuel canister angled NE-SW with pure golden-yellow glowing core!
    ang = math.radians(52.0)
    ca, sa = math.cos(ang), math.sin(ang)
    rot = (0, 0, ang)

    def local(lx, ly, lz):
        return (lx * ca - ly * sa, lx * sa + ly * ca, lz)

    cyl(*local(0.0, 0.0, 0.44), 0.34, 1.38, 'steel_beam', 0.024, axis=(0, math.pi / 2, ang), n=32, seg=2)
    for lx, rr in ((-0.65, 0.40), (-0.46, 0.38), (0.63, 0.41)):
        cyl(*local(lx, 0.0, 0.44), rr, 0.11, 'factorio_steel_body', 0.014, axis=(0, math.pi / 2, ang), n=32, seg=2)
    cyl(*local(-0.79, 0.0, 0.44), 0.23, 0.16, 'factorio_steel_body', 0.016, axis=(0, math.pi / 2, ang), n=24, seg=2)
    for py in (-0.09, 0.09):
        cyl(*local(-0.89, py, 0.44), 0.052, 0.12, 'steel_beam', 0.006, axis=(0, math.pi / 2, ang), n=14, seg=1)

    loc_win = local(0.06, 0.0, 0.0)[:2]
    win_outer = rounded_rect_ring_simple(0.45, 0.19, 0.11)
    win_hole = rounded_rect_ring_simple(0.38, 0.145, 0.09)
    poly(win_outer, 0.77, 0.095, 'factorio_steel_body', b=0.012, hole=win_hole, loc=loc_win, rot=rot, seg=2)
    poly(win_hole, 0.76, 0.07, 'fuel_amber_glow', b=0.022, loc=loc_win, rot=rot, seg=3)


def rounded_rect_ring_simple(hx, hy, c, n_corner=4):
    pts = []
    corners = [
        (hx - c, -hy + c, -math.pi / 2),
        (hx - c, hy - c, 0.0),
        (-hx + c, hy - c, math.pi / 2),
        (-hx + c, -hy + c, math.pi),
    ]
    for cx, cy, a0 in corners:
        for k in range(n_corner + 1):
            a = a0 + (math.pi / 2) * (k / n_corner)
            pts.append((cx + c * math.cos(a), cy + c * math.sin(a)))
    return pts


# ============================================================
# PAIR #24: boiler (3x2) + solid-fuel
# ============================================================
def build_boiler():
    # Compact dense Factorio-faithful 3x2 sage-olive steam boiler with weathered bronze/steel pipes
    cham(0, -0.02, 0.06, 2.58, 1.54, 0.12, 0.28, 'cast_iron', 0.020, seg=2)

    for sx in (-1, 1):
        cyl(sx * 1.24, -0.18, 0.30, 0.21, 0.38, 'factorio_olive_iron', 0.014, axis='x', n=24, seg=2)
        cyl(sx * 1.40, -0.18, 0.30, 0.27, 0.08, 'factorio_bronze_dark', 0.012, axis='x', n=24, seg=2)
        for k in range(6):
            a = k * math.pi / 3
            hex_bolt(sx * 1.35, -0.18 + math.cos(a) * 0.22, 0.30 + math.sin(a) * 0.22, r=0.018, h=0.020, m='steel', axis='x')
    cyl(0.04, 0.74, 0.38, 0.20, 0.38, 'factorio_olive_iron', 0.014, axis='y', n=24, seg=2)
    cyl(0.04, 0.90, 0.38, 0.26, 0.08, 'factorio_bronze_dark', 0.012, axis='y', n=24, seg=2)

    # Stout chunky weathered sage-olive & cool machine-steel domed central boiler belly
    cham(0.04, -0.02, 0.48, 1.62, 1.32, 0.72, 0.34, 'factorio_olive_iron', 0.028, seg=2)
    cyl(0.04, -0.04, 0.80, 0.68, 1.28, 'factorio_olive_iron', 0.032, axis='y', n=28, seg=2)
    for sy in (-0.42, 0.0, 0.40):
        cyl(0.04, sy, 0.80, 0.72, 0.10, 'factorio_steel_body', 0.012, axis='y', n=28, seg=1)
        for k in range(5):
            a = math.pi * (0.20 + 0.60 * (k / 4))
            rivet(0.04 + math.cos(a) * 0.72, sy, 0.80 + math.sin(a) * 0.72, r=0.028, m='cast_iron', normal=(math.cos(a), 0, math.sin(a)))

    # Rounded bolted steel steam dome cap atop rear-center of boiler
    cyl(0.04, 0.36, 1.18, 0.42, 0.28, 'factorio_olive_iron', 0.024, n=28, seg=2)
    sph(0.04, 0.36, 1.32, 0.42, 'factorio_steel_body', (1.0, 1.0, 0.52))
    tor(0.04, 0.36, 1.16, 0.43, 0.036, 'cast_iron', N=28, Q=8)
    for k in range(8):
        a = k * math.pi / 4
        rivet(0.04 + math.cos(a) * 0.42, 0.36 + math.sin(a) * 0.42, 1.19, r=0.024, m='cast_iron', normal=(math.cos(a), math.sin(a), 0.2))

    # Front center upper-belly recessed dark louver/grate firebox vent
    box(0.04, -0.68, 0.74, 0.70, 0.16, 0.44, 'factorio_steel_body', 0.018, seg=2)
    box(0.04, -0.74, 0.74, 0.54, 0.08, 0.32, 'furnace_void', 0.0, seg=1)
    for bx in (-0.16, -0.06, 0.04, 0.14, 0.24):
        box(bx, -0.76, 0.74, 0.034, 0.045, 0.30, 'blast_pipe', 0.004, seg=1)
    box(0.04, -0.68, 0.28, 0.86, 0.22, 0.34, 'factorio_olive_iron', 0.018, seg=2)
    box(0.04, -0.79, 0.26, 0.58, 0.06, 0.12, 'furnace_void', 0.0, seg=1)
    box(0.04, -0.805, 0.24, 0.48, 0.04, 0.06, 'ember_deep', 0.0, seg=1)

    # Stout tall riveted soot_steel smokestack with sage-olive bands rising on LEFT flank
    cyl(-0.98, 0.14, 1.12, 0.145, 1.54, 'soot_steel', 0.016, n=22, seg=2)
    for rz in (0.68, 1.18, 1.66):
        cyl(-0.98, 0.14, rz, 0.178, 0.075, 'factorio_olive_iron', 0.009, n=22, seg=1)
    cyl(-0.98, 0.14, 1.90, 0.19, 0.08, 'factorio_steel_body', 0.010, n=22, seg=1)
    cyl(-0.98, 0.14, 1.94, 0.135, 0.03, 'furnace_void', 0.0, n=20)
    flanged_pipe([(-0.68, 0.14, 0.62), (-0.98, 0.14, 0.62), (-0.98, 0.14, 0.36)], 0.135, m='factorio_steel_body', flange_m='cast_iron')

    # Right flank vertical pre-heater drum & bands
    cyl(0.90, -0.06, 0.58, 0.34, 0.84, 'factorio_olive_iron', 0.022, n=24, seg=2)
    sph(0.90, -0.06, 1.00, 0.32, 'factorio_steel_body', (1.0, 1.0, 0.46))
    for rz in (0.34, 0.68, 0.94):
        cyl(0.90, -0.06, rz, 0.365, 0.065, 'cast_iron', 0.008, n=24, seg=1)

    # Dense wrapping external flanged circulation pipes
    flanged_pipe([(-1.24, -0.18, 0.30), (-1.02, -0.58, 0.48), (-0.42, -0.62, 0.52), (-0.42, -0.62, 0.96)], 0.072, m='factorio_bronze_dark', flange_m='cast_iron')
    flanged_pipe([(1.24, -0.18, 0.30), (1.08, -0.58, 0.46), (0.56, -0.62, 0.52), (0.56, -0.44, 0.94)], 0.074, m='blast_pipe', flange_m='cast_iron')
    flanged_pipe([(-0.56, 0.24, 1.06), (-0.98, 0.44, 0.86), (-0.98, 0.14, 0.86)], 0.066, m='factorio_steel_body', flange_m='cast_iron')
    flanged_pipe([(0.44, 0.36, 1.24), (0.86, 0.22, 1.12), (0.90, -0.06, 0.98)], 0.068, m='factorio_bronze_dark', flange_m='cast_iron')

    cyl(0.58, -0.62, 1.02, 0.095, 0.05, 'brass', 0.008, axis='y', n=18, seg=1)
    cyl(0.58, -0.655, 1.02, 0.068, 0.02, 'plastic_white', 0.002, axis='y', n=16, seg=1)
    _add_valve_wheel(-0.52, -0.66, 0.62, r=0.115, axis='y', m='valve_red')


def build_solid_fuel_icon():
    # Clean chunky matte charcoal beveled cube angled 3/4 isometric
    box(0, 0, 0.56, 1.06, 1.06, 1.06, 'solid_fuel_dark', 0.065, rot=(0, 0, math.radians(38.0)), seg=3)


# ============================================================
# Batch Registry & Runner
# ============================================================
BATCH = [
    (15, 'stone-furnace',         build_stone_furnace,         2.0, 3.0, 0.54, 148, 'stone-brick',           build_stone_brick_icon,           2.15, (0, 0, 0.28),        (0.20, -0.84, 0.90)),
    (16, 'electric-mining-drill', build_electric_mining_drill, 3.0, 4.2, 0.54, 112, 'iron-ore',              build_iron_ore_icon,              2.20, (0, 0, 0.24),        (0.16, -0.78, 0.96)),
    (17, 'substation',            build_substation,            2.0, 5.0, 0.72, 104, 'copper-ore',            build_copper_ore_icon,            2.20, (0, 0, 0.24),        (0.16, -0.78, 0.96)),
    (18, 'pipe',                  build_pipe,                  1.0, 1.9, 0.52, 160, 'coal',                  build_coal_icon,                  2.20, (0, 0, 0.24),        (0.16, -0.78, 0.96)),
    (19, 'steel-chest',           build_steel_chest,           1.0, 1.9, 0.54, 160, 'stone',                 build_stone_icon,                 2.20, (0, 0, 0.24),        (0.16, -0.78, 0.96)),
    (20, 'solar-panel',           build_solar_panel,           3.0, 4.2, 0.52, 112, 'electric-engine-unit',  build_electric_engine_unit_icon,  2.14, (0.04, -0.04, 0.52), (0.16, -0.94, 0.76)),
    (21, 'accumulator',           build_accumulator,           2.0, 3.8, 0.62, 120, 'flying-robot-frame',    build_flying_robot_frame_icon,    2.12, (0, 0, 0.58),        (0.18, -0.90, 0.80)),
    (22, 'roboport',              build_roboport,              4.0, 5.6, 0.56,  96, 'low-density-structure', build_low_density_structure_icon, 2.22, (0, 0, 0.14),        (0.18, -0.74, 0.96)),
    (23, 'pump',                  build_pump,                  1.0, 3.2, 0.54, 140, 'rocket-fuel',           build_rocket_fuel_icon,           2.08, (0.0, 0.0, 0.46),    (0.16, -0.88, 0.86)),
    (24, 'boiler',                build_boiler,                3.0, 4.8, 0.54, 108, 'solid-fuel',            build_solid_fuel_icon,            2.12, (0, 0, 0.54),        (0.18, -0.92, 0.72)),
]


def main():
    only = parse_only()
    t_all = time.time()
    for (num, sp_id, sp_fn, _tiles, span, cy_frac, ppt, ic_id, ic_fn, ic_sc, ic_tgt, ic_dir) in BATCH:
        if only and num not in only:
            continue
        out_dir = os.path.join(BASE_OUT, f'pair_{num:02d}')
        os.makedirs(out_dir, exist_ok=True)
        t0 = time.time()

        # Sprite + Cycles shadow pass
        hk.clear()
        half = span / 2.0
        y_mid = (cy_frac - 0.5) * span
        rw = round(span * ppt)
        rh = round(span * ppt)
        s = hk.setup_hq_scene(rw, rh, asp=1.0 / hk.C, spp=80, is_icon=False)
        hk.ROOT = bpy.data.objects.new('root', None)
        s.collection.objects.link(hk.ROOT)
        sp_fn()
        hk.setup_factorio_camera(s, -half, half, y_mid - half, y_mid + half)
        sp_path = os.path.join(out_dir, f'{sp_id}-raw.png')
        sh_path = os.path.join(out_dir, f'{sp_id}-raw.sh.png')
        hk.render_with_shadow(s, sp_path, sh_path, spp_shadow=32)

        # Icon (384x384 supersampled)
        hk.clear()
        s2 = hk.setup_hq_scene(384, 384, asp=1.0, spp=112, is_icon=True)
        hk.ROOT = bpy.data.objects.new('root', None)
        s2.collection.objects.link(hk.ROOT)
        ic_fn()
        hk.setup_icon_camera(s2, scale=ic_sc, target=ic_tgt, direction=ic_dir)
        ic_path = os.path.join(out_dir, f'{ic_id}-raw.png')
        s2.render.filepath = ic_path
        bpy.ops.render.render(write_still=True)

        print(f'DONE pair_{num:02d} ({sp_id} {rw}x{rh} + {ic_id}) in {time.time() - t0:.1f}s', flush=True)

    print(f'BATCH_DONE total {time.time() - t_all:.1f}s', flush=True)


if __name__ == '__main__':
    main()
