# Own models of three Space Age machines: foundry, electromagnetic plant, cryogenic plant.
# The shape comes from the machine's work, not from the layout of the game's sprite.
# Usage: blender --background --python hq_own_plants.py -- all | id,id
import math
import os
import sys
import time

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import bpy
import hq_kit as hk
from hq_kit import box, cyl, sph, tor, poly, cham, tube, cut, hex_bolt, rivet, flanged_pipe, hazard_strip

BASE_OUT = os.path.join(os.path.dirname(os.path.abspath(__file__)), 'out', 'own')

hk.PALETTE.update({
    'melt':        ('#ff4206', 0.00, 0.40, 1.10, False, 0.00, 0.00, (1.0, 1.0, 1.0)),
    'melt_core':   ('#ff8a12', 0.00, 0.40, 1.60, False, 0.00, 0.00, (1.0, 1.0, 1.0)),
    'arc_blue':    ('#38a8ff', 0.00, 0.20, 1.50, False, 0.00, 0.00, (1.0, 1.0, 1.0)),
    'frost_white': ('#c6d6dc', 0.10, 0.44, 0.0, False, 0.40, 0.60, (9.0, 9.0, 9.0)),
})
hk.GLOW_EXTRA.update({
    'melt': (1.0, 0.13, 0.0, 0.85),
    'melt_core': (1.0, 0.36, 0.01, 1.30),
    'arc_blue': (0.05, 0.50, 1.0, 1.20),
})
hk.CLEAN_EXTRA.update({
    'frost_white': ('#7f969e', '#cfdfe4', '#2c4048', '#f4fbff', 0.40, 1.05, 0.44),
})


def deck(w, d, m='cast_iron', c=0.34):
    cham(0, 0, 0.12, w, d, 0.24, c, m, 0.030)
    cham(0, 0, 0.27, w - 0.24, d - 0.24, 0.08, c - 0.06, 'gunmetal', 0.012)
    for sx in (-1, 1):
        for sy in (-1, 1):
            box(sx * (w / 2 - 0.42), sy * (d / 2 - 0.42), 0.28, 0.46, 0.46, 0.20, m, 0.022)
            hex_bolt(sx * (w / 2 - 0.42), sy * (d / 2 - 0.42), 0.40, r=0.085, h=0.06)


def hose(pts, r, m='factorio_bronze_dark'):
    """A corrugated hose: a smooth arc with tightly packed rings."""
    tube(pts, r, m)
    P = [hk.Vector(p) for p in pts]
    for a, b in zip(P, P[1:]):
        n = max(2, int((b - a).length / (r * 0.95)))
        rot = (b - a).normalized().to_track_quat('Z', 'Y').to_euler()
        for i in range(n):
            q = a.lerp(b, (i + 0.5) / n)
            cyl(q.x, q.y, q.z, r * 1.10, r * 0.34, m, r * 0.10, axis=rot, n=18, seg=1)


def ladder(x, y, z0, z1, w=0.24):
    for s in (-1, 1):
        cyl(x + s * w / 2, y, (z0 + z1) / 2, 0.026, z1 - z0, 'hazard_yellow', 0.004, n=10, seg=1)
    n = int((z1 - z0) / 0.16)
    for i in range(n):
        cyl(x, y, z0 + 0.10 + i * 0.16, 0.018, w, 'hazard_yellow', 0.002, axis='x', n=8, seg=1)


