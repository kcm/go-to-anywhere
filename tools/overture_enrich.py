#!/usr/bin/env python3
"""
Enrich a Go To Anywhere city pack using Overture Maps GeoParquet on S3 (DuckDB)
and optional municipal open data (DataSF Street Tree Map for San Francisco).

Outputs:
  - cities/<city>/data/civic-props.json: real-world cafes, bike-share docks,
    plaza fountains, and transit shelters.
  - cities/<city>/world/: rebuilt GTA2 + GFS2 packs enriched with Overture
    buildings, building_part setbacks, real facade/roof colors, materials,
    roof shapes, and place-snapped ground-floor storefronts.
"""

import argparse
import gzip
import json
import math
import os
import re
import sys
import urllib.request
from collections import Counter, defaultdict

import duckdb
from shapely import wkb
from shapely.geometry import MultiPolygon, Point, Polygon
from shapely.strtree import STRtree

TOOLS_DIR = os.path.dirname(os.path.abspath(__file__))
if TOOLS_DIR not in sys.path:
    sys.path.insert(0, TOOLS_DIR)

import world_pack_builder as wpb

DEFAULT_RELEASE = '2026-12-16.0'
S3_BASE = 's3://overturemaps-us-west-2/release'

SHOP_CATS = {
    'cafe', 'coffee_shop', 'restaurant', 'bakery', 'bar', 'pub', 'pharmacy',
    'bookstore', 'book_store', 'clothing_store', 'supermarket', 'grocery_store',
    'bank', 'convenience_store', 'deli', 'ice_cream_shop', 'florist',
    'fast_food_restaurant', 'pizza_restaurant', 'retail', 'shopping',
}
CAFE_CATS = {
    'cafe', 'coffee_shop', 'bakery', 'ice_cream_shop', 'bistro',
    'outdoor_seating', 'patisserie', 'tea_room',
}
BIKE_CATS = {
    'bike_sharing', 'bicycle_rental', 'bike_rental', 'bicycle_parking',
}
FOUNTAIN_CATS = {
    'fountain', 'monument', 'sculpture', 'memorial', 'statue', 'landmark_and_historical_building',
}


def load_city_frame(city_dir):
    geo_path = os.path.join(city_dir, 'city-geodata.js')
    with open(geo_path, 'r', encoding='utf-8') as f:
        text = f.read()
    m = re.search(r'export const GEO\s*=\s*(\{.*\});?\s*$', text, re.DOTALL)
    if not m:
        raise ValueError(f'Could not parse GEO object in {geo_path}')
    geo = json.loads(m.group(1))
    frame = geo['frame']
    edge = geo.get('edge') or []
    xs = edge[0::2] if edge else [-2500.0, 2500.0]
    zs = edge[1::2] if edge else [-2500.0, 2500.0]
    bounds_xz = (min(xs), min(zs), max(xs), max(zs))
    return frame, bounds_xz


def frame_bbox_ll(frame, bounds_xz):
    lat0 = float(frame['lat0'])
    lon0 = float(frame['lon0'])
    kx = float(frame['kx'])
    ky = float(frame['ky'])
    bearing = math.radians(float(frame.get('bearingDeg', 0.0)))
    cb, sb = math.cos(bearing), math.sin(bearing)
    x0, z0, x1, z1 = bounds_xz
    lats, lons = [], []
    for x, z in ((x0, z0), (x1, z0), (x1, z1), (x0, z1)):
        # Inverse rotate if city uses a rotated local grid (e.g. Manhattan)
        ux = x * cb - z * sb
        uz = x * sb + z * cb
        lons.append(lon0 + ux / kx)
        lats.append(lat0 - uz / ky)
    return min(lons), min(lats), max(lons), max(lats)


def make_ll_to_xz(frame):
    lat0 = float(frame['lat0'])
    lon0 = float(frame['lon0'])
    kx = float(frame['kx'])
    ky = float(frame['ky'])
    bearing = math.radians(float(frame.get('bearingDeg', 0.0)))
    cb, sb = math.cos(bearing), math.sin(bearing)

    def ll_to_xz(lon, lat):
        ux = (lon - lon0) * kx
        uz = -(lat - lat0) * ky
        if bearing == 0.0:
            return ux, uz
        return ux * cb + uz * sb, -ux * sb + uz * cb

    return ll_to_xz


