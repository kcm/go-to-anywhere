#!/usr/bin/env python3
"""
Offline tiled world pack compiler (GTA2 + GFS2) for Go To Anywhere (GTA).

Produces under `cities/<city_id>/world/`:
  - manifest.json                     : pack grid index, hashes, stats, far skyline pointer
  - far-skyline.<hash8>.bin.gz        : GFS2 coarse OBB skyline blocks for distant views
  - p_<px>_<pz>.<hash8>.bin.gz        : GTA2 1024 m x 1024 m columnar spatial packs with
                                        65-entry 128 m tile offsets, point-dictionary vertex
                                        deduplication, delta+zigzag+byte-plane shuffling,
                                        baked hill elevations, and offline party-wall culling.

All winding and outward normal math matches js/building-footprints.js:
  - In (x, z) coordinates, outer rings have signed shoelace area < 0
    (THREE.ShapeUtils.isClockWise === true), holes have signed area > 0.
  - Outward normal for edge a -> b is (-dz / len, 0, dx / len).
"""

import gzip
import hashlib
import json
import math
import os
import re
import struct
from collections import defaultdict

import numpy as np
from shapely.geometry import MultiPolygon, Point, Polygon
from shapely.prepared import prep
from shapely.strtree import STRtree

PACK_SIZE = 1024
TILE_SIZE = 128
TILES_PER_SIDE = PACK_SIZE // TILE_SIZE  # 8
TILES_PER_PACK = TILES_PER_SIDE * TILES_PER_SIDE  # 64

# knownMask bits (u8)
KNOWN_HEIGHT = 1 << 0
KNOWN_MATERIAL = 1 << 1
KNOWN_WALL_COLOR = 1 << 2
KNOWN_ROOF_COLOR = 1 << 3
KNOWN_ROOF_SHAPE = 1 << 4
FLAG_STOREFRONTS = 1 << 5
FLAG_IS_HOUSE = 1 << 6
FLAG_IS_PART = 1 << 7

# archFlags bits (u8)
ARCH_BAY_WINDOW = 1 << 0
ARCH_CORNICE = 1 << 1
ARCH_PARAPET = 1 << 2
ARCH_PITCHED_ROOF = 1 << 3
# bits 4..7 hold roofShapeCode (0..15)

# WALL_KINDS matching js/tsl-materials.js
WALL_SHOP = 0
WALL_FRONT = 1
WALL_REAR = 2
WALL_LOT_LINE = 3

ROOF_SHAPE_CODES = {
    'flat': 0,
    'gabled': 1,
    'hipped': 2,
    'pyramidal': 3,
    'gambrel': 4,
    'half-hipped': 5,
    'skillion': 6,
    'dome': 7,
    'onion': 7,
    'mansard': 8,
    'round': 9,
}

CSS_OSM_COLORS = {
    'white': (242, 240, 234),
    'ivory': (244, 240, 226),
    'cream': (239, 230, 206),
    'beige': (222, 210, 184),
    'tan': (204, 178, 138),
    'sand': (218, 201, 166),
    'ochre': (198, 146, 72),
    'yellow': (226, 200, 118),
    'gold': (212, 174, 88),
    'orange': (206, 126, 70),
    'terracotta': (184, 96, 68),
    'brick': (158, 78, 60),
    'red': (168, 68, 58),
    'pink': (222, 178, 178),
    'salmon': (216, 142, 122),
    'brown': (138, 102, 76),
    'maroon': (122, 54, 52),
    'grey': (158, 160, 162),
    'gray': (158, 160, 162),
    'lightgrey': (198, 200, 202),
    'lightgray': (198, 200, 202),
    'darkgrey': (98, 102, 106),
    'darkgray': (98, 102, 106),
    'slate': (112, 124, 134),
    'blue': (98, 134, 164),
    'lightblue': (168, 194, 212),
    'darkblue': (58, 82, 112),
    'teal': (84, 136, 136),
    'green': (118, 144, 112),
    'olive': (124, 132, 92),
    'sage': (154, 168, 142),
    'mint': (176, 204, 186),
    'black': (48, 50, 54),
    'charcoal': (64, 68, 72),
    'silver': (192, 198, 204),
    'bronze': (114, 92, 68),
    'copper': (162, 118, 88),
    'buff': (218, 196, 152),
    'ocher': (198, 146, 72),
    'wheat': (226, 208, 168),
    'khaki': (196, 182, 138),
    'linen': (236, 228, 212),
    'taupe': (156, 140, 126),
    'limestone': (212, 202, 182),
    'sandstone': (198, 174, 138),
}

# Material name -> building style slot (0..10 in js/buildings.js)
MATERIAL_STYLE_MAP = {
    'glass': 2,
    'curtain_wall': 2,
    'mirror_glass': 4,
    'steel': 3,
    'metal': 3,
    'brick': 1,
    'terracotta': 1,
    'clay': 1,
    'stone': 0,
    'limestone': 9,
    'granite': 0,
    'marble': 9,
    'sandstone': 0,
    'concrete': 0,
    'plaster': 0,
    'stucco': 0,
    'wood': 5,
    'timber': 5,
    'clapboard': 5,
    'vinyl': 6,
    'panel': 3,
}

# SF / coastal regional palettes (Painted Ladies pastels, Edwardian limestone, brick, stucco)
SF_VICTORIAN_PALETTE = [
    (226, 214, 192),  # warm cream
    (184, 204, 214),  # fog blue
    (194, 206, 182),  # sage green
    (224, 190, 178),  # dusty rose
    (232, 216, 164),  # butter yellow
    (204, 196, 212),  # pale lavender
    (216, 188, 152),  # honey ochre
    (176, 188, 178),  # seafoam grey
    (236, 232, 222),  # ivory
    (188, 158, 142),  # muted terracotta
]
SF_HILLS_PALETTE = [
    (224, 214, 196),
    (212, 204, 188),
    (234, 228, 216),
    (196, 186, 168),
    (208, 198, 184),
]
SF_BRICK_PALETTE = [
    (168, 96, 72),
    (152, 84, 62),
    (184, 118, 82),
    (196, 154, 108),
    (138, 76, 58),
]
SF_STUCCOS_PALETTE = [
    (228, 220, 204),
    (214, 206, 190),
    (202, 212, 214),
    (226, 210, 196),
    (194, 198, 192),
    (218, 208, 184),
]
GLASS_TINT_PALETTE = [
    (36, 76, 106),
    (44, 84, 104),
    (48, 62, 74),
    (66, 98, 122),
    (58, 54, 48),
    (82, 112, 134),
]
ROOF_GRAVEL_PALETTE = [
    (96, 98, 102),
    (112, 108, 102),
    (82, 86, 92),
    (128, 122, 112),
    (108, 86, 72),
]

