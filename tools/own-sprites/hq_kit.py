# High-detail Factorio-grade pre-rendered 3D hand-painted industrial PBR kit for Blender 5.2+ Cycles.
import bpy
import bmesh
import math
import os
from mathutils import Vector

# Factorio-inspired orthographic camera ratio:
# Strong building height & sloped armor readability while pixel_aspect_x = 1 / C
# keeps every 1x1 ground tile an exact square.
K = 0.68
TH = math.atan(K)
C = math.cos(TH)

_mats = {}
ROOT = None


# Clean rust-free materials added by separate model files (format as in clean_pal)
CLEAN_EXTRA = {}
# Self-luminous materials with no surface color of their own: the sun does not wash out the glow. id: (r, g, b, strength)
GLOW_EXTRA = {}
# Material replacement while building a model: belt and inserter tiers differ only in paint
SCI_EXTRA = {}  # liquid in a flask: (bottom, middle, top)
LIQ_EXTRA = {}  # drop of liquid: (edge, middle, glow)
ALIAS = {}


def srgb(h):
    h = h.lstrip('#')
    f = lambda c: (c / 12.92 if c <= 0.04045 else ((c + 0.055) / 1.055) ** 2.4)
    return tuple(f(int(h[i:i + 2], 16) / 255.0) for i in (0, 2, 4)) + (1.0,)


# Palette: hex, metallic, roughness, emission, is_paint, wear_scale, grime_scale, brush_scale
PALETTE = {
    'cast_iron':           ('#34302d', 0.64, 0.62, 0.0, False, 0.56, 0.88, (7.0, 7.0, 7.0)),
    'rust_iron':           ('#6e513a', 0.58, 0.60, 0.0, False, 0.72, 0.84, (8.0, 8.0, 8.0)),
    'aged_bronze':         ('#8e6e44', 0.74, 0.48, 0.0, False, 0.68, 0.74, (9.0, 9.0, 9.0)),
    'gunmetal':            ('#4b4846', 0.78, 0.48, 0.0, False, 0.66, 0.76, (8.0, 8.0, 8.0)),
    'duct_steel':          ('#90969c', 0.86, 0.38, 0.0, False, 0.68, 0.66, (11.0, 11.0, 11.0)),
    'oily_steel':          ('#6b6e72', 0.82, 0.42, 0.0, False, 0.72, 0.66, (11.0, 11.0, 11.0)),
    'steel':               ('#94989c', 0.90, 0.34, 0.0, False, 0.56, 0.48, (12.0, 12.0, 12.0)),
    'chrome':              ('#b2b8be', 0.94, 0.22, 0.0, False, 0.28, 0.26, (14.0, 14.0, 14.0)),
    'paint_blue':          ('#2c6288', 0.14, 0.58, 0.0, True,  0.92, 0.88, (5.5, 5.5, 5.5)),
    'paint_blue_dark':     ('#1e435e', 0.18, 0.62, 0.0, True,  0.80, 0.90, (6.0, 6.0, 6.0)),
    'slate_teal':          ('#4b6668', 0.22, 0.58, 0.0, True,  0.92, 0.88, (5.5, 5.5, 5.5)),
    'slate_steel_blue':    ('#748b9e', 0.30, 0.54, 0.0, True,  0.90, 0.80, (5.5, 5.5, 5.5)),
    'valve_red':           ('#a63826', 0.12, 0.56, 0.0, True,  0.85, 0.72, (7.0, 7.0, 7.0)),
    'copper':              ('#ac5d32', 0.88, 0.38, 0.0, False, 0.64, 0.56, (10.0, 10.0, 10.0)),
    'brass':               ('#bc8c34', 0.88, 0.36, 0.0, False, 0.64, 0.52, (10.0, 10.0, 10.0)),
    'hazard_yellow':       ('#c48818', 0.06, 0.58, 0.0, True,  0.76, 0.80, (8.0, 8.0, 8.0)),
    'hazard_black':        ('#1d1b18', 0.08, 0.66, 0.0, True,  0.42, 0.74, (8.0, 8.0, 8.0)),
    'rubber':              ('#1c1917', 0.00, 0.82, 0.0, False, 0.15, 0.58, (14.0, 14.0, 14.0)),
    'pit_dark':            ('#161210', 0.25, 0.80, 0.0, False, 0.12, 0.88, (8.0, 8.0, 8.0)),
    'furnace_void':        ('#070606', 0.05, 0.95, 0.0, False, 0.00, 0.95, (8.0, 8.0, 8.0)),
    'soot_steel':          ('#2c2b29', 0.74, 0.58, 0.0, False, 0.62, 0.92, (8.0, 8.0, 8.0)),
    'blast_pipe':          ('#c2b798', 0.88, 0.34, 0.0, False, 0.60, 0.52, (11.0, 11.0, 11.0)),
    'pcb_green':           ('#117d18', 0.04, 0.38, 0.0, False, 0.18, 0.38, (14.0, 14.0, 14.0)),
    'pcb_red':             ('#9c1210', 0.04, 0.52, 0.0, False, 0.18, 0.38, (14.0, 14.0, 14.0)),
    'pcb_blue':            ('#0f3e9c', 0.04, 0.52, 0.0, False, 0.18, 0.38, (14.0, 14.0, 14.0)),
    'trace_gold':          ('#d49022', 0.96, 0.24, 0.0, False, 0.35, 0.22, (12.0, 12.0, 12.0)),
    'belt_tread':          ('#3b3834', 0.45, 0.62, 0.0, False, 0.58, 0.76, (14.0, 4.0, 10.0)),
    'belt_yellow':         ('#dba018', 0.10, 0.50, 0.0, True,  0.82, 0.68, (8.0, 8.0, 8.0)),
    'inserter_blue':       ('#206ba8', 0.18, 0.50, 0.0, True,  0.78, 0.68, (8.0, 8.0, 8.0)),
    'forged_gear_iron':    ('#6d7278', 0.90, 0.34, 0.0, False, 0.65, 0.58, (14.0, 14.0, 14.0)),
    'steel_beam':          ('#8b9198', 0.92, 0.32, 0.0, False, 0.60, 0.54, (16.0, 4.0, 10.0)),
    'copper_wire':         ('#d47240', 0.95, 0.24, 0.0, False, 0.40, 0.26, (14.0, 14.0, 14.0)),
    'plastic_white':       ('#d8dad6', 0.00, 0.36, 0.0, False, 0.18, 0.25, (10.0, 10.0, 10.0)),
    'sulfur_crystal':      ('#e8d618', 0.05, 0.18, 0.0, False, 0.30, 0.22, (10.0, 10.0, 10.0)),
    'ceramic_brown':       ('#7c3d22', 0.00, 0.24, 0.0, False, 0.20, 0.36, (10.0, 10.0, 10.0)),
    'batt_red':            ('#c91c18', 0.02, 0.35, 0.0, False, 0.18, 0.24, (10.0, 10.0, 10.0)),
    'batt_blue':           ('#1c6ad4', 0.02, 0.35, 0.0, False, 0.18, 0.24, (10.0, 10.0, 10.0)),
    'glass_clear':         ('#d8eef8', 0.00, 0.04, 0.0, False, 0.00, 0.00, (1.0, 1.0, 1.0)),
    'flask_rim':           ('#d8e2ea', 0.32, 0.10, 0.0, False, 0.00, 0.00, (1.0, 1.0, 1.0)),
    'sci_red':             ('#9e0806', 0.00, 0.08, 0.22, False, 0.00, 0.00, (1.0, 1.0, 1.0)),
    'sci_green':           ('#0aa816', 0.00, 0.08, 0.22, False, 0.00, 0.00, (1.0, 1.0, 1.0)),
    'chem_cyan':           ('#24c4d8', 0.00, 0.14, 0.70, False, 0.00, 0.00, (1.0, 1.0, 1.0)),
    'chem_amber':          ('#d87e14', 0.00, 0.14, 0.55, False, 0.00, 0.00, (1.0, 1.0, 1.0)),
    'lab_cyan':            ('#38d8ff', 0.00, 0.15, 2.80, False, 0.00, 0.00, (1.0, 1.0, 1.0)),
    'flame_orange':        ('#ff7a14', 0.00, 0.30, 4.00, False, 0.00, 0.00, (1.0, 1.0, 1.0)),
    'ember_deep':          ('#8f2206', 0.10, 0.60, 0.75, False, 0.00, 0.00, (1.0, 1.0, 1.0)),
    'heat_coil':           ('#b83412', 0.35, 0.42, 1.35, False, 0.00, 0.00, (1.0, 1.0, 1.0)),
    'forged_iron_plate':   ('#7b8086', 0.90, 0.34, 0.0, False, 0.55, 0.35, (32.0, 2.5, 12.0)),
    'forged_copper_plate': ('#c96d3f', 0.90, 0.34, 0.0, False, 0.55, 0.35, (32.0, 2.5, 12.0)),
    'stone_grey':          ('#7a766c', 0.02, 0.86, 0.0, False, 0.42, 0.72, (7.0, 7.0, 7.0)),
    'stone_tan':           ('#9a8966', 0.02, 0.84, 0.0, False, 0.44, 0.68, (7.0, 7.0, 7.0)),
    'iron_ore':            ('#5a7a96', 0.58, 0.46, 0.0, False, 0.66, 0.56, (10.0, 10.0, 10.0)),
    'copper_ore':          ('#b85626', 0.64, 0.42, 0.0, False, 0.64, 0.50, (10.0, 10.0, 10.0)),
    'coal_black':          ('#282624', 0.14, 0.54, 0.0, False, 0.48, 0.60, (10.0, 10.0, 10.0)),
    'solid_fuel_dark':     ('#242628', 0.04, 0.58, 0.0, False, 0.14, 0.24, (6.0, 6.0, 6.0)),
    'solar_cell_blue':     ('#132d59', 0.24, 0.18, 0.0, False, 0.32, 0.22, (14.0, 14.0, 14.0)),
    'lds_champagne':       ('#9c6028', 0.90, 0.30, 0.0, False, 0.50, 0.42, (12.0, 12.0, 12.0)),
    'fuel_amber_glow':     ('#d86804', 0.00, 0.14, 0.42, False, 0.00, 0.00, (1.0, 1.0, 1.0)),
    'acc_cyan':            ('#2cb8f0', 0.00, 0.16, 1.45, False, 0.00, 0.00, (1.0, 1.0, 1.0)),
    'factorio_olive_iron': ('#6a725a', 0.42, 0.54, 0.0, True,  0.72, 0.76, (8.0, 8.0, 8.0)),
    'factorio_steel_body': ('#767b80', 0.80, 0.40, 0.0, False, 0.62, 0.56, (10.0, 10.0, 10.0)),
    'factorio_ochre_paint':('#a48a2a', 0.14, 0.56, 0.0, True,  0.78, 0.76, (7.0, 7.0, 7.0)),
    'factorio_bronze_dark':('#6e4e3a', 0.72, 0.46, 0.0, False, 0.62, 0.72, (9.0, 9.0, 9.0)),
    'stone_kiln_dark':     ('#4c4a44', 0.02, 0.88, 0.0, False, 0.34, 0.80, (7.0, 7.0, 7.0)),
    'stone_kiln_moss':     ('#867924', 0.02, 0.86, 0.0, False, 0.34, 0.78, (7.0, 7.0, 7.0)),
    'sci_cyan':            ('#0aa4d8', 0.00, 0.08, 0.24, False, 0.00, 0.00, (1.0, 1.0, 1.0)),
    'sci_grey':            ('#2c3240', 0.00, 0.12, 0.06, False, 0.00, 0.00, (1.0, 1.0, 1.0)),
    'sci_purple':          ('#8e14cc', 0.00, 0.08, 0.24, False, 0.00, 0.00, (1.0, 1.0, 1.0)),
    'sci_yellow':          ('#cca006', 0.00, 0.08, 0.22, False, 0.00, 0.00, (1.0, 1.0, 1.0)),
    'uranium_235_glow':    ('#3ce814', 0.00, 0.36, 0.55, False, 0.00, 0.00, (1.0, 1.0, 1.0)),
    'uranium_238_rock':    ('#20481e', 0.06, 0.72, 0.0, False, 0.20, 0.52, (8.0, 8.0, 8.0)),
    'uranium_glow':        ('#38f018', 0.00, 0.18, 1.35, False, 0.00, 0.00, (1.0, 1.0, 1.0)),
    'pumpjack_green':      ('#5e8024', 0.24, 0.56, 0.0, True,  0.72, 0.78, (8.0, 8.0, 8.0)),
    'reactor_ivory':       ('#a8ac8c', 0.36, 0.52, 0.0, True,  0.68, 0.74, (8.0, 8.0, 8.0)),
    'exchanger_maroon':    ('#58241c', 0.48, 0.54, 0.0, False, 0.54, 0.76, (9.0, 9.0, 9.0)),
    'wood_pole':           ('#6c5036', 0.00, 0.82, 0.0, False, 0.26, 0.52, (4.0, 4.0, 14.0)),
    'mod_blue':            ('#2c78b4', 0.22, 0.46, 0.0, True,  0.54, 0.42, (9.0, 9.0, 9.0)),
    'mod_red':             ('#b4462a', 0.22, 0.46, 0.0, True,  0.54, 0.42, (9.0, 9.0, 9.0)),
    'mod_green':           ('#4c9430', 0.22, 0.46, 0.0, True,  0.54, 0.42, (9.0, 9.0, 9.0)),
    'bulb_cyan_lit':       ('#1ae2ff', 0.00, 0.12, 0.85, False, 0.00, 0.00, (1.0, 1.0, 1.0)),
    'bulb_cyan_off':       ('#0a5868', 0.00, 0.16, 0.0, False, 0.00, 0.00, (1.0, 1.0, 1.0)),
    'bulb_yellow_lit':     ('#ffd40a', 0.00, 0.12, 0.72, False, 0.00, 0.00, (1.0, 1.0, 1.0)),
    'bulb_red_off':        ('#7a220c', 0.00, 0.16, 0.0, False, 0.00, 0.00, (1.0, 1.0, 1.0)),
    'bulb_green_lit':      ('#32ff1c', 0.00, 0.12, 0.75, False, 0.00, 0.00, (1.0, 1.0, 1.0)),
    'bulb_green_off':      ('#145618', 0.00, 0.16, 0.0, False, 0.00, 0.00, (1.0, 1.0, 1.0)),
    'sci_white':           ('#dce2ea', 0.00, 0.08, 0.28, False, 0.00, 0.00, (1.0, 1.0, 1.0)),
    'combinator_red':      ('#a8241c', 0.20, 0.52, 0.0, True,  0.70, 0.72, (8.0, 8.0, 8.0)),
    'combinator_blue':     ('#3a769c', 0.22, 0.50, 0.0, True,  0.70, 0.72, (8.0, 8.0, 8.0)),
    'combinator_yellow':   ('#c09220', 0.18, 0.52, 0.0, True,  0.70, 0.72, (8.0, 8.0, 8.0)),
    'combinator_green':    ('#2e8c5c', 0.20, 0.52, 0.0, True,  0.70, 0.72, (8.0, 8.0, 8.0)),
    'foundry_terracotta':  ('#a6421e', 0.34, 0.54, 0.0, True,  0.74, 0.78, (8.0, 8.0, 8.0)),
    'em_blue':             ('#3a66a4', 0.32, 0.44, 0.0, True,  0.64, 0.66, (9.0, 9.0, 9.0)),
    'em_white':            ('#b8bcc4', 0.28, 0.42, 0.0, True,  0.54, 0.58, (9.0, 9.0, 9.0)),
    'cryo_ice_teal':       ('#62a4ae', 0.28, 0.48, 0.0, True,  0.68, 0.68, (8.0, 8.0, 8.0)),
    'concrete_grey':       ('#8a8e92', 0.02, 0.84, 0.0, False, 0.42, 0.68, (7.0, 7.0, 7.0)),
    'dynamite_red':        ('#cf3012', 0.02, 0.42, 0.0, False, 0.22, 0.34, (10.0, 10.0, 10.0)),
    'molten_glow':         ('#ff6a08', 0.00, 0.20, 1.40, False, 0.00, 0.00, (1.0, 1.0, 1.0)),
    'fluid_water':         ('#0c7a98', 0.00, 0.10, 0.0, False, 0.00, 0.00, (1.0, 1.0, 1.0)),
    'fluid_oil':           ('#121316', 0.00, 0.08, 0.0, False, 0.00, 0.00, (1.0, 1.0, 1.0)),
    'fluid_lubricant':     ('#229214', 0.00, 0.10, 0.0, False, 0.00, 0.00, (1.0, 1.0, 1.0)),
    'uranium_ore_chunk':   ('#4ad414', 0.04, 0.56, 0.35, False, 0.25, 0.50, (8.0, 8.0, 8.0)),
}

