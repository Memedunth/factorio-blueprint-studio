# Batch Pairs #25 - #34 (Factorio-calibrated hand-painted 3D industrial style)
# Usage: blender --background --python hq_batch_25_34.py -- all
#    or: blender --background --python hq_batch_25_34.py -- 25,27,34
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


def _build_science_flask_icon(liquid_mat):
    hk.build_science_flask_icon(liquid_mat)


def _det_rock_disp(p, seed):
    s1 = math.sin(p.x * 4.2 + seed * 1.1) * math.cos(p.y * 5.0 - seed * 0.8)
    s2 = math.sin(p.z * 5.8 + p.x * 2.9 + seed * 1.7)
    s3 = math.cos(p.y * 6.5 - p.z * 4.3 + seed * 0.4)
    return 0.85 + 0.15 * s1 + 0.10 * s2 + 0.06 * s3


def _add_ribbed_hose(pts, r, m='factorio_bronze_dark', rib_m='cast_iron', ribs_per_seg=3):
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


def _add_valve_wheel(x, y, z, r=0.11, axis='y', m='valve_red'):
    rot = {'z': (0, 0, 0), 'x': (0, math.pi / 2, 0), 'y': (math.pi / 2, 0, 0)}[axis]
    tor(x, y, z, r, r * 0.24, m, rot=rot, N=18, Q=8)
    cyl(x, y, z, r * 0.32, r * 0.40, 'cast_iron', 0.005, axis=axis, n=12, seg=1)
    box(x, y, z, r * 1.9, r * 0.16, r * 0.16, m, 0.003, rot=rot, seg=1)
    box(x, y, z, r * 0.16, r * 1.9, r * 0.16, m, 0.003, rot=rot, seg=1)


def _build_uranium_chunk_icon(mat, seed=2.0, tall=False):
    def make_lump(cx, cy, cz, rx, ry, rz, sd, flatten_top=False):
        bm = bmesh.new()
        bmesh.ops.create_icosphere(bm, subdivisions=3, radius=1.0)
        for v in bm.verts:
            d = _det_rock_disp(v.co, sd)
            vz = v.co.z
            if vz < 0:
                vz *= 0.68
            elif flatten_top and vz > 0.35:
                vz = 0.35 + (vz - 0.35) * 0.45
            v.co = Vector((v.co.x * rx * d, v.co.y * ry * d, vz * rz * d))
        bmesh.ops.recalc_face_normals(bm, faces=bm.faces)
        me = bpy.data.meshes.new('uranium')
        bm.to_mesh(me)
        bm.free()
        return hk.link(me, 'uranium', mat, (cx, cy, cz), (0.12, -0.10, sd * 0.5), 0.0)

    rz_main = 0.56 if tall else 0.44
    make_lump(-0.12, -0.04, 0.34, 0.72, 0.62, rz_main, seed, flatten_top=True)
    make_lump(0.54, 0.20, 0.26, 0.35, 0.33, 0.32 if tall else 0.28, seed + 2.3, flatten_top=False)


def _build_module_icon(case_mat, lit_mat, off_mat):
    # Iconic Factorio square bolted cartridge angled 36°, diagonal 3-bulb bar, front RGB jumper wires
    ang = math.radians(36.0)
    ca, sa = math.cos(ang), math.sin(ang)
    rot = (0, 0, ang)

    def local(lx, ly, lz):
        return (lx * ca - ly * sa, lx * sa + ly * ca, lz)

    # Lower metallic base tray + corner clasp notches
    cham_pts = [
        (0.62, -0.48), (0.62, 0.48), (0.48, 0.62), (-0.48, 0.62),
        (-0.62, 0.48), (-0.62, -0.48), (-0.48, -0.62), (0.48, -0.62),
    ]
    poly(cham_pts, 0.20, 0.34, 'factorio_steel_body', b=0.024, loc=(0, 0), rot=rot, seg=2)
    poly(cham_pts, 0.38, 0.22, case_mat, b=0.032, loc=(0, 0), rot=rot, seg=2)
    # 4 corner bolts on top casing
    for sx in (-1, 1):
        for sy in (-1, 1):
            hex_bolt(*local(sx * 0.44, sy * 0.44, 0.51), r=0.058, h=0.040, m='steel_beam')

    # Raised dark steel diagonal mounting bar holding 3 glowing indicator domes
    bar_rot = (0, 0, ang)
    box(*local(0.0, 0.06, 0.56), 1.06, 0.42, 0.14, 'factorio_steel_body', 0.024, rot=bar_rot, seg=2)
    for idx, bx in enumerate((-0.31, 0.0, 0.31)):
        m_bulb = lit_mat if idx == 0 else off_mat
        cyl(*local(bx, 0.06, 0.62), 0.155, 0.06, 'cast_iron', 0.008, n=22, seg=1)
        sph(*local(bx, 0.06, 0.66), 0.14, m_bulb, (1.0, 1.0, 0.85))

    # Signature trio of tiny front jumper wires (red / green / yellow) curving into bottom front
    for wx, wm in ((-0.16, 'batt_red'), (0.0, 'pcb_green'), (0.16, 'belt_yellow')):
        tube([
            local(wx, -0.14, 0.56),
            local(wx, -0.58, 0.48),
            local(wx, -0.68, 0.26),
            local(wx, -0.58, 0.10),
        ], 0.034, wm)

    # Small side clasp lugs on front face
    for sx in (-0.36, 0.36):
        box(*local(sx, -0.60, 0.24), 0.14, 0.09, 0.22, 'cast_iron', 0.010, rot=rot, seg=1)


