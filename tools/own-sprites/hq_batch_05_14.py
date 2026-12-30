# Batch Pairs #5 - #14 (Factorio-faithful hand-painted 3D industrial style)
# Usage: blender --background --python hq_batch_05_14.py -- all
#    or: blender --background --python hq_batch_05_14.py -- 5,9,11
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
    box, cyl, sph, tor, poly, cham, tapered_frustum, sloped_panel, cut, tube,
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


def rounded_rect_ring(hx, hy, c, n_corner=3):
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


def add_arm_beam(p0, p1, w, t, m='inserter_blue'):
    a, b = Vector(p0), Vector(p1)
    d = b - a
    L = d.length
    u = d.normalized()
    rot = u.to_track_quat('Y', 'Z').to_euler()
    c = (a + b) * 0.5
    return box(c.x, c.y, c.z, w, L, t, m, 0.012, rot=rot, seg=2)


# ============================================================
# PAIR #5: fast-inserter (1x1) + copper-cable
# ============================================================
def build_fast_inserter():
    # Heavy bolted octagonal cast-iron pedestal base
    cham(0, 0, 0.045, 0.80, 0.80, 0.09, 0.16, 'cast_iron', 0.016, seg=2)
    for sx in (-1, 1):
        for sy in (-1, 1):
            hex_bolt(sx * 0.27, sy * 0.27, 0.10, r=0.028, h=0.024, m='oily_steel')
    # Rotating blue turret collar & gear ring
    cyl(0, 0, 0.14, 0.30, 0.11, 'gunmetal', 0.015, n=28, seg=2)
    cyl(0, 0, 0.25, 0.23, 0.15, 'inserter_blue', 0.018, n=28, seg=2)
    tor(0, 0, 0.33, 0.18, 0.025, 'cast_iron', N=24, Q=10)

    # Articulated 2-segment robotic arm reaching north toward drop point
    p0 = (0.0, -0.04, 0.32)
    p1 = (0.0, 0.26, 0.84)
    p2 = (0.0, 0.80, 0.42)
    add_arm_beam(p0, p1, 0.145, 0.105, 'inserter_blue')
    add_arm_beam(p1, p2, 0.118, 0.088, 'inserter_blue')
    # Hydraulic micro-rod along lower boom
    cyl(0.08, 0.08, 0.56, 0.024, 0.48, 'chrome', 0.004, axis=(0.56, 0, 0), n=12, seg=1)
    # Shoulder & elbow knuckle hubs
    cyl(*p0, 0.105, 0.21, 'cast_iron', 0.014, axis='x', n=20, seg=1)
    cyl(*p1, 0.095, 0.20, 'cast_iron', 0.014, axis='x', n=20, seg=1)
    cyl(*p1, 0.048, 0.24, 'steel', 0.008, axis='x', n=16, seg=1)
    # Flexible rubber power cable loop
    tube([(-0.09, -0.02, 0.34), (-0.15, 0.18, 0.66), (-0.09, 0.26, 0.86)], 0.018, 'rubber')
    # Wrist collar & dual crisp steel pincer claws
    cyl(*p2, 0.072, 0.12, 'cast_iron', 0.012, n=18, seg=1)
    box(0.0, 0.82, 0.36, 0.26, 0.08, 0.08, 'gunmetal', 0.01, seg=1)
    for sx in (-1, 1):
        box(sx * 0.115, 0.90, 0.30, 0.042, 0.14, 0.18, 'steel', 0.008, rot=(0.22, 0, -sx * 0.18), seg=1)
        box(sx * 0.09, 0.96, 0.25, 0.055, 0.05, 0.12, 'oily_steel', 0.006, seg=1)


def build_copper_cable_icon():
    # Iconic flat gleaming spiral coil of thick copper wire (~3.4 turns + outer tail top-left)
    pts = []
    n_pts = 180
    turns = 3.25
    r_in = 0.24
    r_out = 0.84
    for i in range(n_pts):
        t = i / (n_pts - 1)
        ang = t * turns * 2 * math.pi + 0.55
        r = r_in + (r_out - r_in) * t
        z = 0.09 + 0.025 * math.sin(t * math.pi * 6.0)
        pts.append((r * math.cos(ang), r * math.sin(ang), z))
    # Outer cut tail flaring smoothly top-left (Factorio signature silhouette!)
    end = pts[-1]
    ex, ey, ez = end
    pts.append((ex - 0.12, ey + 0.12, ez + 0.02))
    pts.append((ex - 0.24, ey + 0.22, ez + 0.05))
    tube(pts, 0.052, 'copper_wire', smooth=False)


# ============================================================
# PAIR #6: splitter (2x1) + steel-plate
# ============================================================
def _add_cogwheel(cx, cy, cz, r_outer, thickness, n_teeth=10, m='oily_steel', rot=(0, 0, 0)):
    pts = []
    r_inner = r_outer * 0.76
    step = 2 * math.pi / n_teeth
    for i in range(n_teeth):
        a0 = i * step
        pts.append((r_inner * math.cos(a0), r_inner * math.sin(a0)))
        pts.append((r_outer * math.cos(a0 + step * 0.18), r_outer * math.sin(a0 + step * 0.18)))
        pts.append((r_outer * math.cos(a0 + step * 0.44), r_outer * math.sin(a0 + step * 0.44)))
        pts.append((r_inner * math.cos(a0 + step * 0.62), r_inner * math.sin(a0 + step * 0.62)))
    poly(pts, cz, thickness, m, b=0.005, loc=(cx, cy), rot=rot, seg=1)


def build_splitter():
    # Low squat 2x1 open-mechanism industrial sorter (Factorio-faithful low profile, z <= 0.42)
    # Twin parallel dark conveyor belt lanes peeking slightly front & back
    for sx in (-0.5, 0.5):
        box(sx, 0, 0.028, 0.86, 0.94, 0.056, 'cast_iron', 0.0, seg=1)
        for k in (-3, -2, 2, 3):
            box(sx, k * 0.135, 0.062, 0.76, 0.095, 0.020, 'belt_tread', 0.005, seg=1)
        # Subtle low yellow guide chevrons peeking out south/north edges
        for cy in (-0.36, 0.36):
            for q in (-1, 1):
                pts = [(0.0, 0.065), (0.19 * q, -0.028), (0.19 * q, -0.072), (0.0, 0.012)]
                if q < 0:
                    pts = pts[::-1]
                poly(pts, 0.076, 0.012, 'belt_yellow', b=0.003, loc=(sx, cy), seg=1)

    # Low dark recessed chassis frame & wide open sorting pit
    box(0, -0.02, 0.11, 1.92, 0.62, 0.12, 'furnace_void', 0.0, seg=1)
    # Low bolted front skirt rail (open top so gears/rollers shine!)
    box(0, -0.32, 0.115, 1.94, 0.09, 0.18, 'cast_iron', 0.012, seg=2)
    box(0, -0.365, 0.09, 1.88, 0.04, 0.08, 'rust_iron', 0.006, seg=1)
    # Outer left & right compact cheek bumpers
    for sx in (-1, 1):
        box(sx * 0.94, -0.02, 0.145, 0.10, 0.76, 0.24, 'cast_iron', 0.014, seg=2)
        box(sx * 0.94, -0.26, 0.21, 0.12, 0.18, 0.10, 'rust_iron', 0.01, seg=1)
        hex_bolt(sx * 0.94, -0.28, 0.27, r=0.020, h=0.018, m='steel')
    # Front-edge hex bolts & small vertical guide ribs
    for bx in (-0.78, -0.38, 0.0, 0.38, 0.78):
        hex_bolt(bx, -0.32, 0.215, r=0.018, h=0.016, m='steel')
        box(bx, -0.36, 0.14, 0.055, 0.04, 0.14, 'gunmetal', 0.006, seg=1)

    # Low angled yellow rear intake hoods (sleek Factorio-faithful twin-wing rear lip)
    for sx in (-0.50, 0.50):
        # Outer dark iron backing lip
        box(sx, 0.37, 0.17, 0.92, 0.20, 0.18, 'cast_iron', 0.012, seg=1)
        # Sleek angled yellow deflector cap flanking rear ridge
        tilt = 0.10
        yaw = -0.14 if sx < 0 else 0.14
        box(sx, 0.35, 0.265, 0.88, 0.18, 0.075, 'belt_yellow', 0.014, rot=(tilt, 0, yaw), seg=2)
        # Crisp dark-steel riveted trim lip along back crest
        box(sx, 0.425, 0.285, 0.86, 0.045, 0.048, 'gunmetal', 0.008, rot=(0.0, 0, yaw), seg=1)
        # Small angled side cheek fin connecting hood to outer chassis
        box(sx + (0.43 if sx > 0 else -0.43), 0.22, 0.21, 0.06, 0.28, 0.18, 'belt_yellow', 0.010, seg=1)
    # Center bridge divider wedge joining the twin rear hoods
    box(0, 0.26, 0.24, 0.18, 0.34, 0.20, 'cast_iron', 0.012, seg=1)
    cyl(0, 0.22, 0.33, 0.075, 0.06, 'rust_iron', 0.008, n=18, seg=1)

    # OPEN MECHANICAL CENTER BAY: angled steel sorting rollers, meshing gears & hydraulic bar
    # Twin iconic angled brushed-steel oval rollers flanking center
    for sx in (-1, 1):
        yaw = sx * 0.46
        cyl(sx * 0.52, -0.02, 0.215, 0.115, 0.46, 'duct_steel', 0.016, axis=(0, math.pi / 2, yaw), n=24, seg=2)
        cyl(sx * 0.52, -0.02, 0.215, 0.128, 0.07, 'cast_iron', 0.008, axis=(0, math.pi / 2, yaw), n=20, seg=1)
        cyl(sx * 0.52 + sx * 0.19, -0.02 + 0.09, 0.215, 0.07, 0.08, 'brass', 0.008, axis=(0, math.pi / 2, yaw), n=16, seg=1)
        # Roller cradle mount bracket
        box(sx * 0.52, 0.08, 0.16, 0.14, 0.16, 0.16, 'gunmetal', 0.01, seg=1)

    # Two meshing exposed steel & brass cogwheels right in the open center gap
    _add_cogwheel(-0.15, 0.04, 0.205, 0.165, 0.075, n_teeth=10, m='steel')
    cyl(-0.15, 0.04, 0.25, 0.06, 0.05, 'cast_iron', 0.008, n=16, seg=1)
    _add_cogwheel(0.14, -0.02, 0.195, 0.145, 0.080, n_teeth=9, m='brass')
    cyl(0.14, -0.02, 0.245, 0.055, 0.05, 'cast_iron', 0.008, n=16, seg=1)

    # Horizontal steel crossbar & hydraulic actuator rod across front bay
    cyl(0, -0.18, 0.23, 0.036, 1.56, 'chrome', 0.005, axis='x', n=18, seg=1)
    for bx in (-0.72, -0.24, 0.24, 0.72):
        box(bx, -0.18, 0.22, 0.085, 0.10, 0.11, 'cast_iron', 0.01, seg=1)
    # Small hydraulic piston sleeve on right side
    cyl(0.36, -0.18, 0.23, 0.062, 0.28, 'slate_steel_blue', 0.008, axis='x', n=16, seg=1)
    cyl(-0.42, -0.18, 0.23, 0.058, 0.22, 'aged_bronze', 0.008, axis='x', n=16, seg=1)

    # Iconic flexible ribbed dark conduit hose looping out the front-right side
    hose_pts = [
        (0.46, -0.24, 0.20),
        (0.76, -0.34, 0.16),
        (0.98, -0.26, 0.16),
        (1.04, -0.08, 0.19),
        (0.94, 0.08, 0.22),
    ]
    tube(hose_pts, 0.042, 'soot_steel')
    for i in range(len(hose_pts) - 1):
        a, b = Vector(hose_pts[i]), Vector(hose_pts[i + 1])
        d = b - a
        rot = d.normalized().to_track_quat('Z', 'Y').to_euler()
        for t in (0.28, 0.62, 0.90):
            p = a + d * t
            cyl(p.x, p.y, p.z, 0.054, 0.022, 'rust_iron', 0.004, axis=rot, n=14, seg=1)


