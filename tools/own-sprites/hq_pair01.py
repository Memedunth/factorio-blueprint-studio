# Hero Pair #1 (Factorio-faithful painterly 3D industrial style):
# - assembling-machine-2: squat full-footprint 3x3 machine with sloped riveted blue armor skirt & dense warm mechanical deck
# - iron-plate: ONE single heavy diamond-angled forged raw iron plate with cross-milled painterly sheen
import math
import os
import sys
import time

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import bpy
import hq_kit as hk
from hq_kit import (
    box, cyl, tor, poly, cham, tapered_frustum, sloped_panel, tube,
    hex_bolt, rivet, gear_hq, flanged_pipe, piston_assembly,
)

OUT_DIR = os.path.join(os.path.dirname(os.path.abspath(__file__)), 'out', 'hq', 'pair_01')
os.makedirs(OUT_DIR, exist_ok=True)


def build_riveted_skirt():
    """Wide squat sloped trapezoidal riveted steel-blue armor skirt wrapping all 4 sides of the 3x3 footprint."""
    # Ground-level rusty cast-iron footing rim (2.94 x 2.94)
    cham(0, 0, 0.04, 2.94, 2.94, 0.08, 0.18, 'cast_iron', 0.016, seg=2)

    # Inner dark iron tapered structural core — INSET strictly inside panels so ZERO poke-through!
    tapered_frustum(0.05, 0.68, 2.66, 2.66, 2.28, 2.28, c0=0.16, c1=0.14, m='cast_iron', b=0.02, seg=2)

    # Segmented sloped steel-blue riveted armor panels around all 4 sides (5 panels per side)
    b_half = 1.44
    t_half = 1.24
    z0, z1 = 0.07, 0.68
    panel_count = 5
    panel_span = 2.52
    pw = panel_span / panel_count

    def make_side(face):
        for i in range(panel_count):
            u0 = -panel_span / 2.0 + i * pw + 0.025
            u1 = -panel_span / 2.0 + (i + 1) * pw - 0.025
            t0, t1 = u0 * 0.87, u1 * 0.87
            if face == 'S':
                bl, br, tl, tr = (u0, -b_half, z0), (u1, -b_half, z0), (t0, -t_half, z1), (t1, -t_half, z1)
                nrm = (0, -1, 0.30)
            elif face == 'N':
                bl, br, tl, tr = (u1, b_half, z0), (u0, b_half, z0), (t1, t_half, z1), (t0, t_half, z1)
                nrm = (0, 1, 0.30)
            elif face == 'E':
                bl, br, tl, tr = (b_half, u0, z0), (b_half, u1, z0), (t_half, t0, z1), (t_half, t1, z1)
                nrm = (1, 0, 0.30)
            else:
                bl, br, tl, tr = (-b_half, u1, z0), (-b_half, u0, z0), (-t_half, t1, z1), (-t_half, t0, z1)
                nrm = (-1, 0, 0.30)

            # Offset slightly outward so the blue armor face cleanly dominates with rivets sitting flush on top
            mat_name = 'paint_blue' if (i % 2 == 0 or face in ('S', 'E')) else 'paint_blue_dark'
            sloped_panel(bl, br, tl, tr, thick=0.075, m=mat_name, b=0.012)

            # Chunky rivets along top and bottom edges of each armor plate
            for frac in (0.18, 0.50, 0.82):
                bx = bl[0] + (br[0] - bl[0]) * frac
                by = bl[1] + (br[1] - bl[1]) * frac
                tx = tl[0] + (tr[0] - tl[0]) * frac
                ty = tl[1] + (tr[1] - tl[1]) * frac
                px_b = bx * 0.90 + tx * 0.10
                py_b = by * 0.90 + ty * 0.10
                pz_b = z0 * 0.84 + z1 * 0.16
                px_t = tx * 0.88 + bx * 0.12
                py_t = ty * 0.88 + by * 0.12
                pz_t = z1 * 0.84 + z0 * 0.16
                rivet(px_b, py_b, pz_b, r=0.028, m='rust_iron', normal=nrm)
                rivet(px_t, py_t, pz_t, r=0.028, m='rust_iron', normal=nrm)

            # Vertical dark iron seam rib between panels
            if i < panel_count - 1:
                seam_u_b = u1 + 0.025
                seam_u_t = seam_u_b * 0.87
                if face == 'S':
                    p0, p1 = (seam_u_b, -b_half - 0.02, z0), (seam_u_t, -t_half - 0.02, z1)
                elif face == 'N':
                    p0, p1 = (seam_u_b, b_half + 0.02, z0), (seam_u_t, t_half + 0.02, z1)
                elif face == 'E':
                    p0, p1 = (b_half + 0.02, seam_u_b, z0), (t_half + 0.02, seam_u_t, z1)
                else:
                    p0, p1 = (-b_half - 0.02, seam_u_b, z0), (-t_half - 0.02, seam_u_t, z1)
                tube([p0, p1], 0.026, 'cast_iron', smooth=False)

    for f in ('S', 'N', 'E', 'W'):
        make_side(f)

    # Heavy rusty iron corner gussets tying the sloped walls together
    for sx in (-1, 1):
        for sy in (-1, 1):
            p0 = (sx * 1.36, sy * 1.36, 0.06)
            p1 = (sx * 1.18, sy * 1.18, 0.70)
            tube([p0, p1], 0.088, 'rust_iron', smooth=False)
            hex_bolt(sx * 1.18, sy * 1.18, 0.74, r=0.042, h=0.032, m='oily_steel')

    # Upper perimeter steel curb framing the dense open mechanical deck
    for sy in (-1, 1):
        box(0, sy * 1.24, 0.71, 2.48, 0.14, 0.085, 'rust_iron', 0.016, seg=2)
    for sx in (-1, 1):
        box(sx * 1.24, 0, 0.71, 0.14, 2.48, 0.085, 'rust_iron', 0.016, seg=2)

    # Twin recessed dark iron vent grilles cleanly mounted along the sloped front blue wall
    for vx in (-0.54, 0.54):
        box(vx, -1.365, 0.34, 0.38, 0.075, 0.24, 'cast_iron', 0.01, rot=(0.31, 0, 0), seg=1)
        for k in range(4):
            box(vx, -1.40 + k * 0.018, 0.265 + k * 0.05, 0.30, 0.03, 0.016, 'gunmetal', 0.004, rot=(0.48, 0, 0), seg=1)


