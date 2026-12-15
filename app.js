'use strict';
/* 離線 3D 地圖 — 柴山（壽山）真實資料包版。
   資料：OSM（ODbL）步道/POI、國土測繪中心 EMAP5_OPENDATA 底圖圖磚、
   AWS Terrain Tiles DEM，皆打包於 data/chaishan/ 供離線使用。
   水源/通訊為推估（未驗證），介面誠實標示（SAFE-01/03）。 */
const $ = id => document.getElementById(id);
const PACK = 'data/chaishan/';
let map = null, currentPos = null, watchId = null, is3d = false;
let POIS = { triangulation: [], comm: [], water: [], safety: [] };
let PLACES = [], ROUTING = null, MANIFEST = null;
const markers = {};
const LAYER_DEFS = [
  { key: 'triangulation', label: '三角點/測量點（OSM）', color: '#c93a08' },
  { key: 'comm', label: '通訊點（推估）', color: '#0b6bcb' },
  { key: 'water', label: '水源候選（分級）', color: '#0b7a67' },
  { key: 'safety', label: '安全點/登山口', color: '#7a1f9e' },
];

function updateNet() {
  const b = $('netBadge');
  if (navigator.onLine) { b.textContent = '連網・柴山資料包'; b.className = 'badge'; }
  else { b.textContent = '離線模式・柴山資料包'; b.className = 'badge off'; }
}
addEventListener('online', updateNet); addEventListener('offline', updateNet);

async function loadPack() {
  const [manifest, poi, routing, water] = await Promise.all([
    fetch(PACK + 'manifest.json').then(r => { if (!r.ok) throw new Error('manifest'); return r.json(); }),
    fetch(PACK + 'poi.geojson').then(r => r.json()),
    fetch(PACK + 'routing.json.gz.b64').then(async r => {
      const b64 = (await r.text()).trim();
      const bin = atob(b64); const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'));
      return JSON.parse(await new Response(stream).text());
    }),
    fetch(PACK + 'water.json').then(r => r.json()),
  ]);
  MANIFEST = manifest; ROUTING = routing; PLACES = routing.places || [];
  POIS = { triangulation: [], comm: [], water: [], safety: [] };
  poi.features.forEach(f => {
    const p = Object.assign({}, f.properties,
      { lon: f.geometry.coordinates[0], lat: f.geometry.coordinates[1] });
    if (POIS[p.category]) POIS[p.category].push(p);
  });
  if (water.model) { WATER_MODEL.version = water.model.version; WATER_MODEL.validated = !!water.model.validated; }
}


/* GitHub Pages 部署版：圖磚以 base64 文字檔（.b64）存放，載入時解碼。
   原因：連接器 snapshot push 只支援 UTF-8 文字；解碼後與原圖磚逐位元相同。 */
if (typeof maplibregl !== 'undefined' && maplibregl.addProtocol) {
  maplibregl.addProtocol('tileb64', async (params) => {
    const rel = params.url.replace('tileb64://', '');
    const r = await fetch(rel + '.b64');
    if (!r.ok) throw new Error('tile ' + rel + ' ' + r.status);
    const b64 = (await r.text()).trim();
    const bin = atob(b64);
    const buf = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) buf[i] = bin.charCodeAt(i);
    return { data: buf.buffer };
  });
}