# Regional wall and roof palettes for all remaining 20 cities
PARIS_WALL_PALETTE = [
    (232, 224, 206),  # Haussmann cream limestone
    (222, 212, 192),  # warm Lutetian limestone
    (238, 232, 218),  # pale ivory stone
    (212, 200, 178),  # aged sandstone
    (226, 216, 198),  # soft ochre stone
]
PARIS_ROOF_PALETTE = [
    (92, 104, 118),   # Parisian zinc grey-blue
    (78, 90, 104),    # weathered slate-zinc
    (104, 116, 128),  # light zinc
    (68, 78, 92),     # dark mansard slate
]
SLATE_ROOF_PALETTE = [
    (72, 76, 84),     # dark slate
    (88, 92, 100),    # charcoal slate
    (62, 66, 74),     # deep slate
    (98, 94, 90),     # weathered grey-brown slate
]
TERRACOTTA_ROOF_PALETTE = [
    (178, 94, 66),    # classic terracotta tile
    (162, 82, 58),    # aged clay tile
    (194, 114, 78),   # sun-baked tile
    (148, 78, 56),    # deep sienna tile
]
AMSTERDAM_WALL_PALETTE = [
    (124, 64, 52),    # dark canal brick
    (148, 74, 56),    # warm Dutch red brick
    (92, 68, 58),     # charcoal brown brick
    (228, 220, 202),  # gable cream
    (112, 58, 48),    # plum brick
    (68, 64, 62),     # near-black merchant house
]
VENICE_WALL_PALETTE = [
    (214, 168, 98),   # Venetian ochre
    (188, 108, 82),   # faded terracotta
    (212, 152, 138),  # Venetian rose
    (234, 218, 178),  # buttercream plaster
    (222, 206, 184),  # warm aged plaster
    (198, 132, 92),   # burnt sienna stucco
]
BARCELONA_WALL_PALETTE = [
    (224, 206, 176),  # Eixample warm sandstone
    (214, 176, 122),  # honey ochre
    (198, 126, 92),   # Catalan terracotta
    (232, 222, 200),  # sunlit cream
    (218, 192, 158),  # warm travertine
]
LONDON_WALL_PALETTE = [
    (198, 176, 132),  # London yellow stock brick
    (156, 78, 60),    # Georgian red brick
    (222, 216, 202),  # Portland stone
    (236, 232, 220),  # Regency cream stucco
    (176, 148, 114),  # weathered buff brick
]
NORTHEAST_WALL_PALETTE = [
    (128, 84, 68),    # brownstone
    (154, 78, 60),    # classic red brick
    (212, 202, 182),  # warm limestone
    (188, 182, 172),  # precast stone
    (142, 102, 82),   # dark rusticated brick
    (222, 214, 198),  # pale terra cotta / stone
]
EASTASIA_WALL_PALETTE = [
    (204, 204, 200),  # warm modern concrete
    (224, 220, 212),  # pale ceramic tile
    (236, 234, 228),  # off-white facade
    (176, 182, 188),  # cool grey tower panel
    (214, 204, 188),  # light sand tile
]
COASTAL_WALL_PALETTE = [
    (234, 226, 210),  # sun-washed stucco
    (222, 206, 178),  # warm coastal sandstone
    (240, 238, 232),  # off-white plaster
    (226, 196, 156),  # soft ochre
    (224, 182, 166),  # soft coral
    (202, 214, 212),  # pale sea mist
]
NORTHAM_WALL_PALETTE = [
    (162, 92, 72),    # brick
    (196, 174, 144),  # warm wood / clapboard
    (168, 182, 164),  # Pacific sage
    (228, 222, 208),  # cream siding
    (138, 148, 158),  # slate grey
    (214, 198, 174),  # warm taupe
]


_HEX6_RE = re.compile(r'^#?([0-9a-fA-F]{6})$')
_HEX3_RE = re.compile(r'^#?([0-9a-fA-F]{3})$')


def parse_osm_color(val):
    if not val:
        return None
    s = str(val).strip().lower()
    if not s:
        return None
    s = s.split(';')[0].strip().replace(' ', '').replace('-', '').replace('_', '')
    m6 = _HEX6_RE.match(s)
    if m6:
        h = m6.group(1)
        return (int(h[0:2], 16), int(h[2:4], 16), int(h[4:6], 16))
    m3 = _HEX3_RE.match(s)
    if m3:
        h = m3.group(1)
        return (int(h[0] * 2, 16), int(h[1] * 2, 16), int(h[2] * 2, 16))
    return CSS_OSM_COLORS.get(s)


def _deterministic_u32(x, z, seed_offset=0):
    h = int(round(x * 73.0 + z * 131.0)) + seed_offset * 977
    h = ((h ^ (h >> 16)) * 0x45d9f3b) & 0xFFFFFFFF
    h = ((h ^ (h >> 16)) * 0x45d9f3b) & 0xFFFFFFFF
    h = (h ^ (h >> 16)) & 0xFFFFFFFF
    return h


def _signed_area_xz(ring):
    """Shoelace area in (x, z). Negative matches THREE.ShapeUtils.isClockWise === true."""
    a = 0.0
    n = len(ring)
    for i in range(n):
        x0, z0 = ring[i]
        x1, z1 = ring[(i + 1) % n]
        a += x0 * z1 - x1 * z0
    return 0.5 * a


def _orient_ring_xz(coords, is_hole=False):
    pts = [(float(x), float(z)) for x, z in coords]
    if len(pts) > 1 and abs(pts[0][0] - pts[-1][0]) < 1e-6 and abs(pts[0][1] - pts[-1][1]) < 1e-6:
        pts.pop()
    if len(pts) < 3:
        return None
    sa = _signed_area_xz(pts)
    if abs(sa) < 0.05:
        return None
    # Outer ring must have signed area < 0 (CW in Cartesian x,z); hole must have > 0
    if (sa < 0) == is_hole:
        pts.reverse()
    return pts


def _morton_u16(x, z):
    ix = max(0, min(65535, int(round(x + 32768.0))))
    iz = max(0, min(65535, int(round(z + 32768.0))))
    def part1by1(n):
        n &= 0xFFFF
        n = (n | (n << 8)) & 0x00FF00FF
        n = (n | (n << 4)) & 0x0F0F0F0F
        n = (n | (n << 2)) & 0x33333333
        n = (n | (n << 1)) & 0x55555555
        return n
    return part1by1(ix) | (part1by1(iz) << 1)


def encode_column_bytes(values, dtype, enc):
    """
    Encode a numeric sequence into column bytes.
      dtype: 'u8' | 'i16' | 'u16' | 'i32'
      enc:   'raw' | 'shuffle' | 'dzs' (delta + zigzag + byte-plane shuffle)
    """
    dtype_map = {
        'u8': (np.uint8, 1),
        'i16': (np.int16, 2),
        'u16': (np.uint16, 2),
        'i32': (np.int32, 4),
    }
    np_dt, elem_bytes = dtype_map[dtype]
    arr = np.asarray(values, dtype=np_dt)
    n = arr.shape[0]
    if n == 0:
        return b''

    if enc == 'raw':
        return arr.astype(np.dtype(np_dt).newbyteorder('<'), copy=False).tobytes()

    if enc == 'shuffle':
        raw = arr.astype(np.dtype(np_dt).newbyteorder('<'), copy=False).view(np.uint8).reshape(n, elem_bytes)
        return np.ascontiguousarray(raw.T).tobytes()

    if enc == 'dzs':
        i64 = arr.astype(np.int64)
        deltas = np.empty_like(i64)
        deltas[0] = i64[0]
        if n > 1:
            deltas[1:] = i64[1:] - i64[:-1]
        if elem_bytes == 1:
            u = ((deltas << 1) ^ (deltas >> 63)).astype(np.uint8)
            return u.tobytes()
        elif elem_bytes == 2:
            d16 = deltas.astype(np.int16).astype(np.int32)
            u = ((d16 << 1) ^ (d16 >> 31)).astype('<u2')
        else:
            d32 = deltas.astype(np.int32)
            u = (((d32.astype(np.int64) << 1) ^ (d32.astype(np.int64) >> 31)) & 0xFFFFFFFF).astype('<u4')
        raw = u.view(np.uint8).reshape(n, elem_bytes)
        return np.ascontiguousarray(raw.T).tobytes()

    raise ValueError(f"Unsupported column encoding: {enc}")


