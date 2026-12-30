# Batch Pairs #35 - #44 v3 (High-Fidelity Weathered Factorio Overhaul)
# Usage: blender --background --python hq_batch_35_44.py -- all
#    or: blender --background --python hq_batch_35_44.py -- 35,42,43
import math
import os
import sys
import time

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import bpy
import bmesh
from mathutils import Vector, Matrix
import hq_kit as hk
from hq_kit import (
    box, cyl, sph, tor, poly, cham, tapered_frustum, cut, tube,
    hex_bolt, rivet, flanged_pipe, hazard_strip, link,
)

BASE_OUT = os.path.join(os.path.dirname(os.path.abspath(__file__)), 'out', 'hq')


def parse_only():
    if '--' not in sys.argv:
        return None
    a = sys.argv[sys.argv.index('--') + 1:]
    if not a or a[0] == 'all':
        return None
    return {int(x) for x in a[0].split(',') if x.strip().isdigit()}


def _add_ribbed_hose(pts, r, m='copper', rib_m='cast_iron', ribs_per_seg=3):
    tube(pts, r, m)
    for i in range(len(pts) - 1):
        p0, p1 = Vector(pts[i]), Vector(pts[i + 1])
        d = p1 - p0
        if d.length > 0.08:
            rot = d.normalized().to_track_quat('Z', 'Y').to_euler()
            for k in range(1, ribs_per_seg + 1):
                t = k / (ribs_per_seg + 1)
                p = p0 + d * t
                cyl(p.x, p.y, p.z, r * 1.24, 0.026, rib_m, 0.004, axis=rot, n=14, seg=1)


def _add_gear(x, y, z, r_out, r_in, h, teeth, m='forged_gear_iron', rot=(0, 0, 0)):
    pts = []
    for i in range(teeth):
        a0 = i * (2 * math.pi / teeth)
        step = (2 * math.pi / teeth) / 4.0
        pts.append((math.cos(a0) * r_in, math.sin(a0) * r_in))
        pts.append((math.cos(a0 + step * 0.7) * r_out, math.sin(a0 + step * 0.7) * r_out))
        pts.append((math.cos(a0 + step * 2.0) * r_out, math.sin(a0 + step * 2.0) * r_out))
        pts.append((math.cos(a0 + step * 2.7) * r_in, math.sin(a0 + step * 2.7) * r_in))
    poly(pts, z, h, m, b=0.006, loc=(x, y), rot=rot, seg=1)
    cyl(x, y, z, r_in * 0.44, h * 1.38, 'cast_iron', 0.005, axis=rot, n=16, seg=1)


def _add_insulator_post(x, y, z0, cap_mat='batt_red', h=0.26):
    cyl(x, y, z0 + h * 0.48, 0.032, h, 'factorio_steel_body', 0.004, n=12, seg=1)
    for k in range(3):
        dz = z0 + 0.065 + k * (h * 0.22)
        cyl(x, y, dz, 0.068 - k * 0.005, 0.032, 'plastic_white', 0.006, n=16, seg=1)
    cyl(x, y, z0 + h + 0.015, 0.056, 0.062, cap_mat, 0.012, n=16, seg=1)
    sph(x, y, z0 + h + 0.048, 0.048, cap_mat, (1.0, 1.0, 0.65))


def _build_combinator_1x2(body_mat, has_front_vent=False, side_hose=False):
    # Compact squat weathered Factorio 1x2 combinator matching ORIGINAL proportions (total Y ~ 1.18)
    cham(0, 0.06, 0.14, 0.86, 0.82, 0.26, 0.09, 'cast_iron', 0.014, seg=2)
    for sx in (-1, 1):
        cham(sx * 0.26, -0.46, 0.14, 0.28, 0.30, 0.28, 0.05, 'cast_iron', 0.012, seg=2)
        cham(sx * 0.26, -0.46, 0.28, 0.26, 0.28, 0.14, 0.04, body_mat, 0.012, seg=2)

    # Compact colored chassis & angled hood deck
    cham(0, 0.04, 0.34, 0.82, 0.74, 0.38, 0.09, body_mat, 0.022, seg=2)
    cham(0, 0.06, 0.51, 0.74, 0.66, 0.10, 0.08, body_mat, 0.016, seg=2)
    # Heavy bolted brushed-steel corner brackets, side plates & twin top clamping straps
    for sx in (-1, 1):
        box(sx * 0.31, 0.06, 0.48, 0.10, 0.68, 0.18, 'factorio_steel_body', 0.008, seg=1)
        box(sx * 0.42, 0.02, 0.28, 0.08, 0.28, 0.20, 'factorio_steel_body', 0.008, seg=1)
        for ry in (-0.22, 0.34):
            rivet(sx * 0.32, ry, 0.57, r=0.020, m='copper')

    # Larger bold square steel-bezeled dot-matrix LED display on top center
    cham(0, 0.08, 0.58, 0.54, 0.48, 0.09, 0.06, 'factorio_steel_body', 0.010, seg=2)
    box(0, 0.08, 0.62, 0.44, 0.38, 0.04, 'furnace_void', 0.0, seg=1)
    for gx in range(6):
        for gy in range(6):
            px = -0.165 + gx * 0.066
            py = -0.125 + gy * 0.050
            cyl(px, py + 0.08, 0.645, 0.017, 0.02, 'cast_iron', 0.002, n=8, seg=1)

    if has_front_vent:
        box(0, -0.24, 0.52, 0.48, 0.14, 0.10, 'factorio_steel_body', 0.008, seg=1)
        for k in range(6):
            box(-0.175 + k * 0.070, -0.24, 0.56, 0.032, 0.10, 0.05, 'furnace_void', 0.0, seg=1)

    # Compact rear crossbar & shorter north insulator posts
    box(0, 0.48, 0.36, 0.74, 0.10, 0.09, 'factorio_steel_body', 0.008, seg=1)
    for sx in (-1, 1):
        box(sx * 0.26, 0.44, 0.24, 0.12, 0.16, 0.22, 'cast_iron', 0.008, seg=1)
    _add_insulator_post(-0.26, 0.48, 0.40, 'batt_red', h=0.26)
    _add_insulator_post(0.26, 0.48, 0.40, 'sci_green', h=0.26)

    # 2 shorter south insulator posts on stubby twin front feet
    _add_insulator_post(-0.26, -0.48, 0.32, 'batt_red', h=0.22)
    _add_insulator_post(0.26, -0.48, 0.32, 'sci_green', h=0.22)

    # Thick bold looping red & green wire bundles wrapping across front gap AND around both flanks!
    tube([(-0.26, -0.42, 0.42), (-0.40, -0.28, 0.56), (-0.18, -0.18, 0.48)], 0.038, 'batt_red')
    tube([(0.26, -0.42, 0.42), (0.40, -0.28, 0.56), (0.18, -0.18, 0.48)], 0.038, 'sci_green')
    tube([(-0.26, -0.42, 0.38), (-0.48, -0.02, 0.44), (-0.26, 0.42, 0.48)], 0.036, 'batt_red')
    tube([(0.26, -0.42, 0.38), (0.48, -0.02, 0.44), (0.26, 0.42, 0.48)], 0.036, 'sci_green')
    tube([(-0.22, -0.34, 0.36), (-0.06, -0.36, 0.46), (0.04, -0.26, 0.44)], 0.032, 'batt_red')
    tube([(0.22, -0.34, 0.36), (0.06, -0.36, 0.46), (-0.04, -0.26, 0.44)], 0.032, 'sci_green')

    if side_hose:
        _add_ribbed_hose([
            (-0.42, 0.24, 0.34),
            (-0.54, 0.02, 0.42),
            (-0.48, -0.24, 0.34),
            (-0.32, -0.36, 0.28),
        ], 0.048, m='factorio_ochre_paint', rib_m='cast_iron', ribs_per_seg=3)