def foundry():
    deck(4.86, 4.86)
    # shaft furnace back left
    tx, ty = -0.98, 0.92
    cyl(tx, ty, 0.62, 1.16, 0.76, 'cast_iron', 0.040, n=16)
    cyl(tx, ty, 1.55, 1.06, 1.20, 'foundry_terracotta', 0.034, r2=0.84, n=40)
    cyl(tx, ty, 2.38, 0.84, 0.50, 'foundry_terracotta', 0.026, r2=0.70, n=40)
    for z, r in ((1.00, 1.08), (1.52, 0.98), (2.12, 0.87), (2.62, 0.74)):
        tor(tx, ty, z, r, 0.060, 'cast_iron', N=48, Q=10)
        for k in range(16):
            a = k * math.pi / 8
            rivet(tx + (r + 0.05) * math.cos(a), ty + (r + 0.05) * math.sin(a), z, r=0.032, m='factorio_steel_body', normal=(math.cos(a), math.sin(a), 0))
    cyl(tx, ty, 2.66, 0.58, 0.05, 'melt', 0, n=36)
    cyl(tx, ty, 2.68, 0.30, 0.05, 'melt_core', 0, n=30)
    ladder(tx - 0.52, ty - 0.93, 0.70, 2.10)
    box(tx + 0.10, ty - 1.04, 1.30, 0.44, 0.14, 0.40, 'cast_iron', 0.018)
    box(tx + 0.10, ty - 1.10, 1.30, 0.30, 0.08, 0.26, 'melt', 0)
    # taphole: a chute with melt to the ladle
    box(0.10, 0.02, 0.92, 0.46, 1.50, 0.16, 'cast_iron', 0.018, rot=(0, 0, 0.86))
    box(0.10, 0.02, 1.02, 0.24, 1.46, 0.05, 'melt_core', 0, rot=(0, 0, 0.86))
    # round ladle right of center
    cyl(1.10, -0.40, 0.74, 0.78, 0.86, 'soot_steel', 0.040, r2=0.88, n=40)
    tor(1.10, -0.40, 1.16, 0.84, 0.085, 'cast_iron', N=48, Q=12)
    tor(1.10, -0.40, 0.78, 0.85, 0.050, 'factorio_steel_body', N=48, Q=10)
    cyl(1.10, -0.40, 1.14, 0.76, 0.05, 'melt', 0, n=40)
    cyl(1.04, -0.36, 1.16, 0.50, 0.04, 'melt_core', 0, n=32)
    for s in (-1, 1):
        cyl(1.10 + s * 0.98, -0.40, 0.98, 0.13, 0.30, 'factorio_steel_body', 0.016, axis='x', n=22)
        box(1.10 + s * 1.06, -0.40, 0.66, 0.16, 0.44, 0.72, 'hazard_yellow', 0.022)
    # row of casting molds along the front edge
    box(-0.10, -1.72, 0.42, 3.90, 0.92, 0.22, 'cast_iron', 0.024)
    for i in range(5):
        x = -1.62 + i * 0.76
        box(x, -1.72, 0.62, 0.64, 0.74, 0.26, 'factorio_steel_body', 0.026)
        box(x, -1.72, 0.752, 0.44, 0.52, 0.02, 'melt' if i % 2 else 'melt_core', 0)
    for s in (-1, 1):
        cyl(-0.10, -1.72 + s * 0.50, 0.58, 0.050, 3.90, 'chrome', 0.006, axis='x', n=14, seg=1)
    # gas cleaning back right
    for x, y, h in ((0.72, 1.52, 1.90), (1.62, 1.52, 1.62)):
        cyl(x, y, 0.30 + h / 2, 0.40, h, 'factorio_olive_iron', 0.024, n=30)
        cyl(x, y, 0.30 + h + 0.12, 0.40, 0.24, 'factorio_olive_iron', 0.016, r2=0.20, n=30)
        cyl(x, y, 0.30 + h + 0.38, 0.17, 0.40, 'soot_steel', 0.014, n=24)
        cyl(x, y, 0.30 + h + 0.59, 0.12, 0.02, 'furnace_void', 0, n=20)
        for z in (0.70, 1.20, 1.66):
            if z < h + 0.2:
                tor(x, y, z, 0.405, 0.036, 'factorio_steel_body', N=36, Q=8)
    flanged_pipe([(tx + 0.62, ty + 0.30, 2.40), (0.10, 1.36, 2.30), (0.44, 1.50, 1.86)], 0.17, m='blast_pipe', flange_m='cast_iron')
    hose([(1.62, 1.12, 0.92), (1.90, 0.78, 0.86), (1.96, 0.40, 0.58)], 0.13)
    # front left: control cabinet
    cham(-1.62, -0.72, 0.62, 0.96, 0.62, 0.66, 0.10, 'factorio_olive_iron', 0.024)
    box(-1.62, -1.04, 0.72, 0.56, 0.03, 0.26, 'furnace_void', 0.004)
    for i in range(3):
        sph(-1.80 + i * 0.18, -1.05, 0.48, 0.040, ('batt_red', 'belt_yellow', 'pcb_green')[i])
    hose([(-0.66, -0.96, 0.46), (-0.70, -0.60, 0.80), (-0.90, -0.22, 0.76)], 0.10)
    hazard_strip(-0.10, -2.28, 0.36, 3.60, 0.14, count=16)


def coil(x, y, z0, h, r=0.30):
    """A Tesla coil: winding, porcelain discs, toroid on top."""
    cyl(x, y, z0 + 0.12, r + 0.16, 0.24, 'cast_iron', 0.026, n=30)
    cyl(x, y, z0 + 0.20 + h / 2, r * 0.80, h, 'soot_steel', 0.010, n=28)
    n = int(h / 0.088)
    for i in range(n):
        tor(x, y, z0 + 0.28 + i * 0.088, r * 0.90, 0.048, 'copper_wire', N=36, Q=8)
    zt = z0 + 0.28 + n * 0.088
    for i in range(3):
        cyl(x, y, zt + 0.03 + i * 0.085, r * (0.86 - i * 0.12), 0.045, 'em_white', 0.014, n=30)
    tor(x, y, zt + 0.34, r * 0.92, 0.115, 'factorio_steel_body', N=40, Q=14)
    cyl(x, y, zt + 0.34, r * 0.80, 0.08, 'gunmetal', 0.010, n=28)
    sph(x, y, zt + 0.46, 0.12, 'arc_blue')
    return zt + 0.46