# ============================================================
# PAIR #25: steam-engine (3x5) + chemical-science-pack
# ============================================================
def build_steam_engine():
    # Iconic Factorio 3 towering vertical riveted steam cylinders lined up N-S + west-side mechanical crank/rod linkage!
    # (NO bare rectangular floor slab!)
    for sy in (-1, 1):
        cyl(0.08, sy * 2.18, 0.34, 0.28, 0.52, 'factorio_olive_iron', 0.018, axis='y', n=28, seg=2)
        cyl(0.08, sy * 2.40, 0.34, 0.36, 0.10, 'factorio_bronze_dark', 0.014, axis='y', n=28, seg=2)
    # Compact dark spine frame linking the 3 cylinder pedestals
    box(0.08, 0.0, 0.16, 1.38, 4.10, 0.26, 'cast_iron', 0.022, seg=2)
    box(-0.76, 0.0, 0.14, 0.86, 3.60, 0.22, 'gunmetal', 0.018, seg=2)

    # 3 towering vertical riveted olive-iron/ivory steam cylinders aligned N-S
    for idx, (cy, rr, hh) in enumerate(((1.26, 0.66, 1.34), (0.04, 0.68, 1.44), (-1.22, 0.68, 1.38))):
        cx = 0.14
        cyl(cx, cy, 0.22 + hh * 0.5, rr, hh, 'factorio_olive_iron', 0.032, n=32, seg=2)
        sph(cx, cy, 0.22 + hh, rr * 0.94, 'reactor_ivory', (1.0, 1.0, 0.44))
        for rz in (0.46, 0.92, 1.34):
            cyl(cx, cy, rz, rr + 0.045, 0.095, 'factorio_steel_body', 0.012, n=32, seg=1)
        for k in range(8):
            a = k * math.pi / 4
            rivet(cx + math.cos(a) * (rr + 0.02), cy + math.sin(a) * (rr + 0.02), 1.34, r=0.028, m='rust_iron', normal=(math.cos(a), math.sin(a), 0))
        # Top bolted steam relief cap & brass valve wheel
        cyl(cx, cy, 0.22 + hh + 0.26, 0.24, 0.18, 'factorio_steel_body', 0.014, n=22, seg=1)
        cyl(cx, cy, 0.22 + hh + 0.40, 0.10, 0.14, 'rust_iron', 0.010, n=16, seg=1)
        _add_valve_wheel(cx + 0.28, cy - 0.18, 0.22 + hh + 0.18, r=0.12, axis='z', m='valve_red' if idx == 1 else 'brass')

    # Overhead curved bronze/steel steam header connecting all 3 cylinders N-S
    flanged_pipe([(0.14, 1.26, 1.88), (0.14, 0.04, 1.98), (0.14, -1.22, 1.92)], 0.105, m='factorio_bronze_dark', flange_m='cast_iron')

    # West flank (x = -0.88): exposed mechanical linkage, ribbed generator housing & exhaust pipes!
    cham(-0.92, 0.48, 0.68, 0.68, 1.54, 0.88, 0.16, 'factorio_steel_body', 0.022, seg=2)
    for ry in (-0.08, 0.22, 0.52, 0.82, 1.12):
        box(-0.92, ry, 0.72, 0.76, 0.08, 0.68, 'cast_iron', 0.008, seg=1)
    # Exposed flywheel & chrome reciprocating piston linkages on west front
    cyl(-0.88, -0.78, 0.64, 0.42, 0.34, 'cast_iron', 0.018, axis='x', n=26, seg=2)
    cyl(-0.88, -0.78, 0.64, 0.26, 0.42, 'factorio_bronze_dark', 0.012, axis='x', n=20, seg=1)
    for pz in (0.48, 0.80):
        cyl(-1.08, -0.10, pz, 0.048, 1.86, 'chrome', 0.006, axis='y', n=14, seg=1)
    # Side curved dark-bronze exhaust hoses
    for sy in (-1.22, 0.04, 1.26):
        _add_ribbed_hose([(0.78, sy, 0.88), (1.08, sy - 0.18, 0.62), (0.86, sy - 0.34, 0.30)], 0.088, m='factorio_bronze_dark', rib_m='cast_iron', ribs_per_seg=2)
        _add_ribbed_hose([(-0.48, sy, 1.12), (-0.82, sy, 1.18), (-0.98, sy, 0.84)], 0.074, m='rust_iron', rib_m='cast_iron', ribs_per_seg=2)


def build_chemical_science_icon():
    _build_science_flask_icon('sci_cyan')


# ============================================================
# PAIR #26: steam-turbine (3x5) + military-science-pack
# ============================================================
def build_steam_turbine():
    # Factorio-faithful 3x5 steam turbine:
    # North massive open-top circular radial fan drum (16 pitched blades + crossbars),
    # Mid corrugated bronze bypass hoses, South tapered stepped turbine housing into flared collar!
    for sy in (-1, 1):
        cyl(0, sy * 2.26, 0.36, 0.30, 0.50, 'factorio_olive_iron', 0.018, axis='y', n=28, seg=2)
        cyl(0, sy * 2.46, 0.36, 0.38, 0.10, 'factorio_bronze_dark', 0.014, axis='y', n=28, seg=2)

    # Compact dark undercarriage cradle (NO giant bare rectangle!)
    box(0, -0.10, 0.18, 1.66, 3.86, 0.28, 'cast_iron', 0.022, seg=2)

    # NORTH HALF (y = +0.86): MASSIVE CIRCULAR OPEN-TOP RADIAL COOLING FAN / IMPELLER DRUM!
    fy = 0.86
    N = 40
    fan_outer = [(1.04 * math.cos(2 * math.pi * k / N), 1.04 * math.sin(2 * math.pi * k / N)) for k in range(N)]
    fan_inner = [(0.84 * math.cos(2 * math.pi * k / N), 0.84 * math.sin(2 * math.pi * k / N)) for k in range(N)]
    # Outer drum wall below shroud collar (stop top at 1.02 so dark cavity drops clearly BELOW blades!)
    cyl(0, fy, 0.58, 1.04, 0.84, 'factorio_olive_iron', 0.026, n=40, seg=2)
    # Deep dark recessed pit floor WELL BELOW the blades (top at z = 1.05!)
    cyl(0, fy, 1.02, 0.86, 0.06, 'furnace_void', 0.0, n=36)
    # Hollow upper shroud collar ring rising from z = 1.02 to z = 1.38
    poly(fan_outer, 1.20, 0.36, 'factorio_steel_body', b=0.024, hole=fan_inner, loc=(0, fy), seg=2)
    tor(0, fy, 1.38, 0.94, 0.055, 'gunmetal', N=40, Q=10)
    # Raised central hub & 20 WIDE GLEAMING PITCHED METALLIC FAN BLADES clearly visible above pit floor!
    cyl(0, fy, 1.22, 0.25, 0.26, 'gunmetal', 0.016, n=24, seg=1)
    cyl(0, fy, 1.36, 0.14, 0.08, 'rust_iron', 0.010, n=18, seg=1)
    for k in range(20):
        a = k * (2 * math.pi / 20)
        bx, by = math.cos(a) * 0.52, fy + math.sin(a) * 0.52
        box(bx, by, 1.24, 0.64, 0.115, 0.045, 'blast_pipe' if k % 2 == 0 else 'steel_beam', 0.008, rot=(0.42, 0, a), seg=1)
    # Thin protective crossed guard bars above blades
    for a in (0.0, math.pi / 2):
        box(0, fy, 1.38, 1.76, 0.042, 0.042, 'cast_iron', 0.005, rot=(0, 0, a), seg=1)

    # MIDDLE (y = -0.45 .. +0.32): Heavy turbine gearbox + twin curved corrugated bronze bypass hoses
    cham(0, -0.18, 0.68, 1.88, 1.06, 0.94, 0.24, 'factorio_olive_iron', 0.026, seg=2)
    cyl(0, -0.18, 1.18, 0.66, 0.58, 'factorio_steel_body', 0.024, axis='y', n=28, seg=2)
    for sx in (-1, 1):
        hose_mid = [
            (sx * 0.88, 0.58, 0.78),
            (sx * 1.18, 0.18, 0.98),
            (sx * 1.16, -0.42, 0.94),
            (sx * 0.84, -0.78, 0.64),
        ]
        _add_ribbed_hose(hose_mid, 0.135, m='factorio_bronze_dark', rib_m='cast_iron', ribs_per_seg=3)
        _add_ribbed_hose([(sx * 0.94, 0.88, 0.44), (sx * 1.24, 0.34, 0.54), (sx * 1.10, -0.22, 0.42)], 0.095, m='rust_iron', rib_m='cast_iron', ribs_per_seg=2)

    # SOUTH HALF (y = -1.96 .. -0.58): Stepped tapered turbine exhaust casing narrowing to flared collar
    for cy, rr, ll, mm in (
        (-0.88, 0.86, 0.54, 'factorio_olive_iron'),
        (-1.38, 0.72, 0.52, 'factorio_steel_body'),
        (-1.82, 0.54, 0.42, 'factorio_olive_iron'),
    ):
        cyl(0, cy, 0.66, rr, ll, mm, 0.026, axis='y', n=32, seg=2)
        cyl(0, cy, 0.66, rr + 0.055, 0.09, 'cast_iron', 0.012, axis='y', n=32, seg=1)
    # Bolted lower exhaust manifold ribs
    for sx in (-1, 1):
        box(sx * 0.74, -1.16, 0.46, 0.24, 1.08, 0.42, 'gunmetal', 0.016, seg=2)