def _make_elevation_sampler(ex0, ez0, step, cols, rows, elv_cm):
    if elv_cm is None or cols < 2 or rows < 2 or step <= 0:
        return lambda x, z: 0.0
    h_m = np.asarray(elv_cm, dtype=np.float32).reshape(rows, cols) * 0.01

    def sample(x, z):
        fx = (x - ex0) / step
        fz = (z - ez0) / step
        if fx <= 0.0:
            ix = 0
            ax = 0.0
        elif fx >= cols - 1:
            ix = cols - 2
            ax = 1.0
        else:
            ix = int(fx)
            ax = fx - ix
        if fz <= 0.0:
            iz = 0
            az = 0.0
        elif fz >= rows - 1:
            iz = rows - 2
            az = 1.0
        else:
            iz = int(fz)
            az = fz - iz
        h00 = float(h_m[iz, ix])
        h10 = float(h_m[iz, ix + 1])
        h01 = float(h_m[iz + 1, ix])
        h11 = float(h_m[iz + 1, ix + 1])
        return (h00 * (1.0 - ax) + h10 * ax) * (1.0 - az) + (h01 * (1.0 - ax) + h11 * ax) * az

    return sample


def _poly_parts(geom):
    if geom is None or geom.is_empty:
        return []
    if isinstance(geom, Polygon):
        return [geom]
    if isinstance(geom, MultiPolygon):
        return [p for p in geom.geoms if isinstance(p, Polygon) and not p.is_empty]
    return []


def _point_in_ring(x, z, flat_ring):
    inside = False
    n = len(flat_ring) // 2
    j = n - 1
    for i in range(n):
        xi, zi = flat_ring[2 * i], flat_ring[2 * i + 1]
        xj, zj = flat_ring[2 * j], flat_ring[2 * j + 1]
        if ((zi > z) != (zj > z)) and (x < (xj - xi) * (z - zi) / ((zj - zi) or 1e-9) + xi):
            inside = not inside
        j = i
    return inside


def _build_historic_checker(historic_districts):
    boxes = []
    for h in historic_districts or []:
        rings = h.get('rings', []) if isinstance(h, dict) else ([h[1:]] if isinstance(h, (list, tuple)) and len(h) > 1 else [])
        name = (h.get('name', '') if isinstance(h, dict) else (h[0] if isinstance(h, (list, tuple)) else '')).lower()
        for ring in rings:
            if len(ring) >= 6:
                xs = ring[0::2]
                zs = ring[1::2]
                boxes.append((min(xs), min(zs), max(xs), max(zs), ring, name))

    def check(x, z):
        for x0, z0, x1, z1, ring, name in boxes:
            if x0 <= x <= x1 and z0 <= z <= z1 and _point_in_ring(x, z, ring):
                return name or 'historic'
        return ''

    return check


def _sf_region_palette(city_id, x, z, hist_name, kind, mat_name, height, h_val):
    """Select regionally calibrated wall RGB and style slot when OSM tags are absent."""
    if city_id == 'sanfrancisco':
        # Painted Ladies / Victorian neighborhoods
        if (
            'alamo' in hist_name
            or 'haight' in hist_name
            or (-2800 <= x <= -1900 and 950 <= z <= 1650)  # Alamo Square
            or (-4050 <= x <= -2850 and 1650 <= z <= 2400)  # Haight-Ashbury
            or (-2850 <= x <= -2050 and 2550 <= z <= 3350)  # Castro
            or (-2650 <= x <= -1950 and 3850 <= z <= 4700)  # Noe Valley
            or (-2150 <= x <= -1250 and 2450 <= z <= 3900)  # Mission
        ):
            return SF_VICTORIAN_PALETTE[h_val % len(SF_VICTORIAN_PALETTE)], False
        # Chinatown / North Beach / Jackson Square brick & warm ochre
        if (
            'chinatown' in hist_name
            or 'jackson' in hist_name
            or (-100 <= x <= 820 and -1650 <= z <= -250)
        ):
            return SF_BRICK_PALETTE[h_val % len(SF_BRICK_PALETTE)], False
        # Nob Hill / Pacific Heights / Russian Hill warm limestone & cream
        if (-2550 <= x <= -100 and -1800 <= z <= 50):
            return SF_HILLS_PALETTE[h_val % len(SF_HILLS_PALETTE)], False
        # Marina / Sunset / Richmond coastal pastel stucco
        return SF_STUCCOS_PALETTE[h_val % len(SF_STUCCOS_PALETTE)], False

    # City-specific regional palettes (leaving SF above untouched)
    if city_id == 'paris':
        return PARIS_WALL_PALETTE[h_val % len(PARIS_WALL_PALETTE)], False
    if city_id == 'amsterdam':
        return AMSTERDAM_WALL_PALETTE[h_val % len(AMSTERDAM_WALL_PALETTE)], False
    if city_id == 'venice':
        return VENICE_WALL_PALETTE[h_val % len(VENICE_WALL_PALETTE)], False
    if city_id == 'barcelona':
        return BARCELONA_WALL_PALETTE[h_val % len(BARCELONA_WALL_PALETTE)], False
    if city_id == 'london':
        return LONDON_WALL_PALETTE[h_val % len(LONDON_WALL_PALETTE)], False
    if city_id in ('newyork', 'boston', 'chicago'):
        if hist_name:
            return SF_BRICK_PALETTE[h_val % len(SF_BRICK_PALETTE)], False
        return NORTHEAST_WALL_PALETTE[h_val % len(NORTHEAST_WALL_PALETTE)], False
    if city_id in ('tokyo', 'hongkong'):
        if hist_name:
            return SF_HILLS_PALETTE[h_val % len(SF_HILLS_PALETTE)], False
        return EASTASIA_WALL_PALETTE[h_val % len(EASTASIA_WALL_PALETTE)], False
    if city_id in ('rio', 'capetown', 'sydney', 'tampa', 'pompanobeach'):
        if hist_name and height < 24.0:
            return VENICE_WALL_PALETTE[h_val % len(VENICE_WALL_PALETTE)], False
        return COASTAL_WALL_PALETTE[h_val % len(COASTAL_WALL_PALETTE)], False
    if city_id in ('seattle', 'vancouver', 'oakland', 'annarbor', 'royaloak'):
        if hist_name:
            return SF_BRICK_PALETTE[h_val % len(SF_BRICK_PALETTE)], False
        return NORTHAM_WALL_PALETTE[h_val % len(NORTHAM_WALL_PALETTE)], False

    # Generic fallback for any custom city
    if hist_name:
        return SF_BRICK_PALETTE[h_val % len(SF_BRICK_PALETTE)], False
    if kind == 1:
        return SF_VICTORIAN_PALETTE[h_val % len(SF_VICTORIAN_PALETTE)], False
    return SF_STUCCOS_PALETTE[h_val % len(SF_STUCCOS_PALETTE)], False


