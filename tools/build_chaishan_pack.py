#!/usr/bin/env python3
"""柴山（壽山）真實資料包產製管線。

資料來源（皆公開開放資料，不繞過授權/登入牆）：
- OpenStreetMap（ODbL 1.0）：Overpass API 擷取步道/路網/POI/水系。
- 內政部國土測繪中心 臺灣通用電子地圖 EMAP5_OPENDATA WMTS 圖磚
  （比例尺小於 1/18000，政府資料開放授權條款第 1 版）z12–15。
- AWS Terrain Tiles / Mapzen Terrarium DEM（SRTM 等來源，需標示）z12–15。

產出：data/chaishan/ 下 manifest.json、poi.geojson、basemap.geojson、
routing.json、water.json、tiles/base|dem/{z}/{x}/{y}.(jpg|png)。
水源為推估分級（高/中/低），未通過規格第 8 章驗證，不輸出百分比。
通訊點為地形/地標推估，非基地台實測（NCC 基地台座標不公開）。
"""
import hashlib, json, math, os, sys, time
from collections import defaultdict

import numpy as np
import requests
from PIL import Image

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
PACK = os.path.join(ROOT, 'data', 'chaishan')
RAW = os.environ.get('CHAISHAN_RAW', '/tmp/chaishan/osm_raw.json')
BBOX = (120.240, 22.610, 120.290, 22.690)  # W,S,E,N
ZOOMS = range(12, 16)
H = {'User-Agent': 'offline-3d-map-mvp/0.1 (personal project; Chaishan data pack)'}
R = 6371008.8

def hav(lat1, lon1, lat2, lon2):
    d = math.pi / 180
    s = math.sin((lat2-lat1)*d/2)**2 + math.cos(lat1*d)*math.cos(lat2*d)*math.sin((lon2-lon1)*d/2)**2
    return 2 * R * math.asin(math.sqrt(s))

def tx(lon, z): return int((lon + 180) / 360 * 2**z)
def ty(lat, z): return int((1 - math.asinh(math.tan(math.radians(lat))) / math.pi) / 2 * 2**z)
def tile_lon(x, z): return x / 2**z * 360 - 180
def tile_lat(y, z): return math.degrees(math.atan(math.sinh(math.pi * (1 - 2 * y / 2**z))))

# ---------- 圖磚下載 ----------
def download_tiles():
    stats = {}
    for layer, url_t, ext in [
        ('base', 'https://wmts.nlsc.gov.tw/wmts/EMAP5_OPENDATA/default/EPSG:3857/{z}/{y}/{x}.jpg', 'jpg'),
        ('dem', 'https://elevation-tiles-prod.s3.amazonaws.com/terrarium/{z}/{x}/{y}.png', 'png'),
    ]:
        n = ok = size = 0
        for z in ZOOMS:
            for x in range(tx(BBOX[0], z), tx(BBOX[2], z) + 1):
                for y in range(ty(BBOX[3], z), ty(BBOX[1], z) + 1):
                    n += 1
                    p = os.path.join(PACK, 'tiles', layer, str(z), str(x), f'{y}.{ext}')
                    if os.path.exists(p) and os.path.getsize(p) > 500:
                        ok += 1; size += os.path.getsize(p); continue
                    os.makedirs(os.path.dirname(p), exist_ok=True)
                    for attempt in range(3):
                        try:
                            r = requests.get(url_t.format(z=z, x=x, y=y), headers=H, timeout=45)
                            if r.ok and len(r.content) > 500:
                                open(p, 'wb').write(r.content)
                                ok += 1; size += len(r.content); break
                        except requests.RequestException:
                            pass
                        time.sleep(2)
                    time.sleep(0.15)  # 禮貌限速
        stats[layer] = {'tiles': n, 'ok': ok, 'bytes': size}
        print(layer, stats[layer])
    return stats

