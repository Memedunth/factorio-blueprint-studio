# Hero Pair #4 (Factorio-faithful hand-painted 3D industrial style):
# - transport-belt (N): seamless 1x1 Tier 1 yellow conveyor belt tile (period = 0.5 tile)
# - iron-gear-wheel: heavy forged 9-tooth gear with smoothly domed toroidal hub & deep bore
import math
import os
import sys
import time

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import bpy
import bmesh
import hq_kit as hk
from hq_kit import (
    box, cyl, poly, tube, hex_bolt,
)

OUT_DIR = os.path.join(os.path.dirname(os.path.abspath(__file__)), 'out', 'hq', 'pair_04')
os.makedirs(OUT_DIR, exist_ok=True)


def build_transport_belt_n():
    """Seamless N-facing 1x1 Tier 1 yellow conveyor belt (continuous y in [-2, +2], period = 0.5)."""
    # Continuous dark cast-iron under-bed
    box(0, 0, 0.032, 0.82, 4.4, 0.064, 'cast_iron', 0.0, seg=1)

    # Corrugated chunky metal/rubber tread slats (8 slats per 1.0 tile -> pitch = 0.125)
    for k in range(-18, 19):
        sy = k * 0.125
        box(0, sy, 0.072, 0.72, 0.106, 0.024, 'belt_tread', 0.007, seg=1)

    # Subtle steel inner wear tracks running along left/right edges of belt tread
    for sx in (-1, 1):
        box(sx * 0.355, 0, 0.078, 0.042, 4.4, 0.018, 'gunmetal', 0.005, seg=1)

    # Crisp weathered yellow directional chevrons (^) every 0.50 tile (exact 2 per tile!)
    for k in range(-4, 5):
        cy = k * 0.50 - 0.25
        for sx in (-1, 1):
            pts = [
                (0.0, 0.118),
                (0.245 * sx, -0.042),
                (0.245 * sx, -0.126),
                (0.0, 0.028),
            ]
            if sx < 0:
                pts = pts[::-1]
            poly(pts, 0.092, 0.018, 'belt_yellow', b=0.004, loc=(0.0, cy), seg=1)

    # Heavy riveted weathered steel side guide rails (left & right outer curbs)
    for sx in (-1, 1):
        # Main vertical iron rail beam
        box(sx * 0.445, 0, 0.088, 0.11, 4.4, 0.175, 'cast_iron', 0.014, seg=2)
        # Inner steel rub flange
        box(sx * 0.388, 0, 0.132, 0.028, 4.4, 0.055, 'gunmetal', 0.006, seg=1)
        # Iconic weathered yellow top stripe along side rail
        box(sx * 0.446, 0, 0.180, 0.058, 4.4, 0.020, 'belt_yellow', 0.006, seg=1)
        # Periodic dark bolted clamp brackets + tiny steel hex bolts (pitch = 0.50)
        for k in range(-4, 5):
            by = k * 0.50
            box(sx * 0.465, by, 0.145, 0.092, 0.095, 0.092, 'gunmetal', 0.008, seg=1)
            hex_bolt(sx * 0.462, by, 0.198, r=0.020, h=0.018, m='steel')