def _build_droplet_icon(fluid_mat):
    # Analytic smooth tangent-sphere-to-cone-to-rounded-apex teardrop (exact Factorio fluid droplet silhouette!)
    R_bot = 0.42
    z_bot = 0.42
    R_tip = 0.068
    z_top = 1.38
    dz = z_top - z_bot
    sin_a = (R_bot - R_tip) / dz
    cos_a = math.sqrt(max(0.0, 1.0 - sin_a * sin_a))
    alpha = math.asin(sin_a)

    profile = []
    # Lower sphere: angle -pi/2 .. alpha
    n_bot = 18
    for i in range(n_bot + 1):
        th = -math.pi / 2 + (alpha + math.pi / 2) * (i / n_bot)
        profile.append((R_bot * math.cos(th), z_bot + R_bot * math.sin(th)))
    # Straight tangent cone segment
    p0 = (R_bot * cos_a, z_bot + R_bot * sin_a)
    p1 = (R_tip * cos_a, z_top + R_tip * sin_a)
    n_cone = 10
    for i in range(1, n_cone):
        t = i / n_cone
        profile.append((p0[0] + (p1[0] - p0[0]) * t, p0[1] + (p1[1] - p0[1]) * t))
    # Rounded apex cap: angle alpha .. pi/2
    n_top = 10
    for i in range(n_top + 1):
        th = alpha + (math.pi / 2 - alpha) * (i / n_top)
        profile.append((R_tip * math.cos(th), z_top + R_tip * math.sin(th)))

    bm = bmesh.new()
    segs = 44
    verts_grid = []
    for r, z in profile:
        r_safe = max(0.002, r)
        row = []
        for j in range(segs):
            a = j * (2 * math.pi / segs)
            row.append(bm.verts.new((math.cos(a) * r_safe, math.sin(a) * r_safe, z)))
        verts_grid.append(row)
    for i in range(len(verts_grid) - 1):
        for j in range(segs):
            jn = (j + 1) % segs
            bm.faces.new((verts_grid[i][j], verts_grid[i][jn], verts_grid[i + 1][jn], verts_grid[i + 1][j]))
    bm.faces.new(verts_grid[0][::-1])
    bm.faces.new(verts_grid[-1])
    bmesh.ops.recalc_face_normals(bm, faces=bm.faces)
    me = bpy.data.meshes.new('droplet')
    bm.to_mesh(me)
    bm.free()
    link(me, 'droplet', fluid_mat, (0, 0, 0.0), (0, 0, 0), 0.0)


def _det_crystal_disp(p, seed):
    s1 = math.sin(p.x * 5.6 + seed * 1.4) * math.cos(p.y * 5.1 - seed * 0.9)
    s2 = math.sin(p.z * 6.8 + p.x * 3.8 + seed * 2.1)
    s3 = math.cos(p.y * 6.2 - p.z * 4.7 + seed * 0.7)
    return 0.84 + 0.18 * s1 + 0.14 * s2 + 0.08 * s3


def _make_crystal_shard(loc, scale, rot, m, seed):
    bm = bmesh.new()
    bmesh.ops.create_icosphere(bm, subdivisions=3, radius=1.0)
    for v in bm.verts:
        d = _det_crystal_disp(v.co, seed)
        v.co = Vector((v.co.x * d * scale[0], v.co.y * d * scale[1], v.co.z * d * scale[2]))
    bmesh.ops.recalc_face_normals(bm, faces=bm.faces)
    me = bpy.data.meshes.new('shard')
    bm.to_mesh(me)
    bm.free()
    return link(me, 'shard', m, loc, rot, 0.0)


