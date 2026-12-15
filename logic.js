'use strict';
/* 離線 3D 地圖 MVP — 純邏輯模組（無 DOM 相依，可在 Node 測試）
   規格：offline-3d-map-spec v0.1 第 8–11 章 */

// ---------- TWD97 / TM2 座標換算（規格 DATA-02） ----------
// TWD97 = GRS80 橢球，橫麥卡托二度分帶，中央經線 121°E，k0=0.9999，
// 東移假設 250000 m，北移假設 0。公式：Snyder transverse Mercator 級數展開。
const GRS80 = { a: 6378137.0, f: 1 / 298.257222101 };
const TM2 = { lon0: 121.0, k0: 0.9999, fe: 250000, fn: 0 };

function wgs84ToTwd97(lat, lon) {
  const { a, f } = GRS80;
  const e2 = f * (2 - f);
  const ep2 = e2 / (1 - e2);
  const phi = lat * Math.PI / 180;
  const lam = (lon - TM2.lon0) * Math.PI / 180;
  const sinP = Math.sin(phi), cosP = Math.cos(phi), tanP = Math.tan(phi);
  const N = a / Math.sqrt(1 - e2 * sinP * sinP);
  const T = tanP * tanP;
  const C = ep2 * cosP * cosP;
  const A = lam * cosP;
  // 子午線弧長
  const e4 = e2 * e2, e6 = e4 * e2;
  const M = a * ((1 - e2 / 4 - 3 * e4 / 64 - 5 * e6 / 256) * phi
    - (3 * e2 / 8 + 3 * e4 / 32 + 45 * e6 / 1024) * Math.sin(2 * phi)
    + (15 * e4 / 256 + 45 * e6 / 1024) * Math.sin(4 * phi)
    - (35 * e6 / 3072) * Math.sin(6 * phi));
  const x = TM2.fe + TM2.k0 * N * (A + (1 - T + C) * Math.pow(A, 3) / 6
    + (5 - 18 * T + T * T + 72 * C - 58 * ep2) * Math.pow(A, 5) / 120);
  const y = TM2.fn + TM2.k0 * (M + N * tanP * (A * A / 2
    + (5 - T + 9 * C + 4 * C * C) * Math.pow(A, 4) / 24
    + (61 - 58 * T + T * T + 600 * C - 330 * ep2) * Math.pow(A, 6) / 720));
  return { x, y };
}

// ---------- 距離與方位 ----------
function haversineM(lat1, lon1, lat2, lon2) {
  const R = 6371008.8, d = Math.PI / 180;
  const dPhi = (lat2 - lat1) * d, dLam = (lon2 - lon1) * d;
  const s = Math.sin(dPhi / 2) ** 2
    + Math.cos(lat1 * d) * Math.cos(lat2 * d) * Math.sin(dLam / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(s));
}
function bearingDeg(lat1, lon1, lat2, lon2) {
  const d = Math.PI / 180;
  const y = Math.sin((lon2 - lon1) * d) * Math.cos(lat2 * d);
  const x = Math.cos(lat1 * d) * Math.sin(lat2 * d)
    - Math.sin(lat1 * d) * Math.cos(lat2 * d) * Math.cos((lon2 - lon1) * d);
  return (Math.atan2(y, x) / d + 360) % 360;
}
const COMPASS = ['北', '東北', '東', '東南', '南', '西南', '西', '西北'];
function compassText(deg) { return COMPASS[Math.round(deg / 45) % 8]; }

// ---------- 水源分級（規格第 8 章：未驗證不得顯示百分比） ----------
const WATER_MODEL = { version: 'demo-0.1', validated: false, displayMode: 'grade' };
function waterGrade(score) { // score: 0–1 模型原始分數（示範）
  if (typeof score !== 'number' || !isFinite(score)) return '未知';
  if (score >= 0.75) return '高';
  if (score >= 0.5) return '中';
  return '低';
}
function waterLabel(point, model) {
  // SAFE-01 / TEST-05：validated=false 時任何位置不得出現機率百分比
  const m = model || WATER_MODEL;
  if (m.validated && typeof point.score === 'number') {
    return '推估機率 ' + Math.round(point.score * 100) + '%（模型推估，實地狀況可能不同）';
  }
  return '候選水源・分級：' + waterGrade(point.score) + '（推估，未驗證）';
}

// ---------- 路線成本函數（規格 10.2） ----------
const SURFACE_FACTOR = { trail: 1.0, forestRoad: 0.9, road: 0.8, offTrail: 3.0 };
function edgeCost(edge) {
  // edge: {distanceM, ascentM, slopeDeg, surface, danger, closed, isTrail}
  if (edge.closed) return Infinity; // 硬規則：封閉路段不可通行（10.3）
  if (edge.slopeDeg > 50 && !edge.isTrail) return Infinity;
  const factor = SURFACE_FACTOR[edge.surface] != null ? SURFACE_FACTOR[edge.surface] : 1.0;
  let cost = edge.distanceM * factor;
  cost += (edge.ascentM / 100) * 800; // 每爬升 100m 等效 +800m
  if (edge.slopeDeg > 35) cost += edge.distanceM * (edge.slopeDeg - 35) * 0.1;
  if (edge.danger) cost += edge.distanceM * 1.5; // 危險懲罰
  return cost;
}
function estimateTimeH(distanceM, ascentM) {
  // 規格 10.4：平路 4km/h，每爬升 300m 加 1 小時；回傳區間
  const base = distanceM / 4000 + ascentM / 300;
  return { lowH: base * 0.85, highH: base * 1.2 };
}

