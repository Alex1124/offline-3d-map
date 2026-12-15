'use strict';
/* 柴山資料包驗證：manifest 校驗、地標座標、真實路網路線、水源不顯示百分比 */
const fs = require('fs'), crypto = require('crypto'), path = require('path'), zlib = require('zlib');
const L = require('./logic.js');
const PACK = path.join(__dirname, 'data', 'chaishan');
let pass = 0, fail = 0;
const ok = (n, c, x) => { if (c) { pass++; console.log('PASS', n); } else { fail++; console.log('FAIL', n, x || ''); } };
const manifest = JSON.parse(fs.readFileSync(path.join(PACK, 'manifest.json'), 'utf8'));
const poi = JSON.parse(fs.readFileSync(path.join(PACK, 'poi.geojson'), 'utf8'));
const routing = JSON.parse(zlib.gunzipSync(Buffer.from(fs.readFileSync(path.join(PACK, 'routing.json.gz.b64'), 'utf8').trim(), 'base64')).toString('utf8'));
const water = JSON.parse(fs.readFileSync(path.join(PACK, 'water.json'), 'utf8'));

ok('manifest bbox 柴山', manifest.bbox.west === 120.240 && manifest.bbox.north === 22.690);
ok('waterModel 未驗證', manifest.waterModel.validated === false && water.model.validated === false);
ok('水源標籤無百分比', water.points.every(p => !L.waterLabel(p, water.model).includes('%')));
let shaOk = true;
for (const [name, f] of Object.entries(manifest.files)) {
  if (name === 'manifest.json') continue;
  const raw = f.encodedPath && name.endsWith('.json')
    ? zlib.gunzipSync(Buffer.from(fs.readFileSync(path.join(PACK, f.encodedPath), 'utf8').trim(), 'base64'))
    : fs.readFileSync(path.join(PACK, name));
  const h = crypto.createHash('sha256').update(raw).digest('hex');
  if (h !== f.sha256) { shaOk = false; console.log('SHA mismatch', name); }
}
ok('資料檔 SHA-256 全符', shaOk);
let tilesOk = manifest.tileFiles.length === 154;
for (const t of manifest.tileFiles) {
  const p = path.join(PACK, t.encodedPath || t.path);
  if (!fs.existsSync(p)) { tilesOk = false; console.log('tile missing', t.path); }
  else if (t.encodedPath) {
    const dec = Buffer.from(fs.readFileSync(p, 'utf8').trim(), 'base64');
    if (dec.length !== t.bytes || crypto.createHash('sha256').update(dec).digest('hex') !== t.sha256) { tilesOk = false; console.log('tile mismatch', t.path); }
  } else if (fs.statSync(p).size !== t.bytes) { tilesOk = false; console.log('tile missing', t.path); }
}
ok('圖磚 154 檔齊全（底圖77+DEM77）', tilesOk, String(manifest.tileFiles.length));
// 地標座標抽查（OSM 來源值）
const find = (cat, name) => poi.features.find(f => f.properties.category === cat && f.properties.name.includes(name));
const shoushan = find('triangulation', '壽山');
ok('壽山三角點座標', shoushan && Math.abs(shoushan.geometry.coordinates[1] - 22.6420188) < 0.001
  && Math.abs(shoushan.geometry.coordinates[0] - 120.2655619) < 0.001,
  shoushan && JSON.stringify(shoushan.geometry.coordinates));
const longquan = routing.places.find(p => p.name.includes('龍泉寺登山口'));
ok('龍泉寺登山口在路網', !!longquan && longquan.snapM <= 400, JSON.stringify(longquan));
const zoo = routing.places.find(p => p.name.includes('壽山動物園'));
ok('壽山動物園安全點', !!zoo, JSON.stringify(zoo));
const main = routing.places.find(p => p.name.includes('柴山主稜三角點'));
ok('柴山主稜三角點在路網', !!main, JSON.stringify(main));
ok('POI 數量合理', manifest.counts.triangulation >= 20 && manifest.counts.safety >= 15
  && manifest.counts.comm >= 15 && manifest.counts.water >= 15, JSON.stringify(manifest.counts));
ok('路網規模', routing.nodes.length > 10000 && routing.edges.length > 10000,
  routing.nodes.length + '/' + routing.edges.length);
ok('軍事管制路段已排除', routing.closedSegs > 0 && !routing.edges.some(e => e.closed), String(routing.closedSegs));
// 真實路線：龍泉寺登山口 → 柴山主稜三角點
const t0 = Date.now();
const r = L.astar(routing.nodes, routing.edges, longquan.nodeId, main.nodeId);
const ms = Date.now() - t0;
ok('真實路線可達', !!r);
if (r) {
  ok('路線距離合理 1.5–8km', r.distanceM > 1500 && r.distanceM < 8000, (r.distanceM/1000).toFixed(2) + 'km');
  ok('路線爬升合理 150–600m', r.ascentM > 150 && r.ascentM < 600, String(Math.round(r.ascentM)));
  ok('路線幾何點數', r.coords.length > 50, String(r.coords.length));
  console.log('INFO 路線', (r.distanceM/1000).toFixed(2), 'km 爬升', Math.round(r.ascentM), 'm A*耗時', ms, 'ms');
}
const retreat = L.retreatOptions(routing.nodes, routing.edges, main.nodeId, routing.places);
ok('撤退方案 3 個', retreat.length === 3, retreat.map(o => o.safety.name).join(','));
if (retreat.length) console.log('INFO 撤退', retreat.map(o => o.safety.name + ' ' + (o.route.distanceM/1000).toFixed(2) + 'km').join(' | '));
// 座標全在 bbox 內（容許圖磚邊界外 POI 略超出）
const inBox = poi.features.every(f => {
  const [lon, lat] = f.geometry.coordinates;
  return lon >= 120.235 && lon <= 120.295 && lat >= 22.605 && lat <= 22.695;
});
ok('POI 座標在範圍內', inBox);
console.log(`\n${pass} pass, ${fail} fail`);
process.exit(fail ? 1 : 0);