# ---------- DEM 高程格網（z15 Terrarium 解碼） ----------
class Dem:
    def __init__(self):
        z = 15
        self.z = z
        self.x0, self.x1 = tx(BBOX[0], z), tx(BBOX[2], z)
        self.y0, self.y1 = ty(BBOX[3], z), ty(BBOX[1], z)
        w = (self.x1 - self.x0 + 1) * 256; h = (self.y1 - self.y0 + 1) * 256
        grid = np.full((h, w), np.nan, dtype=np.float32)
        for x in range(self.x0, self.x1 + 1):
            for y in range(self.y0, self.y1 + 1):
                p = os.path.join(PACK, 'tiles', 'dem', str(z), str(x), f'{y}.png')
                if not os.path.exists(p): continue
                a = np.asarray(Image.open(p).convert('RGB')).astype(np.float32)
                elev = a[:, :, 0] * 256 + a[:, :, 1] + a[:, :, 2] / 256 - 32768
                grid[(y-self.y0)*256:(y-self.y0+1)*256, (x-self.x0)*256:(x-self.x0+1)*256] = elev
        self.grid = grid
        self.lon0, self.lon1 = tile_lon(self.x0, z), tile_lon(self.x1 + 1, z)
        self.lat1, self.lat0 = tile_lat(self.y0, z), tile_lat(self.y1 + 1, z)
        print('DEM grid', grid.shape, 'elev range', float(np.nanmin(grid)), float(np.nanmax(grid)))
    def elev(self, lat, lon):
        if not (self.lat0 <= lat <= self.lat1 and self.lon0 <= lon <= self.lon1): return None
        fx = (lon - self.lon0) / (self.lon1 - self.lon0) * (self.grid.shape[1] - 1)
        # 緯度以 Mercator 近似線性（小範圍誤差 <1px 可接受，僅供估算）
        fy = (self.lat1 - lat) / (self.lat1 - self.lat0) * (self.grid.shape[0] - 1)
        x, y = int(round(fx)), int(round(fy))
        v = self.grid[y, x]
        return None if np.isnan(v) else float(v)

# ---------- OSM 處理 ----------
TRAIL_HW = {'path', 'footway', 'steps', 'track', 'pedestrian', 'cycleway'}
ROAD_HW = {'primary', 'primary_link', 'tertiary', 'tertiary_link', 'residential',
           'unclassified', 'living_street', 'service'}
ROUTABLE = TRAIL_HW | ROAD_HW

def load_osm():
    if not os.path.exists(RAW):
        sys.exit(f'找不到 OSM 原始檔 {RAW}，請先以 Overpass 擷取（見 README）')
    d = json.load(open(RAW))
    return d['elements'], d.get('osm3s', {}).get('timestamp_osm_base')

def way_coords(e):
    return [(g['lat'], g['lon']) for g in e.get('geometry', [])]

def centroid(coords):
    return (sum(c[0] for c in coords) / len(coords), sum(c[1] for c in coords) / len(coords))

def ele_of(tags, dem, lat, lon):
    raw = str(tags.get('ele', '')).split(';')[0].strip()
    try: return round(float(raw), 1)
    except ValueError:
        v = dem.elev(lat, lon)
        return round(v, 1) if v is not None else None