# ============================================================
# PAIR #35: burner-mining-drill (2x2) + iron-stick
# ============================================================
def build_burner_mining_drill():
    # Dramatic 4-legged dark-charcoal-iron spider derrick (NO flat square table!)
    tor(0, -0.02, 0.05, 0.34, 0.055, 'cast_iron', N=24, Q=8)
    cyl(0, -0.02, 0.03, 0.30, 0.04, 'furnace_void', 0.0, n=24)

    # Bold thick vertical twisted spiral auger clearly visible right through open arch!
    cyl(0, -0.02, 0.48, 0.105, 0.88, 'soot_steel', 0.008, n=20, seg=1)
    for k in range(9):
        zk = 0.10 + k * 0.085
        ang = k * 0.92
        box(math.cos(ang) * 0.125, -0.02 + math.sin(ang) * 0.125, zk, 0.27, 0.12, 0.038, 'steel_beam', 0.006, rot=(0.28, -0.20, ang), seg=1)

    # 4 broad curved rectangular-profile steel arch legs sweeping straight into compact central crown hub!
    for sx in (-1, 1):
        for sy in (-1, 1):
            leg_pts = [
                (sx * 0.26, sy * 0.20, 0.88),
                (sx * 0.48, sy * 0.38, 0.72),
                (sx * 0.68, sy * 0.56, 0.40),
                (sx * 0.80, sy * 0.72, 0.06),
            ]
            for i in range(len(leg_pts) - 1):
                p0, p1 = Vector(leg_pts[i]), Vector(leg_pts[i + 1])
                mid = (p0 + p1) * 0.5
                d = p1 - p0
                rot = d.normalized().to_track_quat('Z', 'Y').to_euler()
                box(mid.x, mid.y, mid.z, 0.15, 0.11, d.length + 0.06, 'soot_steel' if i % 2 == 0 else 'cast_iron', 0.012, rot=rot, seg=1)
            box(sx * 0.80, sy * 0.72, 0.05, 0.22, 0.18, 0.08, 'cast_iron', 0.010, seg=1)

    # Compact dark central crown hub + vertical lower-right guide frame rail
    cham(0, 0.08, 0.88, 0.68, 0.56, 0.20, 0.08, 'cast_iron', 0.016, seg=2)
    box(0.46, -0.46, 0.44, 0.10, 0.10, 0.86, 'soot_steel', 0.008, seg=1)
    box(0.46, -0.46, 0.44, 0.06, 0.04, 0.66, 'furnace_void', 0.0, seg=1)

    # Compact slanted rusty-copper flared fuel hopper chute tucked at top-left
    cham(-0.42, 0.38, 1.00, 0.46, 0.46, 0.30, 0.05, 'factorio_bronze_dark', 0.014, seg=2)
    box(-0.42, 0.38, 1.15, 0.32, 0.32, 0.06, 'coal_black', 0.010, seg=1)
    box(-0.42, 0.72, 0.90, 0.30, 0.38, 0.16, 'soot_steel', 0.010, rot=(0.24, 0, 0), seg=1)

    # Tightly clustered exposed gearbox of 4 crisp gleaming steel/brass toothed gears tilted toward camera!
    _add_gear(0.14, -0.02, 1.02, 0.22, 0.17, 0.065, 12, 'forged_gear_iron', rot=(math.pi / 2 - 0.35, 0, 0.15))
    _add_gear(0.36, -0.10, 0.92, 0.18, 0.135, 0.06, 10, 'factorio_ochre_paint', rot=(math.pi / 2 - 0.35, 0, 0.35))
    _add_gear(0.18, -0.22, 0.82, 0.15, 0.11, 0.055, 9, 'steel_beam', rot=(math.pi / 2 - 0.35, 0, 0.0))
    _add_gear(0.38, 0.12, 1.08, 0.16, 0.12, 0.06, 10, 'steel_beam', rot=(math.pi / 2 - 0.35, 0, 0.25))
    cyl(-0.08, 0.36, 1.24, 0.075, 0.42, 'soot_steel', 0.008, n=16, seg=1)


def build_iron_stick_icon():
    # Slimmer solid forged dark-steel cylindrical bar at steeper -56 deg TL->BR (no collar rings or hole!)
    ang = math.radians(-56.0)
    rot = (0.0, math.pi / 2, ang)
    cyl(0, 0, 0.22, 0.105, 1.82, 'steel_beam', 0.020, axis=rot, n=32, seg=3)


# ============================================================
# PAIR #36: heat-pipe (1x1) + uranium-ore
# ============================================================
def build_heat_pipe():
    # Accurate slim 1x1 scale matching ORIGINAL (width ~ 0.34, len = 0.84, z = 0.14)
    for sx in (-0.072, 0.072):
        # Muted dark bronze-iron twin-lobe core barrels
        cyl(sx, 0.0, 0.14, 0.095, 0.84, 'soot_steel', 0.010, axis='y', n=24, seg=2)
        # Warm burnished copper center waist band
        cyl(sx, 0.0, 0.14, 0.102, 0.14, 'copper', 0.006, axis='y', n=24, seg=1)
        # Curved twin-lobe perforated dark-bronze end sleeves
        for sy in (-0.28, 0.28):
            cyl(sx, sy, 0.14, 0.108, 0.20, 'factorio_bronze_dark', 0.010, axis='y', n=24, seg=2)
            for dy in (-0.06, -0.02, 0.02, 0.06):
                for da in (-0.42, 0.0, 0.42):
                    vx = sx + math.sin(da) * 0.102
                    vz = 0.14 + math.cos(da) * 0.102
                    cyl(vx, sy + dy, vz, 0.014, 0.022, 'furnace_void', 0.0, axis=(0, da, 0), n=8)
    # Slim bolted clamp bands at y = +-0.11 with tiny side lugs
    for sy in (-0.11, 0.11):
        cham(0, sy, 0.14, 0.34, 0.075, 0.21, 0.04, 'cast_iron', 0.008, seg=2)
        for sx in (-0.19, 0.19):
            box(sx, sy, 0.13, 0.055, 0.055, 0.075, 'gunmetal', 0.006, seg=1)
        for rx in (-0.08, 0.08):
            rivet(rx, sy, 0.245, r=0.014, m='copper')


def build_uranium_ore_icon():
    # 7 scattered distinct angular crystalline ore nuggets with clear dark gaps matching Factorio uranium-ore.png!
    shards = [
        (( 0.10,  0.42, 0.28), (0.25, 0.28, 0.22), (0.2, 0.4, 0.1),   1.1),
        ((-0.54,  0.24, 0.20), (0.14, 0.30, 0.14), (0.5, -0.3, 0.9),  2.3),
        (( 0.32, -0.34, 0.24), (0.24, 0.26, 0.22), (-0.3, 0.2, 0.4),  3.7),
        ((-0.18, -0.06, 0.18), (0.18, 0.20, 0.18), (0.1, -0.4, -0.5), 4.9),
        (( 0.62,  0.10, 0.16), (0.11, 0.13, 0.11), (0.4, 0.5, 0.2),   6.1),
        ((-0.50, -0.36, 0.15), (0.15, 0.20, 0.13), (-0.2, 0.3, 0.8),  7.4),
        ((-0.12, -0.56, 0.12), (0.11, 0.11, 0.10), (0.3, 0.1, -0.3),  8.2),
    ]
    for loc, sc, rot, seed in shards:
        _make_crystal_shard(loc, sc, rot, 'uranium_ore_chunk', seed)