def project_geom(geom, ll_to_xz):
    if geom is None or geom.is_empty:
        return None
    if isinstance(geom, Polygon):
        ext = [ll_to_xz(x, y) for x, y in geom.exterior.coords]
        holes = [[ll_to_xz(x, y) for x, y in r.coords] for r in geom.interiors]
        if len(ext) < 4:
            return None
        p = Polygon(ext, [h for h in holes if len(h) >= 4])
        if not p.is_valid:
            p = p.buffer(0)
        return p if not p.is_empty else None
    if isinstance(geom, MultiPolygon):
        subs = []
        for g in geom.geoms:
            pg = project_geom(g, ll_to_xz)
            if isinstance(pg, Polygon):
                subs.append(pg)
            elif isinstance(pg, MultiPolygon):
                subs.extend(pg.geoms)
        return MultiPolygon(subs) if subs else None
    return None


def classify_overture_kind(subtype, bclass, height, area):
    st = (subtype or '').lower()
    cl = (bclass or '').lower()
    if cl in ('church', 'cathedral', 'chapel', 'synagogue', 'mosque', 'temple', 'religious') or st == 'religious':
        return 4, True
    if st == 'education' or cl in ('university', 'college', 'school'):
        return 5, False
    if st in ('civic', 'government') or cl in ('civic', 'government', 'public', 'hospital', 'fire_station'):
        return 6, False
    if st == 'commercial' or cl in ('commercial', 'retail', 'office', 'hotel'):
        if cl in ('office', 'hotel') or height >= 26.0:
            return 3, False
        return 2, False
    if st == 'residential' or cl in ('house', 'detached', 'apartments', 'residential', 'terrace', 'semidetached_house'):
        return 1, False
    if area >= 600 and height >= 22:
        return 3, False
    if area >= 350 and height >= 10:
        return 2, False
    return 1, False


def estimate_height(height, num_floors, kind):
    if height is not None and height >= 2.5:
        return float(height), True
    floor_h = 3.8 if kind in (2, 3, 5, 6) else 3.1
    if num_floors is not None and 1 <= num_floors <= 160:
        return float(num_floors) * floor_h, True
    return (12.0 if kind in (2, 3) else 7.5), False


def _is_too_close(grid, gx, gz, x, z, min_d2):
    for dx in (-1, 0, 1):
        for dz in (-1, 0, 1):
            for kx, kz in grid.get((gx + dx, gz + dz), ()):
                if (kx - x) ** 2 + (kz - z) ** 2 < min_d2:
                    return True
    return False