def build_pois(els, dem):
    tri, peaks, water_known, safety, comm_c, shelters = [], [], [], [], [], []
    seen = set()
    for e in els:
        t = e.get('tags', {}); name = t.get('name', '')
        if e['type'] == 'node':
            lat, lon = e['lat'], e['lon']
        elif e['type'] == 'way' and e.get('geometry'):
            lat, lon = centroid(way_coords(e))
        else:
            continue
        key = (name, round(lat, 5), round(lon, 5))
        if name and key in seen: continue
        if name: seen.add(key)
        elev = ele_of(t, dem, lat, lon)
        if t.get('man_made') == 'survey_point':
            tri.append({'name': name or '測量點', 'lat': lat, 'lon': lon, 'elev': elev,
                        'note': (t.get('survey_point:zh') or '測量點') + '（OSM 資料，非官方成果）',
                        'osmId': e['id']})
        elif t.get('natural') == 'peak':
            item = {'name': name or '山頭', 'lat': lat, 'lon': lon, 'elev': elev,
                    'note': '山頭（OSM）', 'osmId': e['id']}
            peaks.append(item)
            if any(k in name for k in ['三角點', '控制點', '基石', '基點']) or name == '壽山':
                tri.append({**item, 'note': '三角點/控制點（OSM 資料，非官方成果；南壽山 3203 主控點位於軍事管制區）'})
        elif t.get('natural') == 'spring':
            water_known.append({'name': name or '泉', 'lat': lat, 'lon': lon, 'elev': elev,
                                'score': 0.85, 'basis': 'OSM 標記泉水（已知水源點，流量/水質未驗證）',
                                'known': True, 'osmId': e['id']})
        elif t.get('amenity') == 'drinking_water':
            water_known.append({'name': name or '飲水點', 'lat': lat, 'lon': lon, 'elev': elev,
                                'score': 0.9, 'basis': 'OSM 標記飲水/奉茶站（供應狀況未驗證）',
                                'known': True, 'osmId': e['id']})
        elif t.get('amenity') == 'shelter' and name:
            shelters.append({'name': name, 'lat': lat, 'lon': lon, 'elev': elev})
        # 安全點：登山口、停車場（具名）、動物園、寺廟（山腳）、警消、醫療
        if ('登山口' in name) or t.get('tourism') == 'zoo' or \
           t.get('amenity') in ('police', 'fire_station', 'clinic', 'hospital') or \
           (t.get('amenity') == 'parking' and name and any(k in name for k in ['登山口', '動物園', '柴山', '壽山'])):
            safety.append({'name': name, 'lat': lat, 'lon': lon, 'elev': elev,
                           'note': '安全點/登山口（OSM）', 'osmId': e['id']})
        if t.get('tourism') == 'viewpoint' and name:
            comm_c.append({'name': name + '（觀景點）', 'lat': lat, 'lon': lon, 'elev': elev, 'kind': 'viewpoint'})
    # 通訊推估點：高峰/稜線山頭（海拔>=180）+ 觀景點 + 登山口；非基地台實測
    comm = []
    for p in peaks:
        if (p['elev'] or 0) >= 180:
            comm.append({'name': p['name'] + '（稜線推估）', 'lat': p['lat'], 'lon': p['lon'],
                         'elev': p['elev'], 'grade': 'B',
                         'note': '推估較可能有訊號：高處稜線（非實測，NCC 基地台座標不公開）'})
    for p in comm_c[:25]:
        comm.append({'name': p['name'], 'lat': p['lat'], 'lon': p['lon'], 'elev': p['elev'],
                     'grade': 'C', 'note': '推估可能有訊號：開闊觀景點（非實測）'})
    for p in safety:
        if '登山口' in p['name']:
            comm.append({'name': p['name'] + '（推估）', 'lat': p['lat'], 'lon': p['lon'],
                         'elev': p['elev'], 'grade': 'B',
                         'note': '推估較可能有訊號：山腳登山口近市區（非實測）'})
    # 去重（同名近距）
    def dedupe(items, dist=60):
        out = []
        for it in items:
            if any(hav(it['lat'], it['lon'], o['lat'], o['lon']) < dist and it['name'][:6] == o['name'][:6] for o in out):
                continue
            out.append(it)
        return out
    return {'triangulation': dedupe(tri, 30), 'peaks': peaks, 'waterKnown': dedupe(water_known, 40),
            'safety': dedupe(safety, 80), 'comm': dedupe(comm, 120), 'shelters': shelters}

