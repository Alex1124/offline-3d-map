# 離線 3D 地圖 MVP + 柴山真實資料包

規格：`offline-3d-map-spec` v0.1（20 頁）。部署版入口為 `index.html`（柴山真實資料版）。圖磚以 base64 文字檔（`.b64`）存放、
載入時解碼，解碼後與原圖磚逐位元相同；此為 GitHub 文字推送限制下的封裝方式。

## 目前狀態（2026-12-14 柴山資料包）
- **真實資料**：柴山（壽山）bbox 120.240–120.290E、22.610–22.690N。
  底圖 = 國土測繪中心 EMAP5_OPENDATA 圖磚 z12–15（政府資料開放授權-第1版）；
  DEM = AWS Terrain Tiles Terrarium z12–15；步道/路網/POI/三角點標記 = OSM（ODbL）。
  資料包約 12.2 MB，詳見 `data/chaishan/README.md` 與 `manifest.json`（含 SHA-256）。
- **推估（未驗證）**：水源候選（地形匯流模型，只顯示高/中/低，不顯示百分比）、
  通訊點（稜線/觀景/登山口推估，非基地台實測）。三角點為 OSM 標記，非官方控制點成果。
- **離線**：service worker 快取 App 本體 + MapLibre（vendor/）+ 柴山資料包全部檔案（168 項），
  首次連網載入後可離線開啟地圖/圖層/路線/SOS 組裝。真機飛航驗收尚未做。
- **路線/撤退**：OSM 真實路網 23,108 節點 A*（規格 10.2 成本函數），軍事管制區路段已排除。
- **待辦**：鳳凰山（鳳山）第二區、內政部 20m DTM 升級 DEM、官方控制點申請評估、
  飛航實機驗收（TEST-01/02/03）、水源實地查核。

## 檔案
- `index.html` / `app.js` — 柴山真實資料版入口（地圖全屏＋底部抽屜）
- `logic.js` — 純邏輯（座標換算、成本函數、A* heap、水源分級、SOS 組裝）
- `vendor/` — MapLibre GL 本地副本（BSD-3，含 LICENSE）
- `data/chaishan/` — 柴山資料包（圖磚、GeoJSON、路網、manifest）
- `tools/build_chaishan_pack.py` — 資料包產製管線
- `sw.js` / `manifest.webmanifest` / `icon.svg` — PWA 基礎
- `test-logic.js`（29 項）/ `test-pack.js`（18 項）— Node 測試

## 安全
位置只存本機、不外傳、無追蹤器；SOS 不硬編碼未查證緊急號碼，聯絡人只存本機；
軍事管制區勿進入，水源/通訊推估不可作為唯一依據。
