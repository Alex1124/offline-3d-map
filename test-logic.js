'use strict';
const L = require('./logic.js');
let pass = 0, fail = 0;
function ok(name, cond, extra) {
  if (cond) { pass++; console.log('PASS', name); }
  else { fail++; console.log('FAIL', name, extra || ''); }
}
function near(name, got, want, tol) {
  ok(name, Math.abs(got - want) <= tol, `got=${got} want=${want}±${tol}`);
}
// 座標換算測試向量
let p = L.wgs84ToTwd97(23.5, 121.0);
near('中央經線 X=250000', p.x, 250000, 0.01);
near('中央經線 lat23.5 Y≈2599651', p.y, 2599651, 50);
p = L.wgs84ToTwd97(25.0339, 121.5645); // 台北101
near('台北101 TWD97 X≈306900', p.x, 306900, 600);
near('台北101 TWD97 Y≈2769600', p.y, 2769600, 600);
p = L.wgs84ToTwd97(23.47028, 120.95742); // 玉山主峰
near('玉山主峰 TWD97 X≈245650', p.x, 245650, 600);
near('玉山主峰 TWD97 Y≈2596800', p.y, 2596800, 800);
// 距離方位
near('玉山-塔塔加距離約6km', L.haversineM(23.47028,120.95742,23.487,120.897), 6300, 900);
ok('方位向西約270', Math.abs(L.bearingDeg(23.47,120.957,23.487,120.897) - 287) < 20);
ok('compass 北', L.compassText(10) === '北');
// 水源分級 + TEST-05 未驗證不顯示百分比
ok('分級高', L.waterGrade(0.9) === '高');
ok('分級中', L.waterGrade(0.6) === '中');
ok('分級低', L.waterGrade(0.2) === '低');
ok('未驗證標籤無%', !L.waterLabel({score:0.95}).includes('%'), L.waterLabel({score:0.95}));
ok('已驗證才顯示%', L.waterLabel({score:0.95},{validated:true}).includes('95%'));
// 成本函數
near('步道平路成本', L.edgeCost({distanceM:1000,ascentM:0,slopeDeg:10,surface:'trail'}), 1000, 0.01);
near('爬升100m等效+800', L.edgeCost({distanceM:1000,ascentM:100,slopeDeg:10,surface:'trail'}), 1800, 0.01);
ok('封閉路段不可通', L.edgeCost({distanceM:100,ascentM:0,slopeDeg:5,surface:'trail',closed:true}) === Infinity);
ok('陡坡>50非步道不可通', L.edgeCost({distanceM:100,ascentM:0,slopeDeg:55,surface:'offTrail'}) === Infinity);
ok('危險懲罰', L.edgeCost({distanceM:1000,ascentM:0,slopeDeg:10,surface:'trail',danger:true}) > 2000);
const t = L.estimateTimeH(4000, 300);
ok('時間估算區間', t.lowH < 2 && t.highH > 2, JSON.stringify(t));
// A* 與撤退（示範路網）
const nodes = [
  {id:'a',lat:23.487,lon:120.897,type:'safety',name:'塔塔加'},
  {id:'b',lat:23.475,lon:120.925,type:'node',name:'孟祿亭'},
  {id:'c',lat:23.468,lon:120.947,type:'safety',name:'排雲山莊'},
  {id:'d',lat:23.47028,lon:120.95742,type:'summit',name:'玉山主峰'},
  {id:'e',lat:23.472,lon:120.927,type:'safety',name:'東埔'},
];
const edges = [
  {from:'a',to:'b',distanceM:3400,ascentM:250,descentM:60,slopeDeg:12,surface:'trail',isTrail:true},
  {from:'b',to:'c',distanceM:4500,ascentM:550,descentM:80,slopeDeg:15,surface:'trail',isTrail:true},
  {from:'c',to:'d',distanceM:2400,ascentM:550,descentM:0,slopeDeg:25,surface:'trail',isTrail:true,danger:true},
  {from:'b',to:'e',distanceM:2000,ascentM:50,descentM:400,slopeDeg:14,surface:'trail',isTrail:true},
];
const r = L.astar(nodes, edges, 'a', 'd');
ok('A* 找到路徑', !!r && r.path.join('>') === 'a>b>c>d', r && r.path.join('>'));
near('A* 距離', r.distanceM, 10300, 1);
ok('A* 危險段=1', r.dangerSegs === 1);
const closed = edges.map(e => e.to==='c' ? {...e, closed:true} : e);
ok('封閉後無路徑', L.astar(nodes, closed, 'a', 'd') === null);
const retreat = L.retreatOptions(nodes, edges, 'd');
ok('撤退方案<=3且排序', retreat.length >= 2 && retreat[0].route.cost <= retreat[1].route.cost,
   retreat.map(o=>o.safety.name).join(','));
ok('撤退最近為排雲', retreat[0].safety.name === '排雲山莊');
// SOS 組裝
const msg = L.buildSosMessage({name:'測試',lat:23.47028,lon:120.95742,altitudeM:3952,
  accuracyM:8,situation:'受傷',people:2,timeText:'2026-12-14 19:30',
  nearestLandmark:'玉山主峰 0 公尺'});
ok('SOS 含 WGS84', msg.includes('23.470280, 120.957420'));
ok('SOS 含 TWD97', /TWD97：\d+, \d+/.test(msg));
ok('SOS 含狀況人數', msg.includes('受傷') && msg.includes('人數：2'));
console.log(`\n${pass} pass, ${fail} fail`);
process.exit(fail ? 1 : 0);
