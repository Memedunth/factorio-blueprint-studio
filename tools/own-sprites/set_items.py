# Items and fluids that have no building. Similar things differ in shape and symbol, not only in color.
import math

import hq_kit as hk
from hq_kit import Vector, box, cyl, sph, tor, poly, cham, tube, cut, hex_bolt, rivet, gear_hq, build_science_flask_icon
from set_logistics import _beam
from set_machines import _plant

PI = math.pi
cos, sin = math.cos, math.sin


def mix(h, k):
    c = [int(h[i:i + 2], 16) for i in (1, 3, 5)]
    c = [round(v * k) if k < 1 else round(v + (255 - v) * (k - 1)) for v in c]
    return '#%02x%02x%02x' % tuple(max(0, min(255, v)) for v in c)


def paint(name, h, rough=0.5, spec=0.36, metal=0.0):
    hk.PALETTE[name] = (h, metal, rough, 0.0, False, 0.20, 0.40, (7.0, 7.0, 7.0))
    hk.CLEAN_EXTRA[name] = (mix(h, 0.58), mix(h, 1.14), mix(h, 0.22), mix(h, 1.45), 0.26, 1.10, spec)


def glow(name, rgb, power):
    hk.PALETTE[name] = ('#ffffff', 0.0, 0.3, 1.0, False, 0, 0, (1, 1, 1))
    hk.GLOW_EXTRA[name] = (*rgb, power)


def liquid(name, dark, mid, em=0.10):
    hk.PALETTE[name] = (mid, 0.0, 0.1, 0.0, False, 0, 0, (1, 1, 1))
    hk.LIQ_EXTRA[name] = (dark, mid, em)


def science(name, a, b, c):
    hk.PALETTE[name] = (b, 0.0, 0.1, 0.2, False, 0, 0, (1, 1, 1))
    hk.SCI_EXTRA[name] = (a, b, c)


for n, h in {
    'c_red': '#b42c20', 'c_orange': '#c86420', 'c_yellow': '#d09c1c', 'c_green': '#3c8c30', 'c_blue': '#2c64a4', 'c_cyan': '#38a0b8',
    'c_purple': '#70409c', 'c_pink': '#c05890', 'c_white': '#d0d2d0', 'c_black': '#26282c', 'c_grey': '#7c8084', 'c_brown': '#6c4428',
    'c_tan': '#b89868', 'c_army': '#5c6440', 'c_skin': '#c8a080', 'c_paper': '#d8d0b8', 'c_mint': '#8cc8a8',
    'r_tungsten': '#544c70', 'r_holmium': '#b0587c', 'r_calcite': '#d4ccc0', 'r_carbon': '#303034', 'r_ice': '#a4d0e4', 'r_lithium': '#c8d4dc',
    'r_uranium': '#508c30', 'r_metal': '#80685c', 'r_prom': '#7c2c34', 'soil_y': '#86512c', 'soil_j': '#5c4468', 'mud': '#5c4c30',
    'fish': '#6c8ca4', 'fruit_y': '#d07838', 'fruit_j': '#8c4ca8', 'rot': '#6c6838', 'egg': '#d8b8a8',
}.items():
    paint(n, h)
for n, h in {'m_tungsten': '#5c5878', 'm_holmium': '#c4849c', 'm_lithium': '#c4ccd4', 'm_carbide': '#44464c', 'm_super': '#48689c'}.items():
    paint(n, h, 0.32, 0.60, 0.35)
glow('g_red', (1.0, 0.10, 0.06), 1.3)
glow('g_green', (0.15, 1.0, 0.20), 1.1)
glow('g_blue', (0.12, 0.50, 1.0), 1.3)
glow('g_violet', (0.60, 0.20, 1.0), 1.3)
glow('g_orange', (1.0, 0.36, 0.04), 1.4)
glow('g_yellow', (1.0, 0.72, 0.10), 1.4)
glow('sign_w', (0.80, 0.80, 0.76), 1.0)
for n, a, b in (('l_acid', '#4c4400', '#c0b410'), ('l_heavy', '#381400', '#a84c10'), ('l_light', '#4c2c00', '#d08c18'), ('l_petro', '#240830', '#703090'),
                ('l_ammsol', '#1c2050', '#4c5cb0'), ('l_ammonia', '#103840', '#50a8b0'), ('l_fluor', '#2c4004', '#90b828'), ('l_cold', '#043c58', '#30a8d8'),
                ('l_hot', '#580c1c', '#d84048'), ('l_holm', '#500c34', '#c03c84'), ('l_electro', '#40104c', '#b858c8'), ('l_brine', '#28401c', '#88ac60'),
                ('l_fuel', '#5c2800', '#e07010'), ('l_oxid', '#0c2468', '#3870dc'), ('l_jelly', '#401454', '#a44cc4'), ('l_mash', '#5c2008', '#d06428')):
    liquid(n, a, b)
for n, a, b, c in (('sci_metal', '#4c1c02', '#cc5c0c', '#ff8c20'), ('sci_agri', '#1c3802', '#74a80c', '#b0e020'), ('sci_em', '#4c0238', '#c80c8c', '#ff30c0'),
                   ('sci_cryo', '#020c54', '#1430c8', '#3860ff'), ('sci_prom', '#1c0208', '#5c0818', '#a01830')):
    science(n, a, b, c)


# ------------------------------------------------------------- simple shapes
def revolve(profile, m, n=48, loc=(0, 0, 0)):
    vs, fs, k = [], [], len(profile)
    for i in range(n):
        a = 2 * PI * i / n
        vs += [(r * cos(a), r * sin(a), z) for r, z in profile]
        fs += [(i * k + j, ((i + 1) % n) * k + j, ((i + 1) % n) * k + j + 1, i * k + j + 1) for j in range(k - 1)]
    me = hk.bpy.data.meshes.new('lathe')
    me.from_pydata(vs, [], fs)
    return hk.link(me, 'lathe', m, loc)


def rock(x, y, z, r, m, seed=1.0, s=(1, 1, 1), rough=0.30):
    o = sph(x, y, z, r, m, s)
    for v in o.data.vertices:
        p = v.co / r
        k = sin(p.x * 3.1 + seed) * sin(p.y * 2.7 + seed * 1.7) + sin(p.z * 3.6 + seed * 2.3) * 0.6 + 0.45 * sin(p.x * 6.3 - p.y * 5.1 + seed)
        v.co *= 1 + rough * 0.5 * k
    return o


def rocks(m, m2=None):
    for i, (x, y, r) in enumerate(((-0.42, 0.34, 0.34), (0.44, 0.30, 0.38), (-0.36, -0.40, 0.30), (0.34, -0.42, 0.33), (0.02, 0.02, 0.26))):
        rock(x, y, r * 0.7, r, m2 if m2 and i % 2 else m, 1.3 + i * 2.1, (1.1, 0.9, 0.85), 0.42)


def crystals(m, n=7, h=1.0):
    for i in range(n):
        a = i * 2.4
        q = 0.0 if i == 0 else 0.34 + 0.06 * (i % 3)
        L = h * (1.0 if i == 0 else 0.62 - 0.05 * (i % 4))
        d = Vector((q * cos(a) * 1.1, q * sin(a) * 1.1, 1.0)).normalized()
        c = Vector((q * cos(a), q * sin(a), 0)) + d * L * 0.42
        rot = tuple(d.to_track_quat('Z', 'Y').to_euler())
        cyl(*c, 0.17, L * 0.7, m, 0.01, axis=rot, n=6, seg=1)
        cyl(*(c + d * L * 0.47), 0.17, L * 0.26, m, 0, axis=rot, r2=0.01, n=6, seg=1)


def plates(m, n=2):
    for i in range(n):
        cham(0.03 * i, 0.02 * i, 0.07 + i * 0.135, 1.5, 1.5, 0.12, 0.10, m, 0.030, seg=3)


def bolt_sign(x, y, z, s, m='g_yellow', h=0.05, rot=(0, 0, 0)):
    o = poly([(px * s, py * s) for px, py in ((0.10, 0.55), (-0.30, -0.06), (-0.04, -0.06), (-0.12, -0.55), (0.30, 0.10), (0.04, 0.10))], 0, h, m, 0.006, rot=rot, seg=1)
    o.location = (x, y, z)
    return o


def flame_sign(x, y, z, s, m='g_orange', h=0.05, rot=(0, 0, 0)):
    pts = [(0.0, -0.5), (0.26, -0.40), (0.36, -0.14), (0.28, 0.12), (0.16, 0.02), (0.06, 0.52), (-0.16, 0.22), (-0.24, 0.0), (-0.36, -0.14), (-0.26, -0.40)]
    o = poly([(px * s, py * s) for px, py in pts], 0, h, m, 0.006, rot=rot, seg=1)
    o.location = (x, y, z)
    return o


def flat(pts, z, h, m, s=1.0, b=0.018):
    return poly([(x * s, y * s) for x, y in pts], z, h, m, b)


# ------------------------------------------------------------- fluids
def drop(m, sign=None):
    prof = [(0.42 * cos(t), 0.42 + 0.42 * sin(t)) for t in [-PI / 2 + (PI / 2 + 0.38) * i / 16 for i in range(17)]]
    prof = [(max(r, 0.002), z) for r, z in prof] + [(0.068 * cos(t), 1.38 + 0.068 * sin(t)) for t in [0.38 + (PI / 2 - 0.38) * i / 6 for i in range(6)]] + [(0.002, 1.448)]
    revolve(prof, m)
    f = (PI / 2 - 0.30, 0, 0)
    if sign == 'bolt':
        bolt_sign(0, -0.46, 0.46, 0.52, 'sign_w', 0.05, f)
    elif sign == 'flame':
        flame_sign(0, -0.46, 0.46, 0.46, 'sign_w', 0.05, f)
    elif sign == 'snow':
        for k in range(3):
            box(0, -0.47, 0.44, 0.50, 0.075, 0.05, 'sign_w', 0.004, rot=tuple(_face(k * PI / 3).to_euler()), seg=1)
    elif sign == 'ring':
        tor(0, -0.45, 0.46, 0.17, 0.045, 'sign_w', rot=f, N=36, Q=8)
    elif sign == 'cross':
        for r in (0, PI / 2):
            box(0, -0.47, 0.44, 0.40, 0.09, 0.05, 'sign_w', 0.004, rot=tuple(_face(r).to_euler()), seg=1)


def _face(a):
    """Rotation of symbol a in the plane turned towards the viewer."""
    from mathutils import Matrix
    return Matrix.Rotation(PI / 2 - 0.30, 3, 'X') @ Matrix.Rotation(a, 3, 'Z')


def steam():
    for i, (x, z, r) in enumerate(((0, 0.55, 0.44), (-0.46, 0.38, 0.32), (0.48, 0.40, 0.34), (0.22, 0.92, 0.28), (-0.24, 0.88, 0.25))):
        sph(x, 0.02 * i, z, r, 'c_white')
    for x in (-0.3, 0.0, 0.3):
        tube([(x, 0, -0.05), (x + 0.07, 0, -0.18), (x - 0.05, 0, -0.32), (x + 0.03, 0, -0.45)], 0.045, 'c_white')


def melt_drop(m):
    drop(m)
    for a in range(3):
        t = a * 2.1 + 0.4
        rock(0.52 * cos(t), 0.52 * sin(t) - 0.1, 0.10, 0.17, 'c_black', a + 1.0)


def plasma():
    sph(0, 0, 0.6, 0.34, 'plasma')
    for k in range(3):
        tor(0, 0, 0.6, 0.62, 0.045, ('g_violet', 'plasma', 'g_blue')[k], rot=(PI / 2 - 0.5, k * PI / 3, 0), N=56, Q=8)