# ============================================================
# PAIR #37: small-lamp (1x1) + space-science-pack
# ============================================================
def build_small_lamp():
    # Cool weathered light-steel-grey wider squat chamfered base matching ORIGINAL
    cham(0, -0.02, 0.10, 0.84, 0.76, 0.20, 0.09, 'factorio_steel_body', 0.018, seg=2)
    # Dark gunmetal vertical skirt ribs
    for sx in (-0.22, 0.22):
        box(sx, -0.40, 0.10, 0.07, 0.08, 0.16, 'gunmetal', 0.008, seg=1)
        box(sx, 0.36, 0.10, 0.07, 0.08, 0.16, 'gunmetal', 0.008, seg=1)
    for sy in (-0.18, 0.18):
        box(-0.42, sy, 0.10, 0.08, 0.07, 0.16, 'gunmetal', 0.008, seg=1)
        box(0.42, sy, 0.10, 0.08, 0.07, 0.16, 'gunmetal', 0.008, seg=1)
    # 4 small copper corner rivets
    for sx in (-0.31, 0.31):
        for sy in (-0.27, 0.24):
            rivet(sx, sy, 0.20, r=0.024, m='copper')
    # Neat slim rear-right steel+copper terminal post
    box(0.34, 0.26, 0.20, 0.16, 0.16, 0.20, 'factorio_steel_body', 0.010, seg=1)
    cyl(0.35, 0.27, 0.36, 0.028, 0.16, 'copper', 0.005, n=14, seg=1)
    # Dark reflector collar & visible warm coiled copper incandescent filament
    cham(0, -0.02, 0.21, 0.54, 0.50, 0.04, 0.08, 'gunmetal', 0.008, seg=1)
    tor(0, -0.02, 0.36, 0.115, 0.018, 'copper', rot=(math.pi / 2, 0, 0), N=24, Q=8)
    tube([(-0.10, -0.02, 0.23), (-0.10, -0.02, 0.36)], 0.014, 'trace_gold')
    tube([(0.10, -0.02, 0.23), (0.10, -0.02, 0.36)], 0.014, 'trace_gold')
    # Wider chunky rounded-square frosted glass lantern dome
    tapered_frustum(0.20, 0.54, 0.58, 0.54, 0.34, 0.30, c0=0.14, c1=0.09, m='glass_clear', b=0.04, seg=3)


def build_space_science_icon():
    hk.build_science_flask_icon('sci_white')


# ============================================================
# PAIR #38: constant-combinator (1x1) + concrete
# ============================================================
def build_constant_combinator():
    # Compact squat weathered crimson-iron housing framed with bolted steel trim plates
    cham(0, -0.02, 0.07, 0.88, 0.68, 0.14, 0.08, 'cast_iron', 0.014, seg=2)
    cham(0, -0.02, 0.28, 0.84, 0.64, 0.34, 0.08, 'combinator_red', 0.022, seg=2)
    cham(0, 0.02, 0.46, 0.72, 0.50, 0.08, 0.06, 'combinator_red', 0.016, seg=2)
    # Bolted brushed-steel edge trim & top-left horizontal louvered vent grille
    box(-0.16, 0.04, 0.50, 0.30, 0.24, 0.05, 'factorio_steel_body', 0.008, seg=1)
    for k in range(5):
        box(-0.16, -0.04 + k * 0.04, 0.525, 0.22, 0.018, 0.02, 'furnace_void', 0.0, seg=1)
    for sx in (-0.36, 0.36):
        box(sx, -0.02, 0.28, 0.08, 0.58, 0.30, 'factorio_steel_body', 0.008, seg=1)
    # Status indicator lens top-right
    cyl(0.24, 0.12, 0.50, 0.056, 0.05, 'factorio_steel_body', 0.006, n=16, seg=1)
    sph(0.24, 0.12, 0.525, 0.038, 'bulb_cyan_off')
    # Bold thick brass-ochre corrugated conduit wrapping across full lower-front face into top-right gland
    _add_ribbed_hose([
        (-0.40, -0.24, 0.22),
        (-0.18, -0.40, 0.24),
        (0.24, -0.38, 0.28),
        (0.26, -0.10, 0.46),
    ], 0.056, m='factorio_ochre_paint', rib_m='cast_iron', ribs_per_seg=4)
    # Compact short north red/green insulator posts on dark steel bar
    box(0, 0.34, 0.32, 0.72, 0.08, 0.08, 'cast_iron', 0.008, seg=1)
    _add_insulator_post(-0.26, 0.34, 0.36, 'batt_red', h=0.24)
    _add_insulator_post(0.26, 0.34, 0.36, 'sci_green', h=0.24)
    tube([(-0.26, 0.30, 0.44), (-0.30, 0.16, 0.52), (-0.18, 0.12, 0.46)], 0.028, 'batt_red')
    tube([(0.26, 0.30, 0.44), (0.30, 0.16, 0.52), (0.18, 0.12, 0.46)], 0.028, 'sci_green')


def build_concrete_icon():
    # Gritty mid-dark architectural concrete cube rotated 34 deg with beveled interlocking paver slabs
    ang = math.radians(34.0)
    box(0, 0, 0.30, 1.18, 1.18, 0.62, 'concrete_grey', 0.024, rot=(0, 0, ang), seg=2)
    ca, sa = math.cos(ang), math.sin(ang)
    pavers = [
        (-0.30,  0.30, 0.52, 0.50),
        ( 0.26,  0.36, 0.54, 0.38),
        ( 0.26, -0.08, 0.54, 0.42),
        (-0.28, -0.18, 0.52, 0.40),
        (-0.28, -0.46, 0.52, 0.18),
        ( 0.26, -0.44, 0.54, 0.22),
    ]
    for lx, ly, w, d in pavers:
        wx = lx * ca - ly * sa
        wy = lx * sa + ly * ca
        box(wx, wy, 0.62, w - 0.04, d - 0.04, 0.055, 'concrete_grey', 0.012, rot=(0, 0, ang), seg=2)


# ============================================================
# PAIR #39: arithmetic-combinator (1x2) + explosives
# ============================================================
def build_arithmetic_combinator():
    _build_combinator_1x2('combinator_blue')


def build_explosives_icon():
    # Tilted toward camera so the 7-stick hexagonal cross-section honeycomb face clearly faces bottom-left!
    ang = math.radians(48.0)
    rot = (0.0, math.pi / 2, ang)
    u = Vector((math.cos(ang), math.sin(ang), 0.0))
    v = Vector((-math.sin(ang), math.cos(ang), 0.0))
    w = Vector((0.0, 0.0, 1.0))

    r_stick = 0.138
    d = r_stick * 2.02
    offsets = [(0, 0)] + [(math.cos(k * math.pi / 3) * d, math.sin(k * math.pi / 3) * d) for k in range(6)]
    for ov, ow in offsets:
        p = v * ov + w * (0.34 + ow)
        cyl(p.x, p.y, p.z, r_stick, 1.18, 'dynamite_red', 0.016, axis=rot, n=24, seg=2)
        ef = p - u * 0.595
        cyl(ef.x, ef.y, ef.z, r_stick * 0.62, 0.03, 'furnace_void', 0.0, axis=rot, n=18)

    for s in (-0.26, 0.26):
        ps = u * s + w * 0.34
        cyl(ps.x, ps.y, ps.z, d + r_stick * 1.12, 0.17, 'factorio_steel_body', 0.014, axis=rot, n=36, seg=2)

    tip = -u * 0.80 + w * 0.24
    for ov, ow in offsets[:4]:
        sf = -u * 0.57 + v * ov + w * (0.34 + ow)
        tube([tuple(sf), tuple(tip)], 0.018, 'cast_iron')
    curly = [
        tuple(tip),
        tuple(tip - u * 0.14 + v * 0.06 - w * 0.06),
        tuple(tip - u * 0.24 - v * 0.12 - w * 0.12),
    ]
    tube(curly, 0.026, 'cast_iron')