def _choose_style_and_colors(city_id, rec, hist_name, zoning_fn, is_part):
    x, z = rec['cx'], rec['cz']
    h = float(rec['height'])
    kind = int(rec.get('kind', 1))
    area = float(rec.get('area', 100.0))
    tags_mat = str(rec.get('material') or '').strip().lower().split(';')[0].strip()
    wall_rgb = parse_osm_color(rec.get('color'))
    roof_rgb = parse_osm_color(rec.get('roof_color'))
    roof_shape_str = str(rec.get('roof_shape') or '').strip().lower()
    roof_shape_code = ROOF_SHAPE_CODES.get(roof_shape_str, 0)
    has_explicit_height = bool(rec.get('has_explicit_height', False))
    has_explicit_roof_shape = bool(roof_shape_str in ROOF_SHAPE_CODES)
    has_explicit_material = bool(tags_mat)
    has_explicit_wall_color = wall_rgb is not None
    has_explicit_roof_color = roof_rgb is not None

    hv = _deterministic_u32(x, z, 11)
    tone = ((hv & 0xFFFF) / 65535.0)
    use = zoning_fn(x, z) if zoning_fn else 0

    # Style slot mapping (matches js/buildings.js lines 243-332)
    style = None
    if tags_mat in MATERIAL_STYLE_MAP:
        style = MATERIAL_STYLE_MAP[tags_mat]
        if style == 2 and h >= 55 and (hv % 3 == 0):
            style = 4
        elif style == 2 and (hv % 3 == 1):
            style = 3
    if style is None:
        if kind == 1:
            if h < 13:
                style = 1 if tone < 0.18 else (5 + (hv % 3))
            else:
                style = 1 if tone < 0.68 else 0
        elif kind == 2:
            if h < 16:
                style = 1 if tone < 0.62 else 0
            else:
                style = 2 if tone < 0.5 else 3
        elif kind == 3:
            if h < 14:
                style = 1 if tone < 0.45 else 3
            else:
                style = 2 if tone < 0.52 else (3 if tone < 0.80 else 4)
        elif kind == 5:
            style = 2 if (h > 30 and tone < 0.45) else (8 if tone < 0.62 else 9)
        elif kind == 6:
            style = 10 if tone < 0.6 else 9
        else:
            style = 1 if (h < 40 and tone < 0.55) else (0 if h < 40 else 3)

        if kind != 5 and hist_name and h < 30 and not has_explicit_material:
            style = 1 if tone < 0.62 else 0
        elif use == 9 and kind != 5:
            style = 0 if tone < 0.5 else 1
        elif use == 10 and kind != 5 and h < 20:
            style = 10 if tone < 0.7 else 3

    is_glass = style in (2, 3, 4)

    if wall_rgb is None:
        if is_glass:
            wall_rgb = GLASS_TINT_PALETTE[hv % len(GLASS_TINT_PALETTE)]
        else:
            wall_rgb, _ = _sf_region_palette(city_id, x, z, hist_name, kind, tags_mat, h, hv)

    if roof_rgb is None:
        ri = hv >> 8
        if city_id == 'paris':
            roof_rgb = PARIS_ROOF_PALETTE[ri % len(PARIS_ROOF_PALETTE)]
        elif city_id in ('london', 'amsterdam'):
            roof_rgb = SLATE_ROOF_PALETTE[ri % len(SLATE_ROOF_PALETTE)]
        elif city_id in ('venice', 'barcelona'):
            roof_rgb = TERRACOTTA_ROOF_PALETTE[ri % len(TERRACOTTA_ROOF_PALETTE)]
        elif city_id in ('sydney', 'rio', 'capetown', 'tampa', 'pompanobeach') and h <= 14.0 and not is_glass:
            roof_rgb = TERRACOTTA_ROOF_PALETTE[ri % len(TERRACOTTA_ROOF_PALETTE)]
        else:
            roof_rgb = ROOF_GRAVEL_PALETTE[ri % len(ROOF_GRAVEL_PALETTE)]

    # Ground-floor storefronts flag
    storefronts = (
        (not is_part)
        and h >= 6.0
        and kind != 5
        and not (5 <= style <= 7)
        and (kind == 2 or use in (5, 6) or bool(rec.get('has_shop', False)))
    )

    # Small residential house detection (mirrors js/buildings.js line 553)
    is_house_parcel = use not in (5, 6, 10)
    small_shed = area < 70.0 and h < 6.0
    is_house = (not is_part) and (
        (kind == 1 and h <= 9.5 and area < 280.0 and is_house_parcel) or small_shed
    )

    # Known/confidence bitmask
    known_mask = 0
    if has_explicit_height:
        known_mask |= KNOWN_HEIGHT
    if has_explicit_material:
        known_mask |= KNOWN_MATERIAL
    if has_explicit_wall_color:
        known_mask |= KNOWN_WALL_COLOR
    if has_explicit_roof_color:
        known_mask |= KNOWN_ROOF_COLOR
    if has_explicit_roof_shape:
        known_mask |= KNOWN_ROOF_SHAPE
    if storefronts:
        known_mask |= FLAG_STOREFRONTS
    if is_house:
        known_mask |= FLAG_IS_HOUSE
    if is_part:
        known_mask |= FLAG_IS_PART

    # Architectural detail flags for tile worker 3D relief
    arch_flags = (roof_shape_code & 0x0F) << 4
    is_pitched = roof_shape_code in (1, 2, 3, 4, 5, 7, 8)
    if is_pitched:
        arch_flags |= ARCH_PITCHED_ROOF
    elif h >= 6.0 and not is_house:
        arch_flags |= ARCH_PARAPET

    if (not is_glass) and h >= 6.0 and not is_house and (style in (0, 1, 5, 6, 7, 8, 9, 10)):
        arch_flags |= ARCH_CORNICE

    # SF Victorian/Edwardian & Boston brownstone 3D bay windows
    if (
        (not is_glass)
        and (not is_house)
        and 6.0 <= h <= 24.0
        and kind in (1, 2)
        and (city_id in ('sanfrancisco', 'boston') or bool(hist_name))
        and (hv & 3) != 0  # ~75% of qualifying buildings get bay windows
    ):
        arch_flags |= ARCH_BAY_WINDOW

    raw_levels = rec.get('levels')
    if raw_levels is not None and 1 <= raw_levels <= 120:
        floors = int(raw_levels)
    else:
        floor_h = 3.8 if kind in (2, 3, 5, 6) else 3.1
        floors = max(1, min(120, int(round(h / floor_h))))

    year = int(rec.get('year') or 0)
    if year < 0 or year > 2100:
        year = 0

    return {
        'style': int(style),
        'known_mask': known_mask,
        'arch_flags': arch_flags,
        'wall_rgb': wall_rgb,
        'roof_rgb': roof_rgb,
        'floors': floors,
        'year': year,
        'seed': hv & 0xFFFF,
        'storefronts': storefronts,
        'is_house': is_house,
        'is_glass': is_glass,
    }


def _pack_section(header_cols, columns_data):
    """Concatenate encoded column payloads and record byte offsets/lengths."""
    buf = bytearray()
    for name, values, dtype, enc in columns_data:
        raw = encode_column_bytes(values, dtype, enc)
        header_cols[name] = {
            'offset': len(buf),
            'length': len(raw),
            'dtype': dtype,
            'enc': enc,
        }
        buf.extend(raw)
    return buf