def build_military_science_icon():
    _build_science_flask_icon('sci_grey')


# ============================================================
# PAIR #27: nuclear-reactor (5x5) + production-science-pack
# ============================================================
def build_nuclear_reactor():
    # Iconic Factorio massive rounded weathered cream-sage SPHERICAL pressure dome + corrugated coolant ducts + skeletal corner heat-pipe rails!
    # (NO square grey bunker!)

    # 4 skeletal dark steel corner heat-pipe frame rails extending to (+-2.15, +-1.85)
    for sx in (-1, 1):
        for sy in (-1, 1):
            box(sx * 1.98, sy * 1.88, 0.22, 0.78, 0.46, 0.26, 'cast_iron', 0.018, seg=2)
            box(sx * 2.18, sy * 1.88, 0.22, 0.40, 0.34, 0.24, 'factorio_bronze_dark', 0.012, seg=1)
            tube([(sx * 1.18, sy * 1.18, 0.22), (sx * 1.98, sy * 1.88, 0.22)], 0.14, 'factorio_steel_body', smooth=False)
    # Side horizontal heat-pipe connection manifolds
    for off in (-1.5, 0.0, 1.5):
        for s in (-1, 1):
            box(off, s * 2.26, 0.22, 0.50, 0.26, 0.28, 'factorio_bronze_dark', 0.012, seg=1)
            box(s * 2.26, off, 0.22, 0.26, 0.50, 0.28, 'factorio_bronze_dark', 0.012, seg=1)

    # Compact dark circular containment plinth beneath the sphere
    cyl(0, 0.06, 0.28, 1.82, 0.44, 'cast_iron', 0.028, n=36, seg=2)
    tor(0, 0.06, 0.48, 1.72, 0.12, 'gunmetal', N=36, Q=10)

    # HERO CENTERPIECE: Massive rounded weathered cream-sage SPHERICAL pressure vessel!
    sph(0.0, 0.16, 1.18, 1.52, 'reactor_ivory', (1.0, 1.0, 0.88))
    # Equatorial bolted iron ring & subtle circular bolted port hatches studded across the dome
    tor(0.0, 0.16, 1.18, 1.51, 0.065, 'factorio_olive_iron', N=40, Q=10)
    for k in range(10):
        a = k * (2 * math.pi / 10)
        hx = math.cos(a) * 1.04
        hy = 0.16 + math.sin(a) * 1.04
        hz = 1.18 + 0.94
        cyl(hx, hy, hz, 0.14, 0.10, 'gunmetal', 0.012, axis=(math.sin(a) * 0.6, -math.cos(a) * 0.6, 0), n=16, seg=1)
    # Top pressure vessel cap hatch & subtle green Cherenkov sight ring
    cyl(0.0, 0.16, 2.48, 0.42, 0.16, 'factorio_steel_body', 0.018, n=28, seg=2)
    tor(0.0, 0.16, 2.54, 0.26, 0.036, 'uranium_glow', N=24, Q=8)

    # Thick arched corrugated bronze & steel coolant ducts looping boldly over upper-right & left flanks
    duct_r = [
        (0.46, 0.98, 2.08),
        (1.08, 1.24, 2.18),
        (1.68, 0.88, 1.62),
        (1.68, 0.12, 0.96),
        (1.26, -0.82, 0.56),
    ]
    _add_ribbed_hose(duct_r, 0.20, m='factorio_bronze_dark', rib_m='cast_iron', ribs_per_seg=4)

    duct_l = [
        (-0.54, 0.72, 2.12),
        (-1.26, 0.86, 1.98),
        (-1.68, 0.22, 1.38),
        (-1.58, -0.68, 0.78),
    ]
    _add_ribbed_hose(duct_l, 0.175, m='factorio_bronze_dark', rib_m='cast_iron', ribs_per_seg=3)

    # Dark red/bronze secondary cooling loops hugging the belly
    for sx in (-1, 1):
        _add_ribbed_hose([
            (sx * 0.78, -1.16, 1.02),
            (sx * 1.18, -1.32, 0.68),
            (sx * 0.92, -1.68, 0.36),
        ], 0.095, m='valve_red' if sx < 0 else 'factorio_steel_body', rib_m='cast_iron', ribs_per_seg=2)

    # Front-right cylindrical coolant pump & steel pressure drum + front-left manifold valves
    cyl(1.14, -1.24, 0.68, 0.44, 0.84, 'factorio_steel_body', 0.024, n=28, seg=2)
    sph(1.14, -1.24, 1.10, 0.42, 'reactor_ivory', (1.0, 1.0, 0.48))
    cyl(1.14, -1.24, 0.56, 0.48, 0.09, 'valve_red', 0.010, n=28, seg=1)
    cyl(-1.08, -1.20, 0.54, 0.36, 0.64, 'factorio_olive_iron', 0.020, n=24, seg=2)
    _add_valve_wheel(-0.58, -1.48, 0.56, r=0.14, axis='y', m='valve_red')


