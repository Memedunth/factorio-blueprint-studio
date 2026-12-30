# Railway on the blueprint: rolling stock in four views, train stop and signals. The renderer draws the track in code.
# Icons of these items are in set_items.py; only sprites here, the front faces north (+y).
import math

import set_items  # materials c_*, g_*
from hq_kit import box, cham, cyl, sph, tor, tube
from set_machines import _beam

PI = math.pi


def _chassis(L):
    box(0, 0, 0.42, 1.10, L - 0.30, 0.18, 'cast_iron', 0.02)
    for y in (-L / 2 + 0.95, L / 2 - 0.95):
        box(0, y, 0.30, 1.36, 1.30, 0.20, 'soot_steel', 0.02)
        for dy in (-0.38, 0.38):
            for s in (-1, 1):
                cyl(s * 0.62, y + dy, 0.28, 0.27, 0.14, 'steel', 0.012, axis='x', n=26)
    for s in (-1, 1):
        cyl(0, s * (L / 2 - 0.02), 0.44, 0.11, 0.30, 'steel', 0.012, axis='y', n=20)
        for x in (-0.44, 0.44):
            cyl(x, s * (L / 2 - 0.08), 0.52, 0.13, 0.12, 'gunmetal', 0.012, axis='y', n=20)


def locomotive():
    """Locomotive: long hood with fans, cab at the back, headlights and bumper at the front."""
    _chassis(5.8)
    cham(0, 0.75, 1.02, 1.28, 3.90, 0.98, 0.18, 'c_red', 0.06)
    box(0, 0.75, 1.52, 0.70, 3.50, 0.06, 'soot_steel', 0.02)
    for y in (-0.55, 0.25, 1.05):
        cyl(0, y, 1.58, 0.31, 0.10, 'cast_iron', 0.02, n=36)
        for a in range(3):
            box(0, y, 1.64, 0.54, 0.08, 0.02, 'steel', 0, rot=(0, 0, a * PI / 3), seg=1)
    for x in (-0.18, 0.18):
        cyl(x, 1.78, 1.66, 0.11, 0.26, 'cast_iron', 0.02, n=24)
    for s in (-1, 1):
        box(s * 0.655, 0.70, 1.02, 0.03, 3.50, 0.13, 'c_yellow', 0, seg=1)
        cyl(s * 0.36, 2.71, 1.06, 0.13, 0.08, 'lamp_lit', 0, axis='y', n=26)
        for i in range(4):
            box(s * 0.66, -0.70 + i * 0.52, 1.24, 0.03, 0.34, 0.20, 'cast_iron', 0, seg=1)
    cham(0, 2.78, 0.44, 1.44, 0.26, 0.42, 0.10, 'c_yellow', 0.03)
    cham(0, -1.86, 1.24, 1.46, 1.26, 1.46, 0.12, 'c_red', 0.05)
    cham(0, -1.86, 2.00, 1.24, 1.02, 0.08, 0.10, 'soot_steel', 0.03)
    box(0, -1.22, 1.62, 1.14, 0.03, 0.36, 'g_blue', 0, seg=1)
    box(0, -2.50, 1.62, 1.10, 0.03, 0.34, 'g_blue', 0, seg=1)
    for s in (-1, 1):
        box(s * 0.735, -1.86, 1.62, 0.03, 0.76, 0.34, 'g_blue', 0, seg=1)


def cargo_wagon():
    """Open wagon with crates: ribbed sides, cargo visible from above."""
    _chassis(5.4)
    box(0, 0, 0.62, 1.44, 5.00, 0.14, 'cast_iron', 0.02)
    for s in (-1, 1):
        box(s * 0.70, 0, 1.04, 0.09, 5.00, 0.84, 'c_brown', 0.02)
        box(0, s * 2.46, 1.04, 1.44, 0.09, 0.84, 'c_brown', 0.02)
        box(s * 0.70, 0, 1.48, 0.15, 5.06, 0.08, 'gunmetal', 0.015)
        box(0, s * 2.46, 1.48, 1.54, 0.15, 0.08, 'gunmetal', 0.015)
        for i in range(9):
            box(s * 0.77, -2.20 + i * 0.55, 1.04, 0.07, 0.10, 0.88, 'gunmetal', 0.01, seg=1)
    for i, (x, m, r) in enumerate((( -0.04, 'plank', 0.05), (0.05, 'c_grey', -0.04), (0.0, 'plank', -0.06), (-0.05, 'c_army', 0.03), (0.04, 'plank', 0.05))):
        y = -1.88 + i * 0.94
        box(x, y, 1.12, 0.98, 0.78, 0.78, m, 0.03, rot=(0, 0, r))
        for q in (-0.24, 0.24):
            box(x + q, y, 1.52, 0.07, 0.80, 0.03, 'soot_steel', 0, rot=(0, 0, r), seg=1)