function initMap() {
  if (typeof maplibregl === 'undefined') {
    $('demoBanner').textContent = '地圖函式庫載入失敗。定位、路線、SOS 仍可使用。';
    return;
  }
  map = new maplibregl.Map({
    container: 'map', center: [120.264, 22.650], zoom: 13.5, pitch: 0,
    maxBounds: [[120.225, 22.595], [120.305, 22.705]],
    style: {
      version: 8,
      sources: {
        base: { type: 'raster', tiles: ['tileb64://' + PACK + 'tiles/base/{z}/{x}/{y}.jpg'],
                tileSize: 256, minzoom: 12, maxzoom: 15,
                attribution: '© 內政部國土測繪中心（EMAP5_OPENDATA）・© OpenStreetMap contributors' },
        dem: { type: 'raster-dem', tiles: ['tileb64://' + PACK + 'tiles/dem/{z}/{x}/{y}.png'],
               encoding: 'terrarium', tileSize: 256, minzoom: 12, maxzoom: 15,
               attribution: 'Terrain: Mapzen/AWS Terrain Tiles (SRTM courtesy USGS)' },
        basemap: { type: 'geojson', data: PACK + 'basemap.geojson' },
      },
      layers: [
        { id: 'base', type: 'raster', source: 'base' },
        { id: 'military', type: 'fill', source: 'basemap',
          filter: ['==', ['get', 'kind'], 'military'],
          paint: { 'fill-color': '#c0392b', 'fill-opacity': 0.18 } },
        { id: 'waterway', type: 'line', source: 'basemap',
          filter: ['==', ['get', 'kind'], 'waterway'],
          paint: { 'line-color': '#2471a3', 'line-width': 1.6 } },
        { id: 'trail', type: 'line', source: 'basemap',
          filter: ['==', ['get', 'kind'], 'trail'],
          paint: { 'line-color': '#8b4513', 'line-width': 1.8, 'line-dasharray': [2, 1] } },
      ],
      terrain: { source: 'dem', exaggeration: 1.3 },
    },
  });
  map.addControl(new maplibregl.NavigationControl({ visualizePitch: true }), 'top-right');
  map.on('load', () => { map.setTerrain(null); drawLayers(); });
  map.on('click', e => showPointInfo(e.lngLat.lat, e.lngLat.lng));
}
function drawLayers() {
  LAYER_DEFS.forEach(def => {
    markers[def.key] = (POIS[def.key] || []).map(p => {
      const el = document.createElement('button');
      el.type = 'button'; el.textContent = '●';
      el.style.cssText = 'background:none;border:none;font-size:22px;color:' + def.color + ';cursor:pointer;padding:5px;text-shadow:0 0 3px #fff';
      el.setAttribute('aria-label', p.name);
      el.addEventListener('click', ev => { ev.stopPropagation(); showPoi(def, p); });
      return new maplibregl.Marker({ element: el }).setLngLat([p.lon, p.lat]).addTo(map);
    });
  });
}
function setLayerVisible(key, on) {
  (markers[key] || []).forEach(m => { m.getElement().style.display = on ? '' : 'none'; });
}

function fmtPos(lat, lon, extra) {
  const tw = wgs84ToTwd97(lat, lon);
  return 'WGS84：' + lat.toFixed(6) + ', ' + lon.toFixed(6)
    + '\nTWD97：' + Math.round(tw.x) + ', ' + Math.round(tw.y)
    + (extra ? '\n' + extra : '');
}
function showPoi(def, p) {
  $('poiCard').hidden = false;
  const box = $('poiInfo'); box.textContent = '';
  const h = document.createElement('h3'); h.textContent = p.name; box.appendChild(h);
  const body = document.createElement('div'); body.className = 'coords';
  let text = fmtPos(p.lat, p.lon);
  if (p.elev != null) text += '\n海拔：' + p.elev + ' 公尺';
  if (def.key === 'water') text += '\n' + waterLabel(p) + '\n' + (p.basis || '') + '\n水質未知，需淨水處理。';
  else if (p.note) text += '\n' + p.note;
  if (def.key === 'comm' && p.grade) text += '\n通訊分級：' + p.grade + '（推估）';
  if (currentPos) {
    const d = haversineM(currentPos.lat, currentPos.lon, p.lat, p.lon);
    const br = bearingDeg(currentPos.lat, currentPos.lon, p.lat, p.lon);
    text += '\n距目前位置：' + Math.round(d) + ' 公尺，方位 ' + compassText(br) + '（' + Math.round(br) + '°）';
  }
  body.textContent = text; box.appendChild(body);
}
function showPointInfo(lat, lon) {
  $('poiCard').hidden = false;
  const box = $('poiInfo'); box.textContent = '';
  const h = document.createElement('h3'); h.textContent = '地圖點選位置'; box.appendChild(h);
  const body = document.createElement('div'); body.className = 'coords';
  body.textContent = fmtPos(lat, lon);
  box.appendChild(body);
}

