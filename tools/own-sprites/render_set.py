# Renders the full set: every entity in all rotations and variants, with a separate shadow, plus its icon.
# Usage: blender --background --python render_set.py -- <all|id,id> [part/parts] [icons|sprites] [resume] [cpu]
# cpu — render on 8 CPU threads when another program is using the GPU.
# Writes out/set/raw/<key>.png, .sh.png and <key>.json (frame in tiles); finish-set.mjs finalizes size and paint.
import json
import math
import os
import sys
import time

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import bpy
import hq_kit as hk
from hq_kit import Vector, cyl
import hq_own_icons
import hq_own_plants
import set_logistics
import set_items
import set_machines
import set_rail
import set_turrets

K = 0.68
OUT = os.path.join(HERE, 'out', 'set', 'raw')
os.makedirs(OUT, exist_ok=True)

CAT = {}
for f in ('space-age', 'vanilla-base'):
    with open(os.path.join(HERE, '..', '..', 'packages', 'data', 'src', 'generated', f + '.json'), encoding='utf8') as fh:
        for e in json.load(fh)['entities']:
            CAT[e['id']] = e

REG = {**set_logistics.registry(), **set_machines.registry(), **set_items.registry(), **set_rail.registry()}
# Turrets and wall: a dedicated model on the map, the set_items one on the icon
REG.update({n: {**c, 'icon_cfg': REG[n]} for n, c in set_turrets.registry().items()})


def ports(eid):
    """Pipe stubs where pipes actually connect to the machine (from the catalog)."""
    e = CAT[eid]
    w, h = e['width'], e['height']
    for fb in e.get('fluidBoxes') or []:
        for c in fb['connections']:
            x, y = c['dx'] + 0.5 - w / 2, h / 2 - c['dy'] - 0.5
            vx, vy = set_logistics.WAYS[c['side']]
            ax = 'y' if vy else 'x'
            cyl(x + vx * 0.24, y + vy * 0.24, 0.26, 0.175, 0.50, 'duct_steel', 0.006, axis=ax, n=30)
            cyl(x + vx * 0.44, y + vy * 0.44, 0.26, 0.245, 0.10, 'gunmetal', 0.014, axis=ax, n=30)


def build(cfg, eid, turn=0.0):
    hk.ALIAS.clear()
    hk.ALIAS.update(cfg.get('alias', {}))
    hk.ROOT = bpy.data.objects.new('root', None)
    bpy.context.scene.collection.objects.link(hk.ROOT)
    cfg['fn']()
    if cfg.get('ports') and eid in CAT:
        ports(eid)
    hk.ROOT.rotation_euler = (0, 0, turn)
    hk.ROOT.scale = (-1 if cfg.get('mirror') else 1, 1, cfg.get('zs', 1.0))


def scene(w, h, asp, spp, is_icon):
    s = hk.setup_hq_scene(w, h, asp=asp, spp=spp, is_icon=is_icon)
    if CPU:
        s.cycles.device = 'CPU'
        s.render.threads_mode = 'FIXED'
        s.render.threads = 8
    return s


def size_of(name, cfg):
    if 'size' in cfg:
        return cfg['size']
    e = CAT.get(name)
    return (e['width'], e['height']) if e else (1, 1)


def frame(name, cfg, d):
    w, h = size_of(name, cfg)
    if d % 2:
        w, h = h, w
    if cfg.get('tile'):
        # The projection shifts the wall closing the tile from the north upward: without a margin it would be clipped
        closed = {'right': (0, 1), 'left': (0, 3)}.get(name.rsplit('-', 1)[-1], (1, 3))
        return -w / 2, w / 2, -h / 2, h / 2 + (0.125 if d in closed else 0.0)
    H, mx = cfg.get('H', 1.0), cfg.get('mx', 0.0)
    q = lambda v: math.ceil(v * 8) / 8
    return (-q(w / 2 + 0.15 + mx), q(w / 2 + max(0.15 + mx, 0.20 + H * 0.85)),
            -q(h / 2 + 0.15 + mx), q(h / 2 + H * 0.70 + 0.15 + mx))