FORGED_PLATE_PALETTES = {
    'forged_iron_plate': dict(
        dark='#414449',
        mid='#8e9399',
        hi='#d4d8dc',
        rim='#f2f4f7',
        fleck='#2a2826',
        ao='#1b1a18',
        sheen_mix=0.36,
        bump_str=0.28,
        met_base=0.92,
    ),
    'forged_copper_plate': dict(
        dark='#632b16',
        mid='#b85f34',
        hi='#e48d59',
        rim='#ffdfb8',
        fleck='#3c180b',
        ao='#1f0c05',
        sheen_mix=0.22,
        bump_str=0.24,
        met_base=0.94,
        fleck_mix=0.18,
    ),
}


def clear():
    global _mats, ROOT
    bpy.ops.wm.read_factory_settings(use_empty=True)
    _mats = {}
    ROOT = None


def nd(t, k, **kw):
    n = t.nodes.new(k)
    for a, v in kw.items():
        setattr(n, a, v)
    return n


def _build_forged_plate_shader(t, b, L, pal):
    """Painterly forged metal slab shader supporting iron & copper:
    crossed painterly mill brushing + sharp 4-lobe radial sheen + hammered Voronoi mottling +
    dark oxidized edges + crisp bright chamfer rim highlights.
    """
    tc = nd(t, 'ShaderNodeTexCoord').outputs['Object']

    def M(op, a, b_=None, c=None, clamp=False):
        n = nd(t, 'ShaderNodeMath', operation=op)
        n.use_clamp = clamp
        for i, v in enumerate((a, b_, c)):
            if v is None:
                continue
            if isinstance(v, (int, float)):
                n.inputs[i].default_value = v
            else:
                L(v, n.inputs[i])
        return n.outputs[0]

    def ST(v, a, b_):
        n = nd(t, 'ShaderNodeMapRange', interpolation_type='SMOOTHSTEP')
        L(v, n.inputs[0])
        n.inputs[1].default_value = a
        n.inputs[2].default_value = b_
        return n.outputs[0]

    def MX(f, a, b_):
        n = nd(t, 'ShaderNodeMix', data_type='RGBA')
        for i, v in ((0, f), (6, a), (7, b_)):
            if isinstance(v, (tuple, int, float)):
                n.inputs[i].default_value = v
            else:
                L(v, n.inputs[i])
        return n.outputs[2]

    def NZ(sc, det=8, vec=None, rough=0.68):
        n = nd(t, 'ShaderNodeTexNoise', noise_dimensions='3D')
        n.inputs['Scale'].default_value = sc
        n.inputs['Detail'].default_value = det
        n.inputs['Roughness'].default_value = rough
        L(vec or tc, n.inputs['Vector'])
        return n.outputs[0]

    # Painterly crossed directional mill brush strokes
    mp1 = nd(t, 'ShaderNodeMapping')
    L(tc, mp1.inputs[0])
    mp1.inputs['Scale'].default_value = (38.0, 2.6, 12.0)
    mp1.inputs['Rotation'].default_value = (0.0, 0.0, 0.78)
    brush_a = NZ(2.6, 10, vec=mp1.outputs[0], rough=0.76)

    mp2 = nd(t, 'ShaderNodeMapping')
    L(tc, mp2.inputs[0])
    mp2.inputs['Scale'].default_value = (2.6, 38.0, 12.0)
    mp2.inputs['Rotation'].default_value = (0.0, 0.0, -0.78)
    brush_b = NZ(2.8, 9, vec=mp2.outputs[0], rough=0.72)

    brush_mix = M('MULTIPLY_ADD', brush_a, 0.60, M('MULTIPLY', brush_b, 0.40), clamp=True)

    # Soft subtle radial metallic sheen (silky brushed gleam, NOT hard pinwheel wedges!)
    sep = nd(t, 'ShaderNodeSeparateXYZ')
    L(tc, sep.inputs[0])
    ang = M('ARCTAN2', sep.outputs['Y'], sep.outputs['X'])
    lobe = M('ABSOLUTE', M('SINE', M('MULTIPLY_ADD', ang, 2.0, 0.42)))
    sharp_sheen = ST(lobe, 0.05, 0.98)
    rad_dist = nd(t, 'ShaderNodeVectorMath', operation='LENGTH')
    L(tc, rad_dist.inputs[0])
    sheen_mask = M('MULTIPLY', sharp_sheen, ST(rad_dist.outputs['Value'], 0.04, 0.98), clamp=True)

    # Painterly hammered Voronoi mottling + fine brush grain
    vor = nd(t, 'ShaderNodeTexVoronoi')
    vor.feature = 'F1'
    vor.inputs['Scale'].default_value = 8.5
    vor.inputs['Randomness'].default_value = 0.88
    L(tc, vor.inputs['Vector'])

    mottle = NZ(5.6, 10, rough=0.76)
    fine = NZ(28.0, 9, rough=0.80)
    paint_grain = M(
        'MULTIPLY_ADD', brush_mix, 0.48,
        M('MULTIPLY_ADD', vor.outputs['Distance'], 0.18, M('MULTIPLY_ADD', mottle, 0.18, M('MULTIPLY', fine, 0.16))),
        clamp=True,
    )

    # Crisp chamfer bevel edge highlight
    geo = nd(t, 'ShaderNodeNewGeometry')
    bev = nd(t, 'ShaderNodeBevel', samples=8)
    bev.inputs['Radius'].default_value = 0.028
    dt = nd(t, 'ShaderNodeVectorMath', operation='DOT_PRODUCT')
    L(geo.outputs['Normal'], dt.inputs[0])
    L(bev.outputs[0], dt.inputs[1])
    edge = M('MULTIPLY', M('SUBTRACT', 1.0, dt.outputs['Value'], clamp=True), 23.0, clamp=True)
    edge_worn = ST(M('ADD', edge, M('MULTIPLY', fine, 0.45)), 0.70, 1.12)

    aon = nd(t, 'ShaderNodeAmbientOcclusion', samples=12)
    aon.inputs['Distance'].default_value = 0.28
    occ = M('SUBTRACT', 1.0, aon.outputs['AO'], clamp=True)

    col_dark = srgb(pal['dark'])
    col_mid = srgb(pal['mid'])
    col_hi = srgb(pal['hi'])
    col_rim = srgb(pal['rim'])
    col_fleck = srgb(pal['fleck'])
    col_ao = srgb(pal['ao'])

    c_base = MX(ST(paint_grain, 0.24, 0.74), col_dark, col_mid)
    c_sheen = MX(M('MULTIPLY', sheen_mask, pal['sheen_mix']), c_base, col_hi)
    # Warm-dark oxidized patina flecks & stronger outer border contrast
    edge_patina = M('MULTIPLY', ST(rad_dist.outputs['Value'], 0.56, 1.05), ST(mottle, 0.42, 0.72), clamp=True)
    flecks = M('MAXIMUM', ST(mottle, 0.62, 0.80), M('MULTIPLY', edge_patina, 0.72))
    c_ox = MX(M('MULTIPLY', flecks, pal.get('fleck_mix', 0.48)), c_sheen, col_fleck)
    c_ao = MX(M('MULTIPLY', occ, 0.80), c_ox, col_ao)

    # Subtle grazing-angle rim shading so lower sides read with rich illustrated contrast
    lw = nd(t, 'ShaderNodeLayerWeight')
    lw.inputs['Blend'].default_value = 0.28
    rim_dark = M('POWER', lw.outputs['Facing'], 3.0, clamp=True)
    c_rim_shaded = MX(M('MULTIPLY', rim_dark, 0.26), c_ao, col_ao)
    c_final = MX(M('MULTIPLY', edge_worn, 0.84), c_rim_shaded, col_rim)
    L(c_final, b.inputs['Base Color'])

    met = M('SUBTRACT', pal['met_base'], M('MULTIPLY', M('MAXIMUM', flecks, occ), 0.30), clamp=True)
    L(met, b.inputs['Metallic'])

    r_base = M('MULTIPLY_ADD', paint_grain, 0.26, 0.22)
    r_sheen = M('SUBTRACT', r_base, M('MULTIPLY', sheen_mask, 0.08))
    r_edge = M('SUBTRACT', r_sheen, M('MULTIPLY', edge_worn, 0.10))
    r_final = M('ADD', r_edge, M('MULTIPLY', flecks, 0.14), clamp=True)
    L(r_final, b.inputs['Roughness'])

    bp_h = M('MULTIPLY_ADD', brush_mix, 0.56, M('MULTIPLY_ADD', vor.outputs['Distance'], 0.20, M('MULTIPLY', fine, 0.24)))
    bp = nd(t, 'ShaderNodeBump')
    bp.inputs['Strength'].default_value = pal['bump_str']
    bp.inputs['Distance'].default_value = 0.018
    L(bp_h, bp.inputs['Height'])
    L(bp.outputs[0], b.inputs['Normal'])