def barrel(m=None):
    cyl(0, 0, 0.62, 0.50, 1.20, 'factorio_steel_body', 0.030, n=48)
    for z in (0.06, 0.42, 0.82, 1.20):
        tor(0, 0, z, 0.505, 0.040, 'gunmetal', N=52, Q=10)
    if m is None:
        cyl(0, 0, 1.225, 0.43, 0.02, 'furnace_void', 0, n=44)
        return
    cyl(0, 0, 0.62, 0.515, 0.32, m, 0.010, n=48)
    cyl(0, 0, 1.215, 0.44, 0.03, m, 0.008, n=44)
    cyl(0.18, 0.12, 1.25, 0.085, 0.06, 'brass', 0.010, n=22)


# ------------------------------------------------------------- ores, metals, materials
def bar_stack(m):
    for x, y, z in ((-0.30, 0, 0.13), (0.30, 0, 0.13), (0.0, 0.0, 0.38)):
        o = hk.tapered_frustum(z - 0.12, z + 0.12, 0.54, 1.30, 0.40, 1.16, c0=0.03, c1=0.03, m=m, b=0.02)
        o.location.x += x
        o.location.y += y


def scrap():
    gear_hq(-0.34, 0.24, 0.24, 0.40, 0.09, 9, 0.12, m='rust_iron', bore=0.12)
    box(0.30, 0.22, 0.16, 0.70, 0.18, 0.18, 'steel_beam', 0.02, rot=(0.2, 0.3, 0.6))
    cham(0.24, -0.34, 0.12, 0.56, 0.44, 0.08, 0.06, 'pcb_green', 0.012)
    box(0.28, -0.32, 0.18, 0.18, 0.18, 0.06, 'c_black', 0.01)
    tube([(-0.7, -0.40, 0.08), (-0.45, -0.20, 0.30), (-0.20, -0.46, 0.18), (-0.02, -0.12, 0.32)], 0.050, 'copper')
    cyl(-0.32, -0.52, 0.12, 0.12, 0.34, 'aged_bronze', 0.014, axis='x', n=22)


def carbon_fiber():
    cyl(0, 0, 0.45, 0.42, 1.10, 'r_carbon', 0.02, axis='x', n=44)
    for i in range(12):
        tor(-0.50 + i * 0.091, 0, 0.45, 0.425, 0.026, 'c_black' if i % 2 else 'r_carbon', rot=(0, PI / 2 + 0.12, 0), N=44, Q=6)
    for s in (-1, 1):
        cyl(s * 0.60, 0, 0.45, 0.50, 0.08, 'c_yellow', 0.014, axis='x', n=44)
        cyl(s * 0.65, 0, 0.45, 0.16, 0.05, 'gunmetal', 0.006, axis='x', n=26)


def superconductor():
    cyl(0, 0, 0.40, 0.30, 1.50, 'm_super', 0.02, axis='x', n=40)
    for i in range(9):
        tor(-0.56 + i * 0.14, 0, 0.40, 0.31, 0.045, 'copper_wire', rot=(0, PI / 2, 0), N=40, Q=8)
    for s in (-1, 1):
        cyl(s * 0.78, 0, 0.40, 0.17, 0.10, 'g_blue', 0, axis='x', n=30)
        tor(s * 0.76, 0, 0.40, 0.22, 0.05, 'brass', rot=(0, PI / 2, 0), N=36, Q=8)


def supercapacitor():
    cyl(0, 0, 0.62, 0.42, 1.10, 'c_purple', 0.04, n=44)
    cyl(0, 0, 0.58, 0.428, 0.40, 'c_black', 0.006, n=44)
    bolt_sign(0, -0.44, 0.58, 0.36, 'g_yellow', 0.04, (PI / 2, 0, 0))
    cyl(0, 0, 1.19, 0.34, 0.04, 'steel', 0.01, n=40)
    for s in (-1, 1):
        cyl(s * 0.16, 0, 1.30, 0.055, 0.22, 'brass', 0.01, n=20)
        cyl(s * 0.16, 0, 0.02, 0.040, 0.20, 'steel', 0.006, n=16)


def quantum():
    cham(0, 0, 0.08, 1.50, 1.50, 0.12, 0.10, 'c_black', 0.014)
    for f in range(4):
        a = f * PI / 2
        for i in range(6):
            u = -0.55 + i * 0.22
            box(u * cos(a) + 0.80 * sin(a), u * sin(a) - 0.80 * cos(a), 0.06, 0.10, 0.18, 0.04, 'trace_gold', 0.004, rot=(0, 0, a), seg=1)
    cham(0, 0, 0.20, 0.96, 0.96, 0.14, 0.08, 'steel', 0.014)
    tor(0, 0, 0.32, 0.30, 0.045, 'brass', N=44, Q=8)
    cyl(0, 0, 0.29, 0.28, 0.03, 'g_violet', 0, n=36)
    sph(0, 0, 0.42, 0.13, 'g_blue')


def fuel_cell(core, wear=False):
    cyl(0, 0, 0.62, 0.34, 1.00, core, 0.01, n=32)
    for z in (0.08, 1.16):
        cyl(0, 0, z, 0.46, 0.18, 'factorio_steel_body', 0.024, n=8)
    for k in range(4):
        a = k * PI / 2 + PI / 4
        cyl(0.38 * cos(a), 0.38 * sin(a), 0.62, 0.06, 1.0, 'rust_iron' if wear else 'steel', 0.01, n=16)
    cyl(0, 0, 1.30, 0.16, 0.12, 'gunmetal', 0.016, n=24)


def nuclear_fuel():
    cyl(0, 0, 0.56, 0.46, 1.04, 'c_green', 0.06, n=44)
    cyl(0, 0, 0.56, 0.468, 0.50, 'c_black', 0.006, n=44)
    trefoil(0, -0.475, 0.56, 0.20, (PI / 2, 0, 0))
    cyl(0, 0, 1.14, 0.22, 0.14, 'gunmetal', 0.02, n=28)
    tor(0, 0, 1.28, 0.18, 0.040, 'steel', N=32, Q=8)


def trefoil(x, y, z, s, rot=(0, 0, 0), m='g_yellow'):
    for k in range(3):
        a0 = PI / 2 + k * 2 * PI / 3
        pts = [(0.32 * s * cos(a0 + d), 0.32 * s * sin(a0 + d)) for d in (-0.5, 0.5)] + [(s * cos(a0 + d), s * sin(a0 + d)) for d in (0.5, 0.25, 0, -0.25, -0.5)]
        o = poly(pts, 0, 0.03, m, 0, rot=rot, seg=1)
        o.location = (x, y, z)
    cyl(x, y, z, 0.2 * s, 0.03, m, 0, axis=rot, n=20)


# ------------------------------------------------------------- soils, tiles, planners
def _clip(pts, e):
    """Clips a convex polygon to the strip |x| <= e."""
    for s in (1, -1):
        out = []
        for (x0, y0), (x1, y1) in zip(pts, pts[1:] + pts[:1]):
            a, b = s * x0 <= e, s * x1 <= e
            if a:
                out.append((x0, y0))
            if a != b:
                t = (s * e - x0) / (x1 - x0)
                out.append((s * e, y0 + t * (y1 - y0)))
        pts = out
    return pts


def slab(m, pattern=None, w=1.5, side=None):
    cham(0, 0, 0.12, w, w, 0.24, 0.05, side or m, 0.026)
    if side:
        box(0, 0, 0.25, w * 0.96, w * 0.96, 0.05, m, 0.014)
    if pattern == 'hazard':
        for i in range(4):  # parallel stripes clipped to the edge of the slab
            c, w0, e = -0.99 + i * 0.66, 0.16, 0.68
            pts = _clip([(c - w0 - e, -e), (c + w0 - e, -e), (c + w0 + e, e), (c - w0 + e, e)], e)
            poly(pts, 0.285, 0.03, 'c_yellow', 0, seg=1)
    if pattern == 'tile':
        for x in (-0.36, 0.36):
            for y in (-0.36, 0.36):
                cham(x, y, 0.26, 0.64, 0.64, 0.06, 0.05, m, 0.018)
    if pattern == 'grate':
        for i in range(5):
            box(-0.52 + i * 0.26, 0, 0.27, 0.08, 1.34, 0.06, 'steel', 0.01, seg=1)
        for i in range(3):
            box(0, -0.50 + i * 0.50, 0.29, 1.34, 0.08, 0.06, 'steel', 0.01, seg=1)
    if pattern == 'furrow':
        for i in range(5):
            cyl(-0.56 + i * 0.28, 0, 0.26, 0.10, 1.40, m, 0.01, axis='y', n=18)


def soil(m, fruit, big):
    slab(m, 'furrow', side='c_brown')
    for x, y in (((-0.36, 0.36), (0.36, 0.36), (-0.36, -0.36), (0.36, -0.36)) if big else ((0.0, 0.0),)):
        _plant(x, y, 0.32, 1.0 if big else 1.5, 5, fruit=fruit)


def roll(m, kind):
    """Blueprint sheet with a curled edge: the symbol shows what the planner does."""
    box(0, 0, 0.03, 1.36, 1.10, 0.04, m, 0.006, seg=1)
    for s in (-1, 1):
        cyl(s * 0.70, 0, 0.12, 0.12, 1.14, m, 0.006, axis='y', n=30)
        cyl(s * 0.70, -0.575, 0.12, 0.07, 0.01, 'c_black', 0, axis='y', n=20)
    z, w = 0.06, 'sign_w'
    if kind == 'blue':
        for i in range(4):
            box(-0.42 + i * 0.28, 0, z, 0.018, 0.96, 0.012, w, 0, seg=1)
            box(0, -0.36 + i * 0.24, z, 1.10, 0.018, 0.012, w, 0, seg=1)
        for a, b, c, d in ((-0.14, 0.24, 0.56, 0.05), (-0.14, -0.24, 0.56, 0.05), (-0.42, 0.0, 0.05, 0.53), (0.14, 0.0, 0.05, 0.53)):
            box(a, b, z + 0.01, c, d, 0.02, w, 0, seg=1)
    elif kind == 'up':
        flat(((-0.30, -0.02), (0, 0.36), (0.30, -0.02), (0.13, -0.02), (0.13, -0.38), (-0.13, -0.38), (-0.13, -0.02)), z, 0.03, w, b=0)
    else:
        for s in (-1, 1):
            box(0, 0, z, 0.80, 0.14, 0.03, w, 0, rot=(0, 0, s * PI / 4), seg=1)


def book():
    box(0, 0, 0.06, 1.16, 1.46, 0.06, 'c_blue', 0.02)
    box(0.02, 0, 0.18, 1.06, 1.36, 0.20, 'c_paper', 0.01)
    box(0, 0, 0.31, 1.16, 1.46, 0.06, 'c_blue', 0.02)
    cyl(-0.58, 0, 0.185, 0.155, 1.46, 'c_blue', 0.01, axis='y', n=28)
    for a, b, c, d in ((0.05, 0.28, 0.62, 0.05), (0.05, -0.28, 0.62, 0.05), (-0.24, 0, 0.05, 0.61), (0.34, 0, 0.05, 0.61), (0.05, 0, 0.62, 0.04)):
        box(a, b, 0.345, c, d, 0.02, 'sign_w', 0, seg=1)


# ------------------------------------------------------------- electricity, railway, walls
def coil_of(m):
    for i in range(4):
        for j in range(3):
            tor(0, 0, 0.12 + j * 0.10, 0.46 + i * 0.09, 0.055, m, N=56, Q=8)
    for a in (0.6, 2.7, 4.8):
        box(0.60 * cos(a), 0.60 * sin(a), 0.22, 0.44, 0.09, 0.40, 'c_black', 0.02, rot=(0, 0, a))
    tube([(0.72, -0.10, 0.10), (0.90, -0.34, 0.08), (0.80, -0.66, 0.08)], 0.055, m)