def electromagnetic_plant():
    deck(3.86, 3.86, 'em_blue')
    # main inductor: ring magnet with a working chamber
    cyl(0, 0, 0.50, 1.22, 0.44, 'em_blue', 0.040, n=16)
    cyl(0, 0, 0.74, 1.10, 0.08, 'gunmetal', 0.014, n=48)
    tor(0, 0, 0.90, 0.84, 0.205, 'soot_steel', N=64, Q=18)
    for k in range(12):
        a = k * math.pi / 6
        for d in (-0.075, 0.0, 0.075):
            b = a + d
            tor(0.84 * math.cos(b), 0.84 * math.sin(b), 0.90, 0.222, 0.036, 'copper_wire', rot=(math.pi / 2, 0, b), N=24, Q=8)
        box(1.13 * math.cos(a + math.pi / 12), 1.13 * math.sin(a + math.pi / 12), 0.86, 0.12, 0.12, 0.24, 'em_white', 0.014, rot=(0, 0, a + math.pi / 12))
    cyl(0, 0, 0.82, 0.54, 0.10, 'furnace_void', 0, n=40)
    cyl(0, 0, 0.90, 0.36, 0.05, 'arc_blue', 0, n=36)
    tor(0, 0, 0.92, 0.38, 0.036, 'chrome', N=40, Q=8)
    cyl(0, 0, 1.02, 0.17, 0.30, 'factorio_steel_body', 0.020, n=26)
    sph(0, 0, 1.24, 0.17, 'arc_blue')
    # four coils in the corners
    for sx in (-1, 1):
        for sy in (-1, 1):
            coil(sx * 1.34, sy * 1.30, 0.30, 0.92 if sy > 0 else 0.66)
    # finned transformer cabinets on the sides, busbars to the ring
    for s in (-1, 1):
        cham(s * 1.60, 0, 0.62, 0.52, 1.24, 0.66, 0.08, 'em_blue', 0.026)
        for i in range(6):
            box(s * 1.60, -0.45 + i * 0.18, 0.98, 0.40, 0.07, 0.12, 'factorio_steel_body', 0.010)
        for q in (-0.26, 0.26):
            tube([(s * 1.52, q, 0.90), (s * 1.30, q, 1.22), (s * 1.02, q * 0.9, 1.06)], 0.050, 'copper')
    cham(0, 1.58, 0.70, 1.36, 0.54, 0.82, 0.08, 'em_blue', 0.026)
    for i in range(3):
        cyl(-0.40 + i * 0.40, 1.56, 1.20, 0.095, 0.22, 'ceramic_brown', 0.014, n=20)
        tor(-0.40 + i * 0.40, 1.56, 1.18, 0.115, 0.026, 'ceramic_brown', N=24, Q=8)
        cyl(-0.40 + i * 0.40, 1.56, 1.36, 0.040, 0.12, 'brass', 0.008, n=14)
    # console in front
    cham(0, -1.60, 0.54, 1.30, 0.46, 0.48, 0.08, 'em_white', 0.024)
    box(-0.22, -1.835, 0.56, 0.58, 0.03, 0.26, 'furnace_void', 0.004)
    for i, h in enumerate((0.10, 0.17, 0.07, 0.14)):
        box(-0.40 + i * 0.12, -1.855, 0.48 + h / 2, 0.06, 0.02, h, 'arc_blue', 0, seg=1)
    for i in range(3):
        sph(0.24 + i * 0.13, -1.84, 0.56, 0.040, ('batt_red', 'belt_yellow', 'pcb_green')[i])