def build_production_science_icon():
    _build_science_flask_icon('sci_purple')


# ============================================================
# PAIR #28: heat-exchanger (3x2) + utility-science-pack
# ============================================================
def build_heat_exchanger():
    # Wide chunky olive-iron boiler-family 3x2 heat exchanger (NO silver egg!):
    # Two large tall prominent maroon ribbed radiator fin panels + central vertical bronze transfer pipe -> rear steam dome!
    cham(0, -0.02, 0.07, 2.54, 1.54, 0.14, 0.28, 'cast_iron', 0.020, seg=2)

    # E/W riveted pipe collars, S copper heat-pipe intake collar
    for sx in (-1, 1):
        cyl(sx * 1.24, -0.10, 0.30, 0.22, 0.38, 'factorio_olive_iron', 0.014, axis='x', n=24, seg=2)
        cyl(sx * 1.40, -0.10, 0.30, 0.28, 0.08, 'factorio_bronze_dark', 0.012, axis='x', n=24, seg=2)
    box(0, -0.82, 0.30, 0.56, 0.28, 0.34, 'factorio_bronze_dark', 0.014, seg=2)
    box(0, -0.95, 0.30, 0.42, 0.10, 0.22, 'copper', 0.008, seg=1)

    # WIDE CHUNKY FULL-WIDTH OLIVE-IRON HORIZONTAL BOILER HULL (matches approved #24 boiler!)
    cham(0, -0.02, 0.60, 2.18, 1.28, 0.96, 0.26, 'factorio_olive_iron', 0.032, seg=2)
    # Bolted horizontal olive-iron trim collar & heavy vertical rib straps
    cham(0, -0.02, 1.08, 2.04, 1.14, 0.12, 0.22, 'factorio_olive_iron', 0.018, seg=2)
    for sx in (-0.96, -0.22, 0.22, 0.96):
        box(sx, -0.02, 0.66, 0.11, 1.32, 0.88, 'cast_iron', 0.012, seg=1)
    for k in range(6):
        rx = -0.85 + k * 0.34
        rivet(rx, -0.66, 1.02, r=0.024, m='rust_iron', normal=(0, -1, 0))

    # Factorio-faithful north steam output pipe assembly: sage-olive curved elbow hood + horizontal bolted flange!
    sph(0, 0.34, 1.18, 0.34, 'factorio_olive_iron', (1.06, 0.96, 0.94))
    tor(0, 0.34, 1.10, 0.35, 0.036, 'cast_iron', N=28, Q=8)
    cyl(0, 0.68, 1.25, 0.275, 0.48, 'factorio_bronze_dark', 0.014, axis='y', n=32, seg=2)
    cyl(0, 0.64, 1.25, 0.305, 0.055, 'cast_iron', 0.008, axis='y', n=32, seg=1)
    cyl(0, 0.91, 1.25, 0.39, 0.09, 'factorio_bronze_dark', 0.014, axis='y', n=32, seg=2)
    tor(0, 0.955, 1.25, 0.34, 0.032, 'cast_iron', rot=(math.pi / 2, 0, 0), N=32, Q=8)
    cyl(0, 0.96, 1.25, 0.23, 0.02, 'furnace_void', 0.0, axis='y', n=24)
    for k in range(12):
        a = k * (2 * math.pi / 12)
        hex_bolt(math.cos(a) * 0.335, 0.86, 1.25 + math.sin(a) * 0.335, r=0.022, h=0.026, m='steel', axis='y')

    # TWO LARGE TALL PROMINENT ARCHED MAROON RIBBED RADIATOR FIN PANELS across front belly!
    for sx in (-0.56, 0.56):
        # Heavy bolted olive-iron bezel frame (front face at y = -0.68)
        cham(sx, -0.60, 0.70, 0.68, 0.16, 0.78, 0.10, 'factorio_olive_iron', 0.016, seg=2)
        # Rich dark-maroon radiator plate cleanly proud of bezel (front face at y = -0.75!)
        box(sx, -0.71, 0.70, 0.56, 0.08, 0.66, 'exchanger_maroon', 0.008, seg=1)
        # 5 crisp vertical dark iron fin ribs cleanly in front of maroon panel
        for k in range(5):
            rx = -0.20 + k * 0.10
            box(sx + rx, -0.755, 0.70, 0.034, 0.045, 0.64, 'cast_iron', 0.004, seg=1)
        # Arched top cap collar matching Factorio radiator dome
        cyl(sx, -0.62, 1.08, 0.30, 0.14, 'factorio_olive_iron', 0.014, axis='y', n=20, seg=1)

    # Central vertical bronze heat-pipe terminating cleanly into bolted olive faceplate between radiators
    cham(0, -0.66, 0.86, 0.42, 0.16, 0.40, 0.07, 'factorio_olive_iron', 0.014, seg=2)
    for rx in (-0.15, 0.15):
        for rz in (0.72, 1.00):
            rivet(rx, -0.74, rz, r=0.022, m='rust_iron', normal=(0, -1, 0))
    _add_ribbed_hose([(0, -0.82, 0.30), (0, -0.80, 0.88), (0, -0.68, 0.92)], 0.135, m='factorio_bronze_dark', rib_m='cast_iron', ribs_per_seg=3)

    # Left flank compact vertical bolted steam collector drum & curved valve elbow
    cyl(-1.06, 0.22, 0.66, 0.28, 0.84, 'factorio_olive_iron', 0.022, n=22, seg=2)
    sph(-1.06, 0.22, 1.08, 0.26, 'factorio_steel_body', (1.0, 1.0, 0.44))
    flanged_pipe([(-1.06, 0.22, 1.16), (-0.72, 0.36, 1.22), (-0.34, 0.34, 1.18)], 0.072, m='factorio_steel_body', flange_m='cast_iron')
    # Right flank compact curved steel circulation manifold
    flanged_pipe([(1.12, -0.10, 0.34), (1.12, 0.24, 0.98), (0.36, 0.34, 1.16)], 0.078, m='factorio_steel_body', flange_m='cast_iron')

    # Subtle top control wire accents matching Factorio heat-exchanger
    tube([(0.16, 0.06, 1.14), (0.20, 0.24, 1.24), (0.48, 0.24, 1.18)], 0.024, 'factorio_ochre_paint')
    tube([(-0.98, 0.28, 1.18), (-0.82, 0.42, 1.28), (-0.64, 0.34, 1.16)], 0.022, 'paint_blue')

    # Subtle lower-front blue/yellow control wire trim conduit
    tube([(-0.88, -0.68, 0.24), (-0.34, -0.70, 0.24)], 0.024, 'paint_blue')
    tube([(0.34, -0.70, 0.24), (0.88, -0.68, 0.24)], 0.024, 'factorio_ochre_paint')