def radar():
    cham(0, 0, 0.12, 1.7, 1.7, 0.24, 0.30, 'cast_iron', 0.03)
    cyl(0, 0, 0.55, 0.34, 0.66, 'factorio_steel_body', 0.03, r2=0.24, n=32)
    sph(0, 0.0, 1.0, 0.22, 'gunmetal')
    d = Vector((0, -0.8, 0.62)).normalized()
    rot = tuple(d.to_track_quat('Z', 'Y').to_euler())
    c = Vector((0, -0.10, 1.35))
    cyl(*c, 0.34, 0.26, 'c_white', 0, axis=rot, r2=0.92, n=52)
    cyl(*(c + d * 0.132), 0.80, 0.01, 'c_grey', 0, axis=rot, n=52)
    tor(*(c + d * 0.13), 0.92, 0.045, 'factorio_steel_body', rot=rot, N=56, Q=8)
    tip = c + d * 0.62
    for k in range(3):
        a = k * 2 * PI / 3
        q = c + d * 0.13 + (Vector((cos(a), 0, 0)) + Vector((0, d.z, -d.y)) * sin(a)) * 0.72
        tube([tuple(q), tuple(tip)], 0.030, 'steel')
    sph(*tip, 0.10, 'g_red')


def wall():
    for z in range(4):
        for i in range(3):
            x = -0.62 + i * 0.62 + (0.31 if z % 2 else 0) - 0.155
            box(x, 0, 0.16 + z * 0.30, 0.58, 0.52, 0.27, 'kiln_stone' if (i + z) % 3 else 'stone_grey', 0.045)


def gate():
    for s in (-1, 1):
        box(s * 0.74, 0, 0.62, 0.34, 0.60, 1.24, 'kiln_stone', 0.05)
    for s in (-1, 1):
        box(s * 0.29, 0, 0.54, 0.54, 0.22, 0.96, 'factorio_steel_body', 0.03)
        for i in range(3):
            box(s * 0.29, -0.125, 0.26 + i * 0.28, 0.50, 0.03, 0.10, 'c_yellow', 0.006, rot=(0, s * 0.4, 0), seg=1)


def rail_piece(n=5, z0=0.0):
    for i in range(n):
        box(0, (i - (n - 1) / 2) * 0.42, z0 + 0.07, 1.50, 0.22, 0.13, 'plank', 0.02)
    for s in (-1, 1):
        L = n * 0.42 + 0.06
        box(s * 0.48, 0, z0 + 0.17, 0.22, L, 0.06, 'soot_steel', 0.01)
        box(s * 0.48, 0, z0 + 0.24, 0.07, L, 0.12, 'steel', 0.01)
        box(s * 0.48, 0, z0 + 0.32, 0.14, L, 0.06, 'steel', 0.016)


def rail_ramp():
    for i in range(6):
        y = -1.0 + i * 0.40
        z = 0.12 + i * 0.17
        box(0, y, z / 2, 1.30, 0.34, z, 'concrete_pale', 0.02)
        box(0, y, z + 0.05, 1.50, 0.20, 0.11, 'plank', 0.02, rot=(0.40, 0, 0))
    for s in (-1, 1):
        _beam((s * 0.48, -1.20, 0.18), (s * 0.48, 1.18, 1.19), 0.12, 0.12, 'steel')


def signal(chain=False):
    cyl(0, 0, 0.08, 0.36, 0.16, 'cast_iron', 0.02, n=8)
    cyl(0, 0, 0.62, 0.075, 1.0, 'gunmetal', 0.01, n=20)
    cham(0, 0, 1.45, 0.56, 0.36, 1.00, 0.08, 'c_black', 0.03)
    for i, m in enumerate(('g_red', 'g_yellow', 'g_green')):
        cyl(0, -0.20, 1.76 - i * 0.31, 0.115, 0.06, m, 0, axis='y', n=28)
        tor(0, -0.20, 1.76 - i * 0.31, 0.130, 0.030, 'gunmetal', rot=(PI / 2, 0, 0), N=30, Q=8)
    if chain:
        for i in range(4):
            tor(0.46, -0.05, 1.86 - i * 0.21, 0.115, 0.038, 'steel', rot=(PI / 2, 0, PI / 2 * (i % 2)), N=28, Q=8)
        box(0.36, 0, 1.92, 0.30, 0.08, 0.08, 'gunmetal', 0.01)


def train_stop():
    cham(0, 0, 0.08, 0.90, 0.60, 0.16, 0.08, 'cast_iron', 0.02)
    cyl(0, 0, 0.95, 0.08, 1.70, 'gunmetal', 0.01, n=20)
    cham(0, -0.02, 1.80, 1.30, 0.16, 0.76, 0.0, 'c_red', 0.03)
    box(0, -0.115, 1.80, 1.12, 0.03, 0.58, 'sign_w', 0.0, seg=1)
    # silhouette of a steam locomotive on the sign
    box(-0.10, -0.14, 1.76, 0.56, 0.03, 0.20, 'c_black', 0, seg=1)
    box(0.28, -0.14, 1.84, 0.26, 0.03, 0.36, 'c_black', 0, seg=1)
    box(-0.26, -0.14, 1.92, 0.10, 0.03, 0.16, 'c_black', 0, seg=1)
    for x in (-0.26, 0.0, 0.28):
        cyl(x, -0.14, 1.63, 0.075, 0.03, 'c_black', 0, axis='y', n=20)
    sph(0, 0, 2.28, 0.12, 'g_yellow')


def power_switch():
    cham(0, 0, 0.12, 1.5, 1.2, 0.24, 0.12, 'cast_iron', 0.03)
    for s in (-1, 1):
        for i in range(4):
            cyl(s * 0.48, 0, 0.32 + i * 0.13, 0.20 - i * 0.02, 0.08, 'ceramic_brown', 0.02, n=28)
        cyl(s * 0.48, 0, 0.84, 0.10, 0.14, 'copper', 0.01, n=22)
    _beam((-0.48, 0, 0.90), (0.36, 0, 1.36), 0.12, 0.08, 'copper')
    sph(0.36, 0, 1.36, 0.13, 'c_red')


def speaker():
    cham(0, 0, 0.55, 1.10, 0.70, 1.06, 0.08, 'c_grey', 0.04)
    for z, r in ((0.36, 0.26), (0.80, 0.17)):
        cyl(0, -0.36, z, r, 0.06, 'c_black', 0.0, axis='y', n=36)
        tor(0, -0.37, z, r, 0.040, 'steel', rot=(PI / 2, 0, 0), N=40, Q=8)
        sph(0, -0.36, z, r * 0.42, 'brass', (1, 0.5, 1))
    for i in range(3):
        a = [0.45 + i * 0.16, 0.7]
        pts = [(0.44 + a[0] * cos(t) * 0.8, -0.1, 0.62 + a[0] * sin(t)) for t in [-0.75 + 0.25 * k for k in range(7)]]
        tube(pts, 0.038, 'g_yellow')


def display():
    cham(0, 0, 0.06, 0.8, 0.5, 0.12, 0.08, 'cast_iron', 0.02)
    box(0, 0, 0.30, 0.16, 0.12, 0.46, 'gunmetal', 0.01)
    cham(0, 0, 0.92, 1.50, 0.16, 0.92, 0.0, 'c_grey', 0.03)
    box(0, -0.09, 0.92, 1.30, 0.03, 0.74, 'c_black', 0, seg=1)
    for i, w in enumerate((0.9, 0.6, 0.8)):
        box(-0.50 + w / 2, -0.115, 1.14 - i * 0.21, w, 0.02, 0.09, 'g_green', 0, seg=1)


# ------------------------------------------------------------- robots and space
def robot(m, kind):
    cham(0, 0, 0.72, 0.96, 0.80, 0.42, 0.18, m, 0.06)
    sph(0, -0.41, 0.74, 0.15, 'g_blue')
    tor(0, -0.40, 0.74, 0.16, 0.035, 'gunmetal', rot=(PI / 2, 0, 0), N=28, Q=8)
    for sx in (-1, 1):
        for sy in (-1, 1):
            _beam((sx * 0.30, sy * 0.24, 0.70), (sx * 0.64, sy * 0.54, 0.92), 0.12, 0.10, 'gunmetal')
            tor(sx * 0.68, sy * 0.58, 0.92, 0.32, 0.050, m, N=40, Q=8)
            box(sx * 0.68, sy * 0.58, 0.95, 0.62, 0.07, 0.02, 'steel', 0, rot=(0, 0, sx * sy * 0.6), seg=1)
            cyl(sx * 0.68, sy * 0.58, 0.92, 0.07, 0.12, 'gunmetal', 0.01, n=18)
    if kind == 'cargo':
        box(0, 0, 0.20, 0.70, 0.62, 0.56, 'plank', 0.03)
        for s in (-1, 1):
            box(s * 0.24, 0, 0.20, 0.07, 0.65, 0.59, 'gunmetal', 0.01, seg=1)
    elif kind == 'claw':
        cyl(0, 0, 0.44, 0.11, 0.24, 'gunmetal', 0.01, n=18)
        for k in range(3):
            a = k * 2 * PI / 3 - PI / 2
            tube([(0.08 * cos(a), 0.08 * sin(a), 0.34), (0.36 * cos(a), 0.36 * sin(a), 0.16), (0.18 * cos(a), 0.18 * sin(a), -0.20)], 0.070, 'steel')
    elif kind == 'gun':
        for s in (-1, 1):
            cyl(s * 0.18, -0.46, 0.42, 0.075, 0.70, 'gunmetal', 0.01, axis='y', n=20)


def satellite():
    cham(0, 0, 0.7, 0.62, 0.62, 0.80, 0.14, 'c_yellow', 0.04)
    for s in (-1, 1):
        box(s * 1.02, 0, 0.7, 1.12, 0.04, 0.62, 'solar_cell_blue', 0.01, seg=1)
        for i in range(5):
            box(s * (0.50 + i * 0.26), -0.03, 0.7, 0.03, 0.03, 0.64, 'steel', 0, seg=1)
        cyl(s * 0.40, 0, 0.7, 0.05, 0.24, 'steel', 0.006, axis='x', n=16)
    cyl(0, -0.42, 0.86, 0.12, 0.20, 'c_white', 0, axis=(PI / 2, 0, 0), r2=0.34, n=36)
    cyl(0, -0.60, 0.86, 0.02, 0.30, 'steel', 0, axis='y', n=12)


def rocket(body, tip, sign=None, r=0.26, L=1.3, claw=False):
    cyl(0, 0, 0.30 + L / 2, r, L, body, 0.01, n=36)
    revolve([(r, 0), (r * 0.94, r * 0.7), (r * 0.70, r * 1.5), (r * 0.36, r * 2.2), (0.004, r * 2.6)], tip, 36, (0, 0, 0.30 + L))
    cyl(0, 0, 0.36 + L * 0.72, r * 1.03, 0.10, 'c_black', 0.004, n=36)
    for k in range(4):
        a = k * PI / 2 + PI / 4
        o = poly([(r * 0.8, 0.0), (r * 2.2, -0.12), (r * 2.2, 0.16), (r * 0.8, 0.52)], 0, 0.05, tip, 0.01, rot=(PI / 2, 0, a), seg=1)
        o.location = (0, 0, 0.28)
    cyl(0, 0, 0.22, r * 0.62, 0.18, 'gunmetal', 0.01, r2=r * 0.5, n=30)
    if sign == 'nuke':
        trefoil(0, -r * 1.03, 0.30 + L * 0.42, 0.20, (PI / 2, 0, 0), 'c_black')
    if sign == 'flame':
        flame_sign(0, -r * 1.02, 0.30 + L * 0.42, 0.42, 'g_yellow', 0.03, (PI / 2, 0, 0))
    if claw:
        for k in range(4):
            a = k * PI / 2 + PI / 4
            tube([(r * cos(a), r * sin(a), 0.3 + L * 0.9), (r * 2.0 * cos(a), r * 2.0 * sin(a), 0.5 + L), (r * 1.3 * cos(a), r * 1.3 * sin(a), 0.95 + L)], 0.055, 'c_yellow')