def _write_binary_gz(path, magic, header_dict, payload_bytes):
    hdr_bytes = json.dumps(header_dict, separators=(',', ':')).encode('utf-8')
    blob = struct.pack('<4sI', magic, len(hdr_bytes)) + hdr_bytes + bytes(payload_bytes)
    gz_bytes = gzip.compress(blob, compresslevel=9, mtime=0)
    with open(path, 'wb') as f:
        f.write(gz_bytes)
    return len(gz_bytes), len(blob), hashlib.sha256(gz_bytes).hexdigest()


def build_world_packs(
    city_id,
    out_dir,
    buildings,
    building_part_polys=None,
    elevation_grid=None,
    historic_districts=None,
    zoning_fn=None,
    sampled_archetypes=None,
):
    """
    Build GTA2 1 km tiled spatial packs + GFS2 far skyline into `out_dir/world/`.
    `elevation_grid`: optional tuple `(ex0, ez0, step, cols, rows, elv_cm)`.
    """
    world_dir = os.path.join(out_dir, 'world')
    os.makedirs(world_dir, exist_ok=True)
    # Remove stale pack files from previous builds
    for fn in os.listdir(world_dir):
        if fn.endswith('.bin.gz') or fn == 'manifest.json':
            try:
                os.remove(os.path.join(world_dir, fn))
            except OSError:
                pass

    sample_elev = _make_elevation_sampler(*elevation_grid) if elevation_grid else (lambda x, z: 0.0)
    hist_at = _build_historic_checker(historic_districts)

    # Filter & normalize building records + parts
    items = []
    # Main footprints indexed for offline party-wall STRtree
    occluder_geoms = []
    occluder_preps = []
    occluder_tops = []
    occluder_ids = []

    def process_record(rec, is_part):
        geom = rec.get('geom')
        polys = _poly_parts(geom)
        if not polys:
            return
        # Simplify slightly to drop collinear / micro-jitter vertices while keeping footprints crisp
        clean_polys = []
        total_area = 0.0
        min_g = float('inf')
        max_g = float('-inf')
        for p in polys:
            sp = p.simplify(0.20, preserve_topology=True)
            for sub in _poly_parts(sp):
                if sub.area < 8.0:
                    continue
                ext = _orient_ring_xz(sub.exterior.coords, is_hole=False)
                if not ext:
                    continue
                holes = []
                for h in sub.interiors:
                    hr = _orient_ring_xz(h.coords, is_hole=True)
                    if hr:
                        holes.append(hr)
                clean_polys.append((ext, holes))
                total_area += sub.area
                for vx, vz in ext:
                    gh = sample_elev(vx, vz)
                    if gh < min_g:
                        min_g = gh
                    if gh > max_g:
                        max_g = gh
        if not clean_polys:
            return
        cx = float(rec['cx'])
        cz = float(rec['cz'])
        gc = sample_elev(cx, cz)
        min_g = min(min_g, gc)
        max_g = max(max_g, gc)
        ground_y = max_g + 0.24
        height_m = max(2.5, min(650.0, float(rec.get('height', 6.0))))
        min_height_m = max(0.0, min(height_m - 1.0, float(rec.get('min_height', 0.0))))

        hist_name = hist_at(cx, cz)
        meta = _choose_style_and_colors(
            city_id,
            {**rec, 'area': total_area, 'height': height_m},
            hist_name,
            zoning_fn,
            is_part,
        )

        rec_id = len(items)
        entry = {
            'id': rec_id,
            'cx': cx,
            'cz': cz,
            'ground_y': ground_y,
            'min_ground_y': min_g,
            'height': height_m,
            'min_height': min_height_m,
            'kind': max(1, min(6, int(rec.get('kind', 1)))),
            'area': total_area,
            'is_part': is_part,
            'polys': clean_polys,
            'geom': geom,
            'meta': meta,
        }
        items.append(entry)

        if not is_part:
            top_y = ground_y + height_m
            for sub in _poly_parts(geom):
                if sub.area >= 8.0:
                    occluder_geoms.append(sub)
                    occluder_preps.append(prep(sub))
                    occluder_tops.append(top_y)
                    occluder_ids.append(rec_id)

    for b in buildings:
        process_record(b, is_part=False)
    for bp in (building_part_polys or []):
        process_record(bp, is_part=True)

    # Build STRtree for fast offline party-wall queries
    strtree = STRtree(occluder_geoms) if occluder_geoms else None
    has_np_idx = False
    if strtree is not None and len(occluder_geoms) > 0:
        # Shapely 2 returns integer indices from query()
        test_res = strtree.query(occluder_geoms[0])
        has_np_idx = len(test_res) == 0 or isinstance(test_res[0], (int, np.integer))

    def query_occluders(pt):
        if strtree is None:
            return ()
        hits = strtree.query(pt)
        if has_np_idx:
            return hits
        return ()

    # Classify walls and partition into 1 km packs + far skyline
    packs = defaultdict(list)
    far_items = []
    total_edges = 0
    party_edges = 0
    fully_culled_edges = 0
    total_parts = 0

    for entry in items:
        if entry['is_part']:
            total_parts += 1
        cx, cz = entry['cx'], entry['cz']
        ground_y = entry['ground_y']
        height_m = entry['height']
        min_height_m = entry['min_height']
        meta = entry['meta']
        rec_id = entry['id']
        px = math.floor(cx / PACK_SIZE)
        pz = math.floor(cz / PACK_SIZE)
        tx = max(0, min(TILES_PER_SIDE - 1, math.floor((cz - pz * PACK_SIZE) / TILE_SIZE)))
        tz = max(0, min(TILES_PER_SIDE - 1, math.floor((cx - px * PACK_SIZE) / TILE_SIZE)))
        tile_idx = tx * TILES_PER_SIDE + tz
        entry['px'] = px
        entry['pz'] = pz
        entry['tile_idx'] = tile_idx
        entry['morton'] = _morton_u16(cx, cz)

        rings_out = []
        # Skip neighbor party-wall checks for tall towers' upper parts or isolated houses (>3m away is fast anyway)
        check_party = (not entry['is_part']) and (height_m <= 90.0) and (not meta['is_house']) and (strtree is not None)
        wall_default = WALL_SHOP if meta['storefronts'] else WALL_FRONT

        for ext, holes in entry['polys']:
            for ring_pts, is_hole in [(ext, False)] + [(h, True) for h in holes]:
                edge_kinds = []
                edge_hiddens = []
                n = len(ring_pts)
                for i in range(n):
                    ax, az = ring_pts[i]
                    bx, bz = ring_pts[(i + 1) % n]
                    total_edges += 1
                    if is_hole:
                        edge_kinds.append(WALL_REAR)
                        edge_hiddens.append(0)
                        continue
                    if not check_party:
                        edge_kinds.append(wall_default)
                        edge_hiddens.append(0)
                        continue
                    dx = bx - ax
                    dz = bz - az
                    length = math.hypot(dx, dz)
                    if length < 0.35:
                        edge_kinds.append(WALL_LOT_LINE)
                        edge_hiddens.append(int(round(height_m * 10)))
                        party_edges += 1
                        fully_culled_edges += 1
                        continue
                    nx = -dz / length
                    nz = dx / length
                    hit_min_top = float('inf')
                    all_hit = True
                    for t in (0.2, 0.5, 0.8):
                        sx = ax + dx * t + nx * 0.85
                        sz = az + dz * t + nz * 0.85
                        pt = Point(sx, sz)
                        sample_top = 0.0
                        for gi in query_occluders(pt):
                            if occluder_ids[gi] == rec_id:
                                continue
                            if occluder_preps[gi].contains(pt):
                                top = occluder_tops[gi]
                                if top > sample_top:
                                    sample_top = top
                        if sample_top <= ground_y + 0.5:
                            all_hit = False
                            break
                        if sample_top < hit_min_top:
                            hit_min_top = sample_top
                    if all_hit and hit_min_top < float('inf'):
                        hidden_m = max(0.0, hit_min_top - ground_y)
                        hidden_dm = max(0, min(65535, int(round(hidden_m * 10.0))))
                        edge_kinds.append(WALL_LOT_LINE)
                        edge_hiddens.append(hidden_dm)
                        party_edges += 1
                        if hidden_m >= height_m - 0.35:
                            fully_culled_edges += 1
                    else:
                        edge_kinds.append(wall_default)
                        edge_hiddens.append(0)
                rings_out.append((ring_pts, is_hole, edge_kinds, edge_hiddens))

        entry['rings_out'] = rings_out
        packs[(px, pz)].append(entry)

        # Far skyline candidate (tall or landmark-massing buildings)
        if height_m >= 16.0 or (entry['area'] >= 800.0 and height_m >= 10.0):
            try:
                mrr = entry['geom'].minimum_rotated_rectangle
                rc = list(mrr.exterior.coords)
                if len(rc) >= 4:
                    dx0, dz0 = rc[1][0] - rc[0][0], rc[1][1] - rc[0][1]
                    dx1, dz1 = rc[2][0] - rc[1][0], rc[2][1] - rc[1][1]
                    l0 = math.hypot(dx0, dz0)
                    l1 = math.hypot(dx1, dz1)
                    if l0 >= 2.0 and l1 >= 2.0:
                        rot = math.atan2(dz0, dx0)
                        c_pt = mrr.centroid
                        far_items.append((
                            px, pz,
                            int(round(c_pt.x * 10.0)),
                            int(round(c_pt.y * 10.0)),
                            max(1, min(65535, int(round(l0 * 10.0)))),
                            max(1, min(65535, int(round(l1 * 10.0)))),
                            int(round(rot * 1000.0)),
                            max(-32768, min(32767, int(round((ground_y + min_height_m) * 10.0)))),
                            max(-32768, min(32767, int(round((ground_y + height_m + 0.22) * 10.0)))),
                            meta['wall_rgb'][0],
                            meta['wall_rgb'][1],
                            meta['wall_rgb'][2],
                            1 if meta['is_glass'] else 0,
                        ))
            except Exception:
                pass

    # Encode each 1 km pack
    pack_manifest = []
    total_gz_bytes = 0
    total_raw_bytes = 0
    total_dict_verts = 0
    total_edge_verts = 0

    for (px, pz) in sorted(packs.keys()):
        plist = packs[(px, pz)]
        plist.sort(key=lambda e: (e['tile_idx'], e['morton']))

        tile_offsets = [0] * (TILES_PER_PACK + 1)
        for e in plist:
            tile_offsets[e['tile_idx'] + 1] += 1
        for t in range(1, TILES_PER_PACK + 1):
            tile_offsets[t] += tile_offsets[t - 1]

        b_cx, b_cz = [], []
        b_ground, b_min_ground = [], []
        b_min_h, b_h = [], []
        b_kind, b_style, b_floors = [], [], []
        b_known, b_arch = [], []
        b_wr, b_wg, b_wb = [], [], []
        b_rr, b_rg, b_rb = [], [], []
        b_year, b_seed, b_rcount = [], [], []

        r_vcount, r_ishole = [], []
        e_vidx_delta, e_wkind, e_hidden = [], [], []

        vert_dict = {}
        dict_x, dict_z = [], []
        prev_vidx = -1

        for e in plist:
            meta = e['meta']
            b_cx.append(int(round(e['cx'] * 10.0)))
            b_cz.append(int(round(e['cz'] * 10.0)))
            b_ground.append(max(-32768, min(32767, int(round(e['ground_y'] * 10.0)))))
            b_min_ground.append(max(-32768, min(32767, int(round(e['min_ground_y'] * 10.0)))))
            b_min_h.append(max(0, min(65535, int(round(e['min_height'] * 10.0)))))
            b_h.append(max(1, min(65535, int(round(e['height'] * 10.0)))))
            b_kind.append(e['kind'])
            b_style.append(meta['style'])
            b_floors.append(meta['floors'])
            b_known.append(meta['known_mask'])
            b_arch.append(meta['arch_flags'])
            b_wr.append(meta['wall_rgb'][0])
            b_wg.append(meta['wall_rgb'][1])
            b_wb.append(meta['wall_rgb'][2])
            b_rr.append(meta['roof_rgb'][0])
            b_rg.append(meta['roof_rgb'][1])
            b_rb.append(meta['roof_rgb'][2])
            b_year.append(meta['year'])
            b_seed.append(meta['seed'])
            b_rcount.append(min(255, len(e['rings_out'])))

            for ring_pts, is_hole, edge_kinds, edge_hiddens in e['rings_out'][:255]:
                r_vcount.append(len(ring_pts))
                r_ishole.append(1 if is_hole else 0)
                for (vx, vz), wk, hd in zip(ring_pts, edge_kinds, edge_hiddens):
                    qkey = (int(round(vx * 10.0)), int(round(vz * 10.0)))
                    vidx = vert_dict.get(qkey)
                    if vidx is None:
                        vidx = len(dict_x)
                        vert_dict[qkey] = vidx
                        dict_x.append(qkey[0])
                        dict_z.append(qkey[1])
                    # Sequential new points encode as 0!
                    e_vidx_delta.append(vidx - (prev_vidx + 1))
                    prev_vidx = vidx
                    e_wkind.append(wk)
                    e_hidden.append(hd)

        total_dict_verts += len(dict_x)
        total_edge_verts += len(e_vidx_delta)

        header_cols = {}
        payload = _pack_section(header_cols, [
            ('cx', b_cx, 'i32', 'dzs'),
            ('cz', b_cz, 'i32', 'dzs'),
            ('groundDm', b_ground, 'i16', 'shuffle'),
            ('minGroundDm', b_min_ground, 'i16', 'shuffle'),
            ('minHeightDm', b_min_h, 'u16', 'shuffle'),
            ('heightDm', b_h, 'u16', 'shuffle'),
            ('kind', b_kind, 'u8', 'raw'),
            ('style', b_style, 'u8', 'raw'),
            ('floors', b_floors, 'u8', 'raw'),
            ('knownMask', b_known, 'u8', 'raw'),
            ('archFlags', b_arch, 'u8', 'raw'),
            ('wallR', b_wr, 'u8', 'raw'),
            ('wallG', b_wg, 'u8', 'raw'),
            ('wallB', b_wb, 'u8', 'raw'),
            ('roofR', b_rr, 'u8', 'raw'),
            ('roofG', b_rg, 'u8', 'raw'),
            ('roofB', b_rb, 'u8', 'raw'),
            ('year', b_year, 'u16', 'shuffle'),
            ('seed', b_seed, 'u16', 'shuffle'),
            ('ringCount', b_rcount, 'u8', 'raw'),
            ('ringVertCount', r_vcount, 'u16', 'shuffle'),
            ('ringIsHole', r_ishole, 'u8', 'raw'),
            ('edgeVertIdx', e_vidx_delta, 'i32', 'dzs'),
            ('edgeWallKind', e_wkind, 'u8', 'raw'),
            ('edgeHiddenDm', e_hidden, 'u16', 'shuffle'),
            ('dictX', dict_x, 'i32', 'dzs'),
            ('dictZ', dict_z, 'i32', 'dzs'),
        ])

        header = {
            'version': 2,
            'cityId': city_id,
            'px': px,
            'pz': pz,
            'packSize': PACK_SIZE,
            'tileSize': TILE_SIZE,
            'buildingCount': len(plist),
            'ringCount': len(r_vcount),
            'edgeCount': len(e_vidx_delta),
            'dictVertCount': len(dict_x),
            'tileBuildingOffsets': tile_offsets,
            'columns': header_cols,
        }

        tmp_path = os.path.join(world_dir, f'p_{px}_{pz}.tmp.bin.gz')
        gz_sz, raw_sz, sha = _write_binary_gz(tmp_path, b'GTA2', header, payload)
        hash8 = sha[:8]
        final_name = f'p_{px}_{pz}.{hash8}.bin.gz'
        final_path = os.path.join(world_dir, final_name)
        os.replace(tmp_path, final_path)

        total_gz_bytes += gz_sz
        total_raw_bytes += raw_sz
        pack_manifest.append({
            'key': f'{px},{pz}',
            'px': px,
            'pz': pz,
            'file': final_name,
            'hash': hash8,
            'sha256': sha,
            'gzipBytes': gz_sz,
            'rawBytes': raw_sz,
            'buildings': len(plist),
            'edges': len(e_vidx_delta),
            'dictVerts': len(dict_x),
        })

    # Encode far skyline (GFS2)
    far_items.sort(key=lambda r: (r[0], r[1], r[2], r[3]))
    far_cols = {}
    far_payload = _pack_section(far_cols, [
        ('packX', [r[0] for r in far_items], 'i16', 'shuffle'),
        ('packZ', [r[1] for r in far_items], 'i16', 'shuffle'),
        ('cx', [r[2] for r in far_items], 'i32', 'dzs'),
        ('cz', [r[3] for r in far_items], 'i32', 'dzs'),
        ('w', [r[4] for r in far_items], 'u16', 'shuffle'),
        ('d', [r[5] for r in far_items], 'u16', 'shuffle'),
        ('rot', [r[6] for r in far_items], 'i16', 'shuffle'),
        ('baseY', [r[7] for r in far_items], 'i16', 'shuffle'),
        ('topY', [r[8] for r in far_items], 'i16', 'shuffle'),
        ('r', [r[9] for r in far_items], 'u8', 'raw'),
        ('g', [r[10] for r in far_items], 'u8', 'raw'),
        ('b', [r[11] for r in far_items], 'u8', 'raw'),
        ('matKind', [r[12] for r in far_items], 'u8', 'raw'),
    ])
    far_header = {
        'version': 2,
        'cityId': city_id,
        'count': len(far_items),
        'columns': far_cols,
    }
    far_tmp = os.path.join(world_dir, 'far-skyline.tmp.bin.gz')
    far_gz, far_raw, far_sha = _write_binary_gz(far_tmp, b'GFS2', far_header, far_payload)
    far_hash8 = far_sha[:8]
    far_name = f'far-skyline.{far_hash8}.bin.gz'
    os.replace(far_tmp, os.path.join(world_dir, far_name))

    dedup_pct = round(100.0 * (1.0 - (total_dict_verts / max(1, total_edge_verts))), 2)
    stats = {
        'totalBuildings': len(items),
        'totalParts': total_parts,
        'totalEdges': total_edges,
        'partyEdges': party_edges,
        'fullyCulledEdges': fully_culled_edges,
        'dictVertCount': total_dict_verts,
        'totalEdgeVerts': total_edge_verts,
        'dedupPct': dedup_pct,
        'totalGzipBytes': total_gz_bytes,
        'totalRawBytes': total_raw_bytes,
        'packCount': len(pack_manifest),
        'farSkylineCount': len(far_items),
    }

    manifest = {
        'version': 2,
        'cityId': city_id,
        'packSize': PACK_SIZE,
        'tileSize': TILE_SIZE,
        'farSkyline': {
            'file': far_name,
            'hash': far_hash8,
            'sha256': far_sha,
            'gzipBytes': far_gz,
            'rawBytes': far_raw,
            'count': len(far_items),
        },
        'packs': pack_manifest,
        'stats': stats,
    }

    manifest_path = os.path.join(world_dir, 'manifest.json')
    with open(manifest_path, 'w', encoding='utf-8') as f:
        json.dump(manifest, f, separators=(',', ':'))

    print(
        f"Wrote {world_dir}: {len(pack_manifest)} packs ({total_gz_bytes / 1024:.1f} KB gz), "
        f"far-skyline={len(far_items)} ({far_gz / 1024:.1f} KB gz), "
        f"buildings={len(items)} (parts={total_parts}), "
        f"party_edges={party_edges}/{total_edges} (fully_culled={fully_culled_edges}), "
        f"vertex_dedup={dedup_pct}%"
    )
    return manifest