def build_utility_science_icon():
    _build_science_flask_icon('sci_yellow')


# ============================================================
# PAIR #29: centrifuge (3x3) + uranium-235
# ============================================================
def build_centrifuge():
    # Factorio-faithful 3x3 TRIANGLE cluster of 3 tall perforated cylindrical enrichment drums
    # + 3 slender yellow/ochre overhead gantry crane arms (NO bare square plate!)
    drums = [(0.0, 0.62), (-0.68, -0.34), (0.68, -0.34)]

    # Tightly packed rounded dark steel & bronze manifold collar linking the 3 drum bases
    cyl(0, 0.02, 0.18, 1.12, 0.30, 'cast_iron', 0.024, n=24, seg=2)
    for i, (dx, dy) in enumerate(drums):
        # Stepped dark steel pedestal
        cyl(dx, dy, 0.26, 0.56, 0.38, 'gunmetal', 0.020, n=28, seg=2)
        # Tall inner dark rotor core
        cyl(dx, dy, 0.90, 0.42, 1.16, 'cast_iron', 0.016, n=24, seg=2)
        # Outer pale weathered ivory/olive perforated cage drum!
        cyl(dx, dy, 0.92, 0.49, 0.96, 'reactor_ivory', 0.022, n=28, seg=2)
        for rz in (0.58, 0.88, 1.18):
            tor(dx, dy, rz, 0.50, 0.032, 'factorio_olive_iron', N=28, Q=8)
        # Rings of dark circular vent recesses around upper perforated drum
        for rz in (0.72, 1.02, 1.28):
            for k in range(8):
                a = k * (math.pi / 4) + (0.2 if rz == 1.02 else 0.0)
                cyl(dx + math.cos(a) * 0.49, dy + math.sin(a) * 0.49, rz, 0.055, 0.04, 'furnace_void', 0.0, axis=(math.sin(a) * math.pi / 2, -math.cos(a) * math.pi / 2, 0), n=10)
        # Top cap collar & dark inner enrichment bore
        tor(dx, dy, 1.42, 0.46, 0.055, 'factorio_steel_body', N=28, Q=10)
        cyl(dx, dy, 1.40, 0.34, 0.08, 'furnace_void', 0.0, n=24)
        cyl(dx, dy, 1.46, 0.16, 0.14, 'factorio_steel_body', 0.012, n=18, seg=1)

        # Slender angular ochre/yellow overhead crane gantry arm arching above each drum!
        a_out = math.atan2(dy - 0.02, dx)
        ox, oy = dx + math.cos(a_out) * 0.62, dy + math.sin(a_out) * 0.62
        tube([(ox, oy, 0.42), (ox * 0.92, oy * 0.92, 1.72), (dx, dy, 1.72)], 0.042, 'factorio_ochre_paint', smooth=False)
        tube([(ox + math.sin(a_out) * 0.18, oy - math.cos(a_out) * 0.18, 0.42), (ox * 0.92, oy * 0.92, 1.72)], 0.030, 'factorio_ochre_paint', smooth=False)
        cyl(dx, dy, 1.66, 0.055, 0.16, 'cast_iron', 0.008, n=12, seg=1)

        # Curved corrugated bronze transfer hose linking each drum to its neighbor
        nx, ny = drums[(i + 1) % 3]
        mx, my = (dx + nx) * 0.5, (dy + ny) * 0.5
        _add_ribbed_hose([(dx, dy, 0.48), (mx * 1.15, my * 1.15, 0.56), (nx, ny, 0.48)], 0.088, m='factorio_bronze_dark', rib_m='cast_iron', ribs_per_seg=2)

    # Central vertical steel hub pipe between the 3 drums
    cyl(0, -0.02, 0.72, 0.22, 1.08, 'factorio_steel_body', 0.016, n=20, seg=2)
    cyl(0, -0.02, 1.28, 0.26, 0.10, 'cast_iron', 0.012, n=20, seg=1)


def build_uranium_235_icon():
    _build_uranium_chunk_icon('uranium_235_glow', seed=2.2)


# ============================================================
# PAIR #30: pumpjack (3x3) + uranium-238
# ============================================================
def build_pumpjack():
    # Iconic Factorio HORIZONTAL EAST-WEST pumpjack in weathered industrial green (NO giant concrete pad!)
    # Compact steel skids on transparent ground
    for sy in (-0.46, 0.46):
        box(0.42, sy, 0.08, 1.86, 0.22, 0.14, 'cast_iron', 0.014, seg=2)
    box(0.88, 0.0, 0.09, 0.76, 1.04, 0.12, 'cast_iron', 0.012, seg=1)

    # LEFT (x = -1.16): Wellhead piping manifold, red/green handwheels & vertical chrome polished rod
    cyl(-1.12, -0.18, 0.26, 0.26, 0.40, 'pumpjack_green', 0.018, n=22, seg=2)
    cyl(-1.12, -0.18, 0.96, 0.036, 1.38, 'chrome', 0.0, n=12, seg=1)
    flanged_pipe([(-1.12, -0.18, 0.34), (-0.72, -0.34, 0.34), (-0.52, 0.24, 0.34)], 0.072, m='pumpjack_green', flange_m='cast_iron')
    _add_valve_wheel(-0.76, -0.44, 0.46, r=0.12, axis='y', m='valve_red')
    _add_valve_wheel(-1.26, -0.42, 0.40, r=0.10, axis='x', m='valve_red')

    # CENTER-RIGHT (x = +0.28): Tall open triangular green A-frame samson post (z = 0 .. 1.66)
    for sy in (-1, 1):
        tube([(-0.14, sy * 0.44, 0.12), (0.28, sy * 0.20, 1.64)], 0.072, 'pumpjack_green', smooth=False)
        tube([(0.70, sy * 0.44, 0.12), (0.28, sy * 0.20, 1.64)], 0.072, 'pumpjack_green', smooth=False)
        tube([(0.06, sy * 0.32, 0.88), (0.50, sy * 0.32, 0.88)], 0.044, 'cast_iron', smooth=False)
    cyl(0.28, 0.0, 1.66, 0.13, 0.62, 'cast_iron', 0.014, axis='y', n=18, seg=1)

    # LONG HORIZONTAL-ANGLED GREEN WALKING BEAM spanning x = -1.18 .. +1.14 (tilted high at horsehead!)
    beam_tilt = -0.22  # positive X slightly lower, negative X (horsehead) raised high
    box(-0.02, 0.0, 1.76, 2.38, 0.30, 0.24, 'pumpjack_green', 0.024, rot=(0, beam_tilt, 0), seg=2)
    box(-0.02, 0.0, 1.78, 2.28, 0.14, 0.28, 'factorio_ochre_paint', 0.014, rot=(0, beam_tilt, 0), seg=1)

    # LEFT CURVED NODDING HORSEHEAD (x = -1.16)
    box(-1.16, -0.02, 1.72, 0.34, 0.34, 0.72, 'pumpjack_green', 0.026, rot=(0, beam_tilt - 0.14, 0), seg=2)
    box(-1.32, -0.02, 1.72, 0.10, 0.28, 0.66, 'factorio_ochre_paint', 0.012, rot=(0, beam_tilt - 0.14, 0), seg=1)
    # Bridle cable connecting horsehead -> vertical wellhead polished rod
    tube([(-1.18, -0.18, 1.44), (-1.12, -0.18, 0.92)], 0.020, 'cast_iron', smooth=False)

    # RIGHT (x = +1.08): Heavy counterweight crank wheel, pitman rods & dark red/iron drive motor
    cyl(1.06, 0.0, 0.56, 0.44, 0.56, 'pumpjack_green', 0.022, axis='y', n=24, seg=2)
    for sy in (-1, 1):
        cyl(1.06, sy * 0.38, 0.56, 0.46, 0.12, 'valve_red', 0.014, axis='y', n=24, seg=1)
        tube([(1.18, sy * 0.38, 0.76), (1.06, sy * 0.22, 1.56)], 0.048, 'factorio_steel_body', smooth=False)
    box(0.68, 0.0, 0.38, 0.54, 0.62, 0.44, 'cast_iron', 0.016, seg=2)