def chunk(m, spark):
    rock(0, 0, 0.70, 0.72, m, 2.2, (1.1, 0.9, 0.95), 0.34)
    for x, y, z, r in ((0.30, -0.52, 0.86, 0.15), (-0.34, -0.50, 0.66, 0.18), (0.06, -0.40, 1.16, 0.14), (0.52, -0.26, 0.52, 0.13), (-0.56, -0.12, 1.02, 0.13)):
        rock(x, y, z, r, spark, x * 9)


def starter_pack():
    cham(0, 0, 0.42, 1.5, 1.5, 0.80, 0.14, 'hull_white', 0.05)
    cham(0, 0, 0.86, 1.2, 1.2, 0.10, 0.10, 'hull_blue', 0.03)
    for s in (-1, 1):
        box(s * 0.44, 0, 0.44, 0.14, 1.56, 0.86, 'c_yellow', 0.02)
    flat(((-0.22, -0.30), (0.22, -0.30), (0.14, 0.12), (0, 0.42), (-0.14, 0.12)), 0.93, 0.04, 'sign_w', b=0)


# ------------------------------------------------------------- equipment: tile with a symbol
def equip(m, fn):
    cham(0, 0, 0.09, 1.7, 1.7, 0.18, 0.18, 'gunmetal', 0.03)
    cham(0, 0, 0.20, 1.50, 1.50, 0.08, 0.14, m, 0.02)
    for sx in (-1, 1):
        for sy in (-1, 1):
            hex_bolt(sx * 0.70, sy * 0.70, 0.20, r=0.05, h=0.05, m='steel')
    fn()


def e_solar():
    box(0, 0, 0.27, 1.16, 1.16, 0.05, 'solar_cell_blue', 0.01)
    for i in range(5):
        box(-0.58 + i * 0.29, 0, 0.31, 0.030, 1.18, 0.03, 'steel', 0, seg=1)
        box(0, -0.58 + i * 0.29, 0.31, 1.18, 0.030, 0.03, 'steel', 0, seg=1)


def e_reactor(glow_m):
    cyl(0, 0, 0.46, 0.52, 0.46, 'factorio_steel_body', 0.04, n=8)
    cyl(0, 0, 0.72, 0.34, 0.08, glow_m, 0, n=36)
    tor(0, 0, 0.72, 0.38, 0.060, 'gunmetal', N=40, Q=8)
    for k in range(4):
        a = k * PI / 2 + PI / 4
        cyl(0.62 * cos(a), 0.62 * sin(a), 0.42, 0.10, 0.36, 'copper', 0.02, n=22)


def e_battery(n):
    for i in range(n):
        x = (i - (n - 1) / 2) * 0.40
        cyl(x, 0, 0.62, 0.18, 0.76, 'c_black', 0.03, n=32)
        cyl(x, 0, 0.84, 0.185, 0.26, 'c_orange', 0.01, n=32)
        cyl(x, 0, 1.04, 0.08, 0.10, 'brass', 0.01, n=20)
    if n == 1:
        bolt_sign(0, -0.20, 0.56, 0.34, 'g_yellow', 0.03, (PI / 2, 0, 0))


def e_fusion():
    tor(0, 0, 0.50, 0.44, 0.15, 'plasma', N=52, Q=14)
    for k in range(6):
        a = k * PI / 3
        tor(0.44 * cos(a), 0.44 * sin(a), 0.50, 0.17, 0.055, 'hull_white', rot=(PI / 2, 0, a), N=26, Q=8)
    sph(0, 0, 0.44, 0.16, 'brass')


def e_belt():
    box(0, 0, 0.30, 0.84, 1.24, 0.10, 'belt_tread', 0.02)
    for s in (-1, 1):
        box(s * 0.46, 0, 0.34, 0.10, 1.26, 0.16, 'c_yellow', 0.02)
    for s in (-1, 1):
        box(s * 0.17, 0.0, 0.48, 0.22, 0.58, 0.18, 'c_brown', 0.06)
        box(s * 0.17, 0.10, 0.62, 0.20, 0.26, 0.24, 'c_brown', 0.06)


def e_leg():
    for s in (-1, 1):
        x = s * 0.30
        cyl(x, 0.10, 1.20, 0.13, 0.12, 'c_yellow', 0.02, axis='x', n=26)
        _beam((x, 0.10, 1.20), (x, -0.16, 0.78), 0.16, 0.16, 'factorio_steel_body')
        cyl(x, -0.16, 0.78, 0.11, 0.24, 'c_yellow', 0.02, axis='x', n=26)
        _beam((x, -0.16, 0.78), (x, 0.08, 0.36), 0.13, 0.13, 'factorio_steel_body')
        box(x, -0.02, 0.29, 0.22, 0.46, 0.10, 'c_black', 0.03)
    box(0, 0.10, 1.26, 0.84, 0.20, 0.16, 'gunmetal', 0.03)


def e_port(mk2):
    cyl(0, 0, 0.34, 0.60, 0.20, 'factorio_steel_body', 0.03, n=40)
    tor(0, 0, 0.45, 0.54, 0.06, 'c_yellow', N=44, Q=8)
    for i in range(2 if mk2 else 1):
        x = (i - 0.5) * 0.56 if mk2 else 0
        cham(x, 0, 0.72, 0.36, 0.30, 0.18, 0.06, 'c_yellow' if not mk2 else 'c_red', 0.03)
        for s in (-1, 1):
            tor(x + s * 0.24, 0, 0.84, 0.15, 0.025, 'steel', N=28, Q=6)
        sph(x, -0.15, 0.72, 0.06, 'g_blue')


def e_goggles():
    for s in (-1, 1):
        cyl(s * 0.30, -0.10, 0.56, 0.27, 0.40, 'c_black', 0.03, axis='y', n=36)
        cyl(s * 0.30, -0.31, 0.56, 0.20, 0.03, 'g_green', 0, axis='y', n=32)
    box(0, 0.0, 0.60, 0.30, 0.20, 0.14, 'c_black', 0.02)
    tube([(-0.56, 0.0, 0.56), (-0.60, 0.40, 0.50), (0.0, 0.66, 0.46), (0.60, 0.40, 0.50), (0.56, 0.0, 0.56)], 0.06, 'c_brown')


def shield_shape(z, h, m, s):
    pts = [(-0.5, 0.45), (0, 0.60), (0.5, 0.45), (0.48, -0.05), (0.30, -0.38), (0, -0.62), (-0.30, -0.38), (-0.48, -0.05)]
    flat(pts, z, h, m, s, 0.02)


def e_shield(mk2):
    shield_shape(0.32, 0.14, 'steel', 1.05)
    shield_shape(0.41, 0.10, 'g_blue' if not mk2 else 'g_violet', 0.80)
    if mk2:
        shield_shape(0.48, 0.10, 'steel', 0.40)


def e_laser():
    cyl(0, 0.10, 0.44, 0.30, 0.40, 'gunmetal', 0.03, n=32)
    cyl(0, -0.16, 0.76, 0.17, 0.86, 'c_grey', 0.03, axis='y', n=32)
    cyl(0, -0.60, 0.76, 0.12, 0.04, 'g_red', 0, axis='y', n=28)
    tor(0, -0.59, 0.76, 0.15, 0.04, 'gunmetal', rot=(PI / 2, 0, 0), N=30, Q=8)


def e_belt_tool():
    tor(0, 0, 0.44, 0.52, 0.11, 'c_brown', N=52, Q=10)
    for a, m in ((-2.4, 'c_tan'), (-0.74, 'c_tan')):
        box(0.56 * cos(a), 0.56 * sin(a), 0.46, 0.30, 0.22, 0.36, m, 0.05, rot=(0, 0, a + PI / 2))
    box(0, -0.62, 0.46, 0.30, 0.08, 0.30, 'brass', 0.03)
    cyl(0.60, 0.0, 0.70, 0.04, 0.60, 'c_red', 0.01, n=16)


# ------------------------------------------------------------- turrets
def turret(kind):
    cham(0, 0, 0.12, 1.7, 1.7, 0.24, 0.36, 'cast_iron', 0.03)
    cyl(0, 0, 0.34, 0.60, 0.24, 'gunmetal', 0.03, n=40)
    if kind == 'gun':
        cham(0, 0.10, 0.78, 0.80, 0.90, 0.60, 0.14, 'c_army', 0.05)
        for s in (-1, 1):
            cyl(s * 0.17, -0.72, 0.84, 0.075, 0.90, 'gunmetal', 0.01, axis='y', n=22)
            cyl(s * 0.17, -1.12, 0.84, 0.105, 0.16, 'c_black', 0.01, axis='y', n=22)
        cyl(0.54, 0.10, 0.74, 0.28, 0.24, 'brass', 0.03, axis='x', n=30)
    elif kind == 'laser':
        cham(0, 0.10, 0.80, 0.74, 0.80, 0.60, 0.20, 'c_white', 0.05)
        cyl(0, -0.52, 0.86, 0.24, 0.70, 'c_grey', 0.03, axis='y', r2=0.16, n=36)
        tor(0, -0.60, 0.86, 0.23, 0.04, 'c_red', rot=(PI / 2, 0, 0), N=36, Q=8)
        cyl(0, -0.885, 0.86, 0.14, 0.03, 'g_red', 0, axis='y', n=28)
        for s in (-1, 1):
            box(s * 0.42, 0.10, 0.86, 0.10, 0.60, 0.34, 'c_red', 0.03)
    elif kind == 'flame':
        cham(0, 0.14, 0.72, 0.70, 0.80, 0.50, 0.14, 'c_red', 0.05)
        for s in (-1, 1):
            cyl(s * 0.50, 0.24, 0.80, 0.19, 0.76, 'c_yellow', 0.06, axis='y', n=30)
        cyl(0, -0.50, 0.84, 0.10, 0.80, 'gunmetal', 0.01, axis='y', n=24)
        cyl(0, -0.90, 0.84, 0.13, 0.18, 'c_black', 0.01, axis='y', r2=0.18, n=24)
        for y, r in ((-1.12, 0.17), (-1.34, 0.22), (-1.58, 0.15)):
            sph(0, y, 0.86, r, 'g_orange' if y < -1.2 else 'g_yellow')
    elif kind == 'artillery':
        cham(0, 0.26, 0.80, 1.00, 1.00, 0.70, 0.18, 'c_army', 0.05)
        _beam((0, 0.10, 0.96), (0, -1.60, 1.56), 0.30, 0.30, 'factorio_steel_body')
        cyl(0, -1.62, 1.565, 0.22, 0.34, 'c_black', 0.02, axis=(PI / 2 - 0.34, 0, 0), n=30)
        for s in (-1, 1):
            cyl(s * 0.30, -0.44, 1.02, 0.09, 0.80, 'steel', 0.01, axis=(PI / 2 - 0.34, 0, 0), n=20)
    elif kind == 'rail':
        cham(0, 0.30, 0.78, 0.96, 0.96, 0.60, 0.16, 'hull_blue', 0.05)
        for s in (-1, 1):
            box(s * 0.17, -0.70, 0.98, 0.14, 1.90, 0.26, 'factorio_steel_body', 0.02)
        box(0, -0.70, 0.96, 0.10, 1.86, 0.10, 'g_blue', 0, seg=1)
        for i in range(4):
            box(0, -0.20 - i * 0.42, 0.98, 0.58, 0.12, 0.38, 'c_black', 0.02)
    elif kind == 'rocket':
        box(0, 0.0, 0.92, 1.10, 0.90, 0.72, 'c_army', 0.05)
        for x in (-0.33, 0, 0.33):
            for z in (0.76, 1.08):
                cyl(x, -0.46, z, 0.135, 0.04, 'c_black', 0, axis='y', n=26)
                cyl(x, -0.52, z, 0.095, 0.20, 'c_red', 0, axis='y', r2=0.02, n=22)
    elif kind == 'tesla':
        for i in range(6):
            tor(0, 0, 0.54 + i * 0.12, 0.40 - i * 0.03, 0.055, 'copper_wire', N=40, Q=8)
        cyl(0, 0, 0.84, 0.24, 0.80, 'c_purple', 0.01, n=30)
        sph(0, 0, 1.46, 0.30, 'steel')
        for k in range(4):
            a = k * PI / 2 + 0.5
            c, s = cos(a), sin(a)
            tube([(0.28 * c, 0.28 * s, 1.50), (0.48 * c, 0.40 * s, 1.62), (0.52 * c, 0.58 * s, 1.44), (0.76 * c, 0.72 * s, 1.56)], 0.026, 'g_blue', smooth=False)