def build_basemap(els):
    feats = []
    for e in els:
        if e['type'] != 'way' or not e.get('geometry'): continue
        t = e.get('tags', {}); coords = [[round(g['lon'], 6), round(g['lat'], 6)] for g in e['geometry']]
        if len(coords) < 2: continue
        kind = None
        if 'highway' in t:
            if t['highway'] in ('proposed', 'construction'): continue
            kind = 'trail' if t['highway'] in TRAIL_HW else 'road'
        elif 'waterway' in t: kind = 'waterway'
        elif t.get('natural') in ('water', 'wood', 'scrub', 'grassland'): kind = t['natural']
        elif t.get('landuse') == 'military': kind = 'military'
        elif t.get('landuse') in ('forest', 'grass', 'meadow', 'recreation_ground'): kind = 'green'
        elif t.get('leisure') in ('park', 'nature_reserve', 'garden'): kind = 'green'
        elif t.get('natural') == 'coastline': kind = 'coastline'
        if not kind: continue
        closed = coords[0] == coords[-1] and len(coords) > 3
        geom = {'type': 'Polygon', 'coordinates': [coords]} if closed and kind not in ('trail', 'road', 'waterway', 'coastline') \
            else {'type': 'LineString', 'coordinates': coords}
        feats.append({'type': 'Feature', 'geometry': geom,
                      'properties': {'kind': kind, 'name': t.get('name', ''), 'hw': t.get('highway', '')}})
    return {'type': 'FeatureCollection', 'features': feats}

def military_polys(els):
    polys = []
    for e in els:
        if e['type'] == 'way' and e.get('tags', {}).get('landuse') == 'military' and e.get('geometry'):
            polys.append(way_coords(e))
    return polys

def in_poly(lat, lon, poly):
    inside = False; n = len(poly); j = n - 1
    for i in range(n):
        yi, xi = poly[i]; yj, xj = poly[j]
        if ((yi > lat) != (yj > lat)) and (lon < (xj - xi) * (lat - yi) / (yj - yi) + xi):
            inside = not inside
        j = i
    return inside