def build_uranium_238_icon():
    _build_uranium_chunk_icon('uranium_238_rock', seed=5.4, tall=True)


# ============================================================
# PAIR #31: offshore-pump (1x2) + uranium-fuel-cell
# ============================================================
def build_offshore_pump():
    # Iconic Factorio twin-piston shoreline brother of our approved `pump` (NO yellow box!)
    cham(0, 0.08, 0.06, 0.80, 1.62, 0.12, 0.18, 'cast_iron', 0.016, seg=2)

    # Twin parallel bolted steel/iron inline piston housings (x = +-0.21)
    for sx in (-1, 1):
        px = sx * 0.21
        box(px, 0.14, 0.34, 0.32, 0.86, 0.46, 'factorio_steel_body', 0.018, seg=2)
        box(px, 0.14, 0.42, 0.18, 0.54, 0.34, 'furnace_void', 0.0, seg=1)
        # Exposed shiny chrome reciprocating piston rod inside dark slot
        cyl(px, 0.14, 0.44, 0.048, 0.62, 'chrome', 0.005, axis='y', n=14, seg=1)
        cyl(px, 0.14 + sx * 0.08, 0.44, 0.09, 0.10, 'factorio_bronze_dark', 0.008, axis='y', n=16, seg=1)
        # Side frame clamping ribs
        for ry in (-0.22, 0.14, 0.50):
            hex_bolt(px + sx * 0.11, ry, 0.59, r=0.022, h=0.018, m='steel')

    # NORTH (y = +0.55 .. +0.96): Twin chunky curved corrugated dark-bronze intake hoses
    for sx in (-1, 1):
        hose_n = [
            (sx * 0.21, 0.52, 0.46),
            (sx * 0.38, 0.72, 0.54),
            (sx * 0.28, 0.90, 0.42),
            (sx * 0.12, 0.92, 0.28),
        ]
        _add_ribbed_hose(hose_n, 0.095, m='factorio_bronze_dark', rib_m='cast_iron', ribs_per_seg=3)
    # Flanged north output collar joining twin arches
    cyl(0, 0.88, 0.28, 0.24, 0.18, 'factorio_olive_iron', 0.014, axis='y', n=24, seg=2)

    # SOUTH (y = -0.94 .. -0.22): Twin bronze elbows merging into single wide flared olive-iron curved hood/spout!
    for sx in (-1, 1):
        _add_ribbed_hose([(sx * 0.21, -0.26, 0.42), (sx * 0.28, -0.52, 0.46), (sx * 0.14, -0.68, 0.34)], 0.088, m='factorio_bronze_dark', rib_m='cast_iron', ribs_per_seg=2)
    cyl(0, -0.74, 0.32, 0.34, 0.46, 'factorio_olive_iron', 0.022, axis='y', n=28, seg=2)
    sph(0, -0.92, 0.30, 0.32, 'factorio_olive_iron', (1.0, 0.68, 0.92))
    cyl(0, -0.98, 0.22, 0.28, 0.12, 'cast_iron', 0.012, axis='y', n=24, seg=1)


def _add_valve_wheel_simple(x, y, z, r=0.11, axis='y', m='valve_red'):
    rot = {'z': (0, 0, 0), 'x': (0, math.pi / 2, 0), 'y': (math.pi / 2, 0, 0)}[axis]
    tor(x, y, z, r, r * 0.24, m, rot=rot, N=18, Q=8)
    cyl(x, y, z, r * 0.32, r * 0.40, 'cast_iron', 0.005, axis=axis, n=12, seg=1)


def build_uranium_fuel_cell_icon():
    # Iconic Factorio stout vertical glowing emerald uranium cylinder capped with thick dark steel rings!
    cyl(0, 0, 0.56, 0.50, 0.90, 'uranium_235_glow', 0.02, n=36, seg=2)
    # Bottom heavy chamfered steel cap ring
    tor(0, 0, 0.14, 0.49, 0.11, 'factorio_steel_body', N=40, Q=14)
    cyl(0, 0, 0.08, 0.52, 0.12, 'gunmetal', 0.018, n=36, seg=2)
    # Top heavy chamfered steel collar ring surrounding glowing green recessed core
    tor(0, 0, 1.00, 0.49, 0.115, 'factorio_steel_body', N=40, Q=14)
    cyl(0, 0, 0.94, 0.41, 0.12, 'uranium_235_glow', 0.01, n=32, seg=1)


