# Hero Pair #2 (Factorio-faithful hand-painted 3D industrial style):
# - electric-furnace: 3x3 dusty teal/steel-blue smelter with glowing U-coil firebox, 3 induction drums,
#   thick brushed steel collector duct, dual cooling fans, left double-lobe chambers, valve wheel
# - copper-plate: ONE single heavy diamond-angled forged copper plate with painterly radial sheen
import math
import os
import sys
import time

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import bpy
import hq_kit as hk
from hq_kit import (
    box, cyl, tor, poly, cham, tapered_frustum, sloped_panel, cut, tube,
    hex_bolt, rivet, flanged_pipe,
)

OUT_DIR = os.path.join(os.path.dirname(os.path.abspath(__file__)), 'out', 'hq', 'pair_02')
os.makedirs(OUT_DIR, exist_ok=True)


def cooling_fan(x, y, z, R, h=0.28, rim_m='cast_iron', blade_m='duct_steel'):
    """Thick weathered cylindrical fan shroud with recessed dark pit & crisp 3-blade propeller."""
    # Outer shroud with hollow interior (ring via poly/hole)
    N = 32
    outer = [(R * math.cos(2 * math.pi * i / N), R * math.sin(2 * math.pi * i / N)) for i in range(N)]
    inner = [((R - 0.068) * math.cos(2 * math.pi * i / N), (R - 0.068) * math.sin(2 * math.pi * i / N)) for i in range(N)]
    poly(outer, z, h, rim_m, b=0.012, hole=inner, loc=(x, y), seg=2)
    # Dark pit floor
    cyl(x, y, z - h * 0.36, R - 0.06, 0.05, 'pit_dark', 0.0, n=28)
    # Rusty worn top rim ring
    tor(x, y, z + h * 0.48, R - 0.032, 0.022, 'rust_iron', N=32, Q=8)
    # Hub & 3 angled steel blades
    cyl(x, y, z - h * 0.06, R * 0.22, h * 0.42, 'gunmetal', 0.008, n=16, seg=1)
    hex_bolt(x, y, z + h * 0.16, r=R * 0.10, h=0.025, m='steel')
    for k in range(3):
        a = k * 2 * math.pi / 3 + 0.38
        bx = x + math.cos(a) * (R * 0.44)
        by = y + math.sin(a) * (R * 0.44)
        box(bx, by, z + h * 0.02, R * 0.72, R * 0.20, 0.024, blade_m, 0.005, rot=(0.28, 0.0, a), seg=1)