def build_steel_plate_icon():
    # Iconic Factorio heavy forged steel I-beam / H-beam girder angled NE-SW
    L = 1.72
    ang = math.radians(52.0)
    rot = (0, 0, ang)
    # Central web plate
    box(0, 0, 0.20, L, 0.52, 0.14, 'steel_beam', 0.020, rot=rot, seg=2)
    # Left & right tall thick flanges
    ca, sa = math.cos(ang), math.sin(ang)
    for fy in (-0.31, 0.31):
        fx = -fy * sa
        fy_w = fy * ca
        box(fx, fy_w, 0.22, L, 0.145, 0.44, 'steel_beam', 0.024, rot=rot, seg=2)


# ============================================================
# PAIR #7: underground-belt (1x1, in-N) + advanced-circuit
# ============================================================
def build_underground_belt():
    # Low squat arched yellow/dark-striped underground belt hood (Factorio-faithful profile)
    # Ground-level incoming belt tread plunging north into dark slot
    box(0, -0.22, 0.028, 0.80, 0.56, 0.056, 'cast_iron', 0.0, seg=1)
    for k in range(-3, 0):
        box(0, k * 0.13 - 0.06, 0.062, 0.72, 0.095, 0.020, 'belt_tread', 0.005, seg=1)
    # Deep pitch-black tunnel plunge pit under front of arch
    box(0, -0.02, 0.09, 0.78, 0.42, 0.18, 'furnace_void', 0.0, seg=1)

    # Sleek low bolted rusty cast-iron side guard rails framing the full 1x1 footprint
    for sx in (-1, 1):
        box(sx * 0.455, -0.02, 0.14, 0.072, 0.94, 0.24, 'rust_iron', 0.010, seg=2)
        box(sx * 0.455, -0.02, 0.055, 0.092, 0.94, 0.09, 'cast_iron', 0.008, seg=1)
        # Side mounting clamp brackets & rivets
        for cy in (-0.28, 0.08, 0.34):
            box(sx * 0.46, cy, 0.16, 0.095, 0.09, 0.16, 'cast_iron', 0.008, seg=1)
            hex_bolt(sx * 0.50, cy, 0.16, r=0.018, h=0.018, m='oily_steel', axis='x')

    # Curved arched low hood (y = -0.20 .. +0.36, z = 0.13 .. 0.32) built via bmesh lofted strips
    def arch_z(y):
        # Smooth asymmetric dome peaking slightly north of center (t=0 at y=-0.20, t=1 at y=0.36)
        t = (y - (-0.20)) / 0.56
        return 0.13 + 0.185 * math.sin(math.pi * max(0.0, min(1.0, t)) ** 0.88)

    def make_hood_band(x0, x1, y0, y1, z_off, thick, m, steps=8):
        bm = bmesh.new()
        rings = []
        for i in range(steps + 1):
            yy = y0 + (y1 - y0) * (i / steps)
            zz = arch_z(yy) + z_off
            rings.append((
                bm.verts.new((x0, yy, zz - thick * 0.5)),
                bm.verts.new((x1, yy, zz - thick * 0.5)),
                bm.verts.new((x1, yy, zz + thick * 0.5)),
                bm.verts.new((x0, yy, zz + thick * 0.5)),
            ))
        for i in range(steps):
            a, b = rings[i], rings[i + 1]
            bm.faces.new((a[0], a[1], b[1], b[0]))
            bm.faces.new((a[3], b[3], b[2], a[2]))
            bm.faces.new((a[0], b[0], b[3], a[3]))
            bm.faces.new((a[1], a[2], b[2], b[1]))
        bm.faces.new((rings[0][0], rings[0][3], rings[0][2], rings[0][1]))
        bm.faces.new((rings[-1][0], rings[-1][1], rings[-1][2], rings[-1][3]))
        bmesh.ops.recalc_face_normals(bm, faces=bm.faces)
        me = bpy.data.meshes.new('arch')
        bm.to_mesh(me)
        bm.free()
        return hk.link(me, 'arch', m, (0, 0, 0), (0, 0, 0), 0.008, seg=1)

    # Dark base arch shell
    make_hood_band(-0.425, 0.425, -0.20, 0.36, 0.0, 0.055, 'soot_steel', steps=12)

    # Bold alternating yellow & dark chevron stripes pointing north across the curved arch!
    def make_curved_chevron(yc_center, band_w, m, z_off=0.032, x_span=0.415, tip_lead=0.14):
        bm = bmesh.new()
        segs_half = 8
        xs = [-x_span + (2 * x_span) * (i / (segs_half * 2)) for i in range(segs_half * 2 + 1)]
        rows = []
        for x in xs:
            frac = abs(x) / x_span
            y_lead = yc_center + tip_lead * (1.0 - frac)
            y_lo = max(-0.195, y_lead - band_w * 0.5)
            y_hi = min(0.355, y_lead + band_w * 0.5)
            if y_hi <= y_lo + 0.005:
                y_hi = y_lo + 0.005
            z_lo = arch_z(y_lo) + z_off
            z_hi = arch_z(y_hi) + z_off
            t = 0.022
            rows.append((
                bm.verts.new((x, y_lo, z_lo - t * 0.4)),
                bm.verts.new((x, y_hi, z_hi - t * 0.4)),
                bm.verts.new((x, y_hi, z_hi + t * 0.6)),
                bm.verts.new((x, y_lo, z_lo + t * 0.6)),
            ))
        for i in range(len(rows) - 1):
            a, b = rows[i], rows[i + 1]
            bm.faces.new((a[0], b[0], b[1], a[1]))
            bm.faces.new((a[3], a[2], b[2], b[3]))
            bm.faces.new((a[0], a[3], b[3], b[0]))
            bm.faces.new((a[1], b[1], b[2], a[2]))
        bm.faces.new((rows[0][0], rows[0][1], rows[0][2], rows[0][3]))
        bm.faces.new((rows[-1][0], rows[-1][3], rows[-1][2], rows[-1][1]))
        bmesh.ops.recalc_face_normals(bm, faces=bm.faces)
        me = bpy.data.meshes.new('chev')
        bm.to_mesh(me)
        bm.free()
        return hk.link(me, 'chev', m, (0, 0, 0), (0, 0, 0), 0.005, seg=1)

    for yc in (-0.08, 0.14):
        make_curved_chevron(yc, 0.135, 'belt_yellow', tip_lead=0.13)

    # Crisp bolted cast-iron front & rear hood rim bars
    box(0, -0.20, 0.15, 0.87, 0.055, 0.065, 'cast_iron', 0.008, seg=1)
    box(0, 0.36, 0.145, 0.87, 0.065, 0.18, 'cast_iron', 0.010, seg=1)
    box(0, 0.36, 0.24, 0.86, 0.075, 0.045, 'rust_iron', 0.008, seg=1)
    for bx in (-0.34, 0.34):
        hex_bolt(bx, 0.36, 0.268, r=0.020, h=0.016, m='steel')
        hex_bolt(bx, -0.20, 0.188, r=0.018, h=0.016, m='steel')


def _build_pcb_icon(pcb_mat):
    t_pcb = 0.20
    pcb_pts = [
        (-0.88, 0.74), (0.88, 0.74), (0.88, -0.74),
        (-0.52, -0.74), (-0.52, -0.34), (-0.88, -0.34),
    ]
    poly(pcb_pts, t_pcb / 2.0, t_pcb, pcb_mat, b=0.045, loc=(0, 0), seg=3)
    z_top = t_pcb + 0.028

    def add_trace(pts, width=0.115, height=0.088):
        for i in range(len(pts) - 1):
            x0, y0 = pts[i]
            x1, y1 = pts[i + 1]
            dx, dy = x1 - x0, y1 - y0
            L = math.hypot(dx, dy)
            ang = math.atan2(dy, dx)
            box((x0 + x1) / 2.0, (y0 + y1) / 2.0, z_top, L + width * 0.65, width, height, 'trace_gold', b=0.024, rot=(0, 0, ang), seg=2)
        for x, y in pts[1:-1]:
            cyl(x, y, z_top, width * 0.56, height, 'trace_gold', 0.02, n=18, seg=2)

    def add_pad(x, y):
        cham(x, y, z_top + 0.012, 0.31, 0.25, 0.115, 0.045, 'trace_gold', b=0.026, seg=2)

    def add_eyelet(x, y):
        N = 28
        outer = [(0.165 * math.cos(2 * math.pi * i / N), 0.165 * math.sin(2 * math.pi * i / N)) for i in range(N)]
        inner = [(0.068 * math.cos(2 * math.pi * i / N), 0.068 * math.sin(2 * math.pi * i / N)) for i in range(N)]
        poly(outer, z_top + 0.008, 0.105, 'trace_gold', b=0.022, hole=inner, loc=(x, y), seg=2)
        cyl(x, y, t_pcb - 0.02, 0.072, 0.12, 'furnace_void', 0.0, n=20)

    add_trace([(-0.66, 0.44), (0.04, 0.44), (0.20, 0.18), (0.46, 0.18)])
    add_pad(-0.66, 0.44)
    add_eyelet(0.60, 0.18)

    add_trace([(-0.66, 0.10), (-0.18, 0.10), (0.02, -0.18), (0.46, -0.18)])
    add_pad(-0.66, 0.10)
    add_eyelet(0.60, -0.18)

    add_trace([(-0.66, -0.22), (-0.42, -0.22), (-0.22, -0.52), (0.46, -0.52)])
    add_pad(-0.66, -0.22)
    add_eyelet(0.60, -0.52)