# ============================================================
# PAIR #40: decider-combinator (1x2) + water
# ============================================================
def build_decider_combinator():
    _build_combinator_1x2('combinator_yellow', side_hose=True)


def build_water_icon():
    _build_droplet_icon('fluid_water')


# ============================================================
# PAIR #41: selector-combinator (1x2) + crude-oil
# ============================================================
def build_selector_combinator():
    _build_combinator_1x2('combinator_green', has_front_vent=True, side_hose=True)


def build_crude_oil_icon():
    _build_droplet_icon('fluid_oil')


# ============================================================
# PAIR #42: foundry (5x5) + petroleum-gas
# ============================================================
def build_foundry():
    # Dense dark-iron 5x5 Vulcanus industrial fortress (NO bright orange ring!)
    cyl(0, -0.04, 0.14, 2.26, 0.28, 'cast_iron', 0.032, n=40, seg=2)
    cyl(0, -0.04, 0.29, 2.10, 0.08, 'gunmetal', 0.012, n=36, seg=1)
    tor(0, -0.04, 0.28, 2.14, 0.12, 'cast_iron', N=40, Q=10)
    # Recessed structural grate bars & dark bronze perimeter slag conduits
    for k in range(12):
        a = k * (math.pi / 6)
        box(math.cos(a) * 1.56, math.sin(a) * 1.56 - 0.04, 0.34, 0.88, 0.22, 0.12, 'cast_iron', 0.010, rot=(0, 0, a), seg=1)
    _add_ribbed_hose([(math.cos(k * math.pi / 4) * 1.94, math.sin(k * math.pi / 4) * 1.94 - 0.04, 0.40) for k in range(9)], 0.105, m='factorio_bronze_dark', rib_m='cast_iron', ribs_per_seg=2)

    # Side fluid connection collars
    for a_deg in (0, 90, 180, 270):
        a = math.radians(a_deg)
        cyl(math.cos(a) * 2.26, math.sin(a) * 2.26 - 0.04, 0.30, 0.26, 0.28, 'factorio_olive_iron', 0.014, axis=(math.sin(a) * math.pi / 2, -math.cos(a) * math.pi / 2, 0), n=18, seg=1)

    # Left flank dense tiered olive-iron & bronze pre-heater modules + diagonal ribbed intake ducts!
    cham(-1.42, 0.36, 0.82, 0.96, 1.24, 0.94, 0.12, 'factorio_olive_iron', 0.020, seg=2)
    box(-1.44, -0.26, 0.88, 0.68, 0.14, 0.56, 'foundry_terracotta', 0.010, seg=1)
    box(-1.44, -0.32, 0.88, 0.42, 0.08, 0.14, 'molten_glow', 0.0, seg=1)
    cham(-1.26, 1.18, 0.72, 0.86, 0.74, 0.76, 0.10, 'gunmetal', 0.018, seg=2)
    _add_ribbed_hose([(-1.72, -0.06, 0.58), (-1.62, 0.78, 1.56), (-0.72, 0.58, 2.08)], 0.165, m='factorio_bronze_dark', rib_m='cast_iron', ribs_per_seg=3)
    _add_ribbed_hose([(-1.66, -0.64, 0.62), (-1.38, -0.22, 1.28), (-0.78, 0.12, 1.62)], 0.125, m='factorio_steel_body', rib_m='cast_iron', ribs_per_seg=2)

    # Center-back tall 3-tier riveted muted dark-rust blast furnace tower
    tx, ty = -0.18, 0.34
    cyl(tx, ty, 0.72, 1.14, 0.82, 'foundry_terracotta', 0.028, r2=1.02, n=32, seg=2)
    cyl(tx, ty, 1.46, 1.00, 0.74, 'foundry_terracotta', 0.028, r2=0.86, n=32, seg=2)
    cyl(tx, ty, 2.12, 0.84, 0.64, 'foundry_terracotta', 0.024, r2=0.70, n=32, seg=2)
    for hz, hr in ((1.08, 1.04), (1.80, 0.88), (2.42, 0.72)):
        tor(tx, ty, hz, hr, 0.06, 'cast_iron', N=32, Q=8)
    box(tx, ty - 0.90, 1.42, 0.72, 0.16, 0.28, 'cast_iron', 0.012, seg=1)
    box(tx, ty - 0.94, 1.42, 0.54, 0.12, 0.14, 'molten_glow', 0.0, seg=1)

    # Intricate steel skip-hoist ore hopper & twin pale-steel arched blast mains
    box(tx + 0.10, ty + 0.14, 2.56, 1.18, 0.84, 0.40, 'foundry_terracotta', 0.020, seg=2)
    box(tx + 0.10, ty + 0.14, 2.80, 0.90, 0.60, 0.14, 'coal_black', 0.014, seg=1)
    for sx in (-0.54, 0.54):
        for sy in (-0.36, 0.36):
            cyl(tx + 0.10 + sx, ty + 0.14 + sy, 2.88, 0.048, 0.68, 'factorio_steel_body', 0.005, n=10, seg=1)
        flanged_pipe([
            (tx + sx * 1.48, ty - 0.14, 1.84),
            (tx + sx * 1.32, ty + 0.06, 2.84),
            (tx + sx * 0.42, ty + 0.14, 3.06),
        ], 0.16, m='blast_pipe', flange_m='cast_iron')
    tube([(tx - 0.50, ty - 0.32, 3.16), (tx + 0.70, ty - 0.32, 3.16)], 0.04, 'cast_iron')

    # Front-right deep casting basin + glowing pool + tilted ribbed crucible ladle pouring wide fiery cascade!
    cyl(0.85, -0.70, 0.24, 0.84, 0.22, 'furnace_void', 0.0, n=28)
    cyl(0.85, -0.70, 0.32, 0.70, 0.08, 'molten_glow', 0.0, n=24)
    cyl(0.94, -0.54, 1.16, 0.48, 0.58, 'cast_iron', 0.022, axis=(1.05, 0.22, 0.22), n=28, seg=2)
    tor(0.88, -0.78, 1.04, 0.42, 0.055, 'factorio_steel_body', rot=(1.05, 0.22, 0.22), N=28, Q=8)
    cyl(0.88, -0.74, 1.06, 0.38, 0.18, 'molten_glow', 0.0, axis=(1.05, 0.22, 0.22), n=24)
    tube([(0.86, -0.94, 0.98), (0.85, -0.98, 0.64), (0.85, -0.82, 0.32)], 0.15, 'molten_glow')
    box(1.32, -0.80, 0.72, 0.34, 0.38, 0.78, 'factorio_ochre_paint', 0.016, seg=2)

    # Twin chunky slanted olive-cream industrial casting presses tightly nestled in front-left/center
    for mx, my in ((-1.12, -0.92), (-0.16, -1.24)):
        cham(mx, my, 0.58, 0.82, 0.78, 0.64, 0.10, 'reactor_ivory', 0.020, seg=2)
        box(mx, my - 0.32, 0.66, 0.52, 0.18, 0.32, 'cast_iron', 0.008, seg=1)
        box(mx, my + 0.18, 0.96, 0.56, 0.32, 0.22, 'factorio_olive_iron', 0.012, seg=1)
        cyl(mx, my - 0.08, 0.90, 0.18, 0.08, 'furnace_void', 0.0, n=16)

    # Rear-right tall dark-olive ribbed vertical slag scrubber tower + bronze expansion drum + yellow duct
    cyl(1.38, 1.04, 1.24, 0.52, 1.78, 'factorio_olive_iron', 0.024, n=24, seg=2)
    for rz in (0.72, 1.24, 1.76):
        tor(1.38, 1.04, rz, 0.53, 0.04, 'cast_iron', N=24, Q=8)
    sph(1.38, 1.04, 2.13, 0.50, 'factorio_steel_body', (1.0, 1.0, 0.52))
    cyl(1.62, 0.08, 0.92, 0.42, 1.26, 'factorio_bronze_dark', 0.022, n=22, seg=2)
    _add_ribbed_hose([(0.72, 0.34, 1.92), (1.34, 0.64, 1.80), (1.58, 0.20, 1.38)], 0.16, m='factorio_ochre_paint', rib_m='cast_iron', ribs_per_seg=3)