def _read_uvarint(data, pos, end):
    val = 0
    shift = 0
    while True:
        if pos >= end or shift >= 28:
            raise ValueError('Truncated or corrupt varint in NYB1')
        b = data[pos]
        pos += 1
        val |= (b & 0x7F) << shift
        if not (b & 0x80):
            return val, pos
        shift += 7


def read_nyb1_buildings(bldg_gz_path):
    """Decode legacy NYB1 binary building footprints (exact match for js/building-geodata.js)."""
    with open(bldg_gz_path, 'rb') as f:
        raw = f.read()
    if raw[:2] == b'\x1f\x8b':
        raw = gzip.decompress(raw)
    if len(raw) < 12:
        raise ValueError('Invalid NYB1: truncated header')
    magic, meta_len, x_len = struct.unpack_from('<4sII', raw, 0)
    if magic != b'NYB1':
        raise ValueError(f'Invalid NYB1 magic: {magic!r}')
    m_pos = 12
    m_end = 12 + meta_len
    x_pos = m_end
    x_end = x_pos + x_len
    z_pos = x_end
    z_end = len(raw)
    if z_pos > z_end:
        raise ValueError('Invalid NYB1: section out of bounds')

    count, m_pos = _read_uvarint(raw, m_pos, m_end)
    px = 0
    pz = 0
    buildings = []
    for _ in range(count):
        height, m_pos = _read_uvarint(raw, m_pos, m_end)
        kind, m_pos = _read_uvarint(raw, m_pos, m_end)
        n_polys, m_pos = _read_uvarint(raw, m_pos, m_end)
        polys = []
        min_x = float('inf')
        max_x = float('-inf')
        min_z = float('inf')
        max_z = float('-inf')
        for _ in range(n_polys):
            n_rings, m_pos = _read_uvarint(raw, m_pos, m_end)
            rings = []
            for _ in range(n_rings):
                n_pts, m_pos = _read_uvarint(raw, m_pos, m_end)
                pts = []
                for _ in range(n_pts):
                    dx_u, x_pos = _read_uvarint(raw, x_pos, x_end)
                    dz_u, z_pos = _read_uvarint(raw, z_pos, z_end)
                    px += (dx_u >> 1) ^ -(dx_u & 1)
                    pz += (dz_u >> 1) ^ -(dz_u & 1)
                    x = px * 0.5
                    z = pz * 0.5
                    if x < min_x:
                        min_x = x
                    if x > max_x:
                        max_x = x
                    if z < min_z:
                        min_z = z
                    if z > max_z:
                        max_z = z
                    pts.append((x, z))
                if len(pts) >= 3:
                    if pts[0] != pts[-1]:
                        pts.append(pts[0])
                    rings.append(pts)
            if rings and len(rings[0]) >= 4:
                try:
                    p = Polygon(rings[0], [r for r in rings[1:] if len(r) >= 4])
                    if not p.is_valid:
                        p = p.buffer(0)
                    for sub in _poly_parts(p):
                        if sub.area >= 8.0:
                            polys.append(sub)
                except Exception:
                    pass
        if not polys:
            continue
        geom = polys[0] if len(polys) == 1 else MultiPolygon(polys)
        buildings.append({
            'geom': geom,
            'cx': (min_x + max_x) * 0.5,
            'cz': (min_z + max_z) * 0.5,
            'height': max(3.0, float(height)),
            'kind': max(1, min(6, int(kind))),
            'min_height': 0.0,
            'has_explicit_height': False,
        })
    return buildings