def hq_mat(name):
    name = ALIAS.get(name, name)
    if name in _mats:
        return _mats[name]
    hx, me, ro, em, is_paint, wear_sc, grime_sc, brush_sc = PALETTE[name]
    col = srgb(hx)
    m = bpy.data.materials.new(name)
    m.use_nodes = True
    t = m.node_tree
    t.nodes.clear()
    L = t.links.new

    out = nd(t, 'ShaderNodeOutputMaterial')
    b = nd(t, 'ShaderNodeBsdfPrincipled')
    L(b.outputs[0], out.inputs[0])
    b.inputs['Base Color'].default_value = col
    b.inputs['Metallic'].default_value = me
    b.inputs['Roughness'].default_value = ro

    if name in GLOW_EXTRA:
        r, g, bl, power = GLOW_EXTRA[name]
        b.inputs['Base Color'].default_value = (0.01, 0.01, 0.01, 1.0)
        b.inputs['Metallic'].default_value = 0.0
        b.inputs['Roughness'].default_value = 0.70
        b.inputs['Specular IOR Level'].default_value = 0.05
        b.inputs['Emission Color'].default_value = (r, g, bl, 1.0)
        b.inputs['Emission Strength'].default_value = power
        if name.startswith('melt'):  # dark crust and light veins of the melt
            nz = nd(t, 'ShaderNodeTexNoise', noise_dimensions='3D')
            nz.inputs['Scale'].default_value = 1.7
            nz.inputs['Detail'].default_value = 3
            nz.inputs['Distortion'].default_value = 0.4
            L(nd(t, 'ShaderNodeTexCoord').outputs['Object'], nz.inputs['Vector'])
            ramp = nd(t, 'ShaderNodeValToRGB')
            e = ramp.color_ramp.elements
            e[0].position, e[0].color = 0.28, (r * 0.72, g * 0.50, 0.0, 1.0)
            e[1].position, e[1].color = 0.66, (1.0, min(1.0, g * 1.9 + 0.08), bl + 0.02, 1.0)
            mid = e.new(0.48)
            mid.color = (r, g, bl, 1.0)
            L(nz.outputs[0], ramp.inputs['Fac'])
            L(ramp.outputs['Color'], b.inputs['Emission Color'])
        _mats[name] = m
        return m

    if name in FORGED_PLATE_PALETTES:
        _build_forged_plate_shader(t, b, L, FORGED_PLATE_PALETTES[name])
        _mats[name] = m
        return m

    if name == 'furnace_void':
        b.inputs['Base Color'].default_value = (0.004, 0.004, 0.004, 1.0)
        b.inputs['Metallic'].default_value = 0.0
        b.inputs['Roughness'].default_value = 1.0
        try:
            b.inputs['Specular IOR Level'].default_value = 0.0
        except KeyError:
            pass
        _mats[name] = m
        return m

    if name == 'glass_clear':
        b.inputs['Base Color'].default_value = srgb('#e6f4fc')
        b.inputs['Metallic'].default_value = 0.0
        b.inputs['Roughness'].default_value = 0.04
        try:
            b.inputs['Transmission Weight'].default_value = 0.90
            b.inputs['IOR'].default_value = 1.48
            b.inputs['Alpha'].default_value = 0.38
            b.inputs['Coat Weight'].default_value = 0.65
            b.inputs['Coat Roughness'].default_value = 0.03
        except KeyError:
            pass
        _mats[name] = m
        return m

    if name == 'flask_rim':
        b.inputs['Base Color'].default_value = srgb('#d8e2ea')
        b.inputs['Metallic'].default_value = 0.32
        b.inputs['Roughness'].default_value = 0.10
        try:
            b.inputs['Coat Weight'].default_value = 0.90
            b.inputs['Coat Roughness'].default_value = 0.04
        except KeyError:
            pass
        _mats[name] = m
        return m

    sci_ramps = {
        'sci_red':    (srgb('#4a0202'), srgb('#c40c0a'), srgb('#e81410'), 0.48),
        'sci_green':  (srgb('#033806'), srgb('#0ea816'), srgb('#18e024'), 0.46),
        'sci_cyan':   (srgb('#023854'), srgb('#0894c8'), srgb('#14d4ff'), 0.48),
        'sci_grey':   (srgb('#10141c'), srgb('#2e3646'), srgb('#545e72'), 0.32),
        'sci_purple': (srgb('#2e044a'), srgb('#8e14c8'), srgb('#c824ff'), 0.48),
        'sci_yellow': (srgb('#583602'), srgb('#c48c06'), srgb('#ffcf10'), 0.46),
        'sci_white':  (srgb('#8c96a2'), srgb('#e2e9f0'), srgb('#ffffff'), 0.84),
    }
    sci_ramps.update({q: (srgb(v[0]), srgb(v[1]), srgb(v[2]), 0.46) for q, v in SCI_EXTRA.items()})
    if name in sci_ramps:
        c_bot, c_mid, c_top, em_s = sci_ramps[name]
        tc = nd(t, 'ShaderNodeTexCoord').outputs['Object']
        sep = nd(t, 'ShaderNodeSeparateXYZ')
        L(tc, sep.inputs[0])
        mr = nd(t, 'ShaderNodeMapRange', interpolation_type='SMOOTHSTEP')
        mr.inputs[1].default_value = 0.10
        mr.inputs[2].default_value = 0.68
        L(sep.outputs['Z'], mr.inputs[0])
        ramp = nd(t, 'ShaderNodeValToRGB')
        ramp.color_ramp.elements[0].position = 0.05
        ramp.color_ramp.elements[0].color = c_bot
        e_m = ramp.color_ramp.elements.new(0.55)
        e_m.color = c_mid
        ramp.color_ramp.elements[-1].position = 0.96
        ramp.color_ramp.elements[-1].color = c_top
        L(mr.outputs[0], ramp.inputs['Fac'])
        # Low dark diffuse tint so key sun never washes liquid milky under AgX
        b.inputs['Base Color'].default_value = (c_bot[0] * 0.45, c_bot[1] * 0.45, c_bot[2] * 0.45, 1.0)
        b.inputs['Metallic'].default_value = 0.0
        b.inputs['Roughness'].default_value = 0.10
        try:
            b.inputs['Specular IOR Level'].default_value = 0.25
            b.inputs['Coat Weight'].default_value = 0.55
            b.inputs['Coat Roughness'].default_value = 0.05
        except KeyError:
            pass
        L(ramp.outputs['Color'], b.inputs['Emission Color'])
        b.inputs['Emission Strength'].default_value = em_s
        _mats[name] = m
        return m

    if name == 'fuel_amber_glow':
        # Pure emission-driven golden-amber core (zero diffuse/coat blowout from key sun!)
        # Radial gradient in Object space: vivid golden-yellow center -> deep burnt-orange rim
        tc = nd(t, 'ShaderNodeTexCoord').outputs['Object']
        mp = nd(t, 'ShaderNodeMapping')
        L(tc, mp.inputs[0])
        mp.inputs['Scale'].default_value = (2.2, 5.8, 1.0)
        dist = nd(t, 'ShaderNodeVectorMath', operation='LENGTH')
        L(mp.outputs[0], dist.inputs[0])
        ramp = nd(t, 'ShaderNodeValToRGB')
        ramp.color_ramp.elements[0].position = 0.08
        ramp.color_ramp.elements[0].color = (1.0, 0.90, 0.04, 1.0)   # pure glowing lemon-gold center
        e_mid = ramp.color_ramp.elements.new(0.55)
        e_mid.color = (0.95, 0.52, 0.0, 1.0)                        # rich golden-amber mid
        ramp.color_ramp.elements[-1].position = 0.96
        ramp.color_ramp.elements[-1].color = (0.20, 0.07, 0.0, 1.0) # deep dark amber recessed edge
        L(dist.outputs['Value'], ramp.inputs['Fac'])
        b.inputs['Base Color'].default_value = (0.02, 0.006, 0.0, 1.0)
        b.inputs['Metallic'].default_value = 0.0
        b.inputs['Roughness'].default_value = 0.65
        try:
            b.inputs['Specular IOR Level'].default_value = 0.05
            b.inputs['Coat Weight'].default_value = 0.0
        except KeyError:
            pass
        L(ramp.outputs['Color'], b.inputs['Emission Color'])
        b.inputs['Emission Strength'].default_value = 1.45
        _mats[name] = m
        return m

    if name == 'molten_glow':
        # Pure emission-driven fiery molten metal (zero AgX pale blowout from key sun!)
        tc = nd(t, 'ShaderNodeTexCoord').outputs['Object']
        nz = nd(t, 'ShaderNodeTexNoise', noise_dimensions='3D')
        nz.inputs['Scale'].default_value = 4.5
        nz.inputs['Detail'].default_value = 6
        L(tc, nz.inputs['Vector'])
        sep = nd(t, 'ShaderNodeSeparateXYZ')
        L(tc, sep.inputs[0])
        mr = nd(t, 'ShaderNodeMapRange', interpolation_type='SMOOTHSTEP')
        mr.inputs[1].default_value = -0.35
        mr.inputs[2].default_value = 0.55
        L(sep.outputs['Z'], mr.inputs[0])
        mix_v = nd(t, 'ShaderNodeMath', operation='MULTIPLY_ADD')
        mix_v.use_clamp = True
        L(nz.outputs[0], mix_v.inputs[0])
        mix_v.inputs[1].default_value = 0.65
        L(mr.outputs[0], mix_v.inputs[2])
        ramp = nd(t, 'ShaderNodeValToRGB')
        ramp.color_ramp.elements[0].position = 0.16
        ramp.color_ramp.elements[0].color = (0.36, 0.05, 0.0, 1.0)
        e_mid = ramp.color_ramp.elements.new(0.56)
        e_mid.color = (0.98, 0.30, 0.0, 1.0)
        ramp.color_ramp.elements[-1].position = 0.90
        ramp.color_ramp.elements[-1].color = (1.0, 0.80, 0.06, 1.0)
        L(mix_v.outputs[0], ramp.inputs['Fac'])
        b.inputs['Base Color'].default_value = (0.02, 0.004, 0.0, 1.0)
        b.inputs['Metallic'].default_value = 0.0
        b.inputs['Roughness'].default_value = 0.50
        try:
            b.inputs['Specular IOR Level'].default_value = 0.05
            b.inputs['Coat Weight'].default_value = 0.0
        except KeyError:
            pass
        L(ramp.outputs['Color'], b.inputs['Emission Color'])
        b.inputs['Emission Strength'].default_value = 1.65
        _mats[name] = m
        return m

    if name == 'uranium_ore_chunk':
        aon = nd(t, 'ShaderNodeAmbientOcclusion', samples=12)
        aon.inputs['Distance'].default_value = 0.32
        tc = nd(t, 'ShaderNodeTexCoord').outputs['Object']
        nz = nd(t, 'ShaderNodeTexNoise', noise_dimensions='3D')
        nz.inputs['Scale'].default_value = 5.5
        nz.inputs['Detail'].default_value = 6
        L(tc, nz.inputs['Vector'])
        mix_v = nd(t, 'ShaderNodeMath', operation='MULTIPLY')
        mix_v.use_clamp = True
        L(aon.outputs['AO'], mix_v.inputs[0])
        L(nz.outputs[0], mix_v.inputs[1])
        ramp = nd(t, 'ShaderNodeValToRGB')
        ramp.color_ramp.elements[0].position = 0.12
        ramp.color_ramp.elements[0].color = (0.012, 0.09, 0.004, 1.0)
        e_mid = ramp.color_ramp.elements.new(0.46)
        e_mid.color = (0.09, 0.46, 0.015, 1.0)
        ramp.color_ramp.elements[-1].position = 0.82
        ramp.color_ramp.elements[-1].color = (0.42, 0.96, 0.05, 1.0)
        L(mix_v.outputs[0], ramp.inputs['Fac'])
        bc_mx = nd(t, 'ShaderNodeMix', data_type='RGBA')
        bc_mx.inputs[0].default_value = 0.45
        bc_mx.inputs[6].default_value = (0.005, 0.02, 0.002, 1.0)
        L(ramp.outputs['Color'], bc_mx.inputs[7])
        L(bc_mx.outputs[2], b.inputs['Base Color'])
        b.inputs['Metallic'].default_value = 0.04
        b.inputs['Roughness'].default_value = 0.54
        try:
            b.inputs['Specular IOR Level'].default_value = 0.16
        except KeyError:
            pass
        L(ramp.outputs['Color'], b.inputs['Emission Color'])
        b.inputs['Emission Strength'].default_value = 0.72
        _mats[name] = m
        return m

    if name in ('fluid_water', 'fluid_oil', 'fluid_lubricant') or name in LIQ_EXTRA:
        f_cfg = {
            **{q: (srgb(v[0]), srgb(v[1]), v[2]) for q, v in LIQ_EXTRA.items()},
            'fluid_water':     (srgb('#011d28'), srgb('#086e8a'), 0.06),
            'fluid_oil':       (srgb('#020203'), srgb('#16181d'), 0.00),
            'fluid_lubricant': (srgb('#042403'), srgb('#208810'), 0.06),
        }
        c_dark, c_mid, em_f = f_cfg[name]
        lw = nd(t, 'ShaderNodeLayerWeight')
        lw.inputs['Blend'].default_value = 0.36
        mx = nd(t, 'ShaderNodeMix', data_type='RGBA')
        L(lw.outputs['Facing'], mx.inputs[0])
        mx.inputs[6].default_value = c_mid
        mx.inputs[7].default_value = c_dark
        L(mx.outputs[2], b.inputs['Base Color'])
        b.inputs['Metallic'].default_value = 0.05
        b.inputs['Roughness'].default_value = 0.08
        try:
            b.inputs['Specular IOR Level'].default_value = 0.82
            b.inputs['Coat Weight'].default_value = 0.96
            b.inputs['Coat Roughness'].default_value = 0.025
        except KeyError:
            pass
        if em_f > 0.0:
            L(mx.outputs[2], b.inputs['Emission Color'])
            b.inputs['Emission Strength'].default_value = em_f
        _mats[name] = m
        return m

    if name == 'uranium_235_glow':
        # Pure emission-driven radioactive emerald->lime uranium (zero AgX pastel blowout from key sun!)
        aon = nd(t, 'ShaderNodeAmbientOcclusion', samples=12)
        aon.inputs['Distance'].default_value = 0.30
        tc = nd(t, 'ShaderNodeTexCoord').outputs['Object']
        nz = nd(t, 'ShaderNodeTexNoise', noise_dimensions='3D')
        nz.inputs['Scale'].default_value = 6.5
        nz.inputs['Detail'].default_value = 6
        L(tc, nz.inputs['Vector'])
        mix_v = nd(t, 'ShaderNodeMath', operation='MULTIPLY')
        mix_v.use_clamp = True
        L(aon.outputs['AO'], mix_v.inputs[0])
        L(nz.outputs[0], mix_v.inputs[1])
        ramp = nd(t, 'ShaderNodeValToRGB')
        ramp.color_ramp.elements[0].position = 0.14
        ramp.color_ramp.elements[0].color = (0.008, 0.16, 0.002, 1.0)
        e_mid = ramp.color_ramp.elements.new(0.48)
        e_mid.color = (0.04, 0.62, 0.005, 1.0)
        ramp.color_ramp.elements[-1].position = 0.85
        ramp.color_ramp.elements[-1].color = (0.18, 1.0, 0.015, 1.0)
        L(mix_v.outputs[0], ramp.inputs['Fac'])
        b.inputs['Base Color'].default_value = (0.004, 0.025, 0.002, 1.0)
        b.inputs['Metallic'].default_value = 0.0
        b.inputs['Roughness'].default_value = 0.58
        try:
            b.inputs['Specular IOR Level'].default_value = 0.08
        except KeyError:
            pass
        L(ramp.outputs['Color'], b.inputs['Emission Color'])
        b.inputs['Emission Strength'].default_value = 1.65
        _mats[name] = m
        return m

    if name == 'uranium_ore_chunk':
        aon = nd(t, 'ShaderNodeAmbientOcclusion', samples=12)
        aon.inputs['Distance'].default_value = 0.32
        tc = nd(t, 'ShaderNodeTexCoord').outputs['Object']
        nz = nd(t, 'ShaderNodeTexNoise', noise_dimensions='3D')
        nz.inputs['Scale'].default_value = 5.5
        nz.inputs['Detail'].default_value = 6
        L(tc, nz.inputs['Vector'])
        mix_v = nd(t, 'ShaderNodeMath', operation='MULTIPLY')
        mix_v.use_clamp = True
        L(aon.outputs['AO'], mix_v.inputs[0])
        L(nz.outputs[0], mix_v.inputs[1])
        ramp = nd(t, 'ShaderNodeValToRGB')
        ramp.color_ramp.elements[0].position = 0.12
        ramp.color_ramp.elements[0].color = (0.012, 0.09, 0.004, 1.0)
        e_mid = ramp.color_ramp.elements.new(0.46)
        e_mid.color = (0.09, 0.46, 0.015, 1.0)
        ramp.color_ramp.elements[-1].position = 0.82
        ramp.color_ramp.elements[-1].color = (0.42, 0.96, 0.05, 1.0)
        L(mix_v.outputs[0], ramp.inputs['Fac'])
        bc_mx = nd(t, 'ShaderNodeMix', data_type='RGBA')
        bc_mx.inputs[0].default_value = 0.45
        bc_mx.inputs[6].default_value = (0.005, 0.02, 0.002, 1.0)
        L(ramp.outputs['Color'], bc_mx.inputs[7])
        L(bc_mx.outputs[2], b.inputs['Base Color'])
        b.inputs['Metallic'].default_value = 0.04
        b.inputs['Roughness'].default_value = 0.54
        try:
            b.inputs['Specular IOR Level'].default_value = 0.16
        except KeyError:
            pass
        L(ramp.outputs['Color'], b.inputs['Emission Color'])
        b.inputs['Emission Strength'].default_value = 0.72
        _mats[name] = m
        return m

    if name in ('bulb_cyan_lit', 'bulb_yellow_lit', 'bulb_green_lit'):
        bulb_col = {
            'bulb_cyan_lit':   (0.0, 0.72, 1.0, 1.0),
            'bulb_yellow_lit': (1.0, 0.78, 0.0, 1.0),
            'bulb_green_lit':  (0.08, 1.0, 0.02, 1.0),
        }[name]
        b.inputs['Base Color'].default_value = (0.01, 0.01, 0.01, 1.0)
        b.inputs['Metallic'].default_value = 0.0
        b.inputs['Roughness'].default_value = 0.22
        try:
            b.inputs['Specular IOR Level'].default_value = 0.12
            b.inputs['Coat Weight'].default_value = 0.40
            b.inputs['Coat Roughness'].default_value = 0.08
        except KeyError:
            pass
        b.inputs['Emission Color'].default_value = bulb_col
        b.inputs['Emission Strength'].default_value = 1.65
        _mats[name] = m
        return m

    if em > 0.0:
        b.inputs['Emission Color'].default_value = col
        b.inputs['Emission Strength'].default_value = em
        _mats[name] = m
        return m

    def M(op, a, b_=None, c=None, clamp=False):
        n = nd(t, 'ShaderNodeMath', operation=op)
        n.use_clamp = clamp
        for i, v in enumerate((a, b_, c)):
            if v is None:
                continue
            if isinstance(v, (int, float)):
                n.inputs[i].default_value = v
            else:
                L(v, n.inputs[i])
        return n.outputs[0]

    def ST(v, a, b_):
        n = nd(t, 'ShaderNodeMapRange', interpolation_type='SMOOTHSTEP')
        L(v, n.inputs[0])
        n.inputs[1].default_value = a
        n.inputs[2].default_value = b_
        return n.outputs[0]

    def MX(f, a, b_):
        n = nd(t, 'ShaderNodeMix', data_type='RGBA')
        for i, v in ((0, f), (6, a), (7, b_)):
            if isinstance(v, (tuple, int, float)):
                n.inputs[i].default_value = v
            else:
                L(v, n.inputs[i])
        return n.outputs[2]

    tc = nd(t, 'ShaderNodeTexCoord').outputs['Object']
    W = M('MULTIPLY', nd(t, 'ShaderNodeObjectInfo').outputs['Random'], 47.0)

    def NZ(sc, det=8, vec=None, rough=0.66):
        n = nd(t, 'ShaderNodeTexNoise', noise_dimensions='4D')
        n.inputs['Scale'].default_value = sc
        n.inputs['Detail'].default_value = det
        n.inputs['Roughness'].default_value = rough
        L(vec or tc, n.inputs['Vector'])
        L(W, n.inputs['W'])
        return n.outputs[0]

    mp_brush = nd(t, 'ShaderNodeMapping')
    L(tc, mp_brush.inputs[0])
    mp_brush.inputs['Scale'].default_value = brush_sc

    mp_streak = nd(t, 'ShaderNodeMapping')
    L(tc, mp_streak.inputs[0])
    mp_streak.inputs['Scale'].default_value = (8.5, 8.5, 1.2)

    vor = nd(t, 'ShaderNodeTexVoronoi')
    vor.inputs['Scale'].default_value = 6.0 if is_paint else 8.0
    L(tc, vor.inputs['Vector'])

    big = NZ(2.1, 8, rough=0.70)
    fine = NZ(15.5, 8, rough=0.76)
    brush = NZ(5.2, 9, vec=mp_brush.outputs[0], rough=0.72)
    streak = NZ(1.3, 7, vec=mp_streak.outputs[0], rough=0.70)

    # Strong illustrated bevel highlights
    geo = nd(t, 'ShaderNodeNewGeometry')
    bev = nd(t, 'ShaderNodeBevel', samples=8)
    bev.inputs['Radius'].default_value = 0.052
    dt = nd(t, 'ShaderNodeVectorMath', operation='DOT_PRODUCT')
    L(geo.outputs['Normal'], dt.inputs[0])
    L(bev.outputs[0], dt.inputs[1])
    edge = M('MULTIPLY', M('SUBTRACT', 1.0, dt.outputs['Value'], clamp=True), 24.0, clamp=True)

    # Bold warm-umber painted cavity/seam darkening
    aon = nd(t, 'ShaderNodeAmbientOcclusion', samples=12)
    aon.inputs['Distance'].default_value = 0.45
    occ = M('SUBTRACT', 1.0, aon.outputs['AO'], clamp=True)

    # Hand-painted warm-vs-cool brushstroke mottling
    mottle_fac = M('MULTIPLY_ADD', big, 0.46, M('MULTIPLY_ADD', brush, 0.28, M('MULTIPLY', vor.outputs['Distance'], 0.26)), clamp=True)
    # Shift darks slightly cooler slate/sepia and lights warmer ochre/highlight
    cool_dark = (col[0] * 0.50, col[1] * 0.52, min(1.0, col[2] * 0.58), 1.0)
    warm_light = (min(1.0, col[0] * 1.28 + 0.02), min(1.0, col[1] * 1.22 + 0.01), min(1.0, col[2] * 1.12), 1.0)
    c0 = MX(ST(mottle_fac, 0.22, 0.78), cool_dark, warm_light)

    # Crisp edge wear + stronger warm rust/ochre streaking
    wear_mask = ST(M('ADD', edge, M('MULTIPLY', fine, 1.32)), 0.80, 1.24)
    bare = (0.48, 0.45, 0.41, 1.0) if is_paint else tuple(min(1.0, c * 1.72 + 0.08) for c in col[:3]) + (1.0,)
    rust_streak = M('MULTIPLY', ST(streak, 0.40, 0.68), ST(big, 0.36, 0.66), clamp=True)
    chip_mask = M('MULTIPLY', ST(fine, 0.50, 0.58), ST(big, 0.40, 0.62), clamp=True)
    grime_mask = M(
        'ADD',
        M('MULTIPLY', occ, 1.55),
        M('ADD', M('MULTIPLY', ST(big, 0.42, 0.70), 0.40), M('MULTIPLY', rust_streak, 0.50)),
        clamp=True,
    )

    rust_col = srgb('#8a4920') if is_paint else srgb('#6f3c1e')
    oil_col = srgb('#14100d')

    # Clean dedicated icon/accent materials (no brown rust blotches!)
    clean_pal = {
        'pcb_green':       ('#022905', '#0c8c14', '#011703', '#1eb826', 0.42, 0.88, 0.25),
        'pcb_red':         ('#420505', '#c41816', '#210202', '#f03c36', 0.42, 0.88, 0.25),
        'pcb_blue':        ('#05194a', '#1658d4', '#020b24', '#4a8cff', 0.42, 0.88, 0.25),
        'plastic_white':   ('#9fa4a2', '#f0f2ef', '#5e6266', '#ffffff', 0.28, 0.65, 0.45),
        'sulfur_crystal':  ('#8c7204', '#f7e822', '#4a3a02', '#ffff9a', 0.45, 0.72, 0.65),
        'ceramic_brown':   ('#4f2312', '#8c4424', '#240f08', '#b86842', 0.35, 0.80, 0.60),
        'batt_red':        ('#6e0c0a', '#db221c', '#330504', '#ff544c', 0.30, 0.78, 0.45),
        'batt_blue':       ('#0a2f78', '#2274e8', '#041438', '#68abff', 0.30, 0.78, 0.45),
        'copper_wire':     ('#6b2d14', '#d8743f', '#280f06', '#ffcfb0', 0.55, 0.95, 0.50),
        'steel_beam':      ('#2b2e33', '#9298a0', '#111316', '#e2e7ee', 0.62, 1.15, 0.50),
        'iron_ore':        ('#1f3246', '#729ec2', '#0b141d', '#98bede', 0.12, 1.15, 0.46),
        'copper_ore':      ('#4a1c0a', '#d4662c', '#1c0802', '#ee9c68', 0.12, 1.10, 0.46),
        'coal_black':      ('#0d0d0c', '#363432', '#050505', '#585550', 0.10, 1.15, 0.36),
        'stone_tan':       ('#463b29', '#ad9a6e', '#201a11', '#cab98c', 0.10, 1.12, 0.28),
        'stone_grey':      ('#383632', '#9b968a', '#1b1a17', '#ccc6b8', 0.22, 1.05, 0.30),
        'solid_fuel_dark': ('#212224', '#383a3e', '#111214', '#4e5258', 0.12, 0.65, 0.30),
        'solar_cell_blue':      ('#091733', '#1f4a92', '#040b1a', '#5282c8', 0.34, 0.72, 0.78),
        'lds_champagne':        ('#301a0a', '#b67436', '#120803', '#e8aa62', 0.36, 1.15, 0.56),
        'factorio_olive_iron':  ('#2c3224', '#8e9878', '#141811', '#c0c8aa', 0.46, 1.08, 0.44),
        'factorio_steel_body':  ('#2b2f34', '#9aa0a8', '#121418', '#d6dce4', 0.56, 1.12, 0.52),
        'factorio_ochre_paint': ('#463a10', '#c4a632', '#1e1906', '#e8cf68', 0.40, 1.05, 0.34),
        'factorio_bronze_dark': ('#2c1c12', '#8e6246', '#140c07', '#be9072', 0.48, 1.10, 0.48),
        'stone_kiln_dark':      ('#1d1c19', '#646158', '#0c0b0a', '#8c887c', 0.24, 1.15, 0.26),
        'stone_kiln_moss':      ('#38320e', '#a4942a', '#1a1706', '#ccba4a', 0.24, 1.12, 0.26),
        'uranium_238_rock':     ('#071808', '#2a5c28', '#020902', '#467c42', 0.14, 1.22, 0.28),
        'pumpjack_green':       ('#22340a', '#6e9626', '#0c1604', '#9cc240', 0.36, 1.12, 0.36),
        'reactor_ivory':        ('#484b3a', '#b6ba98', '#202218', '#dadec2', 0.40, 1.10, 0.42),
        'exchanger_maroon':     ('#240c08', '#6e3024', '#100504', '#9a4c3c', 0.34, 1.12, 0.42),
        'wood_pole':            ('#2a1d12', '#826142', '#140d07', '#a6835e', 0.20, 1.12, 0.26),
        'mod_blue':             ('#123858', '#4898d4', '#081a2c', '#8cc8f2', 0.34, 1.05, 0.38),
        'mod_red':              ('#4c180c', '#d85c3c', '#220904', '#f49a7c', 0.34, 1.05, 0.38),
        'mod_green':            ('#1a3c10', '#6cb848', '#0a1c06', '#a4e07c', 0.34, 1.05, 0.38),
        'bulb_cyan_off':        ('#042830', '#127084', '#021418', '#38a8c0', 0.25, 0.80, 0.72),
        'bulb_red_off':         ('#320a04', '#9e2c10', '#1a0502', '#d45834', 0.25, 0.80, 0.72),
        'bulb_green_off':       ('#062408', '#1e7222', '#031204', '#44a848', 0.25, 0.80, 0.72),
        'combinator_red':       ('#541814', '#9c2c24', '#260806', '#c85248', 0.34, 1.12, 0.36),
        'combinator_blue':      ('#1e3848', '#467494', '#0c1822', '#7aa4c4', 0.34, 1.12, 0.38),
        'combinator_yellow':    ('#584414', '#b48e2c', '#281e06', '#d8b658', 0.32, 1.12, 0.36),
        'combinator_green':     ('#184230', '#388660', '#0a1e14', '#6ab28e', 0.34, 1.12, 0.36),
        'foundry_terracotta':   ('#3a180c', '#8c3c20', '#1a0904', '#b86240', 0.38, 1.16, 0.40),
        'em_blue':              ('#1c304e', '#42689c', '#0c1626', '#769cc8', 0.38, 1.12, 0.46),
        'em_white':             ('#6a7078', '#bcc2ca', '#30343a', '#e2e6ec', 0.34, 1.08, 0.42),
        'cryo_ice_teal':        ('#345258', '#6a969e', '#18282c', '#9ec4ca', 0.36, 1.12, 0.42),
        'concrete_grey':        ('#3e4246', '#7e8286', '#1c1e20', '#a8acb0', 0.22, 1.18, 0.24),
        'dynamite_red':         ('#6c1406', '#e63c18', '#360902', '#ff7a52', 0.28, 0.96, 0.40),
    }
    clean_pal.update(CLEAN_EXTRA)
    if name in clean_pal:
        d_hex, h_hex, ao_hex, rim_hex, rim_f, ao_f, spec_ior = clean_pal[name]
        c1 = MX(ST(mottle_fac, 0.20, 0.80), srgb(d_hex), srgb(h_hex))
        c2 = MX(M('MULTIPLY', occ, ao_f), c1, srgb(ao_hex))
        c3 = MX(M('MULTIPLY', wear_mask, rim_f), c2, srgb(rim_hex))
        try:
            b.inputs['Specular IOR Level'].default_value = spec_ior
            if name == 'sulfur_crystal':
                b.inputs['Coat Weight'].default_value = 0.65
                b.inputs['Coat Roughness'].default_value = 0.08
        except KeyError:
            pass
    elif name == 'forged_gear_iron':
        # Heavy oiled dark forged gunmetal-iron matching Factorio's iconic gear wheel!
        g_dark = srgb('#1f2226')
        g_hi = srgb('#666c73')
        c1 = MX(ST(mottle_fac, 0.24, 0.78), g_dark, g_hi)
        c2 = MX(M('MULTIPLY', occ, 1.35), c1, srgb('#0c0e10'))
        c3 = MX(M('MULTIPLY', wear_mask, 0.56), c2, srgb('#c2c8d0'))
    elif name == 'belt_yellow':
        # Rich unmistakable Factorio Tier-1 industrial yellow (no grey bevel bleaching!)
        y_dark = srgb('#b87004')
        y_hi = srgb('#ffbe14')
        c1 = MX(ST(mottle_fac, 0.22, 0.78), y_dark, y_hi)
        c2 = MX(M('MULTIPLY', occ, 0.90), c1, srgb('#4f2e04'))
        c3 = MX(M('MULTIPLY', wear_mask, 0.25), c2, srgb('#ffe055'))
    elif name == 'inserter_blue':
        b_dark = srgb('#12426b')
        b_hi = srgb('#2b82c8')
        c1 = MX(ST(mottle_fac, 0.22, 0.78), b_dark, b_hi)
        c2 = MX(M('MULTIPLY', occ, 1.05), c1, srgb('#0a2238'))
        c3 = MX(M('MULTIPLY', wear_mask, 0.45), c2, srgb('#8cb8db'))
    else:
        c1 = MX(M('MULTIPLY', wear_mask, wear_sc), c0, bare)
        c2 = MX(M('MULTIPLY', M('MAXIMUM', chip_mask, rust_streak), 0.88 if is_paint else 0.58), c1, rust_col)
        c3 = MX(M('MULTIPLY', grime_mask, grime_sc), c2, oil_col)

    # Subtle grazing-angle illustrated rim shading (no flat cartoon black ink!)
    lw = nd(t, 'ShaderNodeLayerWeight')
    lw.inputs['Blend'].default_value = 0.26
    rim_dark = M('POWER', lw.outputs['Facing'], 3.2, clamp=True)
    c4 = c3 if name in ('pcb_green', 'pcb_red', 'pcb_blue', 'plastic_white', 'sulfur_crystal', 'batt_red', 'batt_blue') else MX(M('MULTIPLY', rim_dark, 0.28), c3, srgb('#191512'))
    L(c4, b.inputs['Base Color'])

    met_edge = M('MAXIMUM', me, M('MULTIPLY', wear_mask, 0.78 if is_paint else me))
    if name in clean_pal:
        b.inputs['Metallic'].default_value = me
    else:
        met_final = M('MULTIPLY', met_edge, M('SUBTRACT', 1.0, M('MULTIPLY', M('MAXIMUM', rust_streak, M('MULTIPLY', grime_mask, 0.68)), 0.82)))
        L(met_final, b.inputs['Metallic'])

    r_floor = 0.54 if name in ('pcb_green', 'pcb_red', 'pcb_blue') else (ro if name in clean_pal else (max(0.54, ro - 0.08) if is_paint else max(0.24, ro - 0.14)))
    r_val = M('ADD', M('MULTIPLY_ADD', fine, 0.30, r_floor), M('MULTIPLY', grime_mask, 0.26), clamp=True)
    r_val = M('SUBTRACT', r_val, M('MULTIPLY', wear_mask, 0.12), clamp=True)
    L(r_val, b.inputs['Roughness'])

    bp = nd(t, 'ShaderNodeBump')
    bp.inputs['Strength'].default_value = 0.32 if is_paint else 0.24
    bp.inputs['Distance'].default_value = 0.024
    bp_h = M('SUBTRACT', M('MULTIPLY_ADD', brush, 0.48, M('MULTIPLY_ADD', fine, 0.30, M('MULTIPLY', vor.outputs['Distance'], 0.22))), M('MULTIPLY', chip_mask, 0.58))
    L(bp_h, bp.inputs['Height'])
    L(bp.outputs[0], b.inputs['Normal'])

    _mats[name] = m
    return m