def build_advanced_circuit_icon():
    _build_pcb_icon('pcb_red')


# ============================================================
# PAIR #8: medium-electric-pole (1x1 tall) + processing-unit
# ============================================================
def build_medium_electric_pole():
    # Bolted cast-iron/concrete plinth base
    cham(0, 0, 0.055, 0.62, 0.62, 0.11, 0.12, 'cast_iron', 0.018, seg=2)
    cham(0, 0, 0.135, 0.48, 0.48, 0.08, 0.09, 'gunmetal', 0.014, seg=2)
    for sx in (-1, 1):
        for sy in (-1, 1):
            hex_bolt(sx * 0.22, sy * 0.22, 0.12, r=0.025, h=0.022, m='steel')

    # Tapered riveted steel lattice truss tower rising to z = 3.20 (graceful Factorio proportion!)
    z_bot, z_top = 0.16, 3.20
    r_bot, r_top = 0.22, 0.095
    legs = []
    for sx in (-1, 1):
        for sy in (-1, 1):
            p0 = (sx * r_bot, sy * r_bot, z_bot)
            p1 = (sx * r_top, sy * r_top, z_top)
            legs.append((sx, sy, p0, p1))
            tube([p0, p1], 0.028, 'rust_iron' if sx > 0 else 'gunmetal', smooth=False)

    # Horizontal rings & diagonal X-bracing bays
    levels = 6
    for i in range(levels):
        t0 = i / levels
        t1 = (i + 1) / levels
        za = z_bot + (z_top - z_bot) * t0
        zb = z_bot + (z_top - z_bot) * t1
        ra = r_bot + (r_top - r_bot) * t0
        rb = r_bot + (r_top - r_bot) * t1
        corners_a = [(-ra, -ra, za), (ra, -ra, za), (ra, ra, za), (-ra, ra, za)]
        corners_b = [(-rb, -rb, zb), (rb, -rb, zb), (rb, rb, zb), (-rb, rb, zb)]
        for k in range(4):
            kn = (k + 1) % 4
            tube([corners_b[k], corners_b[kn]], 0.018, 'cast_iron', smooth=False)
            tube([corners_a[k], corners_b[kn]], 0.014, 'oily_steel', smooth=False)
            tube([corners_a[kn], corners_b[k]], 0.014, 'oily_steel', smooth=False)

    # Crown steel cap & cross-arm with 4 ribbed glazed ceramic insulators + copper clamps
    cham(0, 0, z_top + 0.05, 0.26, 0.26, 0.12, 0.04, 'cast_iron', 0.014, seg=2)
    box(0, 0, z_top + 0.02, 0.94, 0.10, 0.08, 'gunmetal', 0.012, seg=2)
    for ix in (-0.38, -0.18, 0.18, 0.38):
        cyl(ix, 0, z_top + 0.12, 0.036, 0.14, 'ceramic_brown', 0.006, n=16, seg=1)
        tor(ix, 0, z_top + 0.10, 0.045, 0.015, 'ceramic_brown', N=16, Q=8)
        tor(ix, 0, z_top + 0.15, 0.042, 0.014, 'ceramic_brown', N=16, Q=8)
        cyl(ix, 0, z_top + 0.20, 0.026, 0.045, 'copper', 0.005, n=14, seg=1)


def build_processing_unit_icon():
    _build_pcb_icon('pcb_blue')


# ============================================================
# PAIR #9: chemical-plant (3x3) + plastic-bar
# ============================================================
def _add_valve_wheel(x, y, z, r=0.11, axis='y', m='valve_red'):
    rot = {'z': (0, 0, 0), 'x': (0, math.pi / 2, 0), 'y': (math.pi / 2, 0, 0)}[axis]
    tor(x, y, z, r, r * 0.24, m, rot=rot, N=18, Q=8)
    cyl(x, y, z, r * 0.32, r * 0.40, 'cast_iron', 0.005, axis=axis, n=12, seg=1)
    box(x, y, z, r * 1.9, r * 0.16, r * 0.16, m, 0.003, rot=rot, seg=1)
    box(x, y, z, r * 0.16, r * 1.9, r * 0.16, m, 0.003, rot=rot, seg=1)


def build_chemical_plant():
    # Dense warm ochre-bronze & weathered-iron 3x3 chemical reactor complex (zero empty floor!)
    cham(0, 0, 0.06, 2.88, 2.88, 0.12, 0.22, 'cast_iron', 0.02, seg=2)
    cham(0, 0, 0.13, 2.70, 2.70, 0.07, 0.18, 'soot_steel', 0.012, seg=1)
    # Recessed floor grate ribs so base reads rich and mechanical everywhere
    for gx in (-1.0, -0.5, 0.0, 0.5, 1.0):
        box(gx, 0, 0.17, 0.06, 2.52, 0.03, 'rust_iron', 0.004, seg=1)
    for sx in (-1, 1):
        for sy in (-1, 1):
            hex_bolt(sx * 1.24, sy * 1.24, 0.14, r=0.042, h=0.032, m='oily_steel')

    # 4 flanged pipe ports (2 north, 2 south)
    for px in (-1.0, 1.0):
        for sy in (-1, 1):
            cyl(px, sy * 1.38, 0.28, 0.16, 0.36, 'duct_steel', 0.014, axis='y', n=20, seg=1)
            cyl(px, sy * 1.44, 0.28, 0.22, 0.07, 'cast_iron', 0.010, axis='y', n=20, seg=1)

    # LEFT-CENTER: Prominent weathered ochre-yellow & bronze riveted dome reactor
    cyl(-0.68, 0.28, 0.56, 0.62, 0.80, 'aged_bronze', 0.028, n=32, seg=2)
    sph(-0.68, 0.28, 0.96, 0.58, 'belt_yellow', (1.0, 1.0, 0.62))
    for rz in (0.34, 0.64, 0.92):
        cyl(-0.68, 0.28, rz, 0.65, 0.075, 'rust_iron', 0.010, n=32, seg=1)
    # Rivet ring around reactor waist
    for k in range(12):
        a = k * math.pi / 6
        rivet(-0.68 + math.cos(a) * 0.64, 0.28 + math.sin(a) * 0.64, 0.64, r=0.028, m='cast_iron', normal=(math.cos(a), math.sin(a), 0))
    # Top dome hatch & copper coil ring
    cyl(-0.68, 0.28, 1.34, 0.22, 0.14, 'cast_iron', 0.014, n=22, seg=1)
    tor(-0.68, 0.28, 1.20, 0.38, 0.036, 'copper', N=26, Q=10)
    # Side recessed pressure hatch facing front-left
    cyl(-1.26, 0.06, 0.58, 0.20, 0.08, 'cast_iron', 0.010, axis=(0, math.pi / 2, -0.35), n=18, seg=1)

    # RIGHT-CENTER: Heavy weathered boiler vat with subtle recessed dark cyan-teal sight porthole
    cyl(0.66, 0.22, 0.64, 0.56, 0.96, 'rust_iron', 0.028, n=32, seg=2)
    cyl(0.66, 0.22, 1.12, 0.52, 0.16, 'aged_bronze', 0.020, r2=0.38, n=28, seg=2)
    for rz in (0.38, 0.72, 1.02):
        cyl(0.66, 0.22, rz, 0.59, 0.075, 'cast_iron', 0.010, n=32, seg=1)
    # Subtle dark recessed circular sight porthole (grounded industrial look, NOT neon cylinder!)
    cyl(0.66, -0.34, 0.68, 0.19, 0.09, 'cast_iron', 0.012, axis='y', n=20, seg=1)
    cyl(0.66, -0.38, 0.68, 0.125, 0.04, 'slate_teal', 0.004, axis='y', n=20, seg=1)
    cyl(0.66, -0.40, 0.68, 0.095, 0.03, 'chem_cyan', 0.002, axis='y', n=18, seg=1)
    cyl(0.66, -0.415, 0.68, 0.13, 0.02, 'glass_clear', 0.0, axis='y', n=18, seg=1)

    # REAR-CENTER: Tall riveted exhaust stack + angled vent elbow
    cyl(-0.34, 0.92, 1.08, 0.24, 1.72, 'soot_steel', 0.018, n=24, seg=2)
    for rz in (0.56, 1.08, 1.54, 1.88):
        cyl(-0.34, 0.92, rz, 0.275, 0.07, 'rust_iron', 0.008, n=24, seg=1)
    tor(-0.34, 0.92, 1.94, 0.24, 0.032, 'cast_iron', N=24, Q=8)
    cyl(-0.34, 0.92, 1.96, 0.19, 0.04, 'furnace_void', 0.0, n=22)

    # REAR-RIGHT: Secondary vertical scrubber drum & small riser stack
    cyl(0.88, 0.94, 0.78, 0.34, 1.18, 'slate_teal', 0.022, n=24, seg=2)
    cyl(0.88, 0.94, 1.38, 0.26, 0.14, 'cast_iron', 0.012, r2=0.18, n=22, seg=1)
    for rz in (0.48, 0.92, 1.24):
        cyl(0.88, 0.94, rz, 0.365, 0.06, 'rust_iron', 0.008, n=24, seg=1)
    cyl(1.18, 0.62, 1.16, 0.11, 1.26, 'duct_steel', 0.012, n=18, seg=1)

    # FRONT-LEFT: Compact condenser drum & valve manifold feeding south-left port
    cyl(-0.84, -0.78, 0.48, 0.38, 0.64, 'slate_steel_blue', 0.022, n=24, seg=2)
    sph(-0.84, -0.78, 0.80, 0.35, 'aged_bronze', (1.0, 1.0, 0.46))
    for rz in (0.34, 0.64):
        cyl(-0.84, -0.78, rz, 0.40, 0.055, 'cast_iron', 0.008, n=24, seg=1)

    # FRONT-RIGHT: Horizontal riveted heat-exchanger drum with cooling ribs
    cyl(0.86, -0.82, 0.46, 0.32, 0.92, 'aged_bronze', 0.024, axis='x', n=24, seg=2)
    for fx in (0.56, 0.76, 0.96, 1.16):
        cyl(fx, -0.82, 0.46, 0.36, 0.055, 'rust_iron', 0.008, axis='x', n=24, seg=1)
    cyl(0.40, -0.82, 0.46, 0.34, 0.06, 'cast_iron', 0.01, axis='x', n=22, seg=1)
    cyl(1.32, -0.82, 0.46, 0.34, 0.06, 'cast_iron', 0.01, axis='x', n=22, seg=1)

    # FRONT-CENTER: Low control manifold & brass pressure gauge cluster
    cham(0.02, -0.88, 0.36, 0.68, 0.56, 0.42, 0.08, 'cast_iron', 0.016, seg=2)
    for gx in (-0.14, 0.16):
        cyl(gx, -0.96, 0.62, 0.09, 0.05, 'brass', 0.008, n=18, seg=1)
        cyl(gx, -0.96, 0.65, 0.065, 0.02, 'plastic_white', 0.002, n=16, seg=1)

    # DENSE CRISS-CROSSING FLANGED PIPING CONNECTING EVERY VESSEL & PORT
    flanged_pipe([(-1.0, 1.38, 0.28), (-1.0, 0.96, 0.28), (-1.0, 0.96, 0.92), (-0.68, 0.52, 0.92)], 0.082, m='duct_steel', flange_m='cast_iron')
    flanged_pipe([(1.0, 1.38, 0.28), (1.0, 0.96, 0.56), (0.88, 0.94, 1.24), (0.66, 0.44, 1.24)], 0.080, m='blast_pipe', flange_m='cast_iron')
    flanged_pipe([(-0.68, 0.28, 1.38), (-0.28, 0.28, 1.38), (0.28, 0.22, 1.28), (0.66, 0.22, 1.18)], 0.088, m='copper', flange_m='cast_iron')
    flanged_pipe([(-0.22, 0.12, 0.96), (0.22, -0.10, 0.96), (0.66, -0.12, 0.96)], 0.072, m='blast_pipe', flange_m='cast_iron')
    flanged_pipe([(-0.68, -0.26, 0.62), (-0.18, -0.58, 0.62), (0.32, -0.58, 0.54), (0.66, -0.32, 0.48)], 0.078, m='aged_bronze', flange_m='cast_iron')
    flanged_pipe([(-1.0, -1.38, 0.28), (-1.0, -1.08, 0.46), (-0.84, -0.78, 0.48)], 0.082, m='duct_steel', flange_m='cast_iron')
    flanged_pipe([(1.0, -1.38, 0.28), (1.0, -1.16, 0.46), (0.86, -0.82, 0.46)], 0.082, m='duct_steel', flange_m='cast_iron')
    flanged_pipe([(-0.84, -0.46, 0.88), (-0.68, -0.18, 0.88)], 0.070, m='copper', flange_m='cast_iron')
    flanged_pipe([(-0.08, 0.92, 1.48), (0.48, 0.94, 1.48), (0.88, 0.94, 1.40)], 0.074, m='duct_steel', flange_m='cast_iron')
    flanged_pipe([(-1.26, 0.46, 0.84), (-1.26, -0.42, 0.84), (-1.02, -0.68, 0.64)], 0.068, m='blast_pipe', flange_m='cast_iron')

    # Compact signature red valve handwheels
    _add_valve_wheel(-0.02, -0.64, 0.72, r=0.115, axis='y', m='valve_red')
    _add_valve_wheel(-1.12, -0.58, 0.88, r=0.105, axis='x', m='valve_red')
    _add_valve_wheel(0.46, -0.62, 0.86, r=0.11, axis='y', m='valve_red')
    _add_valve_wheel(0.24, 0.66, 1.24, r=0.10, axis='z', m='valve_red')