def build_electric_furnace():
    # --- 1. Grounded base & sloped trapezoidal front smelting hull (slate_teal) ---
    cham(0, -0.02, 0.04, 2.86, 2.82, 0.08, 0.18, 'cast_iron', 0.016, seg=2)
    # Inset inner structural core strictly behind the sloped front & right walls (ZERO poke-through!)
    tapered_frustum(0.06, 0.70, 2.02, 1.88, 1.82, 1.72, c0=0.14, c1=0.14, m='cast_iron', b=0.02, seg=2)

    # Sloped front armor wall (slate_teal) spanning cleanly from footing to riveted lip
    front_wall = sloped_panel((-1.28, -1.42, 0.06), (1.28, -1.42, 0.06), (-1.10, -0.82, 0.76), (1.10, -0.82, 0.76), thick=0.09, m='slate_teal', b=0.015)
    # Right sloped dark teal backing skirt tucked cleanly behind collector pipe
    sloped_panel((1.18, -1.24, 0.06), (1.18, 1.12, 0.06), (1.06, -0.82, 0.72), (1.06, 1.04, 0.72), thick=0.08, m='slate_teal', b=0.014)
    # Heavy vertical riveted seam ribs flanking front wall
    for sx in (-1, 1):
        tube([(sx * 1.16, -1.41, 0.08), (sx * 1.02, -0.83, 0.76)], 0.042, 'rust_iron', smooth=False)
        for frac in (0.18, 0.36, 0.54, 0.72, 0.88):
            rx = sx * (1.16 * (1 - frac) + 1.02 * frac)
            ry = -1.41 * (1 - frac) + (-0.83) * frac - 0.04
            rz = 0.08 * (1 - frac) + 0.76 * frac
            rivet(rx, ry, rz, r=0.026, m='cast_iron', normal=(sx * 0.15, -1, 0.5))

    # Diagonal heavy steel toothed seam strip on right side of front face
    for i in range(9):
        t = i / 8.0
        tx = 0.88 - t * 0.22
        ty = -1.39 + t * 0.54
        tz = 0.10 + t * 0.62
        box(tx, ty, tz, 0.085, 0.075, 0.045, 'duct_steel', 0.008, rot=(0.76, 0, 0.30), seg=1)

    # --- 2. Signature Front Firebox Opening: REAL Cut Opening + Deep Shadowed Cavity + Smoldering Coils ---
    slope_pitch = math.atan2(0.70, 0.60)  # ~0.862 rad
    fb_center = (0.0, -1.17, 0.39)
    fb_rot = (slope_pitch, 0.0, 0.0)
    ca, sa = math.cos(slope_pitch), math.sin(slope_pitch)

    def fb_world(lx, ly, lz=0.0):
        return (
            fb_center[0] + lx,
            fb_center[1] + ly * ca - lz * sa,
            fb_center[2] + ly * sa + lz * ca,
        )

    def rounded_rect_ring(hx, hy, c, n_corner=3):
        pts = []
        corners = [(hx - c, -hy + c, -math.pi / 2), (hx - c, hy - c, 0.0), (-hx + c, hy - c, math.pi / 2), (-hx + c, -hy + c, math.pi)]
        for cx, cy, a0 in corners:
            for k in range(n_corner + 1):
                a = a0 + (math.pi / 2) * (k / n_corner)
                pts.append((cx + c * math.cos(a), cy + c * math.sin(a)))
        return pts

    # Cut real opening right through front_wall so zero teal wall peeks behind coils!
    fb_cutter = box(*fb_world(0.0, 0.0, -0.05), 0.78, 0.44, 0.48, None, 0.0, rot=fb_rot)
    cut(front_wall, fb_cutter)

    outer_pts = rounded_rect_ring(0.56, 0.36, 0.13, n_corner=3)
    inner_pts = rounded_rect_ring(0.39, 0.22, 0.08, n_corner=3)
    # Thick bolted hollow collar bezel overhanging the dark chamber
    bezel = poly(outer_pts, fb_center[2], 0.18, 'duct_steel', b=0.018, hole=inner_pts, loc=(fb_center[0], fb_center[1]), rot=fb_rot, seg=2)

    # Deep pitch-dark smelting chamber (furnace_void back + 4 shadowed lining walls)
    box(*fb_world(0.0, 0.0, -0.26), 0.88, 0.54, 0.05, 'furnace_void', 0.0, rot=fb_rot, seg=1)
    box(*fb_world(0.0, 0.25, -0.11), 0.88, 0.05, 0.34, 'furnace_void', 0.0, rot=fb_rot, seg=1)   # ceiling overhang
    box(*fb_world(0.0, -0.25, -0.11), 0.88, 0.05, 0.34, 'furnace_void', 0.0, rot=fb_rot, seg=1)  # floor
    box(*fb_world(-0.42, 0.0, -0.11), 0.05, 0.54, 0.34, 'furnace_void', 0.0, rot=fb_rot, seg=1)  # left wall
    box(*fb_world(0.42, 0.0, -0.11), 0.05, 0.54, 0.34, 'furnace_void', 0.0, rot=fb_rot, seg=1)   # right wall
    # Subtle vertical dark cast-iron baffle ribs along deep back wall for depth
    for rx in (-0.28, -0.10, 0.10, 0.28):
        box(*fb_world(rx, 0.0, -0.22), 0.028, 0.44, 0.04, 'cast_iron', 0.004, rot=fb_rot, seg=1)

    # Perimeter hex bolts sitting cleanly on top face of the hollow bezel ring (14 bolts)
    bolt_pts = [
        (-0.46, -0.29), (-0.23, -0.29), (0.0, -0.29), (0.23, -0.29), (0.46, -0.29),
        (-0.46, 0.29), (-0.23, 0.29), (0.0, 0.29), (0.23, 0.29), (0.46, 0.29),
        (-0.47, -0.09), (-0.47, 0.09), (0.47, -0.09), (0.47, 0.09),
    ]
    for bx, local_y in bolt_pts:
        hex_bolt(*fb_world(bx, local_y, 0.098), r=0.024, h=0.026, m='cast_iron', axis=fb_rot)

    # 3 smoldering furnace-red U-shaped electric heating coils recessed deeply in shadow!
    for cx in (-0.22, 0.0, 0.22):
        tube(
            [
                fb_world(cx - 0.044, 0.14, -0.13),
                fb_world(cx - 0.044, -0.10, -0.11),
                fb_world(cx, -0.14, -0.10),
                fb_world(cx + 0.044, -0.10, -0.11),
                fb_world(cx + 0.044, 0.14, -0.13),
            ],
            0.020, m='heat_coil',
        )
    # Thin horizontal iron grate sill framing bottom of chamber
    box(*fb_world(0.0, -0.18, -0.04), 0.76, 0.035, 0.04, 'cast_iron', 0.005, rot=fb_rot, seg=1)
    del bezel

    # --- 3. Left Curved Double-Lobe Smelter Chambers (slate_steel_blue) ---
    for ly in (-0.14, 0.68):
        cyl(-1.02, ly, 0.44, 0.46, 0.74, 'slate_steel_blue', 0.025, n=28, seg=2)
        cyl(-1.02, ly, 0.80, 0.42, 0.08, 'rust_iron', 0.015, n=28, seg=1)
        # Rivet flange ribs protruding slightly on west side
        for ang_deg in (135, 165, 195, 225):
            a = math.radians(ang_deg)
            rx = -1.02 + math.cos(a) * 0.48
            ry = ly + math.sin(a) * 0.48
            rivet(rx, ry, 0.44, r=0.028, m='cast_iron', normal=(math.cos(a), math.sin(a), 0))
            rivet(rx, ry, 0.62, r=0.026, m='cast_iron', normal=(math.cos(a), math.sin(a), 0))

    # --- 4. Main Upper Deck Slab (slate_teal + rust trim) ---
    cham(-0.08, 0.16, 0.76, 2.38, 1.98, 0.14, 0.14, 'slate_teal', 0.02, seg=2)
    # Heavy bolted front deck lip separating firebox wall from upper machinery
    box(-0.18, -0.78, 0.80, 2.02, 0.14, 0.10, 'rust_iron', 0.014, seg=2)
    for rx in (-1.04, -0.72, -0.40, -0.08, 0.24, 0.56):
        rivet(rx, -0.85, 0.80, r=0.026, m='cast_iron', normal=(0, -1, 0.2))

    # --- 5. Right Bank of 3 Horizontal Induction Heater Drums & Brushed Steel Collector Duct ---
    for dy, dr in ((-0.16, 0.21), (0.28, 0.23), (0.72, 0.21)):
        # Pale dusty steel-blue drum body
        cyl(0.56, dy, 0.96, dr, 0.56, 'slate_steel_blue', 0.022, axis='x', n=28, seg=2)
        # Warm rusty orange end-collar bands
        for sx in (-1, 1):
            cyl(0.56 + sx * 0.23, dy, 0.96, dr + 0.025, 0.065, 'rust_iron', 0.01, axis='x', n=24, seg=1)
        # Brass/bronze left nozzle collar
        cyl(0.21, dy, 0.96, dr * 0.55, 0.14, 'aged_bronze', 0.012, axis='x', n=20, seg=1)
        # Brushed steel stub pipe feeding east into main collector duct
        flanged_pipe([(0.83, dy, 0.96), (1.16, dy, 0.94), (1.24, dy, 0.76)], 0.068, m='duct_steel', flange_m='cast_iron')

    # Thick curved brushed-steel collector manifold pipe running down right flank into lower wall
    flanged_pipe(
        [(1.24, 0.88, 0.78), (1.26, 0.36, 0.76), (1.26, -0.46, 0.66), (1.16, -0.88, 0.34), (0.86, -1.04, 0.24)],
        0.105, m='duct_steel', flange_m='cast_iron',
    )

    # --- 6. Upper Cooling Fans & Exhaust Grates ---
    # Foreground left circular cooling fan shroud
    cooling_fan(-0.58, 0.14, 0.98, R=0.39, h=0.26, rim_m='cast_iron', blade_m='duct_steel')
    # Side rusty mounting bracket tying fan to right header pipe
    box(-0.18, 0.14, 0.96, 0.16, 0.42, 0.24, 'rust_iron', 0.015, seg=2)
    flanged_pipe([(-0.14, 0.14, 0.98), (0.14, 0.14, 0.98), (0.16, -0.08, 0.92)], 0.075, m='duct_steel', flange_m='cast_iron')

    # Rear-center secondary circular fan unit atop warm rusty box
    box(0.14, 0.92, 0.92, 0.56, 0.46, 0.24, 'rust_iron', 0.016, seg=2)
    cooling_fan(0.14, 0.92, 1.12, R=0.25, h=0.18, rim_m='gunmetal', blade_m='duct_steel')

    # Rear-left oval/chamfered louvered exhaust grate
    cham(-0.66, 0.94, 0.98, 0.72, 0.48, 0.22, 0.16, 'duct_steel', 0.018, seg=2)
    cham(-0.66, 0.94, 1.07, 0.58, 0.34, 0.08, 0.12, 'pit_dark', 0.0, seg=1)
    for lx in (-0.82, -0.74, -0.66, -0.58, -0.50):
        box(lx, 0.94, 1.09, 0.032, 0.32, 0.05, 'gunmetal', 0.005, rot=(0, 0.32, 0), seg=1)

    # Rear-right armored louvered exhaust hood (crisp dark pit + steel louver bars)
    cham(1.00, 1.00, 0.95, 0.54, 0.38, 0.24, 0.08, 'duct_steel', 0.016, seg=2)
    box(1.00, 1.00, 1.05, 0.42, 0.26, 0.06, 'pit_dark', 0.0, seg=1)
    for lx in (0.86, 0.93, 1.00, 1.07, 1.14):
        box(lx, 1.00, 1.07, 0.028, 0.25, 0.045, 'gunmetal', 0.004, rot=(0.0, 0.35, 0.0), seg=1)

    # --- 7. Front-left Piping, Junction Hood & Red Shutoff Valve Wheel ---
    # Mid-front junction hood (slate_steel_blue with small grille)
    cham(-0.22, -0.44, 0.98, 0.36, 0.34, 0.28, 0.08, 'slate_steel_blue', 0.016, seg=2)
    for g in (-0.06, 0.0, 0.06):
        box(-0.22 + g, -0.60, 1.02, 0.024, 0.04, 0.12, 'pit_dark', 0.0, seg=1)

    # Brushed steel manifold loops connecting left lobe, hood, and front-left valve
    flanged_pipe([(-0.98, -0.42, 0.94), (-0.42, -0.44, 0.94)], 0.072, m='duct_steel', flange_m='cast_iron')
    flanged_pipe([(-1.02, -0.58, 0.80), (-1.22, -0.96, 0.56), (-1.22, -0.96, 0.32)], 0.070, m='duct_steel', flange_m='cast_iron')
    flanged_pipe([(-1.22, -0.96, 0.30), (-0.86, -1.08, 0.24)], 0.068, m='duct_steel', flange_m='cast_iron')
    # Compact valve pedestal & weathered red handwheel pulled cleanly out into view
    box(-1.22, -0.96, 0.44, 0.26, 0.26, 0.26, 'slate_steel_blue', 0.015, seg=2)
    cyl(-1.22, -0.96, 0.62, 0.045, 0.16, 'cast_iron', 0.006, n=14, seg=1)
    tor(-1.22, -0.96, 0.70, 0.12, 0.024, 'valve_red', N=24, Q=10)
    for ang in (0.0, math.pi / 3, 2 * math.pi / 3):
        box(-1.22, -0.96, 0.70, 0.22, 0.022, 0.022, 'valve_red', 0.004, rot=(0, 0, ang), seg=1)

    # Extra small rear-left pipe elbow & rust stack stub for authentic density
    flanged_pipe([(-1.18, 0.88, 0.88), (-1.18, 1.06, 1.08), (-0.98, 1.06, 1.08)], 0.048, m='duct_steel', flange_m='cast_iron')
    cyl(-0.66, -0.44, 0.94, 0.065, 0.18, 'rust_iron', 0.008, n=16, seg=1)