def link(me, name, m, loc=(0, 0, 0), rot=(0, 0, 0), bev=0.0, seg=3, ang=35):
    o = bpy.data.objects.new(name, me)
    bpy.context.scene.collection.objects.link(o)
    o.location = loc
    o.rotation_euler = rot
    if m:
        me.materials.append(hq_mat(m))
    for p in me.polygons:
        p.use_smooth = True
    if bev:
        b = o.modifiers.new('b', 'BEVEL')
        b.width = bev
        b.segments = seg
        b.limit_method = 'ANGLE'
        b.angle_limit = math.radians(ang)
        b.harden_normals = True
        b.use_clamp_overlap = True
    if ROOT is not None:
        o.parent = ROOT
    return o


def box(x, y, z, sx, sy, sz, m='gunmetal', b=0.022, rot=(0, 0, 0), seg=2):
    bm = bmesh.new()
    bmesh.ops.create_cube(bm, size=1)
    bmesh.ops.scale(bm, verts=bm.verts, vec=(sx, sy, sz))
    me = bpy.data.meshes.new('box')
    bm.to_mesh(me)
    bm.free()
    return link(me, 'box', m, (x, y, z), rot, b, seg=seg)


def cyl(x, y, z, r, h, m='steel', b=0.015, axis='z', r2=None, n=48, seg=2):
    bm = bmesh.new()
    bmesh.ops.create_cone(bm, cap_ends=True, segments=n, radius1=r, radius2=r if r2 is None else r2, depth=h)
    me = bpy.data.meshes.new('cyl')
    bm.to_mesh(me)
    bm.free()
    rot = {'z': (0, 0, 0), 'x': (0, math.pi / 2, 0), 'y': (math.pi / 2, 0, 0)}[axis] if isinstance(axis, str) else axis
    return link(me, 'cyl', m, (x, y, z), rot, b, seg=seg)