def build_domed_hub_body(R_out=0.66, R_bore=0.27, H=0.30, n_seg=64):
    """Smooth revolved forged toroidal hub body: flat machined base + smoothly domed top curving into deep bore."""
    # Cross-section profile (r, z) in CCW order
    profile = []
    # Bottom flat face (outer to bore)
    profile.append((R_out, 0.02))
    profile.append((R_out - 0.02, 0.0))
    profile.append((R_bore + 0.03, 0.0))
    profile.append((R_bore, 0.03))
    # Smooth curved inner bore lip rising to rounded top crown
    n_inner = 8
    for i in range(n_inner + 1):
        t = i / n_inner
        ang = math.pi - t * (math.pi / 2)
        rr = R_bore + 0.16 * (1 - math.sin(ang))
        zz = H * 0.58 + (H * 0.42) * math.sin(ang) if i > 0 else H * 0.35
        if i == 0:
            profile.append((R_bore, H * 0.46))
        else:
            # Smooth ellipse rounding from inner bore edge up to top crest
            a = math.pi - t * (math.pi / 2)
            profile.append((R_bore + 0.18 + 0.18 * math.cos(a), H * 0.54 + (H * 0.46) * math.sin(a)))
    # Smooth outer domed shoulder sweeping down to flat vertical outer wall
    n_outer = 8
    for i in range(1, n_outer + 1):
        t = i / n_outer
        a = (math.pi / 2) * (1 - t)
        profile.append((R_bore + 0.18 + 0.21 * math.cos(a), H * 0.54 + (H * 0.46) * math.sin(a)))
    profile.append((R_out, H * 0.42))

    # Build cleaner exact revolved ring profile
    cx = (R_out + R_bore) * 0.5
    rx = (R_out - R_bore) * 0.5
    prof = [
        (R_out, 0.02),
        (R_out - 0.025, 0.0),
        (R_bore + 0.025, 0.0),
        (R_bore, 0.025),
    ]
    n_arc = 18
    for i in range(n_arc + 1):
        a = math.pi * (1 - i / n_arc)  # pi (inner) -> 0 (outer)
        rr = cx + rx * math.cos(a)
        zz = H * 0.38 + (H * 0.62) * math.sin(a)
        prof.append((rr, zz))

    bm = bmesh.new()
    rings = []
    for s in range(n_seg):
        theta = 2 * math.pi * s / n_seg
        ct, st = math.cos(theta), math.sin(theta)
        rings.append([bm.verts.new((r * ct, r * st, z)) for (r, z) in prof])

    m = len(prof)
    for s in range(n_seg):
        s2 = (s + 1) % n_seg
        for i in range(m):
            i2 = (i + 1) % m
            bm.faces.new((rings[s][i], rings[s2][i], rings[s2][i2], rings[s][i2]))

    bmesh.ops.recalc_face_normals(bm, faces=bm.faces)
    me = bpy.data.meshes.new('domed_hub')
    bm.to_mesh(me)
    bm.free()
    return hk.link(me, 'domed_hub', 'forged_gear_iron', (0, 0, 0), (0, 0, 0), 0.0)


def build_iron_gear_wheel_icon():
    """Signature Factorio heavy forged 9-tooth iron gear wheel."""
    build_domed_hub_body(R_out=0.67, R_bore=0.27, H=0.31, n_seg=64)

    # 9 chunky thick beveled trapezoidal teeth evenly spaced around perimeter
    teeth = 9
    R_root = 0.56
    R_tip = 0.94
    h_tooth = 0.265
    w_root = 0.168
    w_tip = 0.108

    for i in range(teeth):
        a = i * 2 * math.pi / teeth + 0.14
        pts = [
            (R_root, -w_root),
            (R_tip, -w_tip),
            (R_tip, w_tip),
            (R_root, w_root),
        ]
        poly(pts, h_tooth / 2.0, h_tooth, 'forged_gear_iron', b=0.022, loc=(0, 0), rot=(0, 0, a), seg=2)


def main():
    t0 = time.time()

    # --- Render 1: transport-belt N (exact 1x1 seamless tile, 256x256 supersampled, NO shadow pass) ---
    hk.clear()
    s = hk.setup_hq_scene(256, 256, asp=1.0 / hk.C, spp=96, is_icon=False)
    hk.ROOT = bpy.data.objects.new('root', None)
    s.collection.objects.link(hk.ROOT)
    build_transport_belt_n()
    hk.setup_factorio_camera(s, -0.5, 0.5, -0.5, 0.5)
    sp_path = os.path.join(OUT_DIR, 'transport-belt-raw.png')
    s.render.filepath = sp_path
    bpy.ops.render.render(write_still=True)
    print(f'Rendered belt 256x256 in {time.time() - t0:.1f}s', flush=True)

    # --- Render 2: iron-gear-wheel icon (384x384 supersampled) ---
    t1 = time.time()
    hk.clear()
    s2 = hk.setup_hq_scene(384, 384, asp=1.0, spp=128, is_icon=True)
    hk.ROOT = bpy.data.objects.new('root', None)
    s2.collection.objects.link(hk.ROOT)
    build_iron_gear_wheel_icon()
    hk.setup_icon_camera(s2, scale=2.24, target=(0.0, 0.0, 0.14), direction=(0.35, -1.0, 0.88))
    ic_path = os.path.join(OUT_DIR, 'iron-gear-wheel-raw.png')
    s2.render.filepath = ic_path
    bpy.ops.render.render(write_still=True)
    print(f'Rendered gear 384x384 in {time.time() - t1:.1f}s', flush=True)

    print('ALL_DONE', OUT_DIR, flush=True)


if __name__ == '__main__':
    main()