function startLocate() {
  if (!('geolocation' in navigator)) { $('posInfo').textContent = '此裝置不支援定位。'; return; }
  $('posInfo').textContent = '定位搜尋中…';
  if (watchId != null) navigator.geolocation.clearWatch(watchId);
  watchId = navigator.geolocation.watchPosition(pos => {
    const c = pos.coords;
    currentPos = { lat: c.latitude, lon: c.longitude, alt: c.altitude, acc: c.accuracy, time: pos.timestamp };
    const grade = c.accuracy <= 10 ? '精度良好' : c.accuracy <= 30 ? '精度普通' : '精度不佳，移動至開闊處';
    $('posInfo').textContent = fmtPos(c.latitude, c.longitude,
      '精度：±' + Math.round(c.accuracy) + ' 公尺（' + grade + '）'
      + (c.altitude != null ? '\n海拔：' + Math.round(c.altitude) + ' 公尺' : '')
      + '\n時間：' + new Date(pos.timestamp).toLocaleString('zh-TW'));
    if (map) map.flyTo({ center: [c.longitude, c.latitude], zoom: Math.max(map.getZoom(), 14.5) });
  }, err => {
    $('posInfo').textContent = '定位失敗：' + err.message
      + (currentPos ? '\n最後已知座標：' + fmtPos(currentPos.lat, currentPos.lon) : '')
      + '\n請確認已允許定位權限並移動至開闊處。';
  }, { enableHighAccuracy: true, timeout: 20000, maximumAge: 5000 });
}

function fillPlaceSelect(sel, types, prefer) {
  sel.textContent = '';
  PLACES.filter(p => types.includes(p.type))
    .sort((a, b) => a.name.localeCompare(b.name, 'zh-Hant'))
    .forEach(p => {
      const o = document.createElement('option');
      o.value = p.nodeId; o.textContent = p.name + (p.elev != null ? '（' + Math.round(p.elev) + 'm）' : '');
      o.dataset.name = p.name;
      if (prefer && p.name.includes(prefer)) o.selected = true;
      sel.appendChild(o);
    });
}
function routeCard(title, route, extra) {
  const card = document.createElement('div'); card.className = 'card';
  const h = document.createElement('h3'); h.textContent = title; card.appendChild(h);
  const body = document.createElement('div'); body.className = 'coords';
  const t = estimateTimeH(route.distanceM, route.ascentM);
  body.textContent = '距離：' + (route.distanceM / 1000).toFixed(2) + ' 公里'
    + '\n爬升：' + Math.round(route.ascentM) + ' 公尺／下降：' + Math.round(route.descentM) + ' 公尺'
    + '\n預估時間：' + t.lowH.toFixed(1) + '–' + t.highH.toFixed(1) + ' 小時'
    + '\n陡峭路段：' + route.dangerSegs + ' 段（坡度>35°，DEM 估算）'
    + (extra ? '\n' + extra : '');
  card.appendChild(body);
  return card;
}
function drawRoute(route) {
  if (!map || !route || !route.coords) return;
  const data = { type: 'Feature', geometry: { type: 'LineString', coordinates: route.coords } };
  if (map.getSource('route')) map.getSource('route').setData(data);
  else {
    map.addSource('route', { type: 'geojson', data });
    map.addLayer({ id: 'route', type: 'line', source: 'route',
      paint: { 'line-color': '#c93a08', 'line-width': 5 } });
  }
  const lons = route.coords.map(c => c[0]), lats = route.coords.map(c => c[1]);
  map.fitBounds([[Math.min(...lons), Math.min(...lats)], [Math.max(...lons), Math.max(...lats)]],
    { padding: 50 });
}