# ============================================================
# PAIR #32: big-electric-pole (2x2) + speed-module
# ============================================================
def build_big_electric_pole():
    # Towering 2x2 tapered steel X-braced transmission tower (z = 0 .. 3.65)
    z_bot, z_top = 0.10, 3.65
    r_bot, r_top = 0.72, 0.22
    for sx in (-1, 1):
        for sy in (-1, 1):
            # Corner concrete/iron base anchor shoe
            cham(sx * r_bot, sy * r_bot, 0.07, 0.34, 0.34, 0.14, 0.08, 'cast_iron', 0.016, seg=2)
            hex_bolt(sx * r_bot, sy * r_bot, 0.16, r=0.032, h=0.026, m='steel')
            tube([(sx * r_bot, sy * r_bot, z_bot), (sx * r_top, sy * r_top, z_top)], 0.044, 'factorio_steel_body', smooth=False)

    levels = 5
    for i in range(levels):
        t0, t1 = i / levels, (i + 1) / levels
        za, zb = z_bot + (z_top - z_bot) * t0, z_bot + (z_top - z_bot) * t1
        ra, rb = r_bot + (r_top - r_bot) * t0, r_bot + (r_top - r_bot) * t1
        ca = [(-ra, -ra, za), (ra, -ra, za), (ra, ra, za), (-ra, ra, za)]
        cb = [(-rb, -rb, zb), (rb, -rb, zb), (rb, rb, zb), (-rb, rb, zb)]
        for k in range(4):
            kn = (k + 1) % 4
            tube([cb[k], cb[kn]], 0.026, 'gunmetal', smooth=False)
            tube([ca[k], cb[kn]], 0.019, 'factorio_steel_body', smooth=False)
            tube([ca[kn], cb[k]], 0.019, 'factorio_steel_body', smooth=False)

    # 2 wide stepped horizontal crossarms with ceramic suspension insulators & copper clamps
    for cz, span_x in ((2.62, 2.28), (3.32, 1.72)):
        box(0, 0, cz, span_x, 0.16, 0.12, 'gunmetal', 0.014, seg=2)
        for sx in (-1, 1):
            ix = sx * (span_x * 0.44)
            cyl(ix, 0, cz - 0.16, 0.056, 0.24, 'ceramic_brown', 0.008, n=16, seg=1)
            for rz in (cz - 0.10, cz - 0.18, cz - 0.26):
                tor(ix, 0, rz, 0.072, 0.020, 'ceramic_brown', N=16, Q=8)
            cyl(ix, 0, cz - 0.30, 0.036, 0.06, 'copper', 0.006, n=14, seg=1)
    # Top spire cap
    cham(0, 0, z_top + 0.08, 0.52, 0.52, 0.16, 0.08, 'cast_iron', 0.016, seg=2)
    cyl(0, 0, z_top + 0.36, 0.045, 0.44, 'duct_steel', 0.006, r2=0.018, n=14, seg=1)


def build_speed_module_icon():
    _build_module_icon('mod_blue', 'bulb_cyan_lit', 'bulb_cyan_off')


# ============================================================
# PAIR #33: small-electric-pole (1x1) + productivity-module
# ============================================================
def build_small_electric_pole():
    # Rustic weathered cedar timber utility pole (z = 0 .. 2.65)
    cyl(0, 0, 0.08, 0.22, 0.16, 'cast_iron', 0.014, n=18, seg=2)
    cyl(0, 0, 1.36, 0.105, 2.58, 'wood_pole', 0.012, r2=0.082, n=18, seg=2)
    # Iron mounting bands & timber crossarm
    for rz in (0.64, 2.18):
        cyl(0, 0, rz, 0.105, 0.06, 'rust_iron', 0.006, n=18, seg=1)
    box(0, 0, 2.36, 1.04, 0.10, 0.10, 'wood_pole', 0.012, seg=2)
    for sx in (-1, 1):
        tube([(0, 0, 2.02), (sx * 0.34, 0, 2.36)], 0.018, 'cast_iron', smooth=False)
    # 3 ceramic insulators & copper wire clamps
    for ix in (-0.42, 0.0, 0.42):
        cyl(ix, 0, 2.48, 0.036, 0.14, 'ceramic_brown', 0.006, n=14, seg=1)
        tor(ix, 0, 2.46, 0.044, 0.014, 'ceramic_brown', N=14, Q=8)
        cyl(ix, 0, 2.56, 0.024, 0.04, 'copper', 0.004, n=12, seg=1)


def build_productivity_module_icon():
    _build_module_icon('mod_red', 'bulb_yellow_lit', 'bulb_red_off')