def build_copper_plate_icon():
    """ONE single heavy diamond-angled forged raw copper plate matching iron-plate proportions."""
    w, d, h = 1.56, 1.56, 0.27
    c = 0.035
    a, b = w / 2.0, d / 2.0
    pts = [
        (a, -b + c), (a, b - c),
        (a - c, b), (-a + c, b),
        (-a, b - c), (-a, -b + c),
        (-a + c, -b), (a - c, -b),
    ]
    return poly(pts, h / 2.0, h, 'forged_copper_plate', b=0.024, loc=(0.0, 0.0), rot=(0.0, 0.0, math.radians(45.0)), seg=3)


def main():
    t0 = time.time()

    # --- Render 1: electric-furnace (exact 3x3 span=3.65, centered unclipped framing) ---
    hk.clear()
    span = 3.65
    half = span / 2.0
    ppt = 128
    rw = round(span * ppt)
    rh = round(span * ppt)
    s = hk.setup_hq_scene(rw, rh, asp=1.0 / hk.C, spp=96, is_icon=False)
    hk.ROOT = bpy.data.objects.new('root', None)
    s.collection.objects.link(hk.ROOT)
    build_electric_furnace()
    hk.setup_factorio_camera(s, -half, half, -1.60, 2.05)
    sp_path = os.path.join(OUT_DIR, 'electric-furnace-raw.png')
    sh_path = os.path.join(OUT_DIR, 'electric-furnace-raw.sh.png')
    hk.render_with_shadow(s, sp_path, sh_path, spp_shadow=40)
    print(f'Rendered sprite {rw}x{rh} in {time.time() - t0:.1f}s', flush=True)

    # --- Render 2: copper-plate icon (ONE forged diamond plate, 384x384 supersampled) ---
    t1 = time.time()
    hk.clear()
    s2 = hk.setup_hq_scene(384, 384, asp=1.0, spp=128, is_icon=True)
    hk.ROOT = bpy.data.objects.new('root', None)
    s2.collection.objects.link(hk.ROOT)
    build_copper_plate_icon()
    hk.setup_icon_camera(s2, scale=2.48, target=(0.0, 0.0, 0.135), direction=(0.0, -0.84, 0.96))
    ic_path = os.path.join(OUT_DIR, 'copper-plate-raw.png')
    s2.render.filepath = ic_path
    bpy.ops.render.render(write_still=True)
    print(f'Rendered icon 384x384 in {time.time() - t1:.1f}s', flush=True)

    print('ALL_DONE', OUT_DIR, flush=True)


if __name__ == '__main__':
    main()