function nearestLandmarkText() {
  if (!currentPos || !PLACES.length) return '';
  let best = null;
  PLACES.forEach(p => {
    const d = haversineM(currentPos.lat, currentPos.lon, p.lat, p.lon);
    if (!best || d < best.d) best = { p, d };
  });
  const br = bearingDeg(currentPos.lat, currentPos.lon, best.p.lat, best.p.lon);
  return best.p.name + ' ' + Math.round(best.d) + ' 公尺（' + compassText(br) + '方）';
}
function buildSos() {
  if (!currentPos) { $('sosHint').textContent = '尚未定位：先按「定位」取得座標，或手動確認位置後再產生訊息。'; return ''; }
  const msg = buildSosMessage({
    name: $('sosName').value.trim(), lat: currentPos.lat, lon: currentPos.lon,
    altitudeM: currentPos.alt, accuracyM: currentPos.acc,
    situation: $('sosSituation').value, people: $('sosPeople').value,
    timeText: new Date().toLocaleString('zh-TW'), nearestLandmark: nearestLandmarkText(),
  });
  $('sosText').value = msg;
  let best = null;
  POIS.comm.forEach(p => {
    const d = haversineM(currentPos.lat, currentPos.lon, p.lat, p.lon);
    if (!best || d < best.d) best = { p, d };
  });
  if (best) {
    const br = bearingDeg(currentPos.lat, currentPos.lon, best.p.lat, best.p.lon);
    $('sosHint').textContent = '若無法送出：往' + compassText(br) + '方 ' + Math.round(best.d)
      + ' 公尺的' + best.p.name + '移動，可能取得訊號（推估，不保證）。';
  }
  return msg;
}

async function refreshStorage() {
  try {
    const est = await navigator.storage.estimate();
    $('storageInfo').textContent = '儲存用量：約 ' + ((est.usage || 0) / 1048576).toFixed(1)
      + ' MB／配額約 ' + ((est.quota || 0) / 1048576).toFixed(0) + ' MB';
  } catch (e) { $('storageInfo').textContent = '儲存用量：無法查詢'; }
}

function openSheet(id) {
  document.querySelectorAll('.sheet').forEach(s => s.classList.toggle('open', s.id === id));
  document.querySelectorAll('.toolbar button').forEach(b =>
    b.setAttribute('aria-pressed', String(b.dataset.sheet === id)));
}
function closeSheets() {
  document.querySelectorAll('.sheet').forEach(s => s.classList.remove('open'));
  document.querySelectorAll('.toolbar button').forEach(b => b.setAttribute('aria-pressed', 'false'));
}
document.querySelectorAll('.toolbar button').forEach(b =>
  b.addEventListener('click', () => {
    const s = $(b.dataset.sheet);
    if (s.classList.contains('open')) closeSheets(); else openSheet(b.dataset.sheet);
  }));
document.querySelectorAll('[data-close]').forEach(b => b.addEventListener('click', closeSheets));

LAYER_DEFS.forEach(def => {
  const row = document.createElement('div'); row.className = 'row';
  const dot = document.createElement('span'); dot.className = 'dot'; dot.style.background = def.color;
  const label = document.createElement('label');
  const cb = document.createElement('input'); cb.type = 'checkbox'; cb.checked = true;
  cb.addEventListener('change', () => setLayerVisible(def.key, cb.checked));
  label.appendChild(cb); label.appendChild(document.createTextNode(' ' + def.label));
  row.appendChild(dot); row.appendChild(label);
  $('layerToggles').appendChild(row);
});