def build_plastic_bar_icon():
    # Single clean pill-ended rounded rectangular white polymer bar tilted diagonally
    ang = math.radians(-38.0)
    hw, hh, h = 0.72, 0.42, 0.34
    pts = rounded_rect_ring(hw, hh, 0.18, n_corner=5)
    poly(pts, h / 2.0, h, 'plastic_white', b=0.065, loc=(0, 0), rot=(0, 0, ang), seg=4)


# ============================================================
# PAIR #10: oil-refinery (5x5) + sulfur
# ============================================================
def build_oil_refinery():
    # Wall-to-wall dense 5x5 industrial refinery maze (zero empty pad, NO candle flame!)
    cham(0, 0, 0.07, 4.86, 4.86, 0.14, 0.30, 'cast_iron', 0.024, seg=2)
    cham(0, 0, 0.14, 4.66, 4.66, 0.08, 0.26, 'soot_steel', 0.016, seg=1)
    # Grating crossbars filling foundation base
    for gx in (-1.6, -0.8, 0.0, 0.8, 1.6):
        box(gx, 0, 0.19, 0.10, 4.42, 0.04, 'rust_iron', 0.005, seg=1)
    # 5 flanged pipe ports (3 north, 2 south)
    for px in (-2.0, 0.0, 2.0):
        cyl(px, 2.38, 0.28, 0.17, 0.40, 'duct_steel', 0.014, axis='y', n=20, seg=1)
        cyl(px, 2.44, 0.28, 0.24, 0.07, 'cast_iron', 0.01, axis='y', n=20, seg=1)
    for px in (-1.0, 1.0):
        cyl(px, -2.38, 0.28, 0.17, 0.40, 'duct_steel', 0.014, axis='y', n=20, seg=1)
        cyl(px, -2.44, 0.28, 0.24, 0.07, 'cast_iron', 0.01, axis='y', n=20, seg=1)

    def column(x, y, r, h, rings, mat='aged_bronze'):
        cyl(x, y, 0.26, r + 0.12, 0.24, 'cast_iron', 0.02, n=32, seg=2)
        cyl(x, y, 0.26 + h / 2.0, r, h, mat, 0.03, n=32, seg=2)
        sph(x, y, 0.26 + h, r * 0.94, 'rust_iron', (1.0, 1.0, 0.42))
        for i in range(rings):
            rz = 0.56 + i * ((h - 0.54) / max(1, rings - 1))
            cyl(x, y, rz, r + 0.055, 0.10, 'cast_iron', 0.012, n=32, seg=1)
        # Upper industrial catwalk collars & handrail rings
        for cz in (0.26 + h * 0.46, 0.26 + h * 0.78):
            tor(x, y, cz, r + 0.19, 0.030, 'rust_iron', N=32, Q=8)
            tor(x, y, cz + 0.18, r + 0.19, 0.020, 'duct_steel', N=32, Q=8)
            for k in range(8):
                a = k * math.pi / 4
                cyl(x + math.cos(a) * (r + 0.19), y + math.sin(a) * (r + 0.19), cz + 0.09, 0.018, 0.18, 'cast_iron', 0.0, n=8, seg=1)

    # CENTRAL-NORTH: Towering main riveted distillation column (hero silhouette!)
    column(0.08, 0.76, 0.68, 2.75, 6, 'aged_bronze')
    cyl(0.08, 0.76, 3.32, 0.30, 0.24, 'cast_iron', 0.016, n=24, seg=1)
    # Climbing ladder along right flank of main column
    for ly in (0.66, 0.86):
        tube([(0.82, ly, 0.28), (0.82, ly, 2.52)], 0.022, 'cast_iron', smooth=False)
    for k in range(11):
        tube([(0.82, 0.66, 0.42 + k * 0.20), (0.82, 0.86, 0.42 + k * 0.20)], 0.015, 'oily_steel', smooth=False)

    # REAR-LEFT: Ornate riveted cracking / flare tower with crenellated crown & dark bore (NO flame!)
    cyl(-1.46, 1.06, 0.28, 0.56, 0.28, 'cast_iron', 0.02, n=28, seg=2)
    cyl(-1.46, 1.06, 1.48, 0.44, 2.28, 'soot_steel', 0.024, n=28, seg=2)
    for rz in (0.68, 1.12, 1.56, 2.02, 2.40):
        cyl(-1.46, 1.06, rz, 0.49, 0.09, 'rust_iron', 0.012, n=28, seg=1)
    # Crenellated industrial flare crown
    cyl(-1.46, 1.06, 2.66, 0.54, 0.14, 'cast_iron', 0.014, n=24, seg=1)
    cyl(-1.46, 1.06, 2.74, 0.38, 0.05, 'furnace_void', 0.0, n=24)
    for k in range(8):
        a = k * math.pi / 4
        box(-1.46 + math.cos(a) * 0.46, 1.06 + math.sin(a) * 0.46, 2.79, 0.14, 0.10, 0.16, 'rust_iron', 0.008, rot=(0, 0, a), seg=1)

    # REAR-RIGHT: Secondary cracking drum + elevated condenser cylinder + twin riser stacks
    column(1.44, 0.94, 0.50, 1.98, 4, 'slate_teal')
    cyl(1.44, 0.94, 2.52, 0.24, 0.18, 'cast_iron', 0.014, n=20, seg=1)
    cyl(2.06, 1.50, 1.24, 0.16, 1.96, 'soot_steel', 0.014, n=20, seg=2)
    cyl(2.06, 1.50, 2.24, 0.19, 0.08, 'cast_iron', 0.01, n=20, seg=1)
    cyl(2.06, 1.50, 2.28, 0.13, 0.03, 'furnace_void', 0.0, n=18)
    cyl(-0.78, 1.52, 1.22, 0.34, 1.62, 'rust_iron', 0.02, n=24, seg=2)

    # FRONT-LEFT: Dense cluster of vertical & horizontal riveted settling tanks & boilers
    cyl(-1.56, -0.96, 0.72, 0.46, 1.06, 'rust_iron', 0.026, n=28, seg=2)
    sph(-1.56, -0.96, 1.24, 0.44, 'aged_bronze', (1.0, 1.0, 0.42))
    for rz in (0.44, 0.84, 1.16):
        cyl(-1.56, -0.96, rz, 0.495, 0.075, 'cast_iron', 0.010, n=28, seg=1)
    cyl(-1.66, -1.78, 0.54, 0.36, 0.72, 'slate_steel_blue', 0.022, n=24, seg=2)
    sph(-1.66, -1.78, 0.90, 0.34, 'cast_iron', (1.0, 1.0, 0.40))
    # Horizontal pressure drum bridging left-center
    cyl(-0.72, -1.32, 0.62, 0.44, 1.38, 'aged_bronze', 0.028, axis='x', n=28, seg=2)
    for tx in (-1.18, -0.72, -0.26):
        cyl(tx, -1.32, 0.62, 0.475, 0.075, 'cast_iron', 0.010, axis='x', n=28, seg=1)
        box(tx, -1.32, 0.30, 0.16, 0.76, 0.30, 'soot_steel', 0.014, seg=1)
    cyl(-0.72, -1.80, 0.62, 0.11, 0.08, 'brass', 0.008, axis='y', n=18, seg=1)

    # FRONT-CENTER: Heavy pump/manifold distribution block filling south gap
    cham(0.02, -1.24, 0.42, 0.86, 1.12, 0.52, 0.12, 'cast_iron', 0.018, seg=2)
    cyl(0.02, -1.34, 0.76, 0.28, 0.22, 'rust_iron', 0.014, n=22, seg=1)
    cyl(0.02, -1.34, 0.90, 0.16, 0.10, 'brass', 0.010, n=18, seg=1)

    # FRONT-RIGHT: Cracking furnace with hollow dark grated mouth, ember strip & exhaust riser
    heater = cham(1.26, -1.16, 0.62, 1.62, 1.48, 0.94, 0.18, 'rust_iron', 0.024, seg=2)
    cut(heater, box(1.26, -1.92, 0.42, 0.90, 0.44, 0.40, None, 0.0))
    box(1.26, -1.66, 0.42, 0.88, 0.12, 0.38, 'furnace_void', 0.0, seg=1)
    box(1.26, -1.69, 0.28, 0.76, 0.06, 0.08, 'ember_deep', 0.0, seg=1)
    for bx in (0.94, 1.10, 1.26, 1.42, 1.58):
        box(bx, -1.82, 0.42, 0.044, 0.055, 0.36, 'cast_iron', 0.005, seg=1)
    box(1.26, -1.82, 0.66, 1.04, 0.16, 0.09, 'duct_steel', 0.012, seg=1)
    # Corner exhaust riser & bolted side drum
    cyl(1.82, -0.58, 1.38, 0.18, 1.78, 'soot_steel', 0.016, n=22, seg=2)
    cyl(1.82, -0.58, 2.28, 0.22, 0.08, 'cast_iron', 0.012, n=22, seg=1)
    cyl(1.82, -0.58, 2.32, 0.15, 0.03, 'furnace_void', 0.0, n=18)
    cyl(1.26, -1.16, 1.24, 0.38, 0.42, 'aged_bronze', 0.02, n=24, seg=2)

    # MID-SECTION WALL-TO-WALL TANGLED FLANGED PIPE MAZE (10+ thick pipes!)
    pipe_specs = [
        ([(-2.0, 2.38, 0.28), (-2.0, 1.62, 0.62), (-1.46, 1.06, 1.18)], 0.115, 'duct_steel'),
        ([(0.0, 2.38, 0.28), (0.0, 1.68, 0.72), (0.08, 1.28, 1.46)], 0.125, 'blast_pipe'),
        ([(2.0, 2.38, 0.28), (2.0, 1.68, 0.68), (1.44, 1.28, 1.28)], 0.115, 'duct_steel'),
        ([(-1.46, 1.06, 2.26), (-0.72, 0.92, 2.26), (0.08, 0.76, 2.52)], 0.112, 'copper'),
        ([(0.08, 0.76, 2.98), (0.68, 0.84, 2.66), (1.44, 0.94, 2.18)], 0.118, 'duct_steel'),
        ([(-2.14, 0.22, 0.42), (-2.14, 0.22, 1.04), (2.14, 0.22, 1.04), (2.14, 0.22, 0.42)], 0.112, 'blast_pipe'),
        ([(-2.02, -0.14, 0.42), (-2.02, -0.14, 0.84), (2.02, -0.14, 0.84), (2.02, -0.14, 0.42)], 0.105, 'copper'),
        ([(-1.82, -0.44, 0.68), (-0.94, -0.44, 0.68), (0.08, 0.18, 0.92), (0.96, -0.38, 0.92), (1.82, -0.38, 0.68)], 0.102, 'aged_bronze'),
        ([(-1.46, 0.62, 1.38), (-1.46, -0.52, 1.38), (-1.56, -0.96, 1.28)], 0.100, 'duct_steel'),
        ([(0.08, 0.08, 1.26), (0.08, -0.78, 1.26), (1.26, -1.04, 1.26)], 0.102, 'blast_pipe'),
        ([(-1.0, -2.38, 0.28), (-1.0, -1.88, 0.48), (-0.72, -1.32, 0.62)], 0.112, 'duct_steel'),
        ([(1.0, -2.38, 0.28), (1.0, -1.96, 0.56), (0.42, -1.34, 0.72), (0.02, -1.24, 0.72)], 0.112, 'duct_steel'),
        ([(-1.56, -0.96, 0.78), (-2.12, -0.96, 0.78), (-2.12, 0.88, 0.78), (-1.62, 0.88, 0.78)], 0.095, 'copper'),
        ([(1.44, 0.44, 1.48), (1.92, -0.10, 1.48), (1.82, -0.58, 1.18)], 0.098, 'duct_steel'),
    ]
    for pts, rad, mat in pipe_specs:
        flanged_pipe(pts, rad, m=mat, flange_m='cast_iron')

    # Signature vertical support stanchions & red/brass valve wheels across mid-maze
    for sx in (-1.64, -0.58, 0.58, 1.64):
        box(sx, 0.04, 0.52, 0.16, 0.82, 0.78, 'cast_iron', 0.014, seg=1)
    for vx, vy, vz, ax, m in (
        (-0.98, -0.14, 1.06, 'y', 'valve_red'),
        (0.06, -0.22, 1.12, 'y', 'brass'),
        (1.02, -0.14, 1.14, 'y', 'valve_red'),
        (-1.46, 0.58, 1.54, 'x', 'valve_red'),
        (0.84, 0.36, 1.38, 'z', 'valve_red'),
    ):
        _add_valve_wheel(vx, vy, vz, r=0.145, axis=ax, m=m)