def fluid_wagon():
    """Tank on a flat wagon: hoops, two hatches, a ladder."""
    _chassis(5.4)
    cyl(0, 0, 1.12, 0.66, 4.70, 'c_grey', 0.20, axis='y', n=52)
    for y in (-1.80, -0.60, 0.60, 1.80):
        tor(0, y, 1.12, 0.665, 0.050, 'c_yellow', rot=(PI / 2, 0, 0), N=52, Q=8)
    box(0, 0, 1.80, 0.34, 3.90, 0.05, 'soot_steel', 0.01)
    for y in (-1.20, 0.0, 1.20):
        cyl(0, y, 1.86, 0.26, 0.16, 'cast_iron', 0.03, n=32)
        cyl(0, y, 1.96, 0.09, 0.08, 'c_red', 0.01, n=20)


def artillery_wagon():
    _chassis(5.4)
    cham(0, 0, 0.92, 1.42, 4.90, 0.66, 0.20, 'c_army', 0.05)
    cyl(0, -0.40, 1.34, 0.64, 0.30, 'gunmetal', 0.04, n=44)
    cham(0, -0.60, 1.62, 1.00, 1.30, 0.56, 0.18, 'c_army', 0.06)
    _beam((0, 0.0, 1.70), (0, 2.55, 2.05), 0.30, 0.30, 'factorio_steel_body')
    cyl(0, 2.60, 2.06, 0.21, 0.36, 'cast_iron', 0.03, axis='y', n=28)


def train_stop(d):
    """Signal post with a plate; the arm with the lamp reaches towards the track (left of the travel direction)."""
    vx, vy = ((-1, 0), (0, 1), (1, 0), (0, -1))[d]
    cham(0, 0, 0.12, 1.10, 1.10, 0.24, 0.20, 'cast_iron', 0.03)
    cyl(0, 0, 1.05, 0.095, 1.80, 'gunmetal', 0.012, n=24)
    _beam((0, 0, 1.90), (vx * 0.92, vy * 0.92, 1.90), 0.12, 0.12, 'gunmetal')
    sph(vx * 0.92, vy * 0.92, 1.78, 0.15, 'g_yellow')
    cham(0, -0.10, 1.40, 1.16, 0.12, 0.72, 0.0, 'c_red', 0.03)
    box(0, -0.175, 1.40, 1.00, 0.03, 0.56, 'sign_w', 0, seg=1)
    box(-0.10, -0.20, 1.36, 0.50, 0.03, 0.18, 'c_black', 0, seg=1)
    box(0.24, -0.20, 1.44, 0.22, 0.03, 0.34, 'c_black', 0, seg=1)
    box(-0.24, -0.20, 1.50, 0.09, 0.03, 0.14, 'c_black', 0, seg=1)
    for x in (-0.24, 0.0, 0.25):
        cyl(x, -0.20, 1.24, 0.07, 0.03, 'c_black', 0, axis='y', n=18)


def signal(chain=False):
    cyl(0, 0, 0.07, 0.30, 0.14, 'cast_iron', 0.02, n=8)
    cyl(0, 0, 0.36, 0.065, 0.50, 'gunmetal', 0.008, n=18)
    cham(0, 0, 0.82, 0.46, 0.32, 0.62, 0.07, 'c_blue' if chain else 'c_black', 0.025)
    for i, m in enumerate(('g_red', 'g_green')):
        cyl(0, -0.17, 0.96 - i * 0.28, 0.115, 0.05, m, 0, axis='y', n=26)
    if chain:
        for i in range(3):
            tor(0.30, -0.05, 1.00 - i * 0.17, 0.095, 0.034, 'steel', rot=(PI / 2, 0, PI / 2 * (i % 2)), N=26, Q=8)


def registry():
    s = lambda fn, size, H, dirs=1: dict(fn=fn, size=size, H=H, dirs=dirs, icon='')
    R = {f'rail-{k}': s(fn, (1.6, L), 2.1, 4) for k, fn, L in (
        ('locomotive', locomotive, 6.0), ('cargo-wagon', cargo_wagon, 5.8), ('fluid-wagon', fluid_wagon, 5.8), ('artillery-wagon', artillery_wagon, 6.0))}
    R.update({f'rail-train-stop-{n}': s(lambda d=d: train_stop(d), (2, 2), 2.1) for d, n in enumerate('nesw')})
    R['rail-rail-signal'] = s(signal, (1, 1), 1.2)
    R['rail-rail-chain-signal'] = s(lambda: signal(True), (1, 1), 1.2)
    return R