# ============================================================
# PAIR #34: rocket-silo (9x9) + efficiency-module
# ============================================================
def build_rocket_silo():
    # Colossal Factorio-faithful 9x9 gritty industrial silo complex:
    # Closed interlocking diagonal hazard-striped blast doors over sunken circular pit,
    # wall-to-wall corrugated exhaust ducts, dense crisscrossing pipes & dark corner bunkers!
    cham(0, 0, 0.14, 8.68, 8.68, 0.28, 0.62, 'stone_kiln_dark', 0.036, seg=2)
    cham(0, 0, 0.36, 8.32, 8.32, 0.24, 0.56, 'cast_iron', 0.032, seg=2)

    # Massive sunken circular launch pit (R = 2.65) sealed by CLOSED hazard-striped blast doors
    cyl(0, -0.18, 0.52, 2.96, 0.38, 'gunmetal', 0.030, n=48, seg=2)
    cyl(0, -0.18, 0.44, 2.58, 0.24, 'furnace_void', 0.0, n=44)
    tor(0, -0.18, 0.72, 2.78, 0.22, 'cast_iron', N=48, Q=10)

    # CLOSED interlocking steel & diagonal hazard-striped blast doors spanning the pit!
    for sx in (-1, 1):
        box(sx * 1.18, -0.18, 0.60, 2.28, 4.30, 0.20, 'soot_steel', 0.020, seg=2)
        for k in range(5):
            yy = -1.68 + k * 0.78
            box(sx * 1.18, yy, 0.72, 2.16, 0.28, 0.05, 'factorio_ochre_paint', 0.008, rot=(0, 0, 0.42), seg=1)
        # Heavy hydraulic girder ribs across blast doors
        for ry in (-1.35, 0.0, 1.35):
            box(sx * 1.18, ry - 0.18, 0.76, 2.26, 0.16, 0.08, 'gunmetal', 0.010, seg=1)
    # Center door seam with subtle glowing safety LED markers
    box(0.0, -0.18, 0.73, 0.14, 4.24, 0.08, 'furnace_void', 0.0, seg=1)
    for ly in (-1.5, -0.5, 0.5, 1.5):
        box(0.0, ly - 0.18, 0.78, 0.10, 0.36, 0.04, 'uranium_glow', 0.004, seg=1)

    # Wall-to-wall gritty perimeter machinery bunkers, tanks & trusses filling EVERY corner!
    for sx in (-1, 1):
        for sy in (-1, 1):
            bx, by = sx * 3.38, sy * 3.28
            cham(bx, by, 0.88, 1.84, 1.72, 0.88, 0.24, 'factorio_steel_body' if sx > 0 else 'gunmetal', 0.026, seg=2)
            box(bx, by, 1.36, 1.24, 1.14, 0.18, 'cast_iron', 0.016, seg=1)
            cyl(bx - sx * 0.26, by - sy * 0.22, 1.56, 0.34, 0.32, 'factorio_olive_iron', 0.018, n=20, seg=1)
            cyl(bx + sx * 0.36, by + sy * 0.32, 1.58, 0.22, 0.42, 'soot_steel', 0.014, n=18, seg=1)

    # Large sunken dark circular exhaust pit on south-right (Factorio signature detail!)
    cyl(1.48, -3.26, 0.56, 0.88, 0.36, 'cast_iron', 0.022, n=32, seg=2)
    cyl(1.48, -3.26, 0.68, 0.66, 0.22, 'furnace_void', 0.0, n=28)
    tor(1.48, -3.26, 0.76, 0.76, 0.085, 'gunmetal', N=32, Q=8)

    # South-left hydraulic ram cluster & coolant drums
    for cx in (-1.92, -0.98):
        cyl(cx, -3.24, 0.86, 0.48, 0.88, 'factorio_olive_iron', 0.024, n=24, seg=2)
        sph(cx, -3.24, 1.30, 0.46, 'factorio_steel_body', (1.0, 1.0, 0.42))

    # North & East massive curved corrugated dark-bronze exhaust ducts!
    _add_ribbed_hose([(-2.85, 3.12, 1.08), (-1.42, 3.48, 1.48), (0.68, 3.42, 1.52), (2.48, 2.86, 1.18)], 0.28, m='factorio_bronze_dark', rib_m='cast_iron', ribs_per_seg=4)
    _add_ribbed_hose([(3.24, 2.28, 1.08), (3.58, 0.48, 1.38), (3.44, -1.68, 1.24)], 0.24, m='factorio_bronze_dark', rib_m='cast_iron', ribs_per_seg=4)
    _add_ribbed_hose([(-3.36, 1.98, 0.96), (-3.58, -0.18, 1.28), (-3.28, -2.08, 0.94)], 0.22, m='factorio_steel_body', rib_m='cast_iron', ribs_per_seg=3)

    # Dense crisscrossing perimeter flanged steel/olive/bronze pipes
    pipe_sets = [
        ([(-2.4, 2.9, 0.72), (-0.4, 2.9, 1.02), (1.8, 2.9, 0.78)], 0.13, 'factorio_steel_body'),
        ([(-2.9, -2.6, 0.74), (-2.9, 0.2, 1.12), (-2.9, 2.4, 0.74)], 0.125, 'blast_pipe'),
        ([(2.9, -2.4, 0.74), (2.9, 0.4, 1.16), (2.9, 2.4, 0.74)], 0.125, 'factorio_olive_iron'),
        ([(-1.8, -3.5, 0.64), (0.1, -3.5, 0.88), (0.9, -3.2, 0.74)], 0.12, 'factorio_bronze_dark'),
        ([(-0.4, 3.6, 0.92), (-0.4, 2.6, 1.32), (0.8, 2.6, 1.22)], 0.115, 'valve_red'),
    ]
    for pts, rad, mat in pipe_sets:
        flanged_pipe(pts, rad, m=mat, flange_m='cast_iron')

    # Corner safety beacon posts
    for sx in (-1, 1):
        for sy in (-1, 1):
            cyl(sx * 4.08, sy * 3.98, 1.02, 0.12, 1.04, 'gunmetal', 0.012, n=14, seg=1)
            sph(sx * 4.08, sy * 3.98, 1.56, 0.10, 'fuel_amber_glow')


def build_efficiency_module_icon():
    _build_module_icon('mod_green', 'bulb_green_lit', 'bulb_green_off')


# ============================================================
# Batch Registry & Runner
# ============================================================
BATCH = [
    (25, 'steam-engine',      build_steam_engine,      3.0,  6.6, 0.56,  88, 'chemical-science-pack',   build_chemical_science_icon,   2.24, (0, 0, 0.72),  (0.0, -0.95, 0.56)),
    (26, 'steam-turbine',     build_steam_turbine,     3.0,  6.6, 0.56,  88, 'military-science-pack',   build_military_science_icon,   2.24, (0, 0, 0.72),  (0.0, -0.95, 0.56)),
    (27, 'nuclear-reactor',   build_nuclear_reactor,   5.0,  6.4, 0.55,  88, 'production-science-pack', build_production_science_icon, 2.24, (0, 0, 0.72),  (0.0, -0.95, 0.56)),
    (28, 'heat-exchanger',    build_heat_exchanger,    3.0,  4.8, 0.54, 108, 'utility-science-pack',    build_utility_science_icon,    2.24, (0, 0, 0.72),  (0.0, -0.95, 0.56)),
    (29, 'centrifuge',        build_centrifuge,        3.0,  4.4, 0.54, 112, 'uranium-235',             build_uranium_235_icon,        2.10, (0.04, 0, 0.30),(0.16, -0.84, 0.90)),
    (30, 'pumpjack',          build_pumpjack,          3.0,  4.6, 0.58, 108, 'uranium-238',             build_uranium_238_icon,        1.98, (0.04, 0, 0.34),(0.16, -0.84, 0.90)),
    (31, 'offshore-pump',     build_offshore_pump,     1.0,  3.0, 0.58, 144, 'uranium-fuel-cell',       build_uranium_fuel_cell_icon,  1.96, (0, 0, 0.54),  (0.10, -0.92, 0.76)),
    (32, 'big-electric-pole', build_big_electric_pole, 2.0,  5.6, 0.74,  94, 'speed-module',            build_speed_module_icon,       2.12, (0, -0.04, 0.38),(0.18, -0.86, 0.88)),
    (33, 'small-electric-pole', build_small_electric_pole, 1.0, 4.2, 0.76, 116, 'productivity-module',  build_productivity_module_icon, 2.12, (0, -0.04, 0.38),(0.18, -0.86, 0.88)),
    (34, 'rocket-silo',       build_rocket_silo,       9.0, 11.2, 0.54,  58, 'efficiency-module',       build_efficiency_module_icon,  2.12, (0, -0.04, 0.38),(0.18, -0.86, 0.88)),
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