def build_petroleum_gas_icon():
    # Chunky tightly fused CH4 X-cross molecule matching Factorio original
    sph(0, 0, 0.30, 0.44, 'coal_black')
    h_offsets = [
        (-0.36, -0.22, 0.44),
        ( 0.36,  0.22, 0.44),
        (-0.36,  0.24, 0.16),
        ( 0.36, -0.24, 0.16),
    ]
    for hx, hy, hz in h_offsets:
        p = Vector((hx, hy, hz))
        mid = p * 0.5 + Vector((0, 0, 0.15))
        d = p - Vector((0, 0, 0.30))
        rot = d.normalized().to_track_quat('Z', 'Y').to_euler()
        cyl(mid.x, mid.y, mid.z, 0.22, d.length, 'coal_black', 0.0, axis=rot, n=18)
        sph(hx, hy, hz, 0.30, 'em_white')


# ============================================================
# PAIR #43: electromagnetic-plant (4x4) + sulfuric-acid
# ============================================================
def build_electromagnetic_plant():
    # Dense dynamic 4x4 Fulgoran coil fortress rotated ~22 deg (ZERO empty steel platter!)
    rot_ang = math.radians(22.0)
    ca, sa = math.cos(rot_ang), math.sin(rot_ang)
    def R(x, y):
        return (x * ca - y * sa, x * sa + y * ca)

    # Multi-ring dark-steel & copper foundation
    cyl(0, 0, 0.14, 1.88, 0.28, 'cast_iron', 0.028, n=36, seg=2)
    cyl(0, 0, 0.28, 1.72, 0.08, 'gunmetal', 0.012, n=32, seg=1)
    tor(0, 0, 0.26, 1.78, 0.11, 'factorio_steel_body', N=36, Q=10)
    # Sunken radial copper-and-iron rotary stator floor
    cyl(0, 0, 0.32, 1.18, 0.08, 'furnace_void', 0.0, n=28)
    for k in range(8):
        a = k * (math.pi / 4) + rot_ang
        box(math.cos(a) * 0.72, math.sin(a) * 0.72, 0.36, 0.84, 0.14, 0.06, 'copper' if k % 2 == 0 else 'factorio_bronze_dark', 0.008, rot=(0, 0, a), seg=1)
    tor(0, 0, 0.39, 0.72, 0.055, 'factorio_bronze_dark', N=28, Q=8)
    for k in range(4):
        a = k * (math.pi / 2) + math.pi / 4 + rot_ang
        sph(math.cos(a) * 0.96, math.sin(a) * 0.96, 0.42, 0.08, 'acc_cyan')

    # Thick corrugated bronze outer perimeter conduit ring
    ring_pts = [(math.cos(k * math.pi / 4) * 1.70, math.sin(k * math.pi / 4) * 1.70, 0.40) for k in range(9)]
    _add_ribbed_hose(ring_pts, 0.13, m='factorio_bronze_dark', rib_m='cast_iron', ribs_per_seg=2)

    # Dense curved capacitor banks & corner bolted junctions
    for sx in (-1, 1):
        for sy in (-1, 1):
            wx, wy = R(sx * 0.96, sy * 0.90)
            cham(wx, wy, 0.50, 0.78, 0.68, 0.46, 0.10, 'gunmetal', 0.018, seg=2)
            box(wx, wy, 0.76, 0.48, 0.40, 0.14, 'factorio_bronze_dark', 0.010, rot=(0, 0, rot_ang), seg=1)
    fx, fy = R(0, -1.16)
    cham(fx, fy, 0.48, 0.98, 0.56, 0.42, 0.08, 'factorio_olive_iron', 0.014, seg=2)
    bx, by = R(0, 1.18)
    cham(bx, by, 0.60, 1.32, 0.68, 0.66, 0.10, 'em_blue', 0.020, seg=2)

    # Central suspended copper-braided glowing amber Tesla core orb
    cyl(0, 0, 0.56, 0.36, 0.48, 'gunmetal', 0.016, n=20, seg=2)
    sph(0, 0, 1.10, 0.44, 'molten_glow')
    tor(0, 0, 1.10, 0.47, 0.044, 'copper', rot=(0.4, 0.2, rot_ang), N=28, Q=8)
    tor(0, 0, 1.10, 0.47, 0.044, 'copper', rot=(-0.4, 0.5, rot_ang + 0.8), N=28, Q=8)
    tor(0, 0, 1.10, 0.47, 0.044, 'copper', rot=(0.9, -0.3, rot_ang + 1.6), N=28, Q=8)
    for sx in (-1, 1):
        px, py = R(sx * 0.66, 0)
        cyl(px, py, 1.10, 0.068, 0.62, 'copper', 0.006, axis=(0, math.pi / 2, rot_ang), n=14, seg=1)

    # Dynamic 22-deg rotated twin curved multi-stepped cobalt-blue & ceramic-white layered coil arches!
    for sx in (-1, 1):
        ax, ay = R(sx * 1.14, 0.02)
        cham(ax, ay, 0.58, 0.86, 1.34, 0.82, 0.14, 'em_blue', 0.024, seg=2)
        lx, ly = R(sx * 1.04, 0.10)
        leg = cham(lx, ly, 1.32, 0.74, 1.10, 1.04, 0.14, 'em_blue', 0.024, seg=2)
        leg.rotation_euler = (0, sx * -0.18, rot_ang)
        cx, cy = R(sx * 0.74, 0.18)
        crown = cham(cx, cy, 2.04, 0.66, 0.90, 0.78, 0.12, 'em_white', 0.022, seg=2)
        crown.rotation_euler = (0, sx * -0.34, rot_ang)
        # 4 stacked glowing cyan electromagnetic induction coil rings facing inward
        for cz in (1.58, 1.80, 2.02, 2.24):
            qx, qy = R(sx * 0.36, 0.14)
            cyl(qx, qy, cz, 0.17, 0.09, 'acc_cyan', 0.010, axis=(0, math.pi / 2, rot_ang), n=20, seg=1)
            cyl(qx, qy, cz + 0.07, 0.19, 0.045, 'factorio_steel_body', 0.005, axis=(0, math.pi / 2, rot_ang), n=20, seg=1)
        # Bold bronze side power conduits wrapping tightly up arches
        h0 = R(sx * 1.46, -0.58)
        h1 = R(sx * 1.52, 0.12)
        h2 = R(sx * 1.12, 0.24)
        _add_ribbed_hose([(h0[0], h0[1], 0.48), (h1[0], h1[1], 1.22), (h2[0], h2[1], 1.80)], 0.11, m='factorio_bronze_dark', rib_m='cast_iron', ribs_per_seg=2)

    # 5 crisp vertical copper/steel lightning spires with glowing cyan tips
    for sx, sy, sh in ((-0.80, 0.22, 0.92), (-0.48, 0.34, 0.68), (0.0, 0.36, 0.60), (0.48, 0.34, 0.68), (0.80, 0.22, 0.92)):
        wx, wy = R(sx, sy)
        cyl(wx, wy, 2.34 + sh * 0.4, 0.052, sh, 'factorio_steel_body', 0.006, r2=0.016, n=12, seg=1)
        sph(wx, wy, 2.34 + sh * 0.88, 0.050, 'acc_cyan')