def cryogenic_plant():
    deck(4.86, 4.86, 'gunmetal')
    # vertical cold column in the back center
    cyl(0, 0.86, 1.50, 0.86, 2.36, 'cryo_ice_teal', 0.040, n=48)
    sph(0, 0.86, 2.66, 0.86, 'frost_white', (1, 1, 0.52))
    for z in (0.62, 1.22, 1.82, 2.42):
        tor(0, 0.86, z, 0.875, 0.058, 'factorio_steel_body', N=56, Q=10)
    cyl(0, 0.86, 3.12, 0.22, 0.24, 'factorio_steel_body', 0.020, n=26)
    box(0, -0.02, 1.52, 0.34, 0.12, 0.86, 'cast_iron', 0.020)
    box(0, -0.06, 1.52, 0.18, 0.08, 0.68, 'acc_cyan', 0)
    ladder(-0.52, 0.10, 0.50, 2.40)
    # two lying frosted Dewar vessels on both sides
    for s in (-1, 1):
        x = s * 1.62
        for q in (-0.62, 0.62):
            box(x, 0.70 + q, 0.52, 0.84, 0.20, 0.44, 'cast_iron', 0.018)
        cyl(x, 0.70, 1.06, 0.54, 1.70, 'frost_white', 0.030, axis='y', n=44)
        for q in (-0.85, 0.85):
            sph(x, 0.70 + q, 1.06, 0.54, 'frost_white', (1, 0.46, 1))
        for q in (-0.56, 0.0, 0.56):
            tor(x, 0.70 + q, 1.06, 0.55, 0.042, 'cryo_ice_teal', rot=(math.pi / 2, 0, 0), N=44, Q=8)
        flanged_pipe([(x, 0.98, 1.58), (x, 0.98, 1.96), (s * 0.80, 0.90, 2.06)], 0.105, m='factorio_steel_body', flange_m='cast_iron')
    # heat exchanger coil front center
    cham(0, -1.10, 0.44, 1.76, 1.56, 0.30, 0.16, 'cast_iron', 0.026)
    cyl(0, -1.10, 0.64, 0.66, 0.14, 'gunmetal', 0.016, n=44)
    for i in range(5):
        tor(0, -1.10, 0.76 + i * 0.135, 0.56, 0.066, 'copper', N=56, Q=10)
    cyl(0, -1.10, 1.02, 0.32, 0.80, 'cryo_ice_teal', 0.026, n=32)
    sph(0, -1.10, 1.42, 0.32, 'frost_white', (1, 1, 0.55))
    # compressors with fans in the front corners
    for s in (-1, 1):
        x = s * 1.62
        cham(x, -1.40, 0.68, 1.12, 1.34, 0.76, 0.12, 'cryo_ice_teal', 0.030)
        cyl(x, -1.30, 1.08, 0.42, 0.10, 'cast_iron', 0.016, n=44)
        cyl(x, -1.30, 1.13, 0.35, 0.02, 'furnace_void', 0, n=40)
        for k in range(6):
            a = k * math.pi / 3 + 0.3
            box(x + 0.18 * math.cos(a), -1.30 + 0.18 * math.sin(a), 1.16, 0.32, 0.12, 0.02, 'factorio_steel_body', 0.005, rot=(0.40, 0, a), seg=1)
        cyl(x, -1.30, 1.19, 0.085, 0.06, 'brass', 0.012, n=20)
        for i in range(5):
            box(x - 0.34 + i * 0.17, -2.08, 0.66, 0.07, 0.04, 0.40, 'cast_iron', 0.008, seg=1)
        hose([(s * 1.06, -1.10, 0.90), (s * 0.86, -1.02, 1.16), (s * 0.56, -1.06, 1.10)], 0.105)
        hose([(x, -0.62, 0.80), (x, -0.42, 0.92), (x, -0.20, 0.92)], 0.12)
    hazard_strip(0, -2.28, 0.36, 1.80, 0.14, count=9)


PLANTS = {
    'foundry': (foundry, 7.0, 0.58, 82),
    'electromagnetic-plant': (electromagnetic_plant, 5.8, 0.58, 96),
    'cryogenic-plant': (cryogenic_plant, 6.8, 0.56, 84),
}


def main():
    a = sys.argv[sys.argv.index('--') + 1:] if '--' in sys.argv else ['all']
    ids = list(PLANTS) if not a or a[0] == 'all' else a[0].split(',')
    os.makedirs(BASE_OUT, exist_ok=True)
    for pid in ids:
        t0 = time.time()
        fn, span, cy, ppt = PLANTS[pid]
        hk.clear()
        half, ym, px = span / 2, (cy - 0.5) * span, round(span * ppt)
        s = hk.setup_hq_scene(px, px, asp=1.0 / hk.C, spp=80, is_icon=False)
        hk.ROOT = bpy.data.objects.new('root', None)
        s.collection.objects.link(hk.ROOT)
        fn()
        hk.setup_factorio_camera(s, -half, half, ym - half, ym + half)
        hk.render_with_shadow(s, os.path.join(BASE_OUT, f'{pid}-raw.png'), os.path.join(BASE_OUT, f'{pid}-raw.sh.png'), spp_shadow=32)
        print(f'DONE {pid} {time.time() - t0:.1f}s', flush=True)


if __name__ == '__main__':
    main()