def build_sulfur_icon():
    # Dynamic cluster of 7 sharp hexagonal/prismatic golden-yellow sulfur crystals
    specs = [
        ((0.02, 0.10, 0.48), 0.24, 0.92, (0.14, -0.10, 0.2)),
        ((-0.34, 0.06, 0.38), 0.18, 0.78, (0.18, -0.34, 0.6)),
        ((0.38, -0.08, 0.30), 0.20, 0.64, (-0.22, 0.46, 0.3)),
        ((-0.18, -0.26, 0.24), 0.21, 0.50, (-0.42, -0.20, 0.8)),
        ((0.18, -0.28, 0.20), 0.17, 0.44, (-0.36, 0.32, 0.1)),
        ((-0.46, -0.18, 0.18), 0.13, 0.36, (0.10, -0.58, 0.4)),
        ((0.04, 0.28, 0.26), 0.16, 0.54, (0.42, 0.12, 0.5)),
    ]
    for (x, y, z), r, h, rot in specs:
        cyl(x, y, z, r, h * 0.68, 'sulfur_crystal', 0.012, axis=rot, r2=r * 0.82, n=6, seg=1)
        # Sharp pyramidal crystal tip pointing along local +Z
        bm = bmesh.new()
        bmesh.ops.create_cone(bm, cap_ends=True, segments=6, radius1=r * 0.82, radius2=0.01, depth=h * 0.42)
        me = bpy.data.meshes.new('tip')
        bm.to_mesh(me)
        bm.free()
        o = hk.link(me, 'tip', 'sulfur_crystal', (x, y, z), rot, 0.008, seg=1)
        mat_rot = o.matrix_basis.to_3x3()
        o.location = Vector((x, y, z)) + mat_rot @ Vector((0, 0, h * 0.52))


# ============================================================
# PAIR #11: lab (3x3) + automation-science-pack
# ============================================================
def _add_strut_to_bm(bm, p0, p1, r=0.032, n=6):
    d = p1 - p0
    L = d.length
    if L < 1e-4:
        return
    u = d / L
    ref = Vector((0, 0, 1)) if abs(u.z) < 0.9 else Vector((1, 0, 0))
    t1 = u.cross(ref).normalized() * r
    t2 = u.cross(t1).normalized() * r
    ring0 = [bm.verts.new(p0 + math.cos(2 * math.pi * k / n) * t1 + math.sin(2 * math.pi * k / n) * t2) for k in range(n)]
    ring1 = [bm.verts.new(p1 + math.cos(2 * math.pi * k / n) * t1 + math.sin(2 * math.pi * k / n) * t2) for k in range(n)]
    for k in range(n):
        kn = (k + 1) % n
        bm.faces.new((ring0[k], ring0[kn], ring1[kn], ring1[k]))
    bm.faces.new(ring0[::-1])
    bm.faces.new(ring1)


