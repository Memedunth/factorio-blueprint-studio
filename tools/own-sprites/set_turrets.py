# Turrets and wall as buildings: icon models from set_items fitted to the map size, barrel to the north.
import math

import hq_kit as hk
from hq_kit import Vector, box, cyl, sph, cham, hex_bolt, tor
from mathutils import Matrix
from set_items import turret

PI = math.pi


def mounted(kind, s=1.0, y=0.0, z=0.0, drop=()):
    """The icon model faces the viewer: turn the barrel north, scale it up and put it in place."""
    before = set(hk.ROOT.children)
    turret(kind)
    m = Matrix.Translation(Vector((0, y, z))) @ Matrix.Rotation(PI, 4, 'Z') @ Matrix.Scale(s, 4)
    for o in [o for o in hk.ROOT.children if o not in before]:
        if any(ms.name.split('.')[0].endswith(d) for ms in o.data.materials if ms for d in drop):
            hk.bpy.data.objects.remove(o, do_unlink=True)
            continue
        o.matrix_basis = m @ o.matrix_basis


def bolted(w, h, r=0.07):
    """Bottom plate with bolts in the corners."""
    cham(0, 0, 0.09, w, h, 0.18, 0.22, 'factorio_steel_body', 0.03)
    for x in (-1, 1):
        for y in (-1, 1):
            hex_bolt(x * (w / 2 - 0.26), y * (h / 2 - 0.26), 0.20, r=r, h=r * 0.8, m='steel')


def gun():
    mounted('gun', 1.02, -0.10)


def laser():
    mounted('laser', 1.06)


def flamethrower():
    bolted(1.86, 2.80)
    mounted('flame', 1.06, 0.36, 0.08, drop=('g_orange', 'g_yellow'))
    # Rear chamber with the fuel pipe running through it
    box(0, -1.0, 0.36, 1.30, 0.62, 0.40, 'cast_iron', 0.05)
    cyl(0, -1.0, 0.62, 0.24, 0.16, 'c_red', 0.03, n=30)


def rocket():
    base = set(hk.ROOT.children)
    mounted('rocket', 1.66)
    # The launcher is raised: rockets stay visible even when the turret faces north
    pivot = Matrix.Translation(Vector((0, 0, 1.45)))
    tilt = pivot @ Matrix.Rotation(math.radians(42), 4, 'X') @ pivot.inverted()
    hk.bpy.context.view_layer.update()
    for o in hk.ROOT.children:
        if o not in base and (o.matrix_basis @ Vector(o.bound_box[6])).z > 1.0:
            o.matrix_basis = tilt @ o.matrix_basis
    for s in (-1, 1):
        cyl(s * 1.06, 0.05, 1.30, 0.34, 0.24, 'gunmetal', 0.03, axis='x', n=34)


def tesla():
    mounted('tesla', 2.10)
    for x in (-1, 1):
        for y in (-1, 1):
            cyl(x * 1.28, y * 1.28, 0.86, 0.17, 0.80, 'c_grey', 0.03, n=26)
            tor(x * 1.28, y * 1.28, 1.02, 0.19, 0.05, 'copper_wire', N=30, Q=8)
            sph(x * 1.28, y * 1.28, 1.34, 0.17, 'steel')


def railgun():
    bolted(2.80, 4.80, 0.10)
    mounted('rail', 1.70, -0.55, 0.10)
    # Capacitors behind the cannon
    for s in (-1, 1):
        for k in range(2):
            cyl(s * 1.02, -1.86 + k * 0.52, 0.62, 0.21, 0.84, 'c_grey', 0.03, n=28)
            cyl(s * 1.02, -1.86 + k * 0.52, 1.07, 0.12, 0.08, 'g_blue', 0, n=22)


def wall():
    """Masonry over the whole tile so that neighboring walls meet without gaps."""
    for z in range(3):
        n = 2
        for i in range(n):
            for j in range(2):
                a, b = (-0.25 + i * 0.5, -0.25 + j * 0.5)
                w, h = (0.485, 0.485)
                if z % 2:
                    a, w = ((-0.32, 0.345) if i == 0 else (0.175, 0.635)) if j else ((-0.175, 0.635) if i == 0 else (0.32, 0.345))
                box(a, b, 0.13 + z * 0.25, w, h, 0.235, 'kiln_stone' if (i + j + z) % 3 else 'stone_grey', 0.04)


def registry():
    d = lambda fn, H, dirs=4, **k: dict(fn=fn, H=H, dirs=dirs, **k)
    return {
        'gun-turret': d(gun, 1.3, mx=0.35), 'laser-turret': d(laser, 1.4, mx=0.2), 'flamethrower-turret': d(flamethrower, 1.4, ports=1),
        'rocket-turret': d(rocket, 2.8), 'tesla-turret': d(tesla, 3.7, dirs=1), 'railgun-turret': d(railgun, 2.4, mx=0.2), 'stone-wall': d(wall, 0.9, dirs=1),
    }