def build_assembling_machine_2():
    # --- 1. Wide sloped riveted blue armor skirt filling the full 3x3 footprint ---
    build_riveted_skirt()

    # --- 2. Dense warm rusty-iron mechanical upper deck floor (NO hollow black void!) ---
    box(0, 0, 0.62, 2.38, 2.38, 0.10, 'rust_iron', 0.015, seg=1)
    for y in (-0.84, -0.22, 0.42, 0.96):
        box(0, y, 0.68, 2.32, 0.11, 0.08, 'cast_iron', 0.012, seg=1)
    for x in (-0.90, -0.10, 0.68):
        box(x, 0, 0.68, 0.11, 2.32, 0.08, 'cast_iron', 0.012, seg=1)
    for i in range(6):
        box(-0.18 + i * 0.10, -0.68, 0.70, 0.05, 0.56, 0.035, 'oily_steel', 0.005, seg=1)

    # --- 3. Front-left exposed meshing spur gear train + sleek curved steel guard ---
    gear_hq(-0.62, -0.58, 0.81, 0.46, 0.082, 14, 0.14, m='steel', bore=0.12, web_holes=5, ph=0.05)
    gear_hq(-0.08, -0.84, 0.84, 0.30, 0.068, 10, 0.13, m='brass', bore=0.09, web_holes=0, ph=0.22)
    gear_hq(-0.88, -0.04, 0.90, 0.28, 0.065, 10, 0.12, m='aged_bronze', bore=0.085, web_holes=0, ph=0.14)
    cyl(-0.35, -0.71, 0.92, 0.052, 0.78, 'chrome', 0.008, axis=(0, math.pi / 2, -0.45), n=16, seg=1)
    box(-0.62, -0.58, 0.93, 0.22, 0.18, 0.08, 'cast_iron', 0.012, seg=1)
    # Tight outer curved flange guard hugging the left rim (never overlapping gear teeth!)
    tube([(-1.08, -0.68, 0.92), (-1.12, -0.36, 0.98), (-0.98, -0.04, 1.00)], 0.048, 'rust_iron')

    # --- 4. Rear-left heavy bronze/rusty gearbox dome & articulated press arm ---
    cyl(-0.66, 0.56, 0.98, 0.36, 0.82, 'aged_bronze', 0.025, axis='x', n=28, seg=2)
    for rx in (-0.96, -0.81, -0.66, -0.51, -0.36):
        cyl(rx, 0.56, 0.98, 0.40, 0.038, 'rust_iron', 0.008, axis='x', n=28, seg=1)
    cyl(-0.66, 0.56, 1.30, 0.17, 0.12, 'cast_iron', 0.016, n=20, seg=1)
    hex_bolt(-0.66, 0.56, 1.38, r=0.052, h=0.038, m='steel')

    # Curved copper exhaust/coolant pipe arching from dome to rear frame
    flanged_pipe([(-0.86, 0.80, 1.10), (-0.86, 1.02, 1.24), (-0.42, 1.04, 1.24), (-0.28, 0.88, 0.92)], 0.060, m='copper', flange_m='cast_iron')

    # Heavy articulated industrial press arm reaching from rear-left dome to center work bay
    box(-0.28, 0.38, 1.20, 0.19, 0.80, 0.14, 'rust_iron', 0.018, rot=(0.12, 0, -0.56), seg=2)
    box(-0.28, 0.38, 1.28, 0.11, 0.70, 0.045, 'steel', 0.008, rot=(0.12, 0, -0.56), seg=1)
    cyl(-0.56, 0.64, 1.20, 0.13, 0.22, 'cast_iron', 0.014, axis='x', n=20, seg=1)
    cyl(0.02, 0.12, 1.18, 0.11, 0.20, 'aged_bronze', 0.014, n=20, seg=1)
    piston_assembly((0.02, 0.12, 1.16), (0.04, -0.06, 0.78), r_cyl=0.084, r_rod=0.044, cyl_m='cast_iron', rod_m='chrome')
    cham(0.04, -0.06, 0.76, 0.64, 0.56, 0.16, 0.10, 'oily_steel', 0.018, seg=2)
    for bx in (-0.20, 0.20):
        for by in (-0.22, 0.10):
            hex_bolt(0.04 + bx, -0.06 + by, 0.85, r=0.028, h=0.024, m='steel')

    # --- 5. Center-right blue auxiliary motor, sleek bolted press bridge & brass valve wheel ---
    cyl(0.76, -0.22, 0.96, 0.30, 0.76, 'paint_blue', 0.022, axis='y', n=24, seg=2)
    for ry in (-0.48, -0.22, 0.04):
        cyl(0.76, ry, 0.96, 0.33, 0.045, 'paint_blue_dark', 0.008, axis='y', n=24, seg=1)
    cyl(0.76, -0.62, 0.96, 0.20, 0.08, 'cast_iron', 0.012, axis='y', n=20, seg=1)
    cyl(0.76, -0.68, 0.96, 0.09, 0.08, 'steel', 0.008, axis='y', n=16, seg=1)

    # Bolted industrial steel press gantry arch over right side (NOT a plain floating brown bar!)
    for py in (-0.64, 0.18):
        box(0.46, py, 1.02, 0.13, 0.13, 0.62, 'aged_bronze', 0.014, seg=2)
        hex_bolt(0.46, py, 1.35, r=0.032, h=0.026, m='steel')
    box(0.46, -0.23, 1.31, 0.20, 0.96, 0.10, 'oily_steel', 0.014, seg=2)
    for py in (-0.52, -0.23, 0.06):
        box(0.46, py, 1.36, 0.24, 0.07, 0.035, 'rust_iron', 0.006, seg=1)
    for py in (-0.42, -0.04):
        cyl(0.46, py, 1.04, 0.042, 0.50, 'chrome', 0.006, n=16, seg=1)

    # Brass valve handwheel mounted on side of gantry
    tor(1.08, -0.22, 1.00, 0.14, 0.026, 'brass', rot=(0, math.pi / 2, 0), N=24, Q=10)
    for ang in (0.0, math.pi / 3, 2 * math.pi / 3):
        box(1.08, -0.22, 1.00, 0.022, 0.26, 0.024, 'brass', 0.004, rot=(ang, 0, 0), seg=1)
    cyl(1.00, -0.22, 1.00, 0.036, 0.18, 'cast_iron', 0.006, axis='x', n=14, seg=1)

    # Front-right pressure cylinder & hydraulic brace
    cyl(0.68, -0.84, 0.94, 0.16, 0.40, 'aged_bronze', 0.018, n=20, seg=2)
    cyl(0.68, -0.84, 1.16, 0.11, 0.08, 'brass', 0.012, n=18, seg=1)
    piston_assembly((0.40, -0.78, 0.92), (0.06, -0.34, 1.12), r_cyl=0.056, r_rod=0.028, cyl_m='gunmetal', rod_m='chrome')

    # --- 6. Rear-right horizontal mechanical roller/feeder rack + piping ---
    for rx in (0.14, 1.00):
        box(rx, 0.72, 0.90, 0.12, 0.66, 0.34, 'aged_bronze', 0.014, seg=2)
    for i in range(5):
        ry = 0.48 + i * 0.12
        cyl(0.57, ry, 0.92, 0.052, 0.76, 'steel' if i % 2 == 0 else 'cast_iron', 0.008, axis='x', n=18, seg=1)
    flanged_pipe([(0.16, 1.06, 0.88), (0.98, 1.06, 0.88), (1.08, 0.88, 1.02), (1.08, 0.16, 1.02)], 0.056, m='copper', flange_m='cast_iron')
    flanged_pipe([(-0.98, 0.98, 0.84), (-0.98, 0.22, 0.84), (-1.10, 0.04, 0.90), (-1.10, -0.72, 0.90)], 0.050, m='aged_bronze', flange_m='cast_iron')

    # Compact industrial iron exhaust stubs tucked well inside top frame
    for ex in (-0.18, 0.92):
        cyl(ex, 1.06, 1.02, 0.095, 0.30, 'cast_iron', 0.012, n=20, seg=1)
        cyl(ex, 1.06, 1.18, 0.118, 0.05, 'rust_iron', 0.008, n=20, seg=1)
        cyl(ex, 1.06, 1.19, 0.074, 0.03, 'pit_dark', 0.0, n=18, seg=1)

    for bx in (-1.08, -0.52, 0.0, 0.52, 1.08):
        for by in (-1.22, 1.22):
            hex_bolt(bx, by, 0.77, r=0.030, h=0.024, m='oily_steel')