def build_lab():
    # Low riveted circular footing curb (Factorio-faithful full-width geodesic dome!)
    cyl(0, 0, 0.065, 1.44, 0.13, 'cast_iron', 0.016, n=32, seg=2)
    tor(0, 0, 0.125, 1.40, 0.042, 'rust_iron', N=36, Q=10)
    for k in range(8):
        a = k * math.pi / 4 + math.pi / 8
        bx, by = math.cos(a) * 1.38, math.sin(a) * 1.38
        box(bx, by, 0.14, 0.16, 0.24, 0.18, 'gunmetal', 0.012, rot=(0, 0, a), seg=1)
        hex_bolt(math.cos(a) * 1.42, math.sin(a) * 1.42, 0.23, r=0.025, h=0.02, m='steel')

    # Dark interior circular floor & compact research racks visible through the geodesic glass
    cyl(0, 0, 0.09, 1.34, 0.04, 'pit_dark', 0.0, n=32)
    for k in range(4):
        a = k * math.pi / 2 + math.pi / 4
        rx, ry = math.cos(a) * 0.72, math.sin(a) * 0.72
        box(rx, ry, 0.30, 0.34, 0.24, 0.36, 'cast_iron', 0.012, rot=(0, 0, a), seg=1)
        box(rx + math.cos(a) * 0.08, ry + math.sin(a) * 0.08, 0.44, 0.18, 0.18, 0.06, 'slate_teal', 0.006, rot=(0, 0, a), seg=1)

    # Central illuminated cyan Tesla/research core inside the glass dome
    cyl(0, 0, 0.18, 0.46, 0.18, 'cast_iron', 0.014, n=24, seg=1)
    cyl(0, 0, 0.56, 0.24, 0.62, 'lab_cyan', 0.01, n=28, seg=1)
    sph(0, 0, 0.90, 0.26, 'lab_cyan')
    for rz in (0.36, 0.58, 0.78):
        tor(0, 0, rz, 0.34, 0.032, 'brass', N=28, Q=10)

    # Full-width triangulated geodesic hemisphere (icosphere subdiv=2, R=1.38, scale Z=0.86)
    bm_ico = bmesh.new()
    bmesh.ops.create_icosphere(bm_ico, subdivisions=2, radius=1.38)
    z_scale = 0.86
    def snap_v(v):
        z = max(0.0, v.z)
        return Vector((v.x, v.y, 0.10 + z * z_scale))

    upper_edges = []
    upper_verts = set()
    for e in bm_ico.edges:
        v0, v1 = e.verts[0].co, e.verts[1].co
        if v0.z >= -0.22 and v1.z >= -0.22:
            p0, p1 = snap_v(v0), snap_v(v1)
            if (p1 - p0).length > 0.08:
                upper_edges.append((p0, p1))
                upper_verts.add((round(p0.x, 3), round(p0.y, 3), round(p0.z, 3)))
                upper_verts.add((round(p1.x, 3), round(p1.y, 3), round(p1.z, 3)))

    # Glass dome shell (slightly inset inside structural ribs)
    bm_glass = bmesh.new()
    bmesh.ops.create_icosphere(bm_glass, subdivisions=2, radius=1.345)
    for v in bm_glass.verts:
        if v.co.z < -0.02:
            v.co.z = 0.08
        else:
            v.co.z = 0.10 + v.co.z * z_scale
    me_glass = bpy.data.meshes.new('lab_glass')
    bm_glass.to_mesh(me_glass)
    bm_glass.free()
    hk.link(me_glass, 'lab_glass', 'glass_clear', (0, 0, 0), (0, 0, 0), 0.0)

    # Merged weathered brass/bronze triangular frame struts + bolted vertex node hubs
    bm_frame = bmesh.new()
    bm_hubs = bmesh.new()
    for p0, p1 in upper_edges:
        _add_strut_to_bm(bm_frame, p0, p1, r=0.036, n=6)
    for key in upper_verts:
        p = Vector(key)
        mat = bmesh.ops.create_icosphere(bm_hubs, subdivisions=1, radius=0.062)
        for v in mat['verts']:
            v.co += p
    bmesh.ops.recalc_face_normals(bm_frame, faces=bm_frame.faces)
    bmesh.ops.recalc_face_normals(bm_hubs, faces=bm_hubs.faces)
    me_frame = bpy.data.meshes.new('lab_frame')
    bm_frame.to_mesh(me_frame)
    bm_frame.free()
    hk.link(me_frame, 'lab_frame', 'blast_pipe', (0, 0, 0), (0, 0, 0), 0.0)

    me_hubs = bpy.data.meshes.new('lab_hubs')
    bm_hubs.to_mesh(me_hubs)
    bm_hubs.free()
    hk.link(me_hubs, 'lab_hubs', 'cast_iron', (0, 0, 0), (0, 0, 0), 0.0)

    # Top subtle dark iron vent ring at apex
    cyl(0, 0, 0.10 + 1.38 * z_scale - 0.01, 0.16, 0.07, 'cast_iron', 0.01, n=18, seg=1)


def _build_science_flask_icon(liquid_mat):
    hk.build_science_flask_icon(liquid_mat)


def build_automation_science_icon():
    _build_science_flask_icon('sci_red')


# ============================================================
# PAIR #12: beacon (3x3) + logistic-science-pack
# ============================================================
def _oct_pts(sx, sy, c):
    a, d = sx / 2.0, sy / 2.0
    return [
        (a, -d + c), (a, d - c),
        (a - c, d), (-a + c, d),
        (-a, d - c), (-a, -d + c),
        (-a + c, -d), (a - c, -d),
    ]


def build_beacon():
    # Hollow octagonal riveted retaining pit packed with radial copper conduits, red cables & tall spire
    outer_oct = _oct_pts(2.84, 2.84, 0.64)
    inner_oct = _oct_pts(2.14, 2.14, 0.50)
    # Deep pitch-black recessed pit floor
    poly(inner_oct, 0.05, 0.08, 'furnace_void', b=0.0, loc=(0, 0), seg=1)
    # Thick cast-iron outer retaining wall ring
    poly(outer_oct, 0.22, 0.44, 'cast_iron', b=0.022, hole=inner_oct, loc=(0, 0), seg=2)
    # Upper weathered dark gunmetal coping rim (matches Factorio warm dark steel wall!)
    rim_outer = _oct_pts(2.74, 2.74, 0.61)
    rim_inner = _oct_pts(2.24, 2.24, 0.52)
    poly(rim_outer, 0.46, 0.08, 'gunmetal', b=0.014, hole=rim_inner, loc=(0, 0), seg=2)

    # 8 bolted heavy corner armor brackets around octagonal perimeter
    for k in range(8):
        a = k * math.pi / 4 + math.pi / 8
        bx, by = math.cos(a) * 1.24, math.sin(a) * 1.24
        box(bx, by, 0.28, 0.24, 0.34, 0.44, 'rust_iron', 0.014, rot=(0, 0, a), seg=2)
        hex_bolt(math.cos(a) * 1.26, math.sin(a) * 1.26, 0.52, r=0.032, h=0.024, m='oily_steel')

    # 2 compact front module-bay hatches on south retaining wall
    for mx in (-0.38, 0.38):
        box(mx, -1.41, 0.24, 0.46, 0.12, 0.28, 'cast_iron', 0.010, seg=1)
        box(mx, -1.45, 0.24, 0.34, 0.06, 0.16, 'furnace_void', 0.0, seg=1)
        box(mx, -1.465, 0.24, 0.24, 0.03, 0.06, 'lab_cyan', 0.004, seg=1)

    # Cooling floor fins radiating around pit floor base
    for k in range(8):
        a = k * math.pi / 4
        box(math.cos(a) * 0.72, math.sin(a) * 0.72, 0.13, 0.62, 0.14, 0.10, 'soot_steel', 0.006, rot=(0, 0, a), seg=1)

    # 16 dense curved corrugated copper/bronze conduits packing the octagonal pit wall-to-wall!
    for k in range(8):
        a = k * math.pi / 4 + (0.06 if k % 2 == 0 else -0.06)
        ca, sa = math.cos(a), math.sin(a)
        pts = [
            (ca * 1.12, sa * 1.12, 0.34),
            (ca * 0.90, sa * 0.90, 0.48 + (0.04 if k % 2 else 0.0)),
            (ca * 0.62, sa * 0.62, 0.30),
            (ca * 0.42, sa * 0.42, 0.44),
        ]
        m_cond = 'copper' if k % 2 == 0 else 'aged_bronze'
        tube(pts, 0.092, m_cond)
        # Physical corrugated rib rings wrapped along each radial conduit
        for i in range(len(pts) - 1):
            p0, p1 = Vector(pts[i]), Vector(pts[i + 1])
            d = p1 - p0
            if d.length > 0.12:
                rot = d.normalized().to_track_quat('Z', 'Y').to_euler()
                for t in (0.28, 0.65):
                    p = p0 + d * t
                    cyl(p.x, p.y, p.z, 0.112, 0.032, 'rust_iron', 0.004, axis=rot, n=14, seg=1)

        # Secondary lower curved offset copper coil nestled between primary spokes
        a2 = a + math.pi / 8
        ca2, sa2 = math.cos(a2), math.sin(a2)
        pts2 = [
            (ca2 * 1.06, sa2 * 1.06, 0.24),
            (ca2 * 0.84, sa2 * 0.84, 0.38),
            (math.cos(a2 + 0.18) * 0.56, math.sin(a2 + 0.18) * 0.56, 0.22),
            (math.cos(a2 + 0.22) * 0.40, math.sin(a2 + 0.22) * 0.40, 0.32),
        ]
        tube(pts2, 0.072, 'aged_bronze' if k % 2 == 0 else 'copper')
        for i in range(len(pts2) - 1):
            p0, p1 = Vector(pts2[i]), Vector(pts2[i + 1])
            d = p1 - p0
            if d.length > 0.12:
                rot = d.normalized().to_track_quat('Z', 'Y').to_euler()
                p = p0 + d * 0.50
                cyl(p.x, p.y, p.z, 0.090, 0.028, 'cast_iron', 0.004, axis=rot, n=12, seg=1)

    # 8 weathered red power cables looping asymmetrically between conduits
    for k in range(8):
        a = k * math.pi / 4 + 0.22
        a2 = a + (0.38 if k % 2 == 0 else -0.32)
        pts = [
            (math.cos(a) * 1.08, math.sin(a) * 1.08, 0.42 if k % 2 == 0 else 0.30),
            (math.cos(a + 0.16) * 0.78, math.sin(a + 0.16) * 0.78, 0.54 if k % 2 == 0 else 0.44),
            (math.cos(a2) * 0.48, math.sin(a2) * 0.48, 0.46),
        ]
        tube(pts, 0.034, 'valve_red')

    # Central heavy octagonal hub + 4 tapered truss legs rising into tall spiked broadcast spire!
    cham(0, 0, 0.28, 0.94, 0.94, 0.40, 0.22, 'cast_iron', 0.018, seg=2)
    cyl(0, 0, 0.52, 0.42, 0.16, 'gunmetal', 0.014, n=24, seg=1)
    # 4 tapered duct_steel truss legs converging upward
    for sx in (-1, 1):
        for sy in (-1, 1):
            tube([(sx * 0.34, sy * 0.34, 0.48), (sx * 0.11, sy * 0.11, 1.08)], 0.044, 'duct_steel', smooth=False)
    for rz, rr in ((0.72, 0.26), (0.94, 0.17)):
        tor(0, 0, rz, rr, 0.024, 'cast_iron', N=20, Q=8)
    # Inner glowing subtle cyan core inside truss
    cyl(0, 0, 0.78, 0.12, 0.42, 'lab_cyan', 0.008, n=20, seg=1)
    # Raised emitter collar
    cyl(0, 0, 1.08, 0.22, 0.12, 'cast_iron', 0.012, n=22, seg=1)
    tor(0, 0, 1.12, 0.22, 0.026, 'lab_cyan', N=24, Q=8)
    tor(0, 0, 1.04, 0.24, 0.024, 'copper', N=24, Q=8)
    # Tall slender spiked/ringed broadcast mast (z up to 2.22)
    cyl(0, 0, 1.66, 0.068, 1.10, 'duct_steel', 0.006, r2=0.016, n=18, seg=1)
    for rz, rr in ((1.28, 0.15), (1.42, 0.13), (1.56, 0.11), (1.70, 0.088)):
        cyl(0, 0, rz, rr, 0.032, 'blast_pipe', 0.004, n=18, seg=1)
    sph(0, 0, 2.18, 0.042, 'lab_cyan')