def build_routing(els, dem, pois, mil):
    # 節點：可通行 way 的頂點以座標量化合併
    node_id = {}; nodes = []
    def nid(lat, lon):
        k = (round(lat, 6), round(lon, 6))
        if k not in node_id:
            node_id[k] = len(nodes)
            v = dem.elev(lat, lon)
            nodes.append({'id': len(nodes), 'lat': round(lat, 6), 'lon': round(lon, 6),
                          'elev': round(v, 1) if v is not None else 0})
        return node_id[k]
    edges = {}; closed_count = 0
    for e in els:
        t = e.get('tags', {})
        if e['type'] != 'way' or t.get('highway') not in ROUTABLE or not e.get('geometry'): continue
        if t.get('access') in ('private', 'no'): continue
        coords = way_coords(e)
        surface = 'trail' if t['highway'] in TRAIL_HW else 'road'
        for (lat1, lon1), (lat2, lon2) in zip(coords, coords[1:]):
            a, b = nid(lat1, lon1), nid(lat2, lon2)
            if a == b: continue
            dist = hav(lat1, lon1, lat2, lon2)
            if dist < 1: continue
            ea, eb = nodes[a]['elev'], nodes[b]['elev']
            mid_lat, mid_lon = (lat1+lat2)/2, (lon1+lon2)/2
            closed = any(in_poly(mid_lat, mid_lon, p) for p in mil)
            if closed: closed_count += 1
            slope = math.degrees(math.atan2(abs(eb - ea), dist))
            key = (min(a, b), max(a, b))
            edge = {'from': a, 'to': b, 'distanceM': round(dist, 1),
                    'ascentM': round(max(0, eb - ea), 1), 'descentM': round(max(0, ea - eb), 1),
                    'slopeDeg': round(slope, 1), 'surface': surface, 'isTrail': surface == 'trail',
                    'danger': slope > 35, 'closed': closed, 'name': t.get('name', '')}
            if key not in edges or dist < edges[key]['distanceM']:
                edges[key] = edge
    edges = list(edges.values())
    # 只保留最大連通分量（排除封閉邊）
    adj = defaultdict(list)
    for e in edges:
        if e['closed']: continue
        adj[e['from']].append(e['to']); adj[e['to']].append(e['from'])
    seen = set(); comps = []
    for n in list(adj):
        if n in seen: continue
        stack = [n]; comp = set()
        while stack:
            u = stack.pop()
            if u in comp: continue
            comp.add(u); stack.extend(adj[u])
        seen |= comp; comps.append(comp)
    main = max(comps, key=len) if comps else set()
    remap = {old: i for i, old in enumerate(sorted(main))}
    nodes_out = [{'id': remap[n['id']], 'lat': n['lat'], 'lon': n['lon'], 'elev': n['elev']}
                 for n in nodes if n['id'] in main]
    edges_out = []
    for e in edges:
        if e['from'] in main and e['to'] in main:
            e2 = dict(e); e2['from'] = remap[e['from']]; e2['to'] = remap[e['to']]
            edges_out.append(e2)
    # 具名地點吸附最近節點
    def snap(lat, lon):
        best, bd = None, 1e18
        for n in nodes_out:
            d = hav(lat, lon, n['lat'], n['lon'])
            if d < bd: bd, best = d, n['id']
        return best, bd
    places = []
    for cat, typ in [('safety', 'safety'), ('triangulation', 'summit')]:
        for p in pois[cat]:
            sid, sd = snap(p['lat'], p['lon'])
            if sd <= 400:
                places.append({'name': p['name'], 'lat': p['lat'], 'lon': p['lon'],
                               'elev': p['elev'], 'type': typ, 'nodeId': sid, 'snapM': round(sd)})
    for p in pois['peaks']:
        if (p['elev'] or 0) >= 200 and not any(pl['name'] == p['name'] for pl in places):
            sid, sd = snap(p['lat'], p['lon'])
            if sd <= 300:
                places.append({'name': p['name'], 'lat': p['lat'], 'lon': p['lon'],
                               'elev': p['elev'], 'type': 'summit', 'nodeId': sid, 'snapM': round(sd)})
    # 安全點去重同名
    uniq = {}
    for pl in places: uniq.setdefault(pl['name'], pl)
    places = list(uniq.values())
    print(f'routing nodes={len(nodes_out)} edges={len(edges_out)} closedSegs={closed_count} places={len(places)}')
    return {'nodes': nodes_out, 'edges': edges_out, 'places': places,
            'closedSegs': closed_count, 'components': len(comps)}