def read_elv2_grid(elv_gz_path):
    """Decode legacy ELV2 binary elevation grid (exact match for js/terrain.js)."""
    with open(elv_gz_path, 'rb') as f:
        raw = f.read()
    if raw[:2] == b'\x1f\x8b':
        raw = gzip.decompress(raw)
    if len(raw) < 28 or raw[:4] != b'ELV2':
        raise ValueError('Invalid ELV2 elevation file')
    ex0, ez0, step, cols_f, rows_f, _base_elev = struct.unpack_from('<6f', raw, 4)
    cols = int(round(cols_f))
    rows = int(round(rows_f))
    cm = np.frombuffer(raw, dtype='<u2', count=cols * rows, offset=28)
    return (ex0, ez0, step, cols, rows, cm)


def build_world_packs_from_legacy_dir(city_id, city_dir):
    """Upgrade an existing legacy city pack directory (NYB1 + ELV2) into GTA2 + GFS2 world packs."""
    bldg_path = os.path.join(city_dir, 'building-geodata.bin.gz')
    if not os.path.isfile(bldg_path):
        raise FileNotFoundError(f'Missing {bldg_path}')
    print(f'[world-pack] Reading legacy NYB1 buildings from {bldg_path}...')
    buildings = read_nyb1_buildings(bldg_path)
    print(f'[world-pack] Decoded {len(buildings)} building footprints')

    elv_path = os.path.join(city_dir, 'data', 'elevation.bin.gz')
    elv_grid = None
    if os.path.isfile(elv_path):
        elv_grid = read_elv2_grid(elv_path)
        print(f'[world-pack] Loaded ELV2 elevation grid {elv_grid[3]}x{elv_grid[4]} at {elv_grid[2]} m')

    historic_districts = []
    zoning_fn = None
    districts_path = os.path.join(city_dir, 'data', 'districts.json')
    if os.path.isfile(districts_path):
        with open(districts_path, 'r', encoding='utf-8') as f:
            dj = json.load(f)
        historic_districts = dj.get('historic') or []
        zcell = 150.0
        zgrid = defaultdict(list)
        for item in dj.get('landuse') or []:
            if not isinstance(item, list) or len(item) < 7:
                continue
            code = int(item[0])
            coords = item[1:]
            pts = [(coords[i], coords[i + 1]) for i in range(0, len(coords) - 1, 2)]
            if len(pts) < 3:
                continue
            try:
                p = Polygon(pts)
                if not p.is_valid:
                    p = p.buffer(0)
                if p.is_empty:
                    continue
                minx, minz, maxx, maxz = p.bounds
                p_prep = prep(p)
                for ix in range(int(minx // zcell), int(maxx // zcell) + 1):
                    for iz in range(int(minz // zcell), int(maxz // zcell) + 1):
                        zgrid[(ix, iz)].append((code, minx, minz, maxx, maxz, p_prep))
            except Exception:
                pass
        if zgrid:
            def _zoning(x, z):
                pt = None
                for code, minx, minz, maxx, maxz, p_prep in zgrid.get((int(x // zcell), int(z // zcell)), ()):
                    if minx <= x <= maxx and minz <= z <= maxz:
                        if pt is None:
                            pt = Point(x, z)
                        if p_prep.contains(pt):
                            return code
                return 0
            zoning_fn = _zoning

    # Attach explicit roof shapes from data/roof-shapes.json (flat [x, z, code])
    roof_path = os.path.join(city_dir, 'data', 'roof-shapes.json')
    if os.path.isfile(roof_path):
        code_to_name = {1: 'gabled', 2: 'hipped', 3: 'flat', 4: 'gambrel', 5: 'half-hipped', 6: 'skillion'}
        with open(roof_path, 'r', encoding='utf-8') as f:
            rs_flat = json.load(f)
        if isinstance(rs_flat, list) and len(rs_flat) >= 3:
            bcell = defaultdict(list)
            for bi, b in enumerate(buildings):
                bcell[(int(b['cx'] // 16), int(b['cz'] // 16))].append(bi)
            matched = 0
            for i in range(0, len(rs_flat) - 2, 3):
                rx, rz, rcode = float(rs_flat[i]), float(rs_flat[i + 1]), int(rs_flat[i + 2])
                rname = code_to_name.get(rcode)
                if not rname or rcode == 3:
                    continue
                gx, gz = int(rx // 16), int(rz // 16)
                best_i = -1
                best_d2 = 64.0  # 8 m radius
                for dx in (-1, 0, 1):
                    for dz in (-1, 0, 1):
                        for bi in bcell.get((gx + dx, gz + dz), ()):
                            d2 = (buildings[bi]['cx'] - rx) ** 2 + (buildings[bi]['cz'] - rz) ** 2
                            if d2 < best_d2:
                                best_d2 = d2
                                best_i = bi
                if best_i >= 0:
                    buildings[best_i]['roof_shape'] = rname
                    matched += 1
            print(f'[world-pack] Matched {matched} roof shapes from roof-shapes.json')

    return build_world_packs(
        city_id=city_id,
        out_dir=city_dir,
        buildings=buildings,
        building_part_polys=None,
        elevation_grid=elv_grid,
        historic_districts=historic_districts,
        zoning_fn=zoning_fn,
    )


if __name__ == '__main__':
    import argparse
    parser = argparse.ArgumentParser(description='Compile legacy NYB1+ELV2 city pack into GTA2+GFS2 world packs.')
    parser.add_argument('--city', required=True, help='City ID under cities/<id>/ (e.g. sanfrancisco)')
    parser.add_argument('--cities-dir', default=os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), 'cities'))
    args = parser.parse_args()
    cdir = os.path.join(args.cities_dir, args.city)
    build_world_packs_from_legacy_dir(args.city, cdir)