def build_logistic_science_icon():
    _build_science_flask_icon('sci_green')


# ============================================================
# PAIR #13: storage-tank (3x3) + battery
# ============================================================
def build_storage_tank():
    cham(0, 0, 0.06, 2.88, 2.88, 0.12, 0.30, 'cast_iron', 0.02, seg=2)
    # 4 corner flanged pipe ports
    for px, py, ax in ((-1.0, 1.38, 'y'), (1.38, -1.0, 'x'), (1.0, -1.38, 'y'), (-1.38, 1.0, 'x')):
        cyl(px, py, 0.26, 0.16, 0.38, 'duct_steel', 0.014, axis=ax, n=20, seg=1)
        cyl(px, py, 0.26, 0.22, 0.07, 'cast_iron', 0.01, axis=ax, n=20, seg=1)

    # Massive riveted cylindrical pressure tank
    cyl(0, 0, 0.78, 1.20, 1.26, 'slate_steel_blue', 0.04, n=40, seg=2)
    for rz in (0.34, 0.78, 1.22):
        cyl(0, 0, rz, 1.24, 0.08, 'rust_iron', 0.012, n=40, seg=1)
    # Domed bolted roof & yellow hazard safety railing
    sph(0, 0, 1.38, 1.12, 'duct_steel', (1.0, 1.0, 0.26))
    tor(0, 0, 1.50, 1.00, 0.026, 'belt_yellow', N=36, Q=10)
    for k in range(12):
        a = k * math.pi / 6
        cyl(math.cos(a) * 1.00, math.sin(a) * 1.00, 1.44, 0.022, 0.12, 'belt_yellow', 0.0, n=8, seg=1)
    # Top hatch valve
    cyl(-0.32, 0.24, 1.62, 0.24, 0.12, 'cast_iron', 0.014, n=22, seg=1)
    tor(-0.32, 0.24, 1.70, 0.15, 0.026, 'valve_red', N=22, Q=8)

    # Front recessed vertical glass fluid level sight-gauge
    box(0, -1.19, 0.78, 0.42, 0.14, 1.02, 'cast_iron', 0.014, seg=2)
    box(0, -1.25, 0.64, 0.26, 0.06, 0.72, 'chem_cyan', 0.008, seg=1)
    box(0, -1.27, 1.08, 0.26, 0.04, 0.22, 'glass_clear', 0.0, seg=1)
    for k in range(5):
        box(0.15, -1.28, 0.36 + k * 0.19, 0.10, 0.03, 0.022, 'plastic_white', 0.0, seg=1)

    # Side caged maintenance ladder
    for lx in (0.76, 0.96):
        tube([(lx, -0.98, 0.16), (lx, -0.98, 1.44)], 0.024, 'rust_iron', smooth=False)
    for k in range(7):
        tube([(0.76, -0.98, 0.28 + k * 0.18), (0.96, -0.98, 0.28 + k * 0.18)], 0.016, 'oily_steel', smooth=False)


def build_battery_icon():
    # Iconic Factorio pill-shaped dark metal battery cell angled NE-SW with red (+) & blue (-) posts
    ang = math.radians(38.0)
    rot = (0, 0, ang)
    pts_outer = rounded_rect_ring(0.76, 0.40, 0.38, n_corner=8)
    pts_inner = rounded_rect_ring(0.64, 0.29, 0.28, n_corner=8)
    # Cool dark oiled steel outer shell (pops sharply off dark UI!)
    poly(pts_outer, 0.44, 0.88, 'steel_beam', b=0.04, loc=(0, 0), rot=rot, seg=3)
    # Recessed brushed top rim collar
    poly(pts_inner, 0.89, 0.08, 'steel_beam', b=0.015, loc=(0, 0), rot=rot, seg=2)
    # Red & blue terminal collars + gleaming brass posts
    ca, sa = math.cos(ang), math.sin(ang)
    for off_x, col_m in ((-0.36, 'batt_red'), (0.36, 'batt_blue')):
        tx, ty = off_x * ca, off_x * sa
        cyl(tx, ty, 0.96, 0.21, 0.10, col_m, 0.018, n=28, seg=2)
        cyl(tx, ty, 1.07, 0.11, 0.16, 'brass', 0.016, n=24, seg=2)


# ============================================================
# PAIR #14: pipe-to-ground (1x1) + engine-unit
# ============================================================
def build_pipe_to_ground():
    # Heavy bolted octagonal cast-iron floor collar & recessed dark pit
    cham(0, -0.06, 0.05, 0.84, 0.84, 0.10, 0.20, 'cast_iron', 0.016, seg=2)
    cyl(0, -0.06, 0.10, 0.31, 0.04, 'furnace_void', 0.0, n=28)
    tor(0, -0.06, 0.11, 0.31, 0.042, 'rust_iron', N=32, Q=10)
    for k in range(6):
        a = k * math.pi / 3 + math.pi / 6
        hex_bolt(math.cos(a) * 0.36, -0.06 + math.sin(a) * 0.36, 0.11, r=0.025, h=0.022, m='oily_steel')

    # Stout 90-degree riveted steel/iron elbow plunging from north into pit
    flanged_pipe([(0, 0.56, 0.28), (0, -0.06, 0.28), (0, -0.06, 0.06)], 0.175, m='duct_steel', flange_m='rust_iron')
    cyl(0, 0.44, 0.28, 0.23, 0.08, 'cast_iron', 0.012, axis='y', n=24, seg=1)