def sph(x, y, z, r, m='steel', s=(1, 1, 1)):
    bm = bmesh.new()
    bmesh.ops.create_uvsphere(bm, u_segments=36, v_segments=22, radius=r)
    bmesh.ops.scale(bm, verts=bm.verts, vec=s)
    me = bpy.data.meshes.new('sph')
    bm.to_mesh(me)
    bm.free()
    return link(me, 'sph', m, (x, y, z), (0, 0, 0), 0.0)


def hazard_strip(x, y, z, w, d, h=0.028, count=5):
    box(x, y, z, w, d, h, 'hazard_black', 0.005, seg=1)
    sw = w / count
    for i in range(count):
        sx = x - w / 2.0 + (i + 0.5) * sw
        pts = [
            (-sw * 0.24 - d * 0.14, -d * 0.44),
            (sw * 0.20 - d * 0.14, -d * 0.44),
            (sw * 0.20 + d * 0.14, d * 0.44),
            (-sw * 0.24 + d * 0.14, d * 0.44),
        ]
        clamped = [(max(x - w * 0.48, min(x + w * 0.48, sx + px)), py) for px, py in pts]
        poly(clamped, z + h * 0.35, h * 0.52, 'hazard_yellow', 0.003, None, (0, y), seg=1)


def tor(x, y, z, R, r, m='steel', rot=(0, 0, 0), N=56, Q=14):
    vs = []
    fs = []
    for i in range(N):
        a = 2 * math.pi * i / N
        for j in range(Q):
            c = 2 * math.pi * j / Q
            vs.append(((R + r * math.cos(c)) * math.cos(a), (R + r * math.cos(c)) * math.sin(a), r * math.sin(c)))
            fs.append((i * Q + j, ((i + 1) % N) * Q + j, ((i + 1) % N) * Q + (j + 1) % Q, i * Q + (j + 1) % Q))
    me = bpy.data.meshes.new('tor')
    me.from_pydata(vs, [], fs)
    return link(me, 'tor', m, (x, y, z), rot, 0)