def sprite(name, cfg):
    """All rotations of one entity in one scene: materials and the scene are built once."""
    dirs = [d for d in range(cfg.get('dirs', 4)) if not (RESUME and os.path.exists(os.path.join(OUT, f'{name}-{"NESW"[d]}.json')))]
    if not dirs:
        return
    big = max(size_of(name, cfg))
    ppt = 160 if big <= 2 else 128 if big <= 4 else 96 if big <= 6 else 80
    hk.clear()
    s = scene(64, 64, 1.0 / hk.C, 64, False)
    s.render.use_persistent_data = True
    build(cfg, name)
    ground = hk.make_ground(s)
    parts = list(hk.ROOT.children_recursive)
    for d in dirs:
        x0, x1, y0, y1 = frame(name, cfg, d)
        s.render.resolution_x, s.render.resolution_y = round((x1 - x0) * ppt), round((y1 - y0) * ppt)
        hk.ROOT.rotation_euler = (0, 0, -d * math.pi / 2)
        hk.setup_factorio_camera(s, x0, x1, y0, y1)
        path = os.path.join(OUT, f'{name}-{"NESW"[d]}.png')
        shots = [(path, False, 64)] + ([] if cfg.get('flat') else [(path[:-4] + '.sh.png', True, 24)])
        for file, shadow, spp in shots:
            ground.visible_camera = shadow
            ground.is_shadow_catcher = shadow
            for o in parts:
                o.is_holdout = shadow
            s.cycles.samples = spp
            s.render.filepath = file
            bpy.ops.render.render(write_still=True)
        with open(path[:-4] + '.json', 'w') as fh:
            json.dump([x0, -y1, x1 - x0, y1 - y0], fh)


def icon(name, cfg):
    cfg = cfg.get('icon_cfg', cfg)
    iid = cfg.get('icon', name)
    if not iid or (iid not in CAT and not cfg.get('item')):
        return
    path = os.path.join(OUT, f'i-{iid}.png')
    if RESUME and os.path.exists(path):
        return
    hk.clear()
    s = scene(320, 320, 1.0, 64, True)
    build(cfg, iid, cfg.get('iturn', 0.45))
    bpy.context.view_layer.update()
    # Frame to the model's real outline so that the icon fills its cell
    dr = Vector(cfg.get('cam', (0, -0.88, 0.80))).normalized()
    up = Vector((0, dr.z, -dr.y))
    pts = [o.matrix_world @ Vector(c) for o in hk.ROOT.children_recursive if not o.hide_render for c in o.bound_box]
    if cfg.get('tile'):  # the belt runs beyond the tile: keep only the tile itself in the frame
        pts = [Vector((x, y, z)) for x in (-0.62, 0.62) for y in (-0.62, 0.62) for z in (0, 0.2)]
    us, vs = [p.x for p in pts], [p.dot(up) for p in pts]
    cu, cv = (min(us) + max(us)) / 2, (min(vs) + max(vs)) / 2
    scale = max(max(us) - min(us), max(vs) - min(vs)) * 1.06
    hk.setup_icon_camera(s, scale=scale, target=Vector((cu, 0, 0)) + up * cv, direction=dr)
    s.render.filepath = path
    bpy.ops.render.render(write_still=True)


args = sys.argv[sys.argv.index('--') + 1:]
RESUME = 'resume' in args
CPU = 'cpu' in args
only = None if args[0] == 'all' else set(args[0].split(','))
part, parts = next((map(int, a.split('/')) for a in args if '/' in a), (0, 1))
jobs = []
for n, c in REG.items():
    if only and n not in only and c.get('icon') not in only:
        continue
    if 'items' in args and not c.get('item'):
        continue
    if 'icons' not in args and not c.get('item'):
        jobs.append((sprite, n, c))
    if 'sprites' not in args:
        jobs.append((icon, n, c))
t0 = time.time()
mine = jobs[part::parts]
for fn, *a in mine:
    fn(*a)
print(f'DONE {len(mine)} jobs in {time.time() - t0:.0f}s', flush=True)