def build_iron_plate_icon():
    """ONE single heavy diamond-angled forged raw iron plate — unmistakable Factorio silhouette."""
    w, d, h = 1.56, 1.56, 0.27
    c = 0.035  # sharp industrial forged corner chamfer (NOT soft rounded aluminum!)
    a, b = w / 2.0, d / 2.0
    pts = [
        (a, -b + c), (a, b - c),
        (a - c, b), (-a + c, b),
        (-a, b - c), (-a, -b + c),
        (-a + c, -b), (a - c, -b),
    ]
    plate = poly(pts, h / 2.0, h, 'forged_iron_plate', b=0.024, loc=(0.0, 0.0), rot=(0.0, 0.0, math.radians(45.0)), seg=3)
    return plate


def main():
    t0 = time.time()

    # --- Render 1: assembling-machine-2 (exact 3x3 span=3.65 matching Factorio comparison grid!) ---
    hk.clear()
    span = 3.65
    half = span / 2.0
    ppt = 128
    rw = round(span * ppt)
    rh = round(span * ppt)
    s = hk.setup_hq_scene(rw, rh, asp=1.0 / hk.C, spp=96, is_icon=False)
    hk.ROOT = bpy.data.objects.new('root', None)
    s.collection.objects.link(hk.ROOT)
    build_assembling_machine_2()
    hk.setup_factorio_camera(s, -half, half, -1.60, 2.05)
    sp_path = os.path.join(OUT_DIR, 'assembling-machine-2-raw.png')
    sh_path = os.path.join(OUT_DIR, 'assembling-machine-2-raw.sh.png')
    hk.render_with_shadow(s, sp_path, sh_path, spp_shadow=40)
    print(f'Rendered sprite {rw}x{rh} in {time.time() - t0:.1f}s', flush=True)

    # --- Render 2: iron-plate icon (ONE forged diamond plate, 384x384 supersampled) ---
    t1 = time.time()
    hk.clear()
    s2 = hk.setup_hq_scene(384, 384, asp=1.0, spp=128, is_icon=True)
    hk.ROOT = bpy.data.objects.new('root', None)
    s2.collection.objects.link(hk.ROOT)
    build_iron_plate_icon()
    hk.setup_icon_camera(s2, scale=2.48, target=(0.0, 0.0, 0.135), direction=(0.0, -0.84, 0.96))
    ic_path = os.path.join(OUT_DIR, 'iron-plate-raw.png')
    s2.render.filepath = ic_path
    bpy.ops.render.render(write_still=True)
    print(f'Rendered icon 384x384 in {time.time() - t1:.1f}s', flush=True)

    print('ALL_DONE', OUT_DIR, flush=True)


if __name__ == '__main__':
    main()