def poly(pts, z, h, m, b=0.015, hole=None, loc=(0, 0), rot=(0, 0, 0), seg=2):
    bm = bmesh.new()
    n = len(pts)

    def ring(P, zz):
        return [bm.verts.new((p[0], p[1], zz)) for p in P]

    a0 = ring(pts, -h / 2)
    a1 = ring(pts, h / 2)
    for i in range(n):
        bm.faces.new((a0[i], a0[(i + 1) % n], a1[(i + 1) % n], a1[i]))
    if hole:
        b0 = ring(hole, -h / 2)
        b1 = ring(hole, h / 2)
        for i in range(n):
            j = (i + 1) % n
            bm.faces.new((b0[j], b0[i], b1[i], b1[j]))
            bm.faces.new((a1[i], a1[j], b1[j], b1[i]))
            bm.faces.new((a0[j], a0[i], b0[i], b0[j]))
    else:
        bm.faces.new(a1)
        bm.faces.new(a0[::-1])
    bmesh.ops.recalc_face_normals(bm, faces=bm.faces)
    me = bpy.data.meshes.new('poly')
    bm.to_mesh(me)
    bm.free()
    return link(me, 'poly', m, (loc[0], loc[1], z), rot, b, seg=seg, ang=28)


def tapered_frustum(z0, z1, sx0, sy0, sx1, sy1, c0=0.18, c1=0.16, m='paint_blue', b=0.02, seg=2):
    def oct_ring(sx, sy, c, z):
        a, d = sx / 2.0, sy / 2.0
        return [
            (a, -d + c, z), (a, d - c, z),
            (a - c, d, z), (-a + c, d, z),
            (-a, d - c, z), (-a, -d + c, z),
            (-a + c, -d, z), (a - c, -d, z),
        ]

    bm = bmesh.new()
    v0 = [bm.verts.new(p) for p in oct_ring(sx0, sy0, c0, z0)]
    v1 = [bm.verts.new(p) for p in oct_ring(sx1, sy1, c1, z1)]
    n = len(v0)
    for i in range(n):
        j = (i + 1) % n
        bm.faces.new((v0[i], v0[j], v1[j], v1[i]))
    bm.faces.new(v1)
    bm.faces.new(v0[::-1])
    bmesh.ops.recalc_face_normals(bm, faces=bm.faces)
    me = bpy.data.meshes.new('frustum')
    bm.to_mesh(me)
    bm.free()
    return link(me, 'frustum', m, (0, 0, 0), (0, 0, 0), b, seg=seg, ang=26)