def build_sulfuric_acid_icon():
    # Tighter compact H2SO4 molecule matching Factorio original
    sph(0, 0, 0.34, 0.44, 'sulfur_crystal')
    o_pts = [
        ( 0.04, -0.30, 0.52),
        (-0.35, -0.15, 0.15),
        ( 0.36, -0.15, 0.15),
        ( 0.00,  0.36, 0.40),
    ]
    for ox, oy, oz in o_pts:
        sph(ox, oy, oz, 0.31, 'dynamite_red')
    sph(-0.54, -0.24, 0.26, 0.20, 'plastic_white')
    sph( 0.56, -0.24, 0.26, 0.20, 'plastic_white')


# ============================================================
# PAIR #44: cryogenic-plant (5x5) + lubricant
# ============================================================
def build_cryogenic_plant():
    # Dense organic 5x5 Aquilo cryo-complex (NO bare brown circular Frisbee!)
    # Irregular packed multi-module industrial sub-decks filling all 4 quadrants
    cham(-0.14, 0.14, 0.34, 3.24, 2.86, 0.56, 0.58, 'cryo_ice_teal', 0.036, seg=2)
    cham(-1.26, 0.72, 0.42, 1.62, 1.72, 0.68, 0.28, 'gunmetal', 0.028, seg=2)
    cham(1.18, 0.56, 0.44, 1.66, 2.04, 0.72, 0.28, 'gunmetal', 0.028, seg=2)
    cham(-0.88, -1.16, 0.36, 1.76, 1.24, 0.58, 0.24, 'cast_iron', 0.024, seg=2)
    cham(0.84, -1.12, 0.40, 1.72, 1.32, 0.66, 0.24, 'gunmetal', 0.024, seg=2)

    # Central frosted slate-teal riveted cryo-dome banded with heavy bolted steel straps
    tx, ty = -0.14, 0.26
    sph(tx, ty, 1.05, 1.18, 'cryo_ice_teal', (1.0, 1.0, 0.96))
    tor(tx, ty, 1.08, 1.17, 0.06, 'factorio_steel_body', N=36, Q=10)
    tor(tx, ty, 1.78, 0.88, 0.048, 'factorio_steel_body', N=32, Q=8)
    # 2 LARGE curved dark-glass panoramic viewport windows framed in thick riveted pale-steel bezels!
    for wx_ang in (-0.54, 0.48):
        wx = tx + math.sin(wx_ang) * 0.98
        wy = ty - math.cos(wx_ang) * 0.98
        box(wx, wy, 1.50, 0.84, 0.18, 0.50, 'em_white', 0.018, rot=(0.38, 0, wx_ang), seg=2)
        box(wx, wy - 0.05, 1.50, 0.68, 0.12, 0.36, 'furnace_void', 0.0, rot=(0.38, 0, wx_ang), seg=1)
    # Top brushed-steel gooseneck cryo pipe
    flanged_pipe([
        (tx, ty, 2.18),
        (tx, ty + 0.18, 2.54),
        (tx + 0.80, ty + 0.38, 2.50),
        (tx + 1.22, ty + 0.54, 2.12),
    ], 0.16, m='factorio_steel_body', flange_m='cast_iron')

    # Signature front hose bundle: 4 bold sweeping thick corrugated bronze-tan cryo-hoses!
    _add_ribbed_hose([
        (tx - 0.52, ty - 0.72, 1.38),
        (-0.92, -0.90, 0.96),
        (-0.34, -1.28, 0.64),
        (0.58, -1.18, 0.60),
    ], 0.22, m='factorio_bronze_dark', rib_m='cast_iron', ribs_per_seg=4)
    _add_ribbed_hose([
        (tx + 0.62, ty - 0.64, 1.26),
        (1.18, -0.58, 0.90),
        (1.52, -0.96, 0.64),
    ], 0.19, m='factorio_bronze_dark', rib_m='cast_iron', ribs_per_seg=3)
    _add_ribbed_hose([
        (-1.66, -0.26, 0.50),
        (-1.42, -1.28, 0.54),
        (-0.34, -1.62, 0.50),
        (0.32, -1.44, 0.52),
    ], 0.17, m='factorio_bronze_dark', rib_m='cast_iron', ribs_per_seg=3)
    _add_ribbed_hose([
        (0.18, -0.82, 1.24),
        (0.86, -0.96, 1.12),
        (1.38, -0.56, 0.92),
    ], 0.15, m='factorio_bronze_dark', rib_m='cast_iron', ribs_per_seg=3)

    # Left flank: 3 parallel curved brushed-steel coolant manifold pipes + rear-left dark finned heat-sink!
    for off in (-0.16, 0.0, 0.16):
        flanged_pipe([
            (-1.08 + off * 0.4, 0.58 + off * 1.4, 1.60),
            (-1.64 + off * 0.5, 0.30 + off * 1.4, 1.26),
            (-1.68 + off * 0.5, -0.46 + off * 1.4, 0.80),
        ], 0.075, m='factorio_steel_body', flange_m='cast_iron')
    cham(-1.50, 1.04, 0.82, 1.04, 0.90, 1.02, 0.12, 'gunmetal', 0.022, seg=2)
    for ox in (-0.30, -0.10, 0.10, 0.30):
        box(-1.50 + ox, 1.04, 1.38, 0.07, 0.68, 0.18, 'factorio_steel_body', 0.008, seg=1)

    # Front-left riveted cryo-compressor drum & lower-center red handwheel valve
    cyl(-1.42, -1.08, 0.60, 0.48, 0.84, 'factorio_steel_body', 0.022, n=24, seg=2)
    sph(-1.42, -1.08, 1.02, 0.46, 'cryo_ice_teal', (1.0, 1.0, 0.50))
    cyl(-0.32, -1.66, 0.46, 0.17, 0.055, 'batt_red', 0.008, axis='y', n=18, seg=1)

    # Right flank: tall riveted weathered-steel vertical distillation column + silver sight-glass + teal pump housing
    cyl(1.48, 0.92, 1.34, 0.48, 2.08, 'factorio_steel_body', 0.024, n=28, seg=2)
    cyl(1.48, 0.92, 2.42, 0.40, 0.22, 'cast_iron', 0.014, n=24, seg=1)
    tor(1.48, 0.92, 2.34, 0.46, 0.048, 'factorio_steel_body', N=28, Q=8)
    cyl(1.52, -0.14, 1.28, 0.36, 0.88, 'em_white', 0.022, n=22, seg=2)
    sph(1.52, -0.14, 1.72, 0.36, 'em_white', (1.0, 1.0, 0.56))
    sph(1.52, -0.14, 0.84, 0.36, 'em_white', (1.0, 1.0, 0.56))
    box(1.52, -0.50, 1.28, 0.09, 0.06, 0.60, 'furnace_void', 0.0, seg=1)
    cham(1.46, -1.16, 0.58, 0.68, 0.72, 0.68, 0.10, 'cryo_ice_teal', 0.020, seg=2)

    # Front-right stepped dark-iron access module with red/green control conduits
    cham(0.62, -1.24, 0.58, 0.88, 0.92, 0.84, 0.08, 'gunmetal', 0.020, seg=2)
    box(0.62, -1.58, 0.38, 0.64, 0.26, 0.38, 'cast_iron', 0.012, seg=1)
    tube([(tx - 0.42, ty - 0.76, 1.88), (tx - 0.18, ty - 0.92, 1.48), (tx - 0.38, ty - 1.12, 1.02)], 0.036, 'batt_red')
    tube([(tx - 0.34, ty - 0.72, 1.90), (tx - 0.10, ty - 0.88, 1.50), (tx - 0.30, ty - 1.08, 1.04)], 0.036, 'sci_green')
    tube([(0.22, -1.04, 0.96), (0.46, -1.26, 0.92), (0.60, -1.16, 0.72)], 0.038, 'batt_red')
    tube([(0.18, -0.96, 0.96), (0.42, -1.18, 0.98), (0.56, -1.08, 0.76)], 0.038, 'sci_green')