# ---------- 水源候選（規格第 8 章：推估分級） ----------
def water_candidates(dem, els, known):
    """D8 匯流累積（約 20m 格網）+ 坡度 + 距 OSM 水系距離 → 分級候選。
    柴山為隆起珊瑚礁石灰岩，伏流/季節性水源為主，模型不確定性高。"""
    g = dem.grid.copy()
    # 下採樣至約 4px 一格（z15 px≈4.4m → 約 18m）
    f = 4
    h, w = g.shape[0] // f * f, g.shape[1] // f * f
    g = np.nanmean(g[:h, :w].reshape(h//f, f, w//f, f), axis=(1, 3))
    g = np.where(np.isnan(g), -5, g)
    Hh, Ww = g.shape
    # D8 流向與累積（依高程由高至低處理）
    order = np.argsort(g, axis=None)[::-1]
    acc = np.ones_like(g)
    dirs = [(-1,-1),(-1,0),(-1,1),(0,-1),(0,1),(1,-1),(1,0),(1,1)]
    for idx in order:
        y, x = divmod(int(idx), Ww)
        best, bv = None, g[y, x]
        for dy, dx in dirs:
            ny, nx = y+dy, x+dx
            if 0 <= ny < Hh and 0 <= nx < Ww and g[ny, nx] < bv:
                bv = g[ny, nx]; best = (ny, nx)
        if best: acc[best] += acc[y, x]
    # 水系線段點（OSM waterway / natural=water 邊界）
    water_pts = []
    for e in els:
        t = e.get('tags', {})
        if e['type'] == 'way' and ('waterway' in t or t.get('natural') == 'water'):
            water_pts.extend(way_coords(e))
    def to_latlon(y, x):
        lon = dem.lon0 + (x * f + f/2) / dem.grid.shape[1] * (dem.lon1 - dem.lon0)
        lat = dem.lat1 - (y * f + f/2) / dem.grid.shape[0] * (dem.lat1 - dem.lat0)
        return lat, lon
    cands = []
    for y in range(2, Hh-2):
        for x in range(2, Ww-2):
            elev = g[y, x]
            if elev < 40 or elev > 320: continue  # 山區範圍
            if acc[y, x] < 60: continue
            slope = max(abs(g[y+dy, x+dx] - elev) for dy, dx in dirs) / 18
            if slope > 0.9: continue
            lat, lon = to_latlon(y, x)
            if not (22.625 <= lat <= 22.675 and 120.248 <= lon <= 120.282): continue
            d_water = min((hav(lat, lon, a, b) for a, b in water_pts), default=9999)
            score = min(1.0, math.log10(acc[y, x]) / 3.2) * 0.65 \
                  + max(0.0, 1 - d_water / 600) * 0.25 \
                  + max(0.0, 1 - slope) * 0.10
            cands.append({'lat': round(lat, 6), 'lon': round(lon, 6), 'elev': round(float(elev), 1),
                          'score': round(float(score), 3), 'accCells': int(acc[y, x]),
                          'distWaterM': round(d_water)})
    cands.sort(key=lambda c: -c['score'])
    picked = []
    for c in cands:
        if any(hav(c['lat'], c['lon'], p['lat'], p['lon']) < 350 for p in picked): continue
        if any(hav(c['lat'], c['lon'], k['lat'], k['lon']) < 200 for k in known): continue
        c['name'] = f"推估候選水源 {len(picked)+1}"
        c['basis'] = (f"地形匯流累積 {c['accCells']} 格（約18m格網）、距 OSM 水系 {c['distWaterM']}m、"
                      '石灰岩地形伏流不確定性高，未實地驗證')
        c['known'] = False
        picked.append(c)
        if len(picked) >= 14: break
    print('water candidates', len(picked), [(p['score'], p['elev']) for p in picked])
    return picked

def sha256(p):
    h = hashlib.sha256()
    with open(p, 'rb') as fh:
        for chunk in iter(lambda: fh.read(1 << 20), b''): h.update(chunk)
    return h.hexdigest()

def main():
    os.makedirs(PACK, exist_ok=True)
    tile_stats = download_tiles()
    els, osm_ts = load_osm()
    dem = Dem()
    pois = build_pois(els, dem)
    basemap = build_basemap(els)
    mil = military_polys(els)
    routing = build_routing(els, dem, pois, mil)
    cand = water_candidates(dem, els, pois['waterKnown'])
    water = pois['waterKnown'] + cand
    poi_fc = {'type': 'FeatureCollection', 'features': []}
    for cat in ['triangulation', 'comm', 'safety']:
        for p in pois[cat]:
            poi_fc['features'].append({'type': 'Feature',
                'geometry': {'type': 'Point', 'coordinates': [p['lon'], p['lat']]},
                'properties': {'category': cat, **{k: v for k, v in p.items() if k not in ('lat', 'lon')}}})
    for p in water:
        poi_fc['features'].append({'type': 'Feature',
            'geometry': {'type': 'Point', 'coordinates': [p['lon'], p['lat']]},
            'properties': {'category': 'water', **{k: v for k, v in p.items() if k not in ('lat', 'lon')}}})
    files = {}
    def dump(name, obj):
        p = os.path.join(PACK, name)
        with open(p, 'w', encoding='utf-8') as fh:
            json.dump(obj, fh, ensure_ascii=False, separators=(',', ':'))
        files[name] = {'bytes': os.path.getsize(p), 'sha256': sha256(p)}
        print(name, files[name]['bytes'])
    dump('poi.geojson', poi_fc)
    dump('basemap.geojson', basemap)
    dump('routing.json', routing)
    dump('water.json', {'model': {'version': 'chaishan-0.1', 'validated': False, 'displayMode': 'grade'},
                        'points': water})
    # 圖磚清單與校驗（抽樣全量雜湊，檔案不大）
    tile_files = []
    for layer in ['base', 'dem']:
        for z in ZOOMS:
            for x in range(tx(BBOX[0], z), tx(BBOX[2], z) + 1):
                for y in range(ty(BBOX[3], z), ty(BBOX[1], z) + 1):
                    ext = 'jpg' if layer == 'base' else 'png'
                    rel = f'tiles/{layer}/{z}/{x}/{y}.{ext}'
                    p = os.path.join(PACK, rel)
                    if os.path.exists(p):
                        tile_files.append({'path': rel, 'bytes': os.path.getsize(p), 'sha256': sha256(p)})
    manifest = {
        'packId': 'chaishan', 'name': '高雄柴山（壽山）示範區', 'version': '0.1.0',
        'created': time.strftime('%Y-%m-%dT%H:%M:%S%z'),
        'bbox': {'west': BBOX[0], 'south': BBOX[1], 'east': BBOX[2], 'north': BBOX[3]},
        'center': [120.264, 22.650], 'zooms': [min(ZOOMS), max(ZOOMS)],
        'waterModel': {'version': 'chaishan-0.1', 'validated': False, 'displayMode': 'grade',
                       'note': '未通過規格第 8 章實地驗證門檻，只顯示高/中/低分級，不顯示百分比'},
        'sources': [
            {'name': 'OpenStreetMap', 'license': 'ODbL 1.0', 'attribution': '© OpenStreetMap contributors',
             'obtained': f'Overpass API 擷取，OSM 資料時間 {osm_ts}', 'use': '步道/路網/POI/水系/三角點標記'},
            {'name': '內政部國土測繪中心 臺灣通用電子地圖 EMAP5_OPENDATA',
             'license': '政府資料開放授權條款-第1版', 'attribution': '© 內政部國土測繪中心',
             'obtained': 'WMTS 圖磚 z12–15（比例尺小於 1/18000 開放資料版）', 'use': '離線底圖'},
            {'name': 'AWS Terrain Tiles (Mapzen Terrarium)',
             'license': '各來源授權（SRTM/GMTED2010/ETOPO1 等，需標示）',
             'attribution': 'Terrain Tiles by Mapzen; SRTM/GMTED2010 courtesy USGS; ETOPO1 NOAA',
             'obtained': 'Terrarium PNG 圖磚 z12–15', 'use': '3D 地形/高程估算/水源匯流模型'},
        ],
        'counts': {'triangulation': len(pois['triangulation']), 'comm': len(pois['comm']),
                   'water': len(water), 'waterKnown': len(pois['waterKnown']),
                   'safety': len(pois['safety']), 'routingNodes': len(routing['nodes']),
                   'routingEdges': len(routing['edges']), 'places': len(routing['places']),
                   'basemapFeatures': len(basemap['features'])},
        'tiles': tile_stats, 'files': files, 'tileFiles': tile_files,
        'totalBytes': sum(f['bytes'] for f in files.values()) + sum(t['bytes'] for t in tile_files),
        'limitations': [
            '三角點為 OSM 標記，非國土測繪中心官方控制點成果（官方成果需申請供應）',
            '通訊點為地形/地標推估，非實測；NCC 基地台座標依法不公開',
            '水源候選為地形匯流推估，未實地驗證；柴山石灰岩伏流、季節性強',
            'DEM 為 SRTM 系 Terrarium 圖磚（約30m級），非內政部 20m DTM 官方高程',
            '軍事管制區內路段已自路網排除（封閉段計數見 routing.closedSegs），實際管制範圍以現場公告為準',
            '底圖圖磚最細 z15（開放資料版上限），放大後由向量圖層補足',
        ],
    }
    dump('manifest.json', manifest)
    print('totalBytes', manifest['totalBytes'], 'counts', manifest['counts'])

if __name__ == '__main__':
    main()