def sloped_panel(p_bot_l, p_bot_r, p_top_l, p_top_r, thick=0.055, m='paint_blue', b=0.012):
    bl, br, tl, tr = map(Vector, (p_bot_l, p_bot_r, p_top_l, p_top_r))
    n = (br - bl).cross(tl - bl).normalized()
    off = n * thick
    bm = bmesh.new()
    f = [bm.verts.new(p) for p in (bl, br, tr, tl)]
    bk = [bm.verts.new(p - off) for p in (bl, br, tr, tl)]
    bm.faces.new(f)
    bm.faces.new(bk[::-1])
    for i in range(4):
        j = (i + 1) % 4
        bm.faces.new((bk[i], bk[j], f[j], f[i]))
    bmesh.ops.recalc_face_normals(bm, faces=bm.faces)
    me = bpy.data.meshes.new('panel')
    bm.to_mesh(me)
    bm.free()
    return link(me, 'panel', m, (0, 0, 0), (0, 0, 0), b, seg=2, ang=32)


def cham(x, y, z, sx, sy, sz, c, m='gunmetal', b=0.024, seg=2):
    a, d = sx / 2.0, sy / 2.0
    pts = [
        (a, -d + c), (a, d - c),
        (a - c, d), (-a + c, d),
        (-a, d - c), (-a, -d + c),
        (-a + c, -d), (a - c, -d),
    ]
    return poly(pts, z, sz, m, b, None, (x, y), seg=seg)


def cut(target, *cutters):
    for c in cutters:
        c.hide_render = True
        c.hide_viewport = False
        c.display_type = 'WIRE'
        for md in list(c.modifiers):
            c.modifiers.remove(md)
        b = target.modifiers.new('cut', 'BOOLEAN')
        b.object = c
        b.operation = 'DIFFERENCE'
        b.solver = 'EXACT'


def tube(pts, r, m='copper', cyc=False, smooth=True):
    cu = bpy.data.curves.new('tube', 'CURVE')
    cu.dimensions = '3D'
    cu.bevel_depth = r
    cu.bevel_resolution = 8
    cu.resolution_u = 12
    cu.use_fill_caps = True
    if smooth and len(pts) > 2:
        P = [Vector(p) for p in pts]
        Q = [P[0]]
        for i in range(1, len(P) - 1):
            a, b, c = P[i - 1], P[i], P[i + 1]
            R = min(r * 2.4, (a - b).length * 0.45, (c - b).length * 0.45)
            s = b + (a - b).normalized() * R
            e = b + (c - b).normalized() * R
            for k in range(10):
                u = k / 9.0
                Q.append((1 - u) ** 2 * s + 2 * u * (1 - u) * b + u * u * e)
        Q.append(P[-1])
        pts = Q
    sp = cu.splines.new('POLY')
    sp.points.add(len(pts) - 1)
    sp.use_cyclic_u = cyc
    for i, p in enumerate(pts):
        sp.points[i].co = (p[0], p[1], p[2], 1.0)
    cu.materials.append(hq_mat(m))
    sp.use_smooth = True
    o = bpy.data.objects.new('tube', cu)
    bpy.context.scene.collection.objects.link(o)
    if ROOT is not None:
        o.parent = ROOT
    return o


def hex_bolt(x, y, z, r=0.036, h=0.03, m='oily_steel', axis='z'):
    cyl(x, y, z, r, h, m, 0.005, axis=axis, n=6, seg=1)


def rivet(x, y, z, r=0.03, m='cast_iron', normal=(0, 0, 1)):
    n = Vector(normal).normalized()
    p = Vector((x, y, z)) + n * (r * 0.35)
    rot = n.to_track_quat('Z', 'Y').to_euler()
    cyl(p.x, p.y, p.z, r, r * 0.85, m, 0.006, axis=rot, r2=r * 0.72, n=12, seg=1)


def build_science_flask_icon(liquid_mat):
    """Shared crystal-clear Erlenmeyer science pack flask with hollow open rim (NO black neck plug!)."""
    def revolve(profile, m, n=56):
        bm = bmesh.new()
        rings = []
        for s in range(n):
            th = 2 * math.pi * s / n
            ct, st = math.cos(th), math.sin(th)
            rings.append([bm.verts.new((r * ct, r * st, z)) for (r, z) in profile])
        mp = len(profile)
        for s in range(n):
            s2 = (s + 1) % n
            for i in range(mp - 1):
                bm.faces.new((rings[s][i], rings[s2][i], rings[s2][i + 1], rings[s][i + 1]))
        bmesh.ops.recalc_face_normals(bm, faces=bm.faces)
        me = bpy.data.meshes.new('flask')
        bm.to_mesh(me)
        bm.free()
        return link(me, 'flask', m, (0, 0, 0), (0, 0, 0), 0.0)

    # Outer thick glass shell (completely open hollow neck!)
    outer_prof = [
        (0.02, 0.02), (0.64, 0.02), (0.76, 0.12), (0.76, 0.24),
        (0.28, 0.96), (0.26, 1.38), (0.33, 1.49), (0.29, 1.54),
        (0.22, 1.46), (0.22, 0.98), (0.66, 0.20), (0.58, 0.10), (0.02, 0.10),
    ]
    revolve(outer_prof, 'glass_clear', n=56)

    # Rich Z-gradient liquid core with gentle concave meniscus ring
    liq_prof = [
        (0.01, 0.11), (0.56, 0.11), (0.65, 0.20),
        (0.35, 0.69), (0.31, 0.66), (0.01, 0.66),
    ]
    revolve(liq_prof, liquid_mat, n=48)

    # Crisp gleaming silver-glass flared lip rim (zero dark neck plug!)
    tor(0, 0, 1.52, 0.27, 0.042, 'flask_rim', N=48, Q=14)
    # Subtle thin rim collar ONLY along outer bottom glass base for UI contrast
    tor(0, 0, 0.055, 0.67, 0.026, 'gunmetal', N=48, Q=10)


def flanged_pipe(pts, r, m='duct_steel', flange_m='cast_iron'):
    tube(pts, r, m)
    for i in range(len(pts) - 1):
        a, b = Vector(pts[i]), Vector(pts[i + 1])
        d = b - a
        if d.length > 0.22:
            u = d.normalized()
            rot = u.to_track_quat('Z', 'Y').to_euler()
            pos = a + d * 0.5
            cyl(pos.x, pos.y, pos.z, r * 1.44, r * 0.70, flange_m, 0.008, axis=rot, n=18, seg=1)