# ------------------------------------------------------------- ammunition
def magazine(m, tip):
    cham(0, 0, 0.52, 0.62, 0.42, 1.00, 0.06, m, 0.03)
    box(0, -0.22, 0.52, 0.40, 0.03, 0.62, 'c_black', 0.01, seg=1)
    box(0, 0, 0.05, 0.70, 0.50, 0.10, 'gunmetal', 0.02)
    for x in (-0.17, 0.0, 0.17):
        cyl(x, 0, 1.12, 0.075, 0.24, 'brass', 0.008, n=20)
        cyl(x, 0, 1.32, 0.070, 0.20, tip, 0, r2=0.012, n=20)


def shells(m, tip):
    for x, y in ((-0.34, 0.10), (0.34, 0.10), (0.0, -0.26)):
        cyl(x, y, 0.14, 0.215, 0.26, 'brass', 0.02, n=30)
        cyl(x, y, 0.66, 0.20, 0.80, m, 0.02, n=30)
        cyl(x, y, 1.08, 0.15, 0.06, tip, 0.01, n=26)


def cannon(body, tip, mark=None):
    cyl(0, 0, 0.44, 0.32, 0.84, 'brass', 0.03, n=36)
    tor(0, 0, 0.06, 0.32, 0.045, 'brass', N=40, Q=8)
    revolve([(0.28, 0), (0.28, 0.40), (0.22, 0.72), (0.11, 0.98), (0.004, 1.10)], body, 36, (0, 0, 0.84))
    cyl(0, 0, 1.12, 0.29, 0.12, tip, 0.006, n=36)
    if mark:
        flame_sign(0, -0.335, 0.46, 0.40, 'c_red', 0.03, (PI / 2, 0, 0))


def artillery_shell():
    revolve([(0.004, 0), (0.44, 0), (0.46, 0.10), (0.46, 1.10), (0.38, 1.55), (0.20, 1.95), (0.10, 2.05), (0.004, 2.12)], 'c_army', 44)
    for z in (0.22, 1.05):
        cyl(0, 0, z, 0.475, 0.12, 'copper', 0.01, n=44)
    cyl(0, 0, 1.98, 0.13, 0.22, 'brass', 0.01, r2=0.07, n=26)
    cyl(0, 0, 0.66, 0.468, 0.20, 'c_yellow', 0, n=44)


def flame_ammo():
    cyl(0, 0, 0.58, 0.40, 0.90, 'c_red', 0.10, n=44)
    flame_sign(0, -0.42, 0.58, 0.60, 'g_yellow', 0.04, (PI / 2, 0, 0))
    cyl(0, 0, 1.10, 0.14, 0.20, 'gunmetal', 0.02, n=26)
    tor(0, 0, 1.24, 0.16, 0.04, 'steel', N=30, Q=8)


def rail_ammo():
    for x in (-0.36, 0.0, 0.36):
        cyl(x, 0, 0.72, 0.075, 1.30, 'steel', 0.006, n=22)
        cyl(x, 0, 1.52, 0.075, 0.34, 'm_tungsten', 0, r2=0.004, n=22)
        cyl(x, 0, 0.40, 0.13, 0.30, 'hull_blue', 0.02, n=24)
        cyl(x, 0, 0.62, 0.135, 0.06, 'g_blue', 0, n=24)


def tesla_ammo():
    cyl(0, 0, 0.12, 0.42, 0.20, 'gunmetal', 0.03, n=36)
    cyl(0, 0, 0.62, 0.30, 0.84, 'g_blue', 0, n=36)
    for i in range(6):
        tor(0, 0, 0.30 + i * 0.13, 0.34, 0.035, 'copper_wire', N=40, Q=8)
    cyl(0, 0, 1.12, 0.42, 0.20, 'gunmetal', 0.03, n=36)
    cyl(0, 0, 1.28, 0.14, 0.12, 'brass', 0.01, n=24)


def grenade(x=0, y=0, s=1.0):
    sph(x, y, 0.45 * s, 0.42 * s, 'c_army', (1, 1, 1.12))
    for z in (0.28, 0.45, 0.62):
        tor(x, y, z * s, (0.425 if z == 0.45 else 0.385) * s, 0.018 * s, 'c_black', N=36, Q=6)
    cyl(x, y, 0.96 * s, 0.15 * s, 0.16 * s, 'gunmetal', 0.01, n=22)
    tube([(x, y, 1.05 * s), (x + 0.30 * s, y, 1.0 * s), (x + 0.44 * s, y, 0.62 * s)], 0.045 * s, 'steel')
    tor(x - 0.24 * s, y, 1.02 * s, 0.12 * s, 0.025 * s, 'steel', rot=(PI / 2, 0, 0), N=26, Q=6)


def capsule(m, sign):
    cyl(0, 0, 0.60, 0.34, 0.66, m, 0.0, n=40)
    sph(0, 0, 0.93, 0.34, m)
    sph(0, 0, 0.27, 0.34, 'c_grey')
    tor(0, 0, 0.62, 0.35, 0.05, 'gunmetal', N=40, Q=8)
    f = (PI / 2 - 0.4, 0, 0)
    if sign == 'skull':
        sph(0, -0.33, 0.98, 0.15, 'c_white', (1, 0.6, 1))
        box(0, -0.36, 0.84, 0.15, 0.10, 0.10, 'c_white', 0.02)
        for s in (-1, 1):
            sph(s * 0.060, -0.425, 0.98, 0.042, 'c_black')
    else:
        for i in range(2):
            o = poly([(-0.17, 0.08), (0, -0.09), (0.17, 0.08), (0.17, -0.02), (0, -0.19), (-0.17, -0.02)], 0, 0.04, 'sign_w', 0, rot=f, seg=1)
            o.location = (0, -0.36, 1.06 - i * 0.16)


def cliff_charge():
    cyl(0, 0, 0.50, 0.44, 0.90, 'c_orange', 0.04, n=44)
    for z in (0.22, 0.78):
        tor(0, 0, z, 0.445, 0.035, 'gunmetal', N=44, Q=8)
    flat(((-0.24, 0), (-0.10, 0.20), (0.02, 0.08), (0.12, 0.26), (0.26, 0)), 0, 0.04, 'c_black').rotation_euler = (PI / 2, 0, 0)
    hk.ROOT.children[-1].location = (0, -0.455, 0.40)
    tube([(0, 0, 0.94), (0.10, 0, 1.16), (0.30, -0.06, 1.20), (0.36, -0.10, 1.40)], 0.035, 'c_tan')
    sph(0.36, -0.10, 1.43, 0.085, 'g_yellow')


def land_mine():
    cyl(0, 0, 0.12, 0.76, 0.22, 'c_army', 0.05, n=48)
    cyl(0, 0, 0.28, 0.44, 0.12, 'gunmetal', 0.03, n=40)
    sph(0, 0, 0.36, 0.13, 'g_red')
    for k in range(6):
        a = k * PI / 3
        cyl(0.60 * cos(a), 0.60 * sin(a), 0.25, 0.06, 0.06, 'c_yellow', 0.01, n=18)