def build_engine_unit_icon():
    # Iconic Factorio chunky 3/4 air-cooled engine block:
    # local -X (toothed pulleys + tangent-hugging timing belt) -> bottom-left
    # local -Y (yellow shoulder rail + twin merging exhaust pipes) -> bottom-right
    ang = math.radians(38.0)
    rot = (0, 0, ang)
    ca, sa = math.cos(ang), math.sin(ang)

    def local(lx, ly, lz):
        return (lx * ca - ly * sa, lx * sa + ly * ca, lz)

    def extrude_yz(pts_yz, x0, x1, m, hole_yz=None, b=0.012, seg=2):
        bm = bmesh.new()
        n = len(pts_yz)
        r0 = [bm.verts.new(local(x0, py, pz)) for (py, pz) in pts_yz]
        r1 = [bm.verts.new(local(x1, py, pz)) for (py, pz) in pts_yz]
        for i in range(n):
            j = (i + 1) % n
            bm.faces.new((r0[i], r0[j], r1[j], r1[i]))
        if hole_yz is not None:
            h0 = [bm.verts.new(local(x0, py, pz)) for (py, pz) in hole_yz]
            h1 = [bm.verts.new(local(x1, py, pz)) for (py, pz) in hole_yz]
            for i in range(n):
                j = (i + 1) % n
                bm.faces.new((h0[j], h0[i], h1[i], h1[j]))
                bm.faces.new((r1[i], r1[j], h1[j], h1[i]))
                bm.faces.new((r0[j], r0[i], h0[i], h0[j]))
        else:
            bm.faces.new(r1)
            bm.faces.new(r0[::-1])
        bmesh.ops.recalc_face_normals(bm, faces=bm.faces)
        me = bpy.data.meshes.new('eng_part')
        bm.to_mesh(me)
        bm.free()
        return hk.link(me, 'eng_part', m, (0, 0, 0), (0, 0, 0), b, seg=seg, ang=30)

    def toothed_gear_yz(cy, cz, r_out, r_in, n_teeth):
        pts = []
        step = 2 * math.pi / n_teeth
        for i in range(n_teeth):
            a0 = i * step
            pts.append((cy + r_in * math.cos(a0), cz + r_in * math.sin(a0)))
            pts.append((cy + r_out * math.cos(a0 + step * 0.16), cz + r_out * math.sin(a0 + step * 0.16)))
            pts.append((cy + r_out * math.cos(a0 + step * 0.44), cz + r_out * math.sin(a0 + step * 0.44)))
            pts.append((cy + r_in * math.cos(a0 + step * 0.60), cz + r_in * math.sin(a0 + step * 0.60)))
        return pts

    # 1. Bolted cast-iron mounting base / oil pan
    box(*local(0.02, 0.0, 0.08), 1.08, 0.92, 0.16, 'cast_iron', 0.018, rot=rot, seg=2)
    for bx in (-0.36, 0.02, 0.40):
        box(*local(bx, -0.45, 0.11), 0.12, 0.10, 0.10, 'gunmetal', 0.008, rot=rot, seg=1)
        hex_bolt(*local(bx, -0.46, 0.18), r=0.032, h=0.032, m='steel_beam')

    # 2. Chunky dark heavy crankcase block + side rib details
    box(*local(0.01, 0.0, 0.40), 0.98, 0.80, 0.48, 'cast_iron', 0.026, rot=rot, seg=2)
    for rx in (-0.32, 0.01, 0.34):
        box(*local(rx, -0.40, 0.32), 0.065, 0.05, 0.24, 'gunmetal', 0.006, rot=rot, seg=1)

    # 3. Crisp bright Factorio yellow industrial trim bar on both cylinder shoulders
    box(*local(0.02, -0.415, 0.62), 0.96, 0.07, 0.08, 'belt_yellow', 0.010, rot=rot, seg=1)
    box(*local(0.02, 0.415, 0.62), 0.96, 0.07, 0.08, 'belt_yellow', 0.010, rot=rot, seg=1)

    # 4. Dark recessed inner cylinder core separating the 4 arched cooling fins with deep shadow valleys
    core_yz = [(0.29 * math.cos(2 * math.pi * k / 24), 0.72 + 0.29 * math.sin(2 * math.pi * k / 24)) for k in range(24)]
    extrude_yz(core_yz, -0.44, 0.46, 'furnace_void', b=0.0, seg=1)

    # 4 distinct perpendicular arched cooling fins running across (ly, lz), spaced along lx!
    fin_yz = [(-0.42, 0.60)]
    for k in range(15):
        a = math.pi * (1.0 - k / 14.0)  # pi (left -Y) -> 0 (right +Y)
        fin_yz.append((0.42 * math.cos(a), 0.68 + 0.42 * math.sin(a)))
    fin_yz.append((0.42, 0.60))
    for fx in (-0.34, -0.11, 0.12, 0.35):
        extrude_yz(fin_yz, fx - 0.062, fx + 0.062, 'blast_pipe', b=0.016, seg=2)

    # Rear cast-iron end cap behind last fin
    end_yz = [(-0.36, 0.60)] + [(0.36 * math.cos(math.pi * (1.0 - k / 12.0)), 0.66 + 0.36 * math.sin(math.pi * (1.0 - k / 12.0))) for k in range(13)] + [(0.36, 0.60)]
    extrude_yz(end_yz, 0.45, 0.52, 'gunmetal', b=0.012, seg=1)

    # 5. Prominent toothed twin front pulleys + continuous tangent-hugging rubber timing belt (local -X face)
    c1y, c1z, r1_gear, r1_root = -0.06, 0.34, 0.33, 0.265
    c2y, c2z, r2_gear, r2_root = 0.04, 0.78, 0.205, 0.155
    x_belt0, x_belt1 = -0.68, -0.52

    # Toothed lower flywheel & upper camshaft sprockets
    extrude_yz(toothed_gear_yz(c1y, c1z, r1_gear, r1_root, 12), x_belt0 - 0.015, x_belt1 + 0.02, 'steel_beam', b=0.008, seg=1)
    extrude_yz(toothed_gear_yz(c2y, c2z, r2_gear, r2_root, 9), x_belt0 - 0.015, x_belt1 + 0.02, 'steel_beam', b=0.008, seg=1)

    # Recessed dark hubs & gleaming center bolts
    for cy, cz, hr in ((c1y, c1z, 0.15), (c2y, c2z, 0.095)):
        hub_yz = [(cy + hr * math.cos(2 * math.pi * k / 20), cz + hr * math.sin(2 * math.pi * k / 20)) for k in range(20)]
        extrude_yz(hub_yz, x_belt0 - 0.045, x_belt0 + 0.01, 'cast_iron', b=0.008, seg=1)
        bolt_yz = [(cy + hr * 0.46 * math.cos(2 * math.pi * k / 6), cz + hr * 0.46 * math.sin(2 * math.pi * k / 6)) for k in range(6)]
        extrude_yz(bolt_yz, x_belt0 - 0.075, x_belt0 - 0.03, 'blast_pipe', b=0.005, seg=1)

    # Continuous closed tangent-hugging rubber timing belt band around both pulleys
    rb1_in, rb2_in = r1_gear + 0.004, r2_gear + 0.004
    belt_t = 0.056
    dy, dz = c2y - c1y, c2z - c1z
    dist = math.hypot(dy, dz)
    phi = math.atan2(dz, dy)
    alpha = math.acos(max(-1.0, min(1.0, (rb1_in - rb2_in) / dist)))

    def belt_loop(offset):
        R1, R2 = rb1_in + offset, rb2_in + offset
        pts = []
        n_arc = 14
        a_start1, a_end1 = phi + alpha, phi - alpha + 2 * math.pi
        for i in range(n_arc + 1):
            a = a_start1 + (a_end1 - a_start1) * (i / n_arc)
            pts.append((c1y + R1 * math.cos(a), c1z + R1 * math.sin(a)))
        a_start2, a_end2 = phi - alpha, phi + alpha
        for i in range(n_arc + 1):
            a = a_start2 + (a_end2 - a_start2) * (i / n_arc)
            pts.append((c2y + R2 * math.cos(a), c2z + R2 * math.sin(a)))
        return pts

    inner_loop = belt_loop(0.0)
    outer_loop = belt_loop(belt_t)
    extrude_yz(outer_loop, x_belt0, x_belt1, 'rubber', hole_yz=inner_loop, b=0.006, seg=1)

    # Small transverse molded grip ribs around outer belt surface
    for idx in range(0, len(outer_loop), 2):
        py, pz = outer_loop[idx]
        nxt_y, nxt_z = outer_loop[(idx + 1) % len(outer_loop)]
        ty, tz = nxt_y - py, nxt_z - pz
        tl = math.hypot(ty, tz)
        if tl > 1e-4:
            ny, nz = tz / tl, -ty / tl
            p_rib = local((x_belt0 + x_belt1) * 0.5, py + ny * 0.010, pz + nz * 0.010)
            box(*p_rib, (x_belt1 - x_belt0) * 0.96, 0.028, 0.028, 'soot_steel', 0.003, rot=(math.atan2(nz, ny), 0, ang), seg=1)

    # 6. Twin merging brushed-steel exhaust manifold pipes on local -Y face
    pipe_a = [local(-0.16, -0.34, 0.42), local(-0.08, -0.58, 0.37), local(0.28, -0.62, 0.35), local(0.58, -0.78, 0.34)]
    pipe_b = [local(0.26, -0.34, 0.42), local(0.32, -0.53, 0.38), local(0.42, -0.64, 0.36), local(0.58, -0.78, 0.34)]
    tube(pipe_a, 0.092, 'duct_steel')
    tube(pipe_b, 0.092, 'duct_steel')
    # Manifold mounting flanges on crankcase ports
    for px in (-0.16, 0.26):
        cyl(*local(px, -0.40, 0.42), 0.135, 0.065, 'cast_iron', 0.01, axis=(math.pi / 2, 0, ang), n=16, seg=1)
    # Flared outlet nozzle collar & pitch-black exhaust bore
    p_end = Vector(local(0.58, -0.78, 0.34))
    p_prev = Vector(local(0.38, -0.64, 0.36))
    u_out = (p_end - p_prev).normalized()
    rot_out = u_out.to_track_quat('Z', 'Y').to_euler()
    cyl(p_end.x, p_end.y, p_end.z, 0.125, 0.065, 'duct_steel', 0.01, axis=rot_out, n=20, seg=1)
    p_bore = p_end + u_out * 0.028
    cyl(p_bore.x, p_bore.y, p_bore.z, 0.082, 0.025, 'furnace_void', 0.0, axis=rot_out, n=18)


# ============================================================
# Batch Registry & Runner
# ============================================================
BATCH = [
    (5,  'fast-inserter',        build_fast_inserter,        1.0, 2.5, 0.62, 144, 'copper-cable',            build_copper_cable_icon,            2.20, (0, 0, 0.10),  (0.18, -0.78, 0.92)),
    (6,  'splitter',             build_splitter,             2.0, 2.8, 0.52, 160, 'steel-plate',             build_steel_plate_icon,             2.26, (0, 0, 0.20),  (0.18, -0.84, 0.92)),
    (7,  'underground-belt',     build_underground_belt,     1.0, 1.9, 0.52, 160, 'advanced-circuit',        build_advanced_circuit_icon,        2.24, (0, 0, 0.14),  (0.0, -0.24, 1.0)),
    (8,  'medium-electric-pole', build_medium_electric_pole, 1.0, 4.6, 0.78, 112, 'processing-unit',         build_processing_unit_icon,         2.24, (0, 0, 0.14),  (0.0, -0.24, 1.0)),
    (9,  'chemical-plant',       build_chemical_plant,       3.0, 4.8, 0.60, 108, 'plastic-bar',             build_plastic_bar_icon,             2.18, (0, 0, 0.16),  (0.24, -0.86, 0.96)),
    (10, 'oil-refinery',         build_oil_refinery,         5.0, 7.4, 0.62,  76, 'sulfur',                  build_sulfur_icon,                  2.20, (0, 0, 0.34),  (0.32, -0.92, 0.76)),
    (11, 'lab',                  build_lab,                  3.0, 3.9, 0.54, 120, 'automation-science-pack', build_automation_science_icon,      2.24, (0, 0, 0.72),  (0.0, -0.95, 0.56)),
    (12, 'beacon',               build_beacon,               3.0, 3.9, 0.56, 120, 'logistic-science-pack',   build_logistic_science_icon,        2.24, (0, 0, 0.72),  (0.0, -0.95, 0.56)),
    (13, 'storage-tank',         build_storage_tank,         3.0, 4.1, 0.55, 116, 'battery',                 build_battery_icon,                 2.18, (0, 0, 0.48),  (0.30, -0.92, 0.82)),
    (14, 'pipe-to-ground',       build_pipe_to_ground,       1.0, 1.9, 0.52, 160, 'engine-unit',             build_engine_unit_icon,             2.14, (0.10, -0.08, 0.54), (0.14, -0.95, 0.74)),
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