def setup_hq_scene(w, h, asp=1.0, spp=96, is_icon=False):
    s = bpy.context.scene
    r = s.render
    r.film_transparent = True
    r.resolution_x = w
    r.resolution_y = h
    r.resolution_percentage = 100
    r.pixel_aspect_x = asp
    r.pixel_aspect_y = 1.0
    r.image_settings.file_format = 'PNG'
    r.image_settings.color_mode = 'RGBA'
    r.image_settings.color_depth = '8'

    r.engine = 'CYCLES'
    cy = s.cycles
    cy.device = 'GPU'
    pr = bpy.context.preferences.addons['cycles'].preferences
    for backend in ('OPTIX', 'CUDA'):
        try:
            pr.compute_device_type = backend
            pr.get_devices()
            if any(dv.type != 'CPU' for dv in pr.devices):
                break
        except Exception:
            pass
    for dv in pr.devices:
        dv.use = dv.type != 'CPU'

    cy.samples = spp
    cy.use_adaptive_sampling = True
    cy.adaptive_threshold = 0.018
    cy.use_denoising = True
    cy.denoiser = 'OPENIMAGEDENOISE'
    cy.max_bounces = 6
    cy.diffuse_bounces = 3
    cy.glossy_bounces = 4
    cy.filter_width = 1.0

    # World lighting: warm dusty factory ambience for sprites, crisp neutral-warm industrial sky for icons
    wd = bpy.data.worlds.new('hq_world')
    s.world = wd
    wd.use_nodes = True
    t = wd.node_tree
    bg = next(n for n in t.nodes if n.type == 'BACKGROUND')
    if is_icon:
        tc = t.nodes.new('ShaderNodeTexCoord')
        sep = t.nodes.new('ShaderNodeSeparateXYZ')
        ramp = t.nodes.new('ShaderNodeValToRGB')
        ramp.color_ramp.elements[0].position = 0.0
        ramp.color_ramp.elements[0].color = (0.14, 0.12, 0.12, 1.0)
        e_mid = ramp.color_ramp.elements.new(0.42)
        e_mid.color = (0.44, 0.42, 0.42, 1.0)
        ramp.color_ramp.elements[-1].position = 0.90
        ramp.color_ramp.elements[-1].color = (0.88, 0.87, 0.86, 1.0)
        t.links.new(tc.outputs['Generated'], sep.inputs['Vector'])
        t.links.new(sep.outputs['Z'], ramp.inputs['Fac'])
        t.links.new(ramp.outputs['Color'], bg.inputs[0])
        bg.inputs[1].default_value = 0.84
    else:
        env_path = os.path.join(bpy.utils.resource_path('LOCAL'), 'datafiles', 'studiolights', 'world', 'courtyard.exr')
        env = t.nodes.new('ShaderNodeTexEnvironment')
        env.image = bpy.data.images.load(env_path)
        mp = t.nodes.new('ShaderNodeMapping')
        tc = t.nodes.new('ShaderNodeTexCoord')
        t.links.new(tc.outputs['Generated'], mp.inputs[0])
        t.links.new(mp.outputs[0], env.inputs[0])
        t.links.new(env.outputs[0], bg.inputs[0])
        mp.inputs['Rotation'].default_value = (0.0, 0.0, 2.2)
        bg.inputs[1].default_value = 0.62

    # Key warm dusty sunlight (Factorio sun: top-left-front)
    sun_d = bpy.data.lights.new('key_sun', 'SUN')
    sun_d.energy = 5.0 if is_icon else 5.6
    sun_d.angle = math.radians(3.8 if is_icon else 3.4)
    sun_d.color = (1.0, 0.95, 0.88) if is_icon else (1.0, 0.90, 0.74)
    sun_o = bpy.data.objects.new('key_sun', sun_d)
    s.collection.objects.link(sun_o)
    kd = Vector((-0.52, -0.45, 0.72)) if is_icon else Vector((-0.56, -0.42, 0.71))
    sun_o.rotation_euler = kd.normalized().to_track_quat('Z', 'Y').to_euler()

    # Subtle cool-grey sky fill/rim (no shadow cast)
    rim_d = bpy.data.lights.new('cool_rim', 'SUN')
    rim_d.energy = 1.25 if is_icon else 0.90
    rim_d.angle = math.radians(22.0)
    rim_d.color = (0.78, 0.86, 0.96)
    rim_d.use_shadow = False
    rim_o = bpy.data.objects.new('cool_rim', rim_d)
    s.collection.objects.link(rim_o)
    rd = Vector((0.64, 0.56, 0.52))
    rim_o.rotation_euler = rd.normalized().to_track_quat('Z', 'Y').to_euler()

    if is_icon:
        area_d = bpy.data.lights.new('top_softbox', 'AREA')
        area_d.shape = 'RECTANGLE'
        area_d.size = 2.1
        area_d.size_y = 0.85
        area_d.energy = 82.0
        area_d.color = (1.0, 0.98, 0.95)
        area_o = bpy.data.objects.new('top_softbox', area_d)
        area_o.location = Vector((-0.85, 0.65, 3.6))
        area_o.rotation_euler = (Vector((0, 0, 0.14)) - area_o.location).normalized().to_track_quat('-Z', 'Y').to_euler()
        s.collection.objects.link(area_o)

        kick_d = bpy.data.lights.new('rim_kick', 'SUN')
        kick_d.energy = 2.3
        kick_d.angle = math.radians(6.0)
        kick_d.color = (1.0, 0.98, 0.96)
        kick_d.use_shadow = False
        kick_o = bpy.data.objects.new('rim_kick', kick_d)
        kick_o.rotation_euler = Vector((-0.35, 0.78, 0.55)).normalized().to_track_quat('Z', 'Y').to_euler()
        s.collection.objects.link(kick_o)

    try:
        s.view_settings.view_transform = 'AgX'
        s.view_settings.look = 'AgX - High Contrast' if is_icon else 'AgX - Medium High Contrast'
    except Exception:
        s.view_settings.view_transform = 'Filmic'
        s.view_settings.look = 'High Contrast'
    s.view_settings.exposure = 0.14 if is_icon else 0.24
    return s


def setup_factorio_camera(s, x0, x1, y0, y1):
    cd = bpy.data.cameras.new('cam')
    cd.type = 'ORTHO'
    cd.sensor_fit = 'HORIZONTAL'
    cd.clip_end = 100.0
    co = bpy.data.objects.new('cam', cd)
    s.collection.objects.link(co)
    s.camera = co
    co.rotation_euler = (TH, 0.0, 0.0)
    up = Vector((0.0, C, math.sin(TH)))
    bk = Vector((0.0, -math.sin(TH), C))
    co.location = Vector(((x0 + x1) / 2.0, 0.0, 0.0)) + up * ((y0 + y1) / 2.0 * C) + bk * 30.0
    cd.ortho_scale = x1 - x0


def setup_icon_camera(s, scale=2.48, target=(0.0, 0.0, 0.135), direction=(0.0, -0.84, 0.96)):
    cd = bpy.data.cameras.new('cam')
    cd.type = 'ORTHO'
    cd.sensor_fit = 'HORIZONTAL'
    cd.clip_end = 100.0
    co = bpy.data.objects.new('cam', cd)
    s.collection.objects.link(co)
    s.camera = co
    d = Vector(direction).normalized()
    co.location = Vector(target) + d * 24.0
    co.rotation_euler = d.to_track_quat('Z', 'Y').to_euler()
    cd.ortho_scale = scale


def make_ground(s):
    me = bpy.data.meshes.new('ground')
    me.from_pydata([(-30, -30, 0), (30, -30, 0), (30, 30, 0), (-30, 30, 0)], [], [(0, 1, 2, 3)])
    o = bpy.data.objects.new('ground', me)
    s.collection.objects.link(o)
    m = bpy.data.materials.new('ground')
    m.use_nodes = True
    b = next(n for n in m.node_tree.nodes if n.type == 'BSDF_PRINCIPLED')
    b.inputs['Base Color'].default_value = (0.26, 0.21, 0.16, 1.0)
    b.inputs['Roughness'].default_value = 1.0
    me.materials.append(m)
    o.visible_camera = False
    return o


def render_with_shadow(s, color_path, shadow_path, spp_shadow=40):
    g = make_ground(s)
    s.render.filepath = color_path
    bpy.ops.render.render(write_still=True)

    g.visible_camera = True
    g.is_shadow_catcher = True
    for o in ROOT.children:
        o.is_holdout = True
    s.cycles.samples = spp_shadow
    s.render.filepath = shadow_path
    bpy.ops.render.render(write_still=True)


def gear_hq(x, y, z, r, tooth, n, h, m='steel', bore=0.1, web_holes=0, ph=0.0):
    """A gear wheel with a hub; web_holes — round holes in the disc."""
    step = 2 * math.pi / n
    pts = []
    for i in range(n):
        a = ph + i * step
        for rr, da in ((r - tooth, -0.30), (r, -0.15), (r, 0.15), (r - tooth, 0.30)):
            pts.append((rr * math.cos(a + da * step), rr * math.sin(a + da * step)))
    disc = poly(pts, z, h, m, 0.008, loc=(x, y), seg=1)
    ri = (r - tooth + bore) / 2
    holes = [cyl(x + ri * math.cos(ph + k * 2 * math.pi / web_holes), y + ri * math.sin(ph + k * 2 * math.pi / web_holes), z,
                 (r - tooth - bore) * 0.30, h * 3, m, 0, n=20) for k in range(web_holes)]
    if holes:
        cut(disc, *holes)
    cyl(x, y, z + h * 0.35, bore * 1.45, h * 1.1, m, 0.008, n=24)
    cyl(x, y, z + h * 0.92, bore * 0.80, 0.02, 'soot_steel', 0, n=20)
    return disc


def piston_assembly(p0, p1, r_cyl=0.08, r_rod=0.04, cyl_m='cast_iron', rod_m='chrome'):
    """A hydraulic cylinder: barrel from p0 to the middle, rod to p1."""
    a, b = Vector(p0), Vector(p1)
    mid = a.lerp(b, 0.58)
    tube([tuple(a), tuple(mid)], r_cyl, cyl_m)
    tube([tuple(mid), tuple(b)], r_rod, rod_m)
    sph(*a, r_cyl * 1.1, cyl_m)
    sph(*b, r_rod * 1.6, cyl_m)