// ---------- A* 路徑搜尋（規格 10.1；binary heap，支援萬級節點真實路網） ----------
function astar(nodes, edges, startId, goalId) {
  const byId = {}; nodes.forEach(n => { byId[n.id] = n; });
  if (!byId[startId] || !byId[goalId]) return null;
  const adj = {};
  edges.forEach(e => {
    const c = edgeCost(e);
    if (!isFinite(c)) return;
    (adj[e.from] = adj[e.from] || []).push({ to: e.to, edge: e, cost: c });
    const rev = Object.assign({}, e, { from: e.to, to: e.from, ascentM: e.descentM || 0, descentM: e.ascentM || 0 });
    (adj[e.to] = adj[e.to] || []).push({ to: e.from, edge: rev, cost: edgeCost(rev) });
  });
  const goal = byId[goalId];
  const h = id => haversineM(byId[id].lat, byId[id].lon, goal.lat, goal.lon) * 0.8;
  const heap = [{ id: startId, g: 0, f: h(startId) }];
  const push = item => {
    heap.push(item); let i = heap.length - 1;
    while (i > 0) { const p = (i - 1) >> 1; if (heap[p].f <= heap[i].f) break;
      [heap[p], heap[i]] = [heap[i], heap[p]]; i = p; }
  };
  const pop = () => {
    const top = heap[0], last = heap.pop();
    if (heap.length) { heap[0] = last; let i = 0;
      for (;;) { const l = i*2+1, r = l+1; let m = i;
        if (l < heap.length && heap[l].f < heap[m].f) m = l;
        if (r < heap.length && heap[r].f < heap[m].f) m = r;
        if (m === i) break; [heap[m], heap[i]] = [heap[i], heap[m]]; i = m; } }
    return top;
  };
  const came = {}, gScore = { [startId]: 0 }, visited = {};
  while (heap.length) {
    const cur = pop();
    if (cur.id === goalId) {
      const path = [cur.id]; let p = cur.id;
      while (came[p]) { p = came[p].from; path.unshift(p); }
      let dist = 0, asc = 0, desc = 0, dangerSegs = 0;
      for (let i = 1; i < path.length; i++) {
        const e = came[path[i]].edge;
        dist += e.distanceM; asc += e.ascentM || 0; desc += e.descentM || 0;
        if (e.danger) dangerSegs++;
      }
      return { path, coords: path.map(id => [byId[id].lon, byId[id].lat]),
               distanceM: dist, ascentM: asc, descentM: desc, dangerSegs, cost: gScore[goalId] };
    }
    if (visited[cur.id]) continue;
    visited[cur.id] = true;
    (adj[cur.id] || []).forEach(({ to, edge, cost }) => {
      const g = gScore[cur.id] + cost;
      if (gScore[to] == null || g < gScore[to]) {
        gScore[to] = g; came[to] = { from: cur.id, edge };
        push({ id: to, g, f: g + h(to) });
      }
    });
  }
  return null;
}

// 撤退：往最近 3 個安全點方案（規格 10.3 / FR-09）
// places 可選：具名地點 [{name,type:'safety',nodeId}]（真實路網用）
function retreatOptions(nodes, edges, startId, places) {
  const safeties = places
    ? places.filter(p => p.type === 'safety' && p.nodeId !== startId)
        .map(p => ({ name: p.name, id: p.nodeId, lat: p.lat, lon: p.lon }))
    : nodes.filter(n => n.type === 'safety' && n.id !== startId);
  return safeties
    .map(s => ({ safety: s, route: astar(nodes, edges, startId, s.id) }))
    .filter(o => o.route)
    .sort((a, b) => a.route.cost - b.route.cost)
    .slice(0, 3)
    .map(o => Object.assign(o, { time: estimateTimeH(o.route.distanceM, o.route.ascentM) }));
}

// ---------- SOS 訊息組裝（規格 11.3） ----------
function buildSosMessage(o) {
  const tw = wgs84ToTwd97(o.lat, o.lon);
  const lines = [
    'SOS 求救：我是' + (o.name || '登山者') + '，需要協助。',
    '座標 WGS84：' + o.lat.toFixed(6) + ', ' + o.lon.toFixed(6),
    'TWD97：' + Math.round(tw.x) + ', ' + Math.round(tw.y),
  ];
  if (o.altitudeM != null) lines.push('海拔：' + Math.round(o.altitudeM) + ' 公尺');
  if (o.accuracyM != null) lines.push('定位精度：±' + Math.round(o.accuracyM) + ' 公尺');
  lines.push('狀況：' + (o.situation || '未填'));
  lines.push('人數：' + (o.people || 1));
  lines.push('時間：' + o.timeText);
  if (o.nearestLandmark) lines.push('最近地標：' + o.nearestLandmark);
  lines.push('地圖連結：https://www.google.com/maps?q=' + o.lat.toFixed(6) + ',' + o.lon.toFixed(6));
  return lines.join('\n');
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = { wgs84ToTwd97, haversineM, bearingDeg, compassText,
    WATER_MODEL, waterGrade, waterLabel, SURFACE_FACTOR, edgeCost,
    estimateTimeH, astar, retreatOptions, buildSosMessage };
}