$('locateBtn').addEventListener('click', startLocate);
$('tiltBtn').addEventListener('click', () => {
  if (!map) return;
  is3d = !is3d;
  if (is3d) { map.setTerrain({ source: 'dem', exaggeration: 1.3 }); map.easeTo({ pitch: 60 }); $('tiltBtn').textContent = '2D'; }
  else { map.setTerrain(null); map.easeTo({ pitch: 0 }); $('tiltBtn').textContent = '3D'; }
});
$('planBtn').addEventListener('click', () => {
  const box = $('routeResult'); box.textContent = '';
  if (!ROUTING) { box.textContent = '資料包尚未載入。'; return; }
  const from = $('routeFrom'), to = $('routeTo');
  const r = astar(ROUTING.nodes, ROUTING.edges, Number(from.value), Number(to.value));
  if (!r) { box.textContent = '找不到路徑（可能路段封閉/軍事管制或路網缺口）。'; return; }
  box.appendChild(routeCard(from.selectedOptions[0].dataset.name + ' → ' + to.selectedOptions[0].dataset.name, r,
    '依 OSM 步道/道路網與 DEM 爬升估算，現場狀況可能不同。'));
  drawRoute(r); closeSheets();
});
$('retreatBtn').addEventListener('click', () => {
  const box = $('retreatResult'); box.textContent = '';
  if (!ROUTING) { box.textContent = '資料包尚未載入。'; return; }
  const opts = retreatOptions(ROUTING.nodes, ROUTING.edges, Number($('retreatFrom').value), PLACES);
  if (!opts.length) { box.textContent = '找不到撤退方案。'; return; }
  opts.forEach((o, i) => box.appendChild(
    routeCard('方案 ' + (i + 1) + '：往 ' + o.safety.name + (i === 0 ? '（成本最低）' : ''), o.route)));
  drawRoute(opts[0].route); closeSheets();
});
$('sosBtn').addEventListener('click', () => { openSheet('sosSheet'); if (currentPos) buildSos(); });
$('sosBuildBtn').addEventListener('click', buildSos);
$('sosCopyBtn').addEventListener('click', async () => {
  const msg = $('sosText').value || buildSos(); if (!msg) return;
  try { await navigator.clipboard.writeText(msg); $('sosHint').textContent = '已複製求救訊息。'; }
  catch (e) { $('sosText').select(); $('sosHint').textContent = '複製失敗，請長按訊息手動複製。'; }
});
$('sosSmsBtn').addEventListener('click', () => {
  const msg = $('sosText').value || buildSos(); if (!msg) return;
  location.href = 'sms:' + encodeURIComponent($('sosPhone').value.trim()) + '?&body=' + encodeURIComponent(msg);
});
$('sosCallBtn').addEventListener('click', () => {
  const phone = $('sosPhone').value.trim();
  if (!phone) { $('sosHint').textContent = '請先填入緊急聯絡人電話。'; return; }
  location.href = 'tel:' + encodeURIComponent(phone);
});
['sosName', 'sosPhone'].forEach(id => {
  const v = localStorage.getItem('offline3dmap.' + id);
  if (v) $(id).value = v;
  $(id).addEventListener('change', () => localStorage.setItem('offline3dmap.' + id, $(id).value.trim()));
});
$('packCheckBtn').addEventListener('click', async () => {
  const lines = [];
  lines.push('App 本體快取：' + (navigator.serviceWorker && navigator.serviceWorker.controller ? '已啟用' : '尚未啟用（首次載入後生效）'));
  lines.push(MANIFEST
    ? '柴山資料包 v' + MANIFEST.version + '：已載入，' + (MANIFEST.totalBytes / 1048576).toFixed(1) + ' MB，圖磚 z' + MANIFEST.zooms[0] + '–' + MANIFEST.zooms[1]
    : '柴山資料包：載入失敗');
  lines.push('網路狀態：' + (navigator.onLine ? '連網' : '離線'));
  $('packCheckResult').textContent = lines.join('；');
  refreshStorage();
});
['柴山資料包已下載並校驗', '電量充足／行動電源', '留守人已告知行程', 'SOS 聯絡人已設定', '淨水設備與備用水', '注意獼猴勿餵食、軍事管制區勿進入'].forEach(t => {
  const row = document.createElement('div'); row.className = 'row';
  const label = document.createElement('label');
  const cb = document.createElement('input'); cb.type = 'checkbox';
  label.appendChild(cb); label.appendChild(document.createTextNode(' ' + t));
  row.appendChild(label); $('checklist').appendChild(row);
});

updateNet(); refreshStorage();
loadPack().then(() => {
  fillPlaceSelect($('routeFrom'), ['safety', 'summit'], '龍泉寺登山口');
  fillPlaceSelect($('routeTo'), ['safety', 'summit'], '柴山主稜三角點');
  fillPlaceSelect($('retreatFrom'), ['safety', 'summit'], '柴山主稜三角點');
  $('demoBanner').firstChild.textContent = '柴山真實資料包・水源/通訊為推估 ';
  initMap();
}).catch(err => {
  $('demoBanner').textContent = '柴山資料包載入失敗（' + err.message + '）。定位與 SOS 仍可使用；請連網重新載入。';
  initMap();
});
if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