def remote(m, sign):
    cham(0, 0, 0.14, 0.86, 1.36, 0.26, 0.14, 'c_black', 0.05)
    box(0, 0.28, 0.28, 0.62, 0.56, 0.03, 'c_grey', 0.01)
    if sign == 'bolt':
        bolt_sign(0, 0.28, 0.31, 0.48, 'g_yellow', 0.03)
    elif sign == 'target':
        tor(0, 0.28, 0.31, 0.18, 0.026, 'g_red', N=36, Q=6)
        box(0, 0.28, 0.31, 0.50, 0.035, 0.02, 'g_red', 0, seg=1)
        box(0, 0.28, 0.31, 0.035, 0.50, 0.02, 'g_red', 0, seg=1)
    else:
        sph(0, 0.28, 0.30, 0.10, 'g_green', (1, 1, 0.4))
        for k in range(6):
            a = k * PI / 3 + PI / 6
            box(0.16 * cos(a), 0.28 + 0.16 * sin(a), 0.31, 0.24, 0.03, 0.02, 'g_green', 0, rot=(0, 0, a), seg=1)
    for i in range(6):
        cyl(-0.22 + (i % 3) * 0.22, -0.22 - (i // 3) * 0.24, 0.29, 0.075, 0.06, m if i % 2 else 'c_white', 0.01, n=20)
    cyl(0.30, 0.84, 0.16, 0.035, 0.42, 'steel', 0.004, axis='y', n=14)
    sph(0.30, 1.06, 0.16, 0.06, m)


def repair_pack():
    box(0, 0, 0.36, 1.40, 0.76, 0.66, 'c_red', 0.05)
    box(0, 0, 0.72, 1.44, 0.80, 0.10, 'gunmetal', 0.02)
    tube([(-0.30, 0, 0.76), (-0.28, 0, 1.02), (0.28, 0, 1.02), (0.30, 0, 0.76)], 0.05, 'gunmetal')
    # wrench on the front wall
    box(0, -0.40, 0.38, 0.60, 0.04, 0.12, 'steel', 0.01, rot=(0, -0.5, 0))
    for s in (-1, 1):
        tor(s * 0.31, -0.40, 0.38 + s * 0.17, 0.105, 0.045, 'steel', rot=(PI / 2, 0, 0), N=26, Q=8)


# ------------------------------------------------------------- weapons: side silhouette, lying on a table
def _grip(x, y, m, h=0.42, w=0.17, lean=0.25):
    box(x, y - h / 2, 0.12, w, h, 0.15, m, 0.03, rot=(0, 0, -lean))


def gun(kind):
    B = lambda x, y, w, h, m='gunmetal', t=0.18, b=0.02: box(x, y, 0.12, w, h, t, m, b)
    R = lambda x, y, r, L, m='gunmetal': cyl(x, y, 0.12, r, L, m, 0.008, axis='x', n=24)
    if kind == 'pistol':
        B(0, 0.12, 1.00, 0.22); B(-0.10, -0.03, 0.70, 0.12, 'c_grey')
        _grip(0.30, 0.0, 'c_brown', 0.56, 0.24)
        tor(-0.02, -0.16, 0.12, 0.11, 0.025, 'gunmetal', N=26, Q=6)
        R(-0.54, 0.12, 0.05, 0.12, 'c_black')
    elif kind == 'smg':
        B(0, 0.06, 0.90, 0.26); R(-0.72, 0.10, 0.055, 0.60, 'c_black'); R(-0.62, 0.10, 0.095, 0.34, 'c_grey')
        _grip(0.32, -0.04, 'c_black', 0.44, 0.18)
        box(-0.12, -0.36, 0.12, 0.17, 0.62, 0.13, 'c_grey', 0.02, rot=(0, 0, 0.12))
        tube([(0.45, 0.10, 0.12), (0.98, 0.10, 0.12), (1.02, -0.18, 0.12)], 0.045, 'steel')
    elif kind in ('shotgun', 'combat'):
        c = kind == 'combat'
        R(-0.62, 0.12, 0.060, 1.40); R(-0.56, -0.02, 0.055, 1.20, 'c_grey')
        B(0.24, 0.05, 0.52, 0.24)
        cyl(-0.52, -0.02, 0.12, 0.100, 0.44, 'c_black' if c else 'c_brown', 0.02, axis='x', n=24)
        if c:
            _grip(0.42, -0.02, 'c_black', 0.42, 0.18); B(0.88, 0.0, 0.62, 0.20, 'c_black')
            cyl(0.06, -0.26, 0.12, 0.24, 0.20, 'c_red', 0.02, n=30)
        else:
            flat(((0.46, 0.14), (0.60, 0.10), (1.30, -0.02), (1.30, -0.34), (1.02, -0.32), (0.56, -0.10), (0.46, -0.08)), 0.12, 0.16, 'c_brown')
    elif kind == 'flamer':
        R(-0.66, 0.08, 0.055, 1.10); cyl(-1.24, 0.08, 0.12, 0.10, 0.16, 'c_black', 0.01, axis='x', n=24)
        B(0.10, 0.06, 0.56, 0.24, 'c_red'); _grip(0.26, -0.04, 'c_black', 0.40, 0.17)
        cyl(0.78, -0.04, 0.16, 0.22, 0.78, 'c_yellow', 0.08, axis='x', n=32)
        tube([(0.40, 0.06, 0.12), (0.30, -0.22, 0.22), (-0.10, -0.26, 0.16), (-0.22, 0.02, 0.12)], 0.035, 'c_black')
        for x, r in ((-1.42, 0.12), (-1.62, 0.16), (-1.84, 0.10)):
            sph(x, 0.09, 0.14, r, 'g_orange' if x < -1.5 else 'g_yellow')
    elif kind == 'launcher':
        R(0, 0.10, 0.19, 1.90, 'c_army'); cyl(1.02, 0.10, 0.12, 0.19, 0.20, 'c_army', 0, axis='x', r2=0.28, n=30)
        cyl(-1.12, 0.10, 0.12, 0.17, 0.46, 'c_red', 0, axis=(0, -PI / 2, 0), r2=0.02, n=30)
        for x in (-0.60, 0.50):
            cyl(x, 0.10, 0.12, 0.205, 0.12, 'c_black', 0.01, axis='x', n=30)
        _grip(-0.12, -0.06, 'c_black', 0.42, 0.17); _grip(0.30, -0.06, 'c_black', 0.36, 0.16)
        B(-0.10, 0.36, 0.34, 0.12, 'c_black')
    elif kind == 'rail':
        for y in (0.20, -0.04):
            B(-0.66, y, 1.60, 0.10, 'factorio_steel_body')
        B(-0.66, 0.08, 1.56, 0.06, 'g_blue', 0.08, 0)
        for i in range(4):
            B(-1.26 + i * 0.36, 0.08, 0.10, 0.42, 'hull_blue', 0.24)
        B(0.40, 0.06, 0.62, 0.38, 'hull_blue', 0.24); _grip(0.42, -0.10, 'c_black', 0.44, 0.18); B(0.94, 0.02, 0.54, 0.22, 'c_black')
    elif kind == 'tesla':
        B(0.16, 0.06, 0.70, 0.32, 'c_purple', 0.24); _grip(0.34, -0.08, 'c_black', 0.44, 0.18)
        cyl(-0.50, 0.08, 0.12, 0.09, 0.70, 'gunmetal', 0.01, axis='x', n=24)
        for i in range(5):
            tor(-0.28 - i * 0.12, 0.08, 0.12, 0.17, 0.036, 'copper_wire', rot=(0, PI / 2, 0), N=30, Q=8)
        sph(-0.98, 0.08, 0.12, 0.15, 'g_blue')
        for s in (-1, 1):
            tube([(-1.08, 0.08 + s * 0.08, 0.14), (-1.24, 0.08 + s * 0.26, 0.14), (-1.32, 0.08 + s * 0.14, 0.14), (-1.54, 0.08 + s * 0.34, 0.14)], 0.022, 'g_blue', smooth=False)


def armor(m, level):
    """Chest armor with pauldrons; the tier is shown by plates, glow and helmet."""
    flat(((-0.50, 0.62), (-0.20, 0.50), (0.20, 0.50), (0.50, 0.62), (0.58, 0.20), (0.46, -0.62), (0.18, -0.74), (-0.18, -0.74), (-0.46, -0.62), (-0.58, 0.20)), 0.16, 0.30, m, 1.0, 0.07)
    for s in (-1, 1):
        sph(s * 0.66, 0.44, 0.18, 0.25, m, (1.0, 0.9, 0.8))
        if level >= 1:
            cham(s * 0.22, 0.14, 0.36, 0.36, 0.42, 0.10, 0.08, 'gunmetal' if level < 3 else m, 0.03)
    if level == 0:
        for y in (0.20, -0.16, -0.50):
            box(0, y, 0.32, 0.90, 0.07, 0.04, 'c_brown', 0.01, seg=1)
    if level >= 1:
        for i in range(3):
            cham(0, -0.22 - i * 0.18, 0.34, 0.62 - i * 0.07, 0.14, 0.08, 0.03, 'gunmetal', 0.02)
    if level >= 2:
        cyl(0, 0.16, 0.42, 0.14, 0.08, 'gunmetal', 0.02, n=30)
        cyl(0, 0.16, 0.47, 0.10, 0.03, ('g_blue', 'g_orange', 'g_green')[min(level, 4) - 2], 0, n=28)
    if level >= 3:
        for s in (-1, 1):
            box(s * 0.40, -0.26, 0.36, 0.07, 0.42, 0.04, 'g_orange' if level == 3 else 'g_green', 0, seg=1)


def mech():
    cham(0, 0, 1.35, 1.00, 0.70, 0.80, 0.16, 'hull_white', 0.06)
    cham(0, -0.10, 1.92, 0.42, 0.40, 0.34, 0.10, 'hull_blue', 0.04)
    box(0, -0.31, 1.94, 0.30, 0.04, 0.10, 'g_blue', 0, seg=1)
    cyl(0, -0.36, 1.40, 0.15, 0.05, 'g_blue', 0, axis='y', n=28)
    for s in (-1, 1):
        sph(s * 0.66, 0, 1.56, 0.29, 'hull_blue')
        _beam((s * 0.70, 0, 1.46), (s * 0.80, -0.20, 0.86), 0.24, 0.24, 'hull_white')
        cham(s * 0.80, -0.26, 0.74, 0.30, 0.34, 0.30, 0.06, 'gunmetal', 0.03)
        _beam((s * 0.28, 0, 0.98), (s * 0.36, -0.08, 0.48), 0.30, 0.30, 'hull_white')
        cham(s * 0.38, -0.10, 0.24, 0.42, 0.62, 0.42, 0.08, 'hull_blue', 0.05)
        cyl(s * 0.30, 0.42, 1.44, 0.16, 0.60, 'gunmetal', 0.03, n=26)


# ------------------------------------------------------------- vehicles
def wheels(xs, ys, r, w=0.22, m='c_black'):
    for x in xs:
        for y in ys:
            cyl(x, y, r, r, w, m, 0.03, axis='x', n=32)
            cyl(x * 1.04, y, r, r * 0.52, w * 1.1, 'steel', 0.02, axis='x', n=26)


def car():
    cham(0, 0, 0.46, 1.10, 2.10, 0.36, 0.14, 'c_orange', 0.06)
    cham(0, 0.10, 0.78, 0.92, 0.86, 0.34, 0.12, 'c_black', 0.05)
    cham(0, 0.12, 0.96, 0.80, 0.68, 0.08, 0.10, 'c_orange', 0.03)
    box(0, -0.74, 0.68, 0.60, 0.50, 0.10, 'gunmetal', 0.03)
    wheels((-0.58, 0.58), (-0.66, 0.70), 0.30)
    for s in (-1, 1):
        sph(s * 0.36, -1.04, 0.50, 0.10, 'lamp_lit')
        cyl(s * 0.10, -0.60, 1.10, 0.04, 0.70, 'gunmetal', 0.006, axis='y', n=16)
    box(0, -1.10, 0.32, 1.12, 0.10, 0.14, 'steel', 0.02)


def tank():
    for s in (-1, 1):
        cham(s * 0.72, 0, 0.36, 0.42, 2.40, 0.64, 0.10, 'c_black', 0.05)
        for i in range(9):
            box(s * 0.72, -1.06 + i * 0.265, 0.70, 0.46, 0.15, 0.06, 'gunmetal', 0.01, seg=1)
        for y in (-0.8, -0.27, 0.27, 0.8):
            cyl(s * 0.94, y, 0.34, 0.22, 0.05, 'c_army', 0.02, axis='x', n=26)
    cham(0, 0, 0.62, 1.12, 2.10, 0.50, 0.14, 'c_army', 0.05)
    cyl(0, 0.16, 1.02, 0.52, 0.40, 'c_army', 0.08, r2=0.44, n=36)
    cyl(0, -0.98, 1.06, 0.095, 1.50, 'factorio_steel_body', 0.01, axis='y', n=26)
    cyl(0, -1.70, 1.06, 0.14, 0.22, 'c_black', 0.01, axis='y', n=26)
    cyl(0.14, 0.24, 1.26, 0.18, 0.08, 'gunmetal', 0.02, n=28)


def wagon(kind):
    box(0, 0, 0.36, 0.90, 2.60, 0.16, 'c_black', 0.02)
    wheels((-0.44, 0.44), (-1.0, -0.66, 0.66, 1.0), 0.20, 0.12, 'gunmetal')
    for s in (-1, 1):
        cyl(0, s * 1.36, 0.36, 0.09, 0.16, 'steel', 0.01, axis='y', n=20)
    if kind == 'loco':
        cham(0, -0.26, 0.86, 0.78, 1.90, 0.76, 0.14, 'c_red', 0.06)
        cham(0, 0.88, 1.06, 0.98, 0.74, 1.16, 0.10, 'c_red', 0.05)
        box(0, 0.50, 1.36, 0.78, 0.04, 0.34, 'g_blue', 0, seg=1)
        box(0.50, 0.88, 1.30, 0.03, 0.44, 0.34, 'g_blue', 0, seg=1)
        for i in range(4):
            cyl(0, -0.90 + i * 0.36, 1.28, 0.12, 0.12, 'c_black', 0.02, n=24)
        box(0, -1.22, 0.70, 0.84, 0.05, 0.20, 'c_yellow', 0.01)
        cyl(0, -1.22, 1.02, 0.14, 0.06, 'lamp_lit', 0, axis='y', n=26)
    elif kind == 'cargo':
        box(0, 0, 0.88, 1.04, 2.44, 0.90, 'c_brown', 0.03)
        box(0, 0, 1.32, 0.88, 2.28, 0.06, 'c_black', 0, seg=1)
        for s in (-1, 1):
            for i in range(7):
                box(s * 0.53, -1.08 + i * 0.36, 0.88, 0.05, 0.07, 0.90, 'gunmetal', 0.01, seg=1)
        for i, m in enumerate(('plank', 'c_grey', 'plank', 'c_grey')):
            box((-1) ** i * 0.12, -0.80 + i * 0.52, 1.36, 0.56, 0.44, 0.34, m, 0.03, rot=(0, 0, 0.1 * (-1) ** i))
    elif kind == 'fluid':
        cyl(0, 0, 0.98, 0.52, 2.30, 'c_grey', 0.12, axis='y', n=44)
        for y in (-0.80, 0.0, 0.80):
            tor(0, y, 0.98, 0.53, 0.040, 'c_yellow', rot=(PI / 2, 0, 0), N=44, Q=8)
        cyl(0, 0.40, 1.54, 0.20, 0.14, 'gunmetal', 0.03, n=28)
        cyl(0, -0.40, 1.54, 0.20, 0.14, 'gunmetal', 0.03, n=28)
    else:
        cham(0, 0.30, 0.80, 1.00, 1.60, 0.60, 0.14, 'c_army', 0.05)
        cyl(0, 0.30, 1.18, 0.42, 0.24, 'gunmetal', 0.03, n=36)
        _beam((0, 0.50, 1.36), (0, -1.70, 1.80), 0.26, 0.26, 'factorio_steel_body')
        cyl(0, -1.72, 1.80, 0.19, 0.30, 'c_black', 0.02, axis=(PI / 2 - 0.2, 0, 0), n=28)
        cham(0, 0.50, 1.40, 0.62, 0.60, 0.42, 0.10, 'c_army', 0.04)


def spider():
    sph(0, 0, 1.20, 0.80, 'c_orange', (1, 1.1, 0.70))
    tor(0, 0, 1.18, 0.81, 0.06, 'gunmetal', N=48, Q=8)
    for s in (-1, 1):
        sph(s * 0.26, -0.78, 1.30, 0.13, 'g_red')
        for i in range(4):
            a = (0.35 + i * 0.80 - 1.57) if s > 0 else (PI - 0.35 - i * 0.80 + 1.57)
            c, d = cos(a), sin(a)
            _beam((0.46 * c, 0.46 * d, 1.20), (1.05 * c, 1.05 * d, 1.70), 0.16, 0.14, 'gunmetal')
            _beam((1.05 * c, 1.05 * d, 1.70), (1.42 * c, 1.42 * d, 0.40), 0.16, 0.08, 'c_orange')
            sph(1.05 * c, 1.05 * d, 1.70, 0.09, 'steel')


# ------------------------------------------------------------- organics
def log():
    for x, y, z in ((-0.30, 0, 0.27), (0.30, 0, 0.27), (0.0, 0, 0.76)):
        cyl(x, y, z, 0.28, 1.60, 'c_brown', 0.02, axis='y', n=28)
        cyl(x, y - 0.805, z, 0.235, 0.02, 'c_tan', 0, axis='y', n=28)
        for r in (0.08, 0.15):
            tor(x, y - 0.815, z, r, 0.010, 'c_brown', rot=(PI / 2, 0, 0), N=26, Q=5)


def raw_fish():
    sph(0, 0, 0.26, 0.5, 'fish', (1.50, 0.62, 0.46))
    flat(((0.60, 0.0), (1.14, 0.42), (1.00, 0.0), (1.14, -0.42)), 0.26, 0.08, 'fish')
    flat(((-0.10, 0.24), (0.36, 0.56), (0.40, 0.18)), 0.26, 0.06, 'fish')
    flat(((-0.05, -0.24), (0.22, -0.48), (0.30, -0.20)), 0.26, 0.06, 'fish')
    sph(-0.48, 0.05, 0.47, 0.075, 'c_white')
    sph(-0.49, 0.045, 0.53, 0.040, 'c_black')
    tube([(-0.28, 0.24, 0.42), (-0.21, 0.0, 0.50), (-0.28, -0.24, 0.42)], 0.020, 'c_black')


def fruit(m, kind):
    if kind == 'yumako':
        sph(0, 0, 0.62, 0.56, m, (1, 1, 1.05))
        for k in range(16):
            a, z = k * 2.4, 0.20 + (k % 8) * 0.115
            q = math.sqrt(max(0.05, 0.56 ** 2 - (z - 0.62) ** 2))
            sph(q * cos(a), q * sin(a), z, 0.075, 'c_yellow')
        cyl(0, 0, 1.24, 0.05, 0.20, 'c_brown', 0.01, n=14)
        _plant(0, 0, 1.18, 1.1, 4)
    else:
        for x, y, z, r in ((0, 0, 0.52, 0.46), (-0.44, -0.10, 0.34, 0.30), (0.42, -0.14, 0.36, 0.32)):
            sph(x, y, z, r, m, (1, 1, 1.15))
            cyl(x, y, z + r * 1.10, r * 0.62, r * 0.34, 'c_brown', 0.03, r2=r * 0.20, n=24)


def bowl(m, topping):
    revolve([(0.004, 0.04), (0.30, 0.04), (0.56, 0.20), (0.74, 0.50), (0.70, 0.54), (0.52, 0.26), (0.004, 0.14)], 'plank', 44)
    sph(0, 0, 0.42, 0.62, m, (1, 1, 0.36))
    for k in range(6):
        a = k * 1.05
        rock(0.32 * cos(a), 0.32 * sin(a), 0.60, 0.12, topping, k + 0.5)


def jelly_cubes():
    for x, y, z, r in ((-0.30, 0.0, 0.26, 0.2), (0.32, 0.06, 0.26, 0.9), (0.02, -0.02, 0.76, 0.5)):
        box(x, y, z, 0.52, 0.52, 0.50, 'l_jelly', 0.10, rot=(0, 0, r), seg=4)


def seeds(m, shape):
    for i, (x, y) in enumerate(((-0.36, 0.26), (0.34, 0.30), (0.0, -0.06), (-0.40, -0.36), (0.42, -0.32))):
        o = sph(0, 0, 0, 0.24, m, shape)
        o.location = (x, y, 0.20)
        o.rotation_euler = (0.3, 0.4, i * 1.3)
        sph(x, y - 0.02, 0.36, 0.06, 'leaf')


def tree_seed():
    sph(0, 0, 0.46, 0.38, 'c_brown', (1, 1, 1.2))
    sph(0, 0, 0.80, 0.36, 'c_tan', (1.08, 1.08, 0.55))
    cyl(0, 0, 1.06, 0.045, 0.22, 'c_brown', 0.01, n=14)
    _plant(0.24, 0, 1.06, 1.1, 3)


def nutrients():
    cyl(0, 0, 0.52, 0.42, 0.90, 'glass_clear', 0.03, n=44)
    cyl(0, 0, 0.44, 0.38, 0.70, 'l_heavy', 0.02, n=44)
    cyl(0, 0, 1.03, 0.45, 0.16, 'c_green', 0.03, n=44)
    box(0, -0.42, 0.48, 0.44, 0.04, 0.36, 'c_paper', 0.01, seg=1)
    o = _leaf_sign(0, -0.45, 0.48, 0.28)


def _leaf_sign(x, y, z, s):
    pts = [(0, -0.6), (0.36, -0.22), (0.40, 0.16), (0, 0.62), (-0.40, 0.16), (-0.36, -0.22)]
    o = poly([(px * s, py * s) for px, py in pts], 0, 0.03, 'leaf', 0.0, rot=(PI / 2, 0.5, 0), seg=1)
    o.location = (x, y, z)
    return o


def bioflux():
    revolve([(0.004, 0.02), (0.44, 0.02), (0.48, 0.12), (0.48, 0.80), (0.30, 1.02), (0.20, 1.08), (0.20, 1.26)], 'glass_clear', 44)
    cyl(0, 0, 0.42, 0.44, 0.70, 'goo', 0.02, n=40)
    cyl(0, 0, 1.30, 0.17, 0.18, 'c_brown', 0.02, n=26)
    for x, z in ((-0.16, 0.40), (0.14, 0.58), (0.05, 0.28)):
        sph(x, -0.40, z, 0.07, 'c_red')


def spoilage():
    rock(0, 0, 0.30, 0.56, 'rot', 2.0, (1.2, 1.0, 0.62), 0.42)
    for i in range(6):
        a = i * 1.05 + 0.3
        rock(0.62 * cos(a), 0.50 * sin(a), 0.16, 0.20, 'mud' if i % 2 else 'rot', i + 1.2, rough=0.4)
    for x, y, z in ((-0.20, -0.44, 0.52), (0.26, -0.30, 0.64), (0.0, 0.10, 0.74)):
        cyl(x, y, z, 0.028, 0.20, 'c_white', 0.005, n=12)
        sph(x, y, z + 0.13, 0.105, 'c_mint', (1, 1, 0.6))


def egg(m, spots, n=1):
    for x, y, r in (((0, 0, 0.50),) if n == 1 else ((-0.34, 0.12, 0.36), (0.36, 0.12, 0.36), (0.0, -0.28, 0.40))):
        sph(x, y, r * 1.22, r, m, (1, 1, 1.25))
        for k in range(7):
            a, z = k * 2.4, r * (0.55 + 0.20 * k)
            q = r * math.sqrt(max(0.02, 1 - ((z - r * 1.22) / (r * 1.25)) ** 2))
            sph(x + q * cos(a), y + q * sin(a), z, r * 0.17, spots)


def bacteria(m):
    """Petri dish with colonies."""
    cyl(0, 0, 0.07, 0.82, 0.12, 'glass_clear', 0.02, n=52)
    cyl(0, 0, 0.12, 0.76, 0.05, 'c_tan', 0.01, n=52)
    tor(0, 0, 0.16, 0.80, 0.045, 'c_white', N=56, Q=8)
    for i in range(11):
        a, q = i * 2.4, 0.12 + 0.052 * i
        sph(q * cos(a), q * sin(a), 0.16, 0.13 - 0.004 * i, m, (1.3, 0.9, 0.6))


def registry():
    from hq_batch_15_24 import build_ore_cluster
    from hq_batch_35_44 import build_iron_stick_icon, build_explosives_icon, build_uranium_ore_icon
    I = lambda fn, turn=0.45, cam=(0, -0.88, 0.80), **k: dict(fn=fn, item=1, iturn=turn, cam=cam, **k)
    F = lambda fn, turn=0.0: I(fn, turn, (0, -1.0, 0.34))       # fluids: front view
    T = lambda fn, turn=0.30: I(fn, turn, (0, -0.62, 1.0))      # flat things: from above
    U = lambda fn, turn=0.35: I(fn, turn, (0, -1.0, 0.52))      # tall things: from the side
    G = lambda k: I(lambda: gun(k), 0.42, (0, -0.42, 1.0))
    B = lambda m: U(lambda: barrel(m), 0.2)
    E = lambda m, fn: I(lambda: equip(m, fn), 0.42, (0, -0.80, 0.90))
    R = {}
    R.update({f: F(lambda m=m, s=s: drop(m, s)) for f, (m, s) in {
        'water': ('fluid_water', None), 'crude-oil': ('fluid_oil', None), 'lubricant': ('fluid_lubricant', None), 'sulfuric-acid': ('l_acid', None),
        'heavy-oil': ('l_heavy', None), 'light-oil': ('l_light', None), 'petroleum-gas': ('l_petro', None), 'ammoniacal-solution': ('l_ammsol', None),
        'ammonia': ('l_ammonia', None), 'fluorine': ('l_fluor', None), 'fluoroketone-cold': ('l_cold', 'snow'), 'fluoroketone-hot': ('l_hot', 'flame'),
        'holmium-solution': ('l_holm', None), 'electrolyte': ('l_electro', 'bolt'), 'lithium-brine': ('l_brine', None),
        'thruster-fuel': ('l_fuel', 'flame'), 'thruster-oxidizer': ('l_oxid', 'ring')}.items()})
    R.update({'steam': F(steam), 'lava': F(lambda: melt_drop('melt')), 'molten-iron': F(lambda: drop('melt_iron')), 'molten-copper': F(lambda: drop('melt_copper')), 'fusion-plasma': F(plasma)})
    glow('melt_iron', (0.90, 0.16, 0.03), 0.95)
    glow('melt_copper', (0.95, 0.34, 0.02), 0.62)
    R['barrel'] = B(None)
    R.update({f'{f}-barrel': B(m) for f, m in {'water': 'fluid_water', 'sulfuric-acid': 'l_acid', 'crude-oil': 'fluid_oil', 'heavy-oil': 'l_heavy', 'light-oil': 'l_light',
              'petroleum-gas': 'l_petro', 'lubricant': 'fluid_lubricant', 'fluoroketone-cold': 'l_cold', 'fluoroketone-hot': 'l_hot'}.items()})
    R.update({f'{p}-science-pack': U(lambda m=m: build_science_flask_icon(m), 0.0) for p, m in {'space': 'sci_white', 'metallurgic': 'sci_metal', 'agricultural': 'sci_agri',
              'electromagnetic': 'sci_em', 'cryogenic': 'sci_cryo', 'promethium': 'sci_prom'}.items()})
    R.update({
        'wood': I(log), 'iron-stick': T(build_iron_stick_icon, 0.0), 'radar': I(radar), 'red-wire': T(lambda: coil_of('batt_red')), 'green-wire': T(lambda: coil_of('c_green')), 'copper-wire': T(lambda: coil_of('copper')),
        'stone-wall': I(wall), 'gate': I(gate), 'train-stop': U(train_stop), 'rail-signal': U(signal), 'rail-chain-signal': U(lambda: signal(True)), 'rail': I(rail_piece, 0.6), 'rail-ramp': I(rail_ramp, -0.7),
        'refined-concrete': I(lambda: slab('concrete_pale', 'tile'), 0.6), 'hazard-concrete': I(lambda: slab('c_black', 'hazard', side='concrete_pale'), 0.6),
        'refined-hazard-concrete': I(lambda: (slab('c_black', 'hazard', side='c_grey'), [hex_bolt(x, y, 0.28, r=0.06, h=0.05, m='steel') for x in (-0.6, 0.6) for y in (-0.6, 0.6)]), 0.6),
        'landfill': I(lambda: (slab('leaf', side='mud'), [rock(x, y, 0.28, 0.13, 'stone_grey', x) for x, y in ((-0.4, 0.3), (0.35, -0.3), (0.3, 0.42))]), 0.6),
        'space-platform-foundation': I(lambda: slab('soot_steel', 'grate', side='hull_white'), 0.6), 'ice-platform': I(lambda: (slab('r_ice', 'tile', side='c_white'), [rock(x, y, 0.32, 0.14, 'c_white', x) for x, y in ((-0.4, 0.4), (0.44, -0.36))]), 0.6),
        'foundation': I(lambda: (slab('m_tungsten', 'tile', side='concrete_pale'), [hex_bolt(x, y, 0.30, r=0.06, h=0.05, m='brass') for x in (-0.36, 0.36) for y in (-0.36, 0.36)]), 0.6),
        'artificial-yumako-soil': I(lambda: soil('soil_y', 'fruit_y', False), 0.6), 'overgrowth-yumako-soil': I(lambda: soil('soil_y', 'fruit_y', True), 0.6),
        'artificial-jellynut-soil': I(lambda: soil('soil_j', 'fruit_j', False), 0.6), 'overgrowth-jellynut-soil': I(lambda: soil('soil_j', 'fruit_j', True), 0.6),
        'uranium-ore': T(build_uranium_ore_icon, 0.0), 'tungsten-ore': T(lambda: build_ore_cluster('r_tungsten', 1.0), 0.0), 'holmium-ore': T(lambda: build_ore_cluster('r_holmium', 1.0), 0.0),
        'calcite': I(lambda: crystals('r_calcite', 8, 1.1)), 'carbon': T(lambda: rocks('r_carbon')), 'ice': I(lambda: crystals('r_ice', 7, 1.3)), 'lithium': T(lambda: rocks('r_lithium', 'c_white')), 'scrap': T(scrap),
        'tungsten-plate': T(lambda: plates('m_tungsten'), 0.78), 'holmium-plate': T(lambda: plates('m_holmium'), 0.78), 'lithium-plate': T(lambda: plates('m_lithium'), 0.78),
        'tungsten-carbide': I(lambda: bar_stack('m_carbide'), 0.7), 'carbon-fiber': I(carbon_fiber), 'superconductor': I(superconductor), 'supercapacitor': U(supercapacitor), 'quantum-processor': T(quantum),
        'nuclear-fuel': U(nuclear_fuel, 0.0), 'depleted-uranium-fuel-cell': U(lambda: fuel_cell('c_black', True)), 'fusion-power-cell': U(lambda: fuel_cell('plasma')),
        'explosives': T(build_explosives_icon, 0.0), 'cliff-explosives': U(cliff_charge, 0.0), 'land-mine': I(land_mine), 'repair-pack': I(repair_pack, 0.25),
        'power-switch': I(power_switch, 0.25), 'programmable-speaker': U(speaker, 0.25), 'display-panel': U(display, 0.25),
        'logistic-robot': U(lambda: robot('c_yellow', 'cargo')), 'construction-robot': U(lambda: robot('c_green', 'claw')),
        'defender-capsule': U(lambda: robot('c_grey', 'gun')), 'distractor-capsule': U(lambda: robot('c_blue', 'gun')), 'destroyer-capsule': U(lambda: robot('c_red', 'gun')),
        'satellite': I(satellite, 0.3), 'space-platform-starter-pack': I(starter_pack), 'capture-robot-rocket': U(lambda: rocket('c_white', 'c_green', claw=True)),
        'metallic-asteroid-chunk': I(lambda: chunk('r_metal', 'copper_ore'), 0.0), 'carbonic-asteroid-chunk': I(lambda: chunk('r_carbon', 'c_grey'), 0.0),
        'oxide-asteroid-chunk': I(lambda: chunk('c_grey', 'r_ice'), 0.0), 'promethium-asteroid-chunk': I(lambda: chunk('r_prom', 'g_red'), 0.0),
        'blueprint': T(lambda: roll('c_blue', 'blue')), 'upgrade-planner': T(lambda: roll('c_green', 'up')), 'deconstruction-planner': T(lambda: roll('c_red', 'x')), 'blueprint-book': T(book, 0.4),
        'discharge-defense-remote': T(lambda: remote('c_yellow', 'bolt'), 0.4), 'artillery-targeting-remote': T(lambda: remote('c_red', 'target'), 0.4), 'spidertron-remote': T(lambda: remote('c_orange', 'spider'), 0.4),
        'solar-panel-equipment': E('c_blue', e_solar), 'fission-reactor-equipment': E('c_green', lambda: e_reactor('g_green')), 'fusion-reactor-equipment': E('fusion_violet', e_fusion),
        'battery-equipment': E('c_orange', lambda: e_battery(1)), 'battery-mk2-equipment': E('c_orange', lambda: e_battery(2)), 'battery-mk3-equipment': E('c_orange', lambda: e_battery(3)),
        'belt-immunity-equipment': E('c_yellow', e_belt), 'exoskeleton-equipment': E('c_grey', e_leg), 'personal-roboport-equipment': E('c_blue', lambda: e_port(False)), 'personal-roboport-mk2-equipment': E('c_blue', lambda: e_port(True)),
        'night-vision-equipment': E('c_green', e_goggles), 'energy-shield-equipment': E('c_cyan', lambda: e_shield(False)), 'energy-shield-mk2-equipment': E('c_purple', lambda: e_shield(True)),
        'personal-laser-defense-equipment': E('c_red', e_laser), 'discharge-defense-equipment': E('c_purple', lambda: bolt_sign(0, 0, 0.32, 1.1, 'g_yellow', 0.14)), 'toolbelt-equipment': E('c_tan', e_belt_tool),
        **{f'{n}-turret': I(lambda k=k: turret(k), 0.6) for n, k in {'gun': 'gun', 'laser': 'laser', 'flamethrower': 'flame', 'artillery': 'artillery', 'railgun': 'rail', 'rocket': 'rocket', 'tesla': 'tesla'}.items()},
        'firearm-magazine': U(lambda: magazine('c_yellow', 'copper')), 'piercing-rounds-magazine': U(lambda: magazine('c_red', 'steel')), 'uranium-rounds-magazine': U(lambda: magazine('c_green', 'g_green')),
        'shotgun-shell': U(lambda: shells('c_red', 'c_white'), 0.0), 'piercing-shotgun-shell': U(lambda: shells('c_blue', 'steel'), 0.0),
        'cannon-shell': U(lambda: cannon('c_grey', 'c_yellow'), 0.0), 'explosive-cannon-shell': U(lambda: cannon('c_red', 'c_yellow', 1), 0.0),
        'uranium-cannon-shell': U(lambda: cannon('c_green', 'g_green'), 0.0), 'explosive-uranium-cannon-shell': U(lambda: cannon('c_green', 'c_red', 1), 0.0),
        'artillery-shell': U(artillery_shell, 0.0), 'rocket': U(lambda: rocket('c_white', 'c_yellow')), 'explosive-rocket': U(lambda: rocket('c_white', 'c_red', 'flame'), 0.0), 'atomic-bomb': U(lambda: rocket('c_yellow', 'c_green', 'nuke', 0.40, 1.1), 0.0),
        'flamethrower-ammo': U(flame_ammo, 0.0), 'railgun-ammo': U(rail_ammo, 0.0), 'tesla-ammo': U(tesla_ammo),
        'grenade': U(grenade, 0.0), 'cluster-grenade': U(lambda: [grenade(x, y, 0.72) for x, y in ((-0.34, 0.14), (0.38, 0.14), (0.0, -0.34))], 0.0),
        'poison-capsule': U(lambda: capsule('c_green', 'skull'), 0.0), 'slowdown-capsule': U(lambda: capsule('c_orange', 'slow'), 0.0),
        'pistol': G('pistol'), 'submachine-gun': G('smg'), 'shotgun': G('shotgun'), 'combat-shotgun': G('combat'), 'flamethrower': G('flamer'), 'rocket-launcher': G('launcher'), 'railgun': G('rail'), 'teslagun': G('tesla'),
        'light-armor': T(lambda: armor('c_tan', 0), 0.0), 'heavy-armor': T(lambda: armor('factorio_steel_body', 1), 0.0), 'modular-armor': T(lambda: armor('c_army', 2), 0.0),
        'power-armor': T(lambda: armor('c_orange', 3), 0.0), 'power-armor-mk2': T(lambda: armor('c_green', 4), 0.0), 'mech-armor': U(mech, 0.3),
        'car': I(car, 0.6), 'tank': I(tank, 0.6), 'locomotive': I(lambda: wagon('loco'), 0.7), 'cargo-wagon': I(lambda: wagon('cargo'), 0.7), 'fluid-wagon': I(lambda: wagon('fluid'), 0.7), 'artillery-wagon': I(lambda: wagon('art'), 0.7), 'spidertron': I(spider, 0.3),
        'raw-fish': T(raw_fish, 0.35), 'yumako': U(lambda: fruit('fruit_y', 'yumako'), 0.0), 'jellynut': U(lambda: fruit('fruit_j', 'nut'), 0.0),
        'yumako-mash': I(lambda: bowl('l_mash', 'fruit_y')), 'jelly': I(jelly_cubes), 'yumako-seed': T(lambda: seeds('fruit_y', (0.7, 1.2, 0.6))), 'jellynut-seed': T(lambda: seeds('fruit_j', (1.0, 1.0, 0.8))), 'tree-seed': U(tree_seed, 0.0),
        'nutrients': U(nutrients, 0.0), 'bioflux': U(bioflux, 0.0), 'spoilage': I(spoilage), 'biter-egg': U(lambda: egg('egg', 'flesh'), 0.0), 'pentapod-egg': U(lambda: egg('c_mint', 'c_purple', 3), 0.0),
        'iron-bacteria': I(lambda: bacteria('iron_ore')), 'copper-bacteria': I(lambda: bacteria('copper_ore')),
    })
    return R