def spatial_thin(items, min_dist, limit):
    if not items:
        return []
    cell_sz = max(1.0, min_dist)
    min_d2 = min_dist * min_dist
    grid = defaultdict(list)
    kept = []
    for item in items:
        x, z = item[0], item[1]
        gx, gz = int(x // cell_sz), int(z // cell_sz)
        if _is_too_close(grid, gx, gz, x, z, min_d2):
            continue
        grid[(gx, gz)].append((x, z))
        kept.append(item)
        if len(kept) >= limit:
            break
    return kept


def load_transit_shelters(city_dir):
    tpath = os.path.join(city_dir, 'data', 'transit.json.gz')
    if not os.path.isfile(tpath):
        return []
    try:
        with gzip.open(tpath, 'rt', encoding='utf-8') as f:
            tj = json.load(f)
    except Exception:
        return []
    stops = tj.get('stops') or []
    raw = []
    for s in stops:
        try:
            if isinstance(s, dict):
                x, z = s.get('x'), s.get('z')
                if x is None or z is None:
                    continue
                rot = round(float(s.get('rot', 0.0)), 3)
                raw.append([round(float(x), 1), round(float(z), 1), rot])
            elif isinstance(s, (list, tuple)) and len(s) >= 2:
                if isinstance(s[0], str) and len(s) >= 3:
                    raw.append([round(float(s[1]), 1), round(float(s[2]), 1), 0.0])
                else:
                    raw.append([round(float(s[0]), 1), round(float(s[1]), 1), 0.0])
        except (TypeError, ValueError):
            continue
    return spatial_thin(raw, 90.0, 180)


def fetch_datasf_trees_summary(city_id):
    if city_id != 'sanfrancisco':
        return None
    url = 'https://data.sfgov.org/resource/tkzw-k3nq.json?$limit=1000&$select=species,latitude,longitude,mapdbh'
    try:
        req = urllib.request.Request(url, headers={'User-Agent': 'go-to-anywhere/1.0'})
        with urllib.request.urlopen(req, timeout=10) as resp:
            rows = json.loads(resp.read().decode('utf-8'))
        counts = Counter()
        for r in rows:
            sp = (r.get('species') or '').split('::')[-1].strip()
            if sp:
                counts[sp] += 1
        top = counts.most_common(6)
        print(f'[datasf] Sampled {len(rows)} SF Street Tree Map records; top species: {top}')
        return {'sampleCount': len(rows), 'topSpecies': [{'name': k, 'count': v} for k, v in top]}
    except Exception as exc:
        print(f'[datasf] Skipped tree species sample ({exc})')
        return None


def fetch_overture_buildings(con, release, bbox_ll, ll_to_xz, bounds_xz):
    xmin, ymin, xmax, ymax = bbox_ll
    x0, z0, x1, z1 = bounds_xz
    b_url = f'{S3_BASE}/{release}/theme=buildings/type=building/*'
    p_url = f'{S3_BASE}/{release}/theme=buildings/type=building_part/*'

    print(f'[overture] Querying buildings for bbox ({xmin:.4f}, {ymin:.4f}, {xmax:.4f}, {ymax:.4f})...')
    b_rows = con.execute(f"""
        SELECT
            height, min_height, num_floors, subtype, class,
            facade_color, facade_material, roof_shape, roof_color,
            ST_AsWKB(geometry)
        FROM read_parquet('{b_url}', hive_partitioning=1)
        WHERE bbox.xmin <= {xmax} AND bbox.xmax >= {xmin}
          AND bbox.ymin <= {ymax} AND bbox.ymax >= {ymin}
          AND COALESCE(is_underground, FALSE) = FALSE
    """).fetchall()

    print(f'[overture] Querying building_part setbacks...')
    p_rows = con.execute(f"""
        SELECT
            height, min_height, num_floors,
            facade_color, facade_material, roof_shape, roof_color,
            ST_AsWKB(geometry)
        FROM read_parquet('{p_url}', hive_partitioning=1)
        WHERE bbox.xmin <= {xmax} AND bbox.xmax >= {xmin}
          AND bbox.ymin <= {ymax} AND bbox.ymax >= {ymin}
          AND COALESCE(is_underground, FALSE) = FALSE
    """).fetchall()

    buildings = []
    parts = []
    color_hits = 0
    roof_hits = 0
    mat_hits = 0

    for row in b_rows:
        h, min_h, floors, subtype, bclass, fcol, fmat, rshape, rcol, geom_wkb = row
        if not geom_wkb:
            continue
        try:
            geom = project_geom(wkb.loads(bytes(geom_wkb)), ll_to_xz)
        except Exception:
            continue
        if geom is None or geom.area < 8.0:
            continue
        c = geom.centroid
        if not (x0 <= c.x <= x1 and z0 <= c.y <= z1):
            continue
        kind, is_church = classify_overture_kind(subtype, bclass, float(h or 0.0), geom.area)
        est_h, has_h = estimate_height(h, floors, kind)
        if fcol:
            color_hits += 1
        if rshape:
            roof_hits += 1
        if fmat:
            mat_hits += 1
        buildings.append({
            'geom': geom,
            'cx': c.x,
            'cz': c.y,
            'height': est_h,
            'min_height': max(0.0, float(min_h or 0.0)),
            'kind': kind,
            'is_church': is_church,
            'levels': int(floors) if floors else None,
            'color': fcol or '',
            'material': fmat or '',
            'roof_shape': rshape or '',
            'roof_color': rcol or '',
            'has_explicit_height': has_h,
            'has_shop': (bclass or '').lower() in ('retail', 'commercial'),
        })

    for row in p_rows:
        h, min_h, floors, fcol, fmat, rshape, rcol, geom_wkb = row
        if not geom_wkb:
            continue
        try:
            geom = project_geom(wkb.loads(bytes(geom_wkb)), ll_to_xz)
        except Exception:
            continue
        if geom is None or geom.area < 8.0:
            continue
        c = geom.centroid
        if not (x0 <= c.x <= x1 and z0 <= c.y <= z1):
            continue
        est_h, has_h = estimate_height(h, floors, 3)
        parts.append({
            'geom': geom,
            'cx': c.x,
            'cz': c.y,
            'height': est_h,
            'min_height': max(0.0, float(min_h or 0.0)),
            'kind': 3,
            'levels': int(floors) if floors else None,
            'color': fcol or '',
            'material': fmat or '',
            'roof_shape': rshape or '',
            'roof_color': rcol or '',
            'has_explicit_height': has_h,
        })

    print(
        f'[overture] Kept {len(buildings)} buildings + {len(parts)} parts '
        f'(colors={color_hits}, roofs={roof_hits}, materials={mat_hits})'
    )
    return buildings, parts


def fetch_overture_places(con, release, bbox_ll, ll_to_xz, bounds_xz):
    xmin, ymin, xmax, ymax = bbox_ll
    x0, z0, x1, z1 = bounds_xz
    url = f'{S3_BASE}/{release}/theme=places/type=place/*'
    print(f'[overture] Querying places...')
    rows = con.execute(f"""
        SELECT
            taxonomy.primary,
            basic_category,
            confidence,
            ST_X(geometry),
            ST_Y(geometry)
        FROM read_parquet('{url}', hive_partitioning=1)
        WHERE bbox.xmin <= {xmax} AND bbox.xmax >= {xmin}
          AND bbox.ymin <= {ymax} AND bbox.ymax >= {ymin}
          AND COALESCE(confidence, 0.0) >= 0.45
    """).fetchall()

    shop_pts = []
    cafes_raw = []
    bikes_raw = []
    fountains_raw = []

    for prim, basic, conf, lon, lat in rows:
        if lon is None or lat is None:
            continue
        x, z = ll_to_xz(float(lon), float(lat))
        if not (x0 <= x <= x1 and z0 <= z <= z1):
            continue
        cat = (prim or '').lower()
        bcat = (basic or '').lower()
        rx, rz = round(x, 1), round(z, 1)
        if cat in SHOP_CATS or bcat in SHOP_CATS:
            shop_pts.append((x, z))
        if cat in CAFE_CATS or bcat in CAFE_CATS:
            rot = round(((abs(int(rx * 13 + rz * 7)) % 360) * math.pi) / 180.0, 3)
            cafes_raw.append((float(conf or 0.5), [rx, rz, rot]))
        if cat in BIKE_CATS or 'bicycle' in cat or 'bike_shar' in cat:
            rot = round(((abs(int(rx * 5 + rz * 11)) % 4) * math.pi) / 2.0, 3)
            bikes_raw.append((float(conf or 0.5), [rx, rz, rot]))
        if cat in FOUNTAIN_CATS:
            fountains_raw.append((float(conf or 0.5), [rx, rz]))

    cafes_raw.sort(key=lambda t: -t[0])
    bikes_raw.sort(key=lambda t: -t[0])
    fountains_raw.sort(key=lambda t: -t[0])

    cafes = spatial_thin([it for _, it in cafes_raw], 32.0, 350)
    bikeshares = spatial_thin([it for _, it in bikes_raw], 180.0, 80)
    fountains = spatial_thin([it for _, it in fountains_raw], 60.0, 60)

    print(
        f'[overture] Places: {len(rows)} total -> {len(shop_pts)} shop POIs, '
        f'{len(cafes)} cafes, {len(bikeshares)} bikeshares, {len(fountains)} fountains'
    )
    return shop_pts, cafes, bikeshares, fountains


def snap_storefronts(buildings, shop_pts):
    if not buildings or not shop_pts:
        return 0
    geoms = [b['geom'] for b in buildings]
    tree = STRtree(geoms)
    snapped = 0
    for sx, sz in shop_pts:
        pt = Point(sx, sz)
        hits = tree.query(pt.buffer(14.0))
        for idx in hits:
            b = buildings[int(idx)]
            if not b.get('has_shop'):
                b['has_shop'] = True
                snapped += 1
            break
    print(f'[overture] Snapped {snapped} building storefronts from real POIs')
    return snapped


def enrich_city(city_id, city_dir, release=DEFAULT_RELEASE, skip_buildings=False):
    frame, bounds_xz = load_city_frame(city_dir)
    bbox_ll = frame_bbox_ll(frame, bounds_xz)
    ll_to_xz = make_ll_to_xz(frame)

    con = duckdb.connect()
    con.execute("LOAD spatial; LOAD httpfs; SET s3_region='us-west-2';")

    shop_pts, cafes, bikeshares, fountains = fetch_overture_places(con, release, bbox_ll, ll_to_xz, bounds_xz)
    shelters = load_transit_shelters(city_dir)
    datasf_meta = fetch_datasf_trees_summary(city_id)

    civic_path = os.path.join(city_dir, 'data', 'civic-props.json')
    os.makedirs(os.path.dirname(civic_path), exist_ok=True)
    civic_payload = {
        'cityId': city_id,
        'source': f'overture:{release}',
        'cafes': cafes,
        'bikeshares': bikeshares,
        'fountains': fountains,
        'shelters': shelters,
    }
    if datasf_meta:
        civic_payload['datasfTrees'] = datasf_meta
    with open(civic_path, 'w', encoding='utf-8') as f:
        json.dump(civic_payload, f, separators=(',', ':'))
    print(
        f'[civic-props] Wrote {civic_path}: cafes={len(cafes)}, '
        f'bikeshares={len(bikeshares)}, fountains={len(fountains)}, shelters={len(shelters)}'
    )

    if skip_buildings:
        return None

    buildings, parts = fetch_overture_buildings(con, release, bbox_ll, ll_to_xz, bounds_xz)
    if len(buildings) < 100:
        raise RuntimeError(f'Too few Overture buildings returned for {city_id}: {len(buildings)}')
    snap_storefronts(buildings, shop_pts)

    elv_path = os.path.join(city_dir, 'data', 'elevation.bin.gz')
    elv_grid = wpb.read_elv2_grid(elv_path) if os.path.isfile(elv_path) else None
    historic_districts, zoning_fn = wpb._load_districts_and_zoning(
        os.path.join(city_dir, 'data', 'districts.json'),
    )
    wpb._attach_roof_shapes(buildings, os.path.join(city_dir, 'data', 'roof-shapes.json'))

    return wpb.build_world_packs(
        city_id=city_id,
        out_dir=city_dir,
        buildings=buildings,
        building_part_polys=parts,
        elevation_grid=elv_grid,
        historic_districts=historic_districts,
        zoning_fn=zoning_fn,
    )


def main():
    parser = argparse.ArgumentParser(description='Enrich city pack with Overture Maps S3 GeoParquet & DataSF.')
    parser.add_argument('--city', required=True)
    parser.add_argument('--cities-dir', default=os.path.join(os.path.dirname(TOOLS_DIR), 'cities'))
    parser.add_argument('--release', default=DEFAULT_RELEASE)
    parser.add_argument('--no-buildings', action='store_true')
    args = parser.parse_args()
    city_dir = os.path.join(args.cities_dir, args.city)
    enrich_city(args.city, city_dir, release=args.release, skip_buildings=args.no_buildings)


if __name__ == '__main__':
    main()