def build_lubricant_icon():
    _build_droplet_icon('fluid_lubricant')


# ============================================================
# Batch Registry & Runner
# ============================================================
BATCH = [
    (35, 'burner-mining-drill',   build_burner_mining_drill,   2.0, 3.3, 0.56, 136, 'iron-stick',         build_iron_stick_icon,         2.10, (0, 0, 0.22),           (0.14, -0.80, 0.92)),
    (36, 'heat-pipe',             build_heat_pipe,             1.0, 1.9, 0.50, 160, 'uranium-ore',        build_uranium_ore_icon,        2.12, (0, 0, 0.22),           (0.16, -0.78, 0.96)),
    (37, 'small-lamp',            build_small_lamp,            1.0, 1.8, 0.52, 180, 'space-science-pack', build_space_science_icon,      2.24, (0, 0, 0.72),           (0.0, -0.95, 0.56)),
    (38, 'constant-combinator',   build_constant_combinator,   1.0, 1.9, 0.52, 170, 'concrete',           build_concrete_icon,           2.10, (0, 0, 0.34),           (0.36, -0.88, 0.68)),
    (39, 'arithmetic-combinator', build_arithmetic_combinator, 1.0, 2.8, 0.52, 148, 'explosives',         build_explosives_icon,         2.04, (-0.06, -0.06, 0.30),   (0.48, -0.82, 0.72)),
    (40, 'decider-combinator',    build_decider_combinator,    1.0, 2.8, 0.52, 148, 'water',              build_water_icon,              2.05, (0, 0, 0.72),           (-0.08, -0.98, 0.14)),
    (41, 'selector-combinator',   build_selector_combinator,   1.0, 2.8, 0.52, 148, 'crude-oil',          build_crude_oil_icon,          2.05, (0, 0, 0.72),           (-0.08, -0.98, 0.14)),
    (42, 'foundry',               build_foundry,               5.0, 7.0, 0.58,  82, 'petroleum-gas',      build_petroleum_gas_icon,      2.02, (0, 0, 0.30),           (0.14, -0.88, 0.74)),
    (43, 'electromagnetic-plant', build_electromagnetic_plant, 4.0, 5.8, 0.58,  96, 'sulfuric-acid',      build_sulfuric_acid_icon,      2.04, (0, 0, 0.34),           (0.14, -0.84, 0.84)),
    (44, 'cryogenic-plant',       build_cryogenic_plant,       5.0, 6.8, 0.56,  84, 'lubricant',          build_lubricant_icon,          2.05, (0, 0, 0.72),           (-0.08, -0.98, 0.14)),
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
