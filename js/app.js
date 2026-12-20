// 지하길 — 화면과 동작을 묶는 메인 코드
import { distance, bearing, offset, angleDiff, fmtDist, compassWord, projectToSegment } from './geo.js';
import { levelName, parseFloorText } from './levels.js';
import { fetchAreaTiled, splitBBox, buildArea, serializeArea, deserializeArea, searchPois, poiLabel, norm } from './osm.js';
import { findRoute, pointAt, projectOnRoute, nextInstruction, summarize, nearestEdge, zoneShare, routeConfidence, landmarkText, routeLandmarks } from './route.js';
import { undergroundReport, describeUnderground } from './underground.js';
import { StepDetector, HeadingTracker, requestSensorPermission, strideFromHeight } from './pdr.js';
import { StrideCalibrator, averageStride } from './stridecal.js';
import { magDeclination, yearNow } from './magdec.js';
import { fileToJpegBase64, locateFromPhoto } from './vision.js';
import { locateBySigns } from './signfix.js';
import * as G from './google.js';
import { loadSettings, saveSettings, areaStore, lastArea } from './store.js';
import { routeHistory } from './history.js';
import { coverage, supersededBy, inBBox, approxBytes, fmtBytes } from './areas.js';
import { koSearch, categorySearch, categoryOf, CATEGORIES, guideFor, typeKo } from './kosearch.js';

/* global L */
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

// ───────── 상태 ─────────
const S = {
  settings: loadSettings(),
  area: null, areaKey: null,
  level: 0, // 지도에 보이는 층
  pos: null, posLevel: null, posSource: '', posAt: 0,
  dest: null,
  route: null, progress: 0, holdAt: null, // holdAt: 층 이동 확인 대기 중인 안내
  tracking: false, steps: 0,
  lastFix: null, // {progress, steps} 걸음 보정용
  pick: null, // 'pos' | 'face' | null
  wrongWay: 0,
  wakeLock: null,
};

const APP_VERSION = '30 (12-20)'; // 새로고침 후 메뉴 맨 아래에서 바뀌었는지 확인

// ───────── 지도 ─────────
const map = L.map('map', { zoomControl: false, preferCanvas: true, maxZoom: 21 }).setView([34.7025, 135.4980], 17);
let baseLayer = null;
// 층 지도와 경로를 따로 그리는 판(pane): 확대·축소 때 층 지도를 다시 그려도 경로를 덮지 않게
// (캔버스 하나에 그리면 나중에 그린 층 지도가 경로 위로 올라와 경로가 사라져 보임)
for (const [name, z] of [['floorPane', 350], ['routePane', 380], ['trailPane', 390]]) {
  const pane = map.createPane(name);
  pane.style.zIndex = String(z);
  pane.style.pointerEvents = 'none';
}
const floorLayer = L.layerGroup().addTo(map);
const poiLayer = L.layerGroup().addTo(map);
const routeLayer = L.layerGroup().addTo(map);
const trailLayer = L.layerGroup().addTo(map);
const markLayer = L.layerGroup().addTo(map);
let meMarker = null;
let destMarker = null;

// ───────── 걸어온 길 (트레일) ─────────
// app: 앱이 잡은 내 위치의 자취(걸음 수 + 경로·간판으로 맞춘 것)
// pdr: 걸음 수 + 방위계(나침반·자이로)만으로 이어 그린 길 (경로에 붙이지 않음, 간판·지도로 위치를 잡으면 거기서 다시 시작)
// gps: GPS 자취 (오차 30m 이하만, 밖에서만 잡힘)
const TRAIL_MAX = 4000;
const TRAIL_KEY = 'ugnav.trail';
const TRAIL_STYLE = {
  app: { color: '#00897b', weight: 4, opacity: 0.85, name: '걸어온 길 (앱 위치)' },
  pdr: { color: '#6d4c41', weight: 3, opacity: 0.95, dashArray: '6 6', name: '걸음+방위계' },
  gps: { color: '#d81b60', weight: 3, opacity: 0.9, name: 'GPS' },
};
S.trail = (() => {
  try { const t = JSON.parse(localStorage.getItem(TRAIL_KEY) || 'null'); if (t && t.app && t.pdr && t.gps) return t; } catch { /* 무시 */ }
  return { app: [], pdr: [], gps: [] };
})();
S.pdrPos = null;
let trailLines = null, trailSaveTimer = null;
function trailSave() {
  clearTimeout(trailSaveTimer);
  trailSaveTimer = setTimeout(() => { try { localStorage.setItem(TRAIL_KEY, JSON.stringify(S.trail)); } catch { /* 공간 부족 */ } }, 1500);
}
// brk: 앞 점과 잇지 않음 (위치를 새로 잡아 건너뛴 곳)
function trailAdd(kind, p, level, brk = false) {
  const arr = S.trail[kind];
  const last = arr[arr.length - 1];
  if (last && !brk && last.lv === level && distance(last, p) < 0.3) return;
  if (last && !brk && (last.lv !== level || distance(last, p) > 50)) brk = true; // 한 번에 50m 넘게 뛰면 잇지 않음
  arr.push({ lat: +p.lat.toFixed(7), lng: +p.lng.toFixed(7), lv: level ?? 0, t: Date.now(), ...(brk ? { b: 1 } : {}), ...(p.acc != null ? { acc: Math.round(p.acc) } : {}) });
  if (arr.length > TRAIL_MAX) arr.splice(0, arr.length - TRAIL_MAX);
  trailSave();
}
function trailLen(arr) {
  let d = 0;
  for (let i = 1; i < arr.length; i++) if (!arr[i].b && arr[i].lv === arr[i - 1].lv) d += distance(arr[i - 1], arr[i]);
  return d;
}
// 층마다 끊어 이은 선들 (보는 층만, GPS는 층 없이 모두)
function trailSegs(arr, lv, anyLevel) {
  const segs = [];
  let cur = null;
  for (const q of arr) {
    if (!anyLevel && q.lv !== lv) { cur = null; continue; }
    if (!cur || q.b) { cur = []; segs.push(cur); }
    cur.push([q.lat, q.lng]);
  }
  return segs.filter((x) => x.length > 1);
}
function drawTrail() {
  if (!S.settings.showTrail) { trailLayer.clearLayers(); trailLines = null; return; }
  if (!trailLines) {
    trailLayer.clearLayers();
    trailLines = {};
    for (const k of ['gps', 'pdr', 'app']) {
      const st = TRAIL_STYLE[k];
      trailLines[k] = L.polyline([], { color: st.color, weight: st.weight, opacity: st.opacity, dashArray: st.dashArray, lineCap: 'round', lineJoin: 'round', interactive: false, pane: 'trailPane' }).addTo(trailLayer);
    }
  }
  trailLines.app.setLatLngs(trailSegs(S.trail.app, S.level));
  trailLines.pdr.setLatLngs(trailSegs(S.trail.pdr, S.level));
  trailLines.gps.setLatLngs(trailSegs(S.trail.gps, S.level, S.level >= 0));
}
// 위치를 새로 잡을 때(간판·지도·GPS·경로 확인): 앱 자취는 건너뛰어 잇고, 걸음+방위 자취도 거기서 다시 시작
function trailFix(p, level) {
  const last = S.trail.app[S.trail.app.length - 1];
  trailAdd('app', p, level, !!last && (last.lv !== level || distance(last, p) > 25));
  S.pdrPos = { lat: p.lat, lng: p.lng, lv: level };
  trailAdd('pdr', p, level, true);
}
function trailStep(st) {
  if (S.pos) trailAdd('app', S.pos, S.posLevel);
  const h = S.heading?.heading;
  if (h != null) { (S.hdgBuf ||= []).push(h); if (S.hdgBuf.length > 300) S.hdgBuf.shift(); }
  // 아직 시작점이 없거나, 위치를 크게 옮겼으면(200m 넘게) 지금 자리에서 다시 시작
  if (S.pos && (!S.pdrPos || distance(S.pdrPos, S.pos) > 200)) { S.pdrPos = { lat: S.pos.lat, lng: S.pos.lng, lv: S.posLevel }; trailAdd('pdr', S.pdrPos, S.posLevel, true); }
  if (S.pdrPos && h != null) {
    const q = offset(S.pdrPos, h, st);
    S.pdrPos = { lat: q.lat, lng: q.lng, lv: S.posLevel };
    trailAdd('pdr', q, S.posLevel);
  }
}
// 걸음 추적 중에는 GPS도 같이 켜 둠 (밖에서만 잡히고, 오차 30m 넘는 값은 자취에 넣지 않음)
let gpsTrailWatch = null;
function startGpsTrail() {
  if (gpsTrailWatch != null || !navigator.geolocation) return;
  S.gpsLive = null;
  gpsTrailWatch = navigator.geolocation.watchPosition(
    (p) => {
      const g = { lat: p.coords.latitude, lng: p.coords.longitude, acc: p.coords.accuracy };
      S.gpsLive = { ...g, t: Date.now() };
      g.t = p.timestamp || Date.now();
      gpsAssist(g);
      if (g.acc <= 30) {
        trailAdd('gps', g, 0);
        // 위치가 아직 없으면 GPS로 시작 (밖, 1F)
        if (!S.pos && S.tracking) setPosition(g, 0, `GPS (±${Math.round(g.acc)}m)`);
      }
      drawTrail();
      updatePanel();
    },
    () => { /* 지하·실내에서는 안 잡힘: 조용히 둠 */ },
    { enableHighAccuracy: true, maximumAge: 0, timeout: 30000 },
  );
}
function stopGpsTrail() {
  if (gpsTrailWatch != null) navigator.geolocation?.clearWatch(gpsTrailWatch);
  gpsTrailWatch = null;
  S.gpsAnchor = null;
}
// 편각(진북-자북): 지금 위치(없으면 지도 가운데)로 계산
function updDeclination() {
  if (!S.heading) return;
  const p = S.pos || map.getCenter();
  try { S.heading.declination = magDeclination(p.lat, p.lng ?? p.lon, yearNow()); } catch { /* 무시 */ }
}
function circMean(hs) {
  let x = 0, y = 0;
  for (const h of hs) { x += Math.cos((h * Math.PI) / 180); y += Math.sin((h * Math.PI) / 180); }
  const R = Math.min(1, Math.hypot(x, y) / hs.length); // 반올림으로 1을 넘으면 log가 양수가 되어 NaN이 됨
  return { mean: ((Math.atan2(y, x) * 180) / Math.PI + 360) % 360, spread: (Math.sqrt(-2 * Math.log(Math.max(1e-9, R))) * 180) / Math.PI };
}
// 밖(GPS 오차 15m 이하)에서 걸을 때 GPS로 세 가지를 바로잡음
// 1) 방향: 20m 넘게 곧게 걸으면, 그동안 휴대폰 방향의 평균과 GPS로 잰 걸은 방향을 비교해 차이의 60%를 고침
// 2) 보폭: 100m마다 GPS 거리 ÷ 걸음 (보폭 측정 창을 켜지 않아도)
// 3) 위치: 지상(1F 이상)이면 앱 위치를 GPS 쪽으로 당김 (경로가 있으면 경로 위에서)
function gpsAssist(g) {
  if (!(g.acc <= 15)) { S.gpsAnchor = null; return; }
  const a = S.gpsAnchor;
  if (!a) { S.gpsAnchor = { ...g, steps: S.steps }; S.hdgBuf = []; }
  else if (distance(a, g) >= 20) {
    const d = distance(a, g), n = S.steps - a.steps, hs = S.hdgBuf || [];
    if (S.heading?.offset != null && n >= 15 && hs.length >= 10 && d / n > 0.3 && d / n < 1.2) {
      const m = circMean(hs);
      const gb = bearing(a, g);
      const delta = angleDiff(m.mean, gb);
      if (m.spread < 15 && Math.abs(delta) < 60) {
        S.heading.correctBy(delta * 0.6, 'GPS로 잰 걸은 방향');
        S.hdgFix = { delta: Math.round(delta), at: Date.now() };
      }
    }
    S.gpsAnchor = { ...g, steps: S.steps };
    S.hdgBuf = [];
  }
  if (!strideCal && S.settings.autoCalibrateStride) {
    if (!S.trackCal) S.trackCal = new StrideCalibrator();
    S.trackCal.addFix({ lat: g.lat, lng: g.lng, acc: g.acc, t: g.t || Date.now() }, S.steps);
    const ch = S.trackCal.takeChunk(100);
    if (ch) saveGpsChunk(ch);
  }
  fuseGps(g);
}
function fuseGps(g) {
  if (!S.tracking || S.sim || !S.pos || !(S.posLevel >= 0) || S.holdAt) return;
  const w = g.acc <= 6 ? 0.6 : g.acc <= 10 ? 0.4 : 0.25;
  if (S.route) {
    const pr = projectOnRoute(S.route, g, S.progress, 60);
    if (!pr || pr.dist > 20 || pr.level < 0) return;
    let np = S.progress + (pr.s - S.progress) * w;
    if (S.cp && np > S.cp.at) np = S.cp.at;
    S.progress = Math.max(0, Math.min(S.route.total, np));
    const pt = pointAt(S.route, S.progress);
    S.pos = { lat: pt.lat, lng: pt.lng };
  } else {
    S.pos = { lat: S.pos.lat + (g.lat - S.pos.lat) * w, lng: S.pos.lng + (g.lng - S.pos.lng) * w };
  }
  S.posSource = `걸음+GPS (±${Math.round(g.acc)}m)`;
  drawMarkers();
}


async function setBaseLayer() {
  if (baseLayer) map.removeLayer(baseLayer);
  baseLayer = null;
  if (S.settings.baseLayer === 'google' && S.settings.googleKey) {
    try {
      const sess = await G.createTileSession(S.settings.googleKey);
      baseLayer = L.tileLayer(sess.url, { maxZoom: 21, maxNativeZoom: 20, attribution: 'Map data © Google' });
    } catch (e) {
      toast(e.message);
    }
  }
  if (!baseLayer) {
    baseLayer = L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
      maxZoom: 21, maxNativeZoom: 19, attribution: '© OpenStreetMap contributors',
    });
  }
  applyBaseVisibility();
}

// ───────── 지하 지도 ─────────
// 지하층을 볼 때는 지상 길(배경지도)을 숨기고, 받아 둔 OSM 지하 통로를 주 지도로 그림.
// 배경지도는 인터넷이 있어야 보이지만, 지하 지도는 받아 둔 자료로 그려서 지하에서도 보임.
function undergroundView() {
  return !!S.area && S.level < 0 && !S.settings.showSurface;
}
function applyBaseVisibility() {
  const ug = undergroundView();
  $('map').classList.toggle('ug', ug);
  const btn = $('btnSurface');
  if (btn) {
    btn.hidden = !(S.area && S.level < 0);
    btn.classList.toggle('on', !!S.settings.showSurface);
    btn.setAttribute('aria-pressed', S.settings.showSurface ? 'true' : 'false');
    btn.title = S.settings.showSurface ? '지상 지도 끄기' : '지상 지도 켜기';
  }
  // 지상 배경지도는 확대 한계(19)를 넘으면 흐려지므로 20까지만, 지하 지도는 21까지
  const maxZ = ug ? 21 : 20;
  if (map.getMaxZoom() !== maxZ) map.setMaxZoom(maxZ);
  if (!baseLayer) return;
  if (ug) {
    if (map.hasLayer(baseLayer)) map.removeLayer(baseLayer);
  } else if (!map.hasLayer(baseLayer)) {
    baseLayer.addTo(map);
    baseLayer.bringToBack();
  }
}
// 줌에 따라 통로 굵기를 바꿔 실제 통로처럼 보이게 함
function corridorWidth(zoom) {
  if (zoom >= 20) return 20;
  if (zoom >= 19) return 14;
  if (zoom >= 18) return 9;
  if (zoom >= 17) return 6;
  return 4;
}

// ───────── 작은 UI 도구 ─────────
let toastTimer = null;
function toast(msg, ms = 2800) {
  const t = $('toast');
  t.textContent = msg;
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (t.hidden = true), ms);
}
function openSheet(title, html) {
  $('sheetTitle').textContent = title;
  $('sheetBody').innerHTML = html;
  $('sheet').hidden = false;
  $('sheetBackdrop').hidden = false;
  return $('sheetBody');
}
let strideCal = null; // 지상 GPS 보폭 학습 상태
function closeSheet() {
  // GPS 보폭 측정은 창을 닫아도 계속됨 (아래 상태줄 📏를 눌러 다시 봄)
  $('sheet').hidden = true;
  $('sheetBackdrop').hidden = true;
  $('sheetBody').innerHTML = '';
}
$('sheetClose').onclick = closeSheet;
$('sheetBackdrop').onclick = closeSheet;

function showBanner(html) {
  const b = $('banner');
  b.innerHTML = html;
  b.hidden = false;
}
function hideBanner() { $('banner').hidden = true; if (S.sim) simRender(); }
// 내용이 바뀔 때만 다시 그림: 아이폰은 손가락을 대는 사이 버튼이 새로 그려지면 누른 게 사라짐
function setHtml(el, html) {
  if (!el || el._h === html) return;
  el.innerHTML = html;
  el._h = html;
}

// iPhone Safari는 user-scalable=no를 무시해서 화면 전체가 확대될 수 있음 → 막고, 확대돼 있으면 되돌림
for (const ev of ['gesturestart', 'gesturechange', 'gestureend']) document.addEventListener(ev, (e) => e.preventDefault(), { passive: false });
document.addEventListener('touchmove', (e) => { if (e.scale !== undefined && e.scale !== 1) e.preventDefault(); }, { passive: false });
function resetPageZoom() {
  const vv = window.visualViewport;
  if (!vv || vv.scale <= 1.01) return;
  const meta = document.querySelector('meta[name=viewport]');
  const c = meta.content;
  meta.content = c + ', maximum-scale=1';
  setTimeout(() => { meta.content = c; window.scrollTo(0, 0); }, 300);
}
window.visualViewport?.addEventListener('resize', () => setTimeout(resetPageZoom, 400));
setTimeout(resetPageZoom, 500);

// 버튼 동작은 data-act 로 한 곳에서 처리
const actions = {};
function dispatchAct(ev) {
  const el = ev.target.closest('[data-act]');
  if (!el) return;
  const fn = actions[el.dataset.act];
  if (fn) { ev.preventDefault(); fn(el.dataset, el); }
}
document.addEventListener('click', dispatchAct);

// ───────── 층 표시 ─────────
// 우메다처럼 고층 빌딩이 섞이면 35F까지 나오므로, 지하~3F 중 통로가 있는 층만 먼저 보이고 나머지는 접어 둠
const levelCountCache = new WeakMap();
function levelEdgeCounts(area) {
  let m = levelCountCache.get(area);
  if (!m) {
    m = new Map();
    for (const e of area.edges) for (const l of e.levels) m.set(l, (m.get(l) || 0) + 1);
    levelCountCache.set(area, m);
  }
  return m;
}
function visibleLevels() {
  const all = S.area?.levels || [0];
  if (S.showAllFloors || all.length <= 6) return { shown: all, hidden: 0 };
  const cnt = levelEdgeCounts(S.area);
  const keep = new Set([0, S.level]);
  if (S.pos) keep.add(S.posLevel);
  if (S.dest?.level != null) keep.add(S.dest.level);
  if (S.route) S.route.segments.forEach((sg) => keep.add(sg.level));
  const shown = all.filter((lv) => keep.has(lv) || (lv <= 2 && (cnt.get(lv) || 0) > 0));
  return { shown, hidden: all.length - shown.length };
}
function renderFloors() {
  const nav = $('floors');
  const { shown, hidden } = visibleLevels();
  const routeLv = new Set(S.route ? S.route.segments.map((s) => s.level) : []);
  const many = (S.area?.levels.length || 0) > 6;
  let top = '';
  // 다른 층을 보고 있으면 맨 위에 "내 층으로" 버튼
  if (S.pos && S.level !== S.posLevel) top += `<button data-act="myFloor" class="more mine" aria-label="내 층으로">내 층<br>${levelName(S.posLevel)}</button>`;
  if (hidden > 0) top += `<button data-act="allFloors" class="more" aria-label="위층 더 보기">위층<br>+${hidden}</button>`;
  else if (S.showAllFloors && many) top += '<button data-act="allFloors" class="more">접기</button>';
  nav.innerHTML = top + shown.map((lv) => `<button data-act="floor" data-lv="${lv}" class="${lv === S.level ? 'on' : ''} ${lv === S.posLevel && S.pos ? 'me' : ''} ${routeLv.has(lv) ? 'route' : ''}">${levelName(lv)}</button>`).join('');
  // 지금 보는 층이 목록 안에서 보이도록 스크롤
  const on = nav.querySelector('button.on');
  if (on && nav.scrollHeight > nav.clientHeight) {
    const want = on.offsetTop - (nav.clientHeight - on.offsetHeight) / 2;
    nav.scrollTop = Math.max(0, want);
  }
}
actions.allFloors = () => { S.showAllFloors = !S.showAllFloors; renderFloors(); };
actions.myFloor = () => { if (S.pos) { S.level = S.posLevel; S.showAllFloors = false; redrawAll(); } };
actions.floor = (d) => {
  S.level = Number(d.lv);
  // 펼친 위층 목록에서 골랐으면 다시 접음 (고른 층은 접어도 보임)
  S.showAllFloors = false;
  redrawAll();
};
function drawFloor() {
  floorLayer.clearLayers();
  poiLayer.clearLayers();
  applyBaseVisibility();
  if (!S.area) return;
  const a = S.area;
  const lv = S.level;
  const ug = undergroundView();
  // 실내 공간 윤곽 (화면 근처만)
  const vb = map.getBounds().pad(0.5);
  for (const sh of a.shapes) {
    if (!sh.levels.includes(lv)) continue;
    if (!vb.contains([sh.geom[0].lat, sh.geom[0].lng])) continue;
    let style;
    if (ug) {
      style = sh.kind === 'room'
        ? { color: '#d9c48c', weight: 1, fillColor: '#fff3d1', fillOpacity: 1 }
        : { color: '#b8bcc2', weight: 1, fillColor: '#ffffff', fillOpacity: 1 };
    } else {
      style = sh.kind === 'room'
        ? { color: '#9aa0a6', weight: 1, fillColor: '#fef7e0', fillOpacity: 0.6 }
        : { color: '#bdc1c6', weight: 1, fillColor: '#e8f0fe', fillOpacity: 0.5 };
    }
    L.polygon(sh.geom, { ...style, interactive: false, pane: 'floorPane' }).addTo(floorLayer);
  }
  // 걷는 길: 이 층은 진하게, 층 연결(계단 등)은 주황
  const lines = [];
  const connectors = [];
  const named = new Map(); // 통로 이름 → 가장 긴 구간
  const view = map.getBounds().pad(0.5);
  const vs = view.getSouth(), vn = view.getNorth(), vw = view.getWest(), ve = view.getEast();
  for (const e of a.edges) {
    if (!e.levels.includes(lv)) continue;
    const p1 = a.nodes.get(e.a), p2 = a.nodes.get(e.b);
    // 화면 밖 길은 건너뜀 (넓은 지역에서도 지도가 느려지지 않게)
    if ((p1.lat < vs && p2.lat < vs) || (p1.lat > vn && p2.lat > vn) || (p1.lng < vw && p2.lng < vw) || (p1.lng > ve && p2.lng > ve)) continue;
    (e.connector ? connectors : lines).push([[p1.lat, p1.lng], [p2.lat, p2.lng]]);
    if (ug && e.name && !e.connector) {
      const cur = named.get(e.name);
      if (!cur || e.len > cur.len) named.set(e.name, { len: e.len, lat: (p1.lat + p2.lat) / 2, lng: (p1.lng + p2.lng) / 2 });
    }
  }
  const zoom = map.getZoom();
  if (ug) {
    // 지하 지도: 통로를 흰 길처럼 굵게 (테두리 + 속)
    const w = corridorWidth(zoom);
    if (lines.length) {
      L.polyline(lines, { color: '#a7acb3', weight: w + 3, opacity: 1, lineCap: 'round', lineJoin: 'round', interactive: false, pane: 'floorPane' }).addTo(floorLayer);
      L.polyline(lines, { color: '#ffffff', weight: w, opacity: 1, lineCap: 'round', lineJoin: 'round', interactive: false, pane: 'floorPane' }).addTo(floorLayer);
    }
    if (connectors.length) L.polyline(connectors, { color: '#f29900', weight: Math.max(5, w * 0.6), opacity: 0.95, lineCap: 'round', interactive: false, pane: 'floorPane' }).addTo(floorLayer);
    // 통로 이름 (화면 안, 너무 많으면 긴 것부터)
    if (zoom >= 17) {
      const inView = map.getBounds();
      [...named.entries()]
        .filter(([, v]) => inView.contains([v.lat, v.lng]) && v.len >= (zoom >= 19 ? 10 : 30))
        .sort((x, y) => y[1].len - x[1].len)
        .slice(0, zoom >= 19 ? 30 : 12)
        .forEach(([name, v]) => {
          L.marker([v.lat, v.lng], {
            interactive: false,
            icon: L.divIcon({ className: 'ug-name', html: `<span>${esc(name)}</span>`, iconSize: null }),
          }).addTo(floorLayer);
        });
    }
  } else {
    if (lines.length) L.polyline(lines, { color: lv < 0 ? '#5f6368' : '#80868b', weight: 4, opacity: 0.55, interactive: false, pane: 'floorPane' }).addTo(floorLayer);
    if (connectors.length) L.polyline(connectors, { color: '#f29900', weight: 5, opacity: 0.9, interactive: false, pane: 'floorPane' }).addTo(floorLayer);
  }
  // 가게·출구 표시
  // 점이 겹쳐 지도를 가리지 않게: 줌이 낮으면 출구·역만, 화면에서 서로 가까운 점은 하나만 그림
  const bounds = map.getBounds().pad(0.1);
  const kindOf = (p) => (p.type.includes('출입구') || p.type === '역' ? 'exit' : p.type.startsWith('shop') ? 'shop' : 'other');
  const minZoom = { exit: 16, shop: 18, other: 19 };
  const order = { exit: 0, shop: 1, other: 2 };
  const cand = [];
  for (const p of a.pois) {
    if (!p.levels.includes(lv)) continue;
    const k = kindOf(p);
    if (zoom < minZoom[k]) continue;
    if (!bounds.contains([p.lat, p.lng])) continue;
    cand.push({ p, k, named: p.name || p.nameEn ? 0 : 1 });
  }
  cand.sort((x, y) => order[x.k] - order[y.k] || x.named - y.named);
  const gap = 16; // 화면 픽셀: 이보다 가까운 점은 건너뜀
  const used = new Set();
  const labels = [];
  const r = zoom >= 20 ? 5 : 4;
  let n = 0;
  for (const { p, k } of cand) {
    const pt = map.latLngToContainerPoint([p.lat, p.lng]);
    const gx = Math.floor(pt.x / gap), gy = Math.floor(pt.y / gap);
    let clash = false;
    for (let dx = -1; dx <= 1 && !clash; dx++) for (let dy = -1; dy <= 1; dy++) if (used.has(`${gx + dx},${gy + dy}`)) { clash = true; break; }
    if (clash) continue;
    used.add(`${gx},${gy}`);
    if (++n > 250) break;
    const m = L.circleMarker([p.lat, p.lng], {
      radius: k === 'exit' ? r + 1 : r, color: '#fff', weight: 1.5,
      fillColor: k === 'exit' ? '#188038' : k === 'shop' ? '#c5221f' : '#1967d2', fillOpacity: 0.9,
    }).addTo(poiLayer);
    // 이름표: 서로 겹치지 않을 때만
    const navHide = document.body.classList.contains('nav') && k !== 'exit' && p.id !== S.cp?.lm?.id;
    if (!navHide && (zoom >= 19 || (k === 'exit' && zoom >= 17))) {
      const text = poiLabel(p);
      const wpx = Math.min(180, 10 + text.length * 11); // 13px 굵은 글자 기준 (한자·한글은 더 넓음)
      const box = { x1: pt.x + 6, y1: pt.y - 10, x2: pt.x + 6 + wpx, y2: pt.y + 10 };
      if (!labels.some((b) => box.x1 < b.x2 && box.x2 > b.x1 && box.y1 < b.y2 && box.y2 > b.y1)) {
        labels.push(box);
        m.bindTooltip(esc(text), { permanent: true, direction: 'right', className: 'poi-label', offset: [4, 0] });
      }
    }
    m.on('click', () => poiPopup(p));
  }
}
map.on('zoomend moveend', () => { if (S.area) drawFloor(); });
map.on('zoomend', () => { if (S.route) drawRoute(); }); // 이름표 겹침은 확대 정도에 따라 다시 계산

function poiPopup(p) {
  const lv = p.levelGuessed ? '층 정보 없음' : p.levels.map(levelName).join('·');
  const el = document.createElement('div');
  // Leaflet 팝업은 클릭이 문서까지 올라가지 않으므로 직접 연결
  el.addEventListener('click', dispatchAct);
  el.innerHTML = `<b>${esc(poiLabel(p))}</b><div class="muted">${esc(typeKo(p.type))} · ${esc(lv)}${p.nameEn && p.nameEn !== p.name ? `<br>${esc(p.nameEn)}` : ''}</div>
      <div class="btns"><button class="btn primary" data-act="destPoi" data-id="${esc(p.id)}">여기로 길찾기</button>
      <button class="btn" data-act="herePoi" data-id="${esc(p.id)}">지금 여기 있어요</button>
      <button class="btn" data-act="poiPhotos" data-id="${esc(p.id)}">📷 사진 보기</button></div>`;
  L.popup().setLatLng([p.lat, p.lng]).setContent(el).openOn(map);
}
const poiById = (id) => S.area?.pois.find((p) => p.id === id);
actions.destPoi = (d) => { map.closePopup(); const p = poiById(d.id); if (p) setDest(poiToDest(p)); };
actions.herePoi = (d) => {
  map.closePopup();
  const p = poiById(d.id);
  if (p) askHereFloor(poiToDest(p));
};
// 지도 위 점(가게·출구)을 누르고 "사진 보기"를 고르면 그 장소의 사진을 보여 줌
actions.poiPhotos = (d) => {
  map.closePopup();
  const p = poiById(d.id);
  if (!p) return;
  const dd = poiToDest(p);
  const lv = p.levelGuessed ? '층 정보 없음' : p.levels.map(levelName).join('·');
  const body = openSheet(poiLabel(p), `
    <p class="muted">${esc(typeKo(p.type))} · ${esc(lv)}</p>
    <div class="btns" style="display:flex;gap:6px;flex-wrap:wrap;margin-bottom:10px">
      <button class="btn primary" data-act="poiGo" data-id="${esc(p.id)}">여기로 길찾기</button>
      <a class="btn" href="${esc(G.googleMapsLink(dd))}" target="_blank" rel="noopener">구글 지도에서 열기</a>
    </div>
    <div id="poiPhotos"><p class="muted"><span class="spinner"></span>사진 찾는 중…</p></div>`);
  const box = body.querySelector('#poiPhotos');
  if (!S.settings.googleKey) {
    box.innerHTML = '<p class="muted">사진은 Google API 키가 있어야 보여요 (메뉴 → 설정). 위의 "구글 지도에서 열기"로도 볼 수 있어요.</p>';
    return;
  }
  loadPlacePhotos(box, dd);
};
actions.poiGo = (d) => { closeSheet(); const p = poiById(d.id); if (p) setDest(poiToDest(p)); };
function poiToDest(p) {
  return { name: poiLabel(p), lat: p.lat, lng: p.lng, level: p.levelGuessed ? null : p.levels[0], poiId: p.id, source: 'osm' };
}

// ───────── 경로 그리기 ─────────
function drawRoute() {
  routeLayer.clearLayers();
  if (!S.route) { drawRefPair(S.level); return; }
  const lv = S.level;
  const here = [], other = [];
  for (const sg of S.route.segments) {
    const seg = [[sg.from.lat, sg.from.lng], [sg.to.lat, sg.to.lng]];
    (sg.level === lv || (sg.edge.connector && (sg.toLevel === lv)) ? here : other).push(seg);
  }
  if (other.length) L.polyline(other, { color: '#8ab4f8', weight: 5, opacity: 0.7, dashArray: '6 8', interactive: false, pane: 'routePane' }).addTo(routeLayer);
  if (here.length) {
    L.polyline(here, { color: '#fff', weight: 9, opacity: 0.9, interactive: false, pane: 'routePane' }).addTo(routeLayer);
    L.polyline(here, { color: '#1a73e8', weight: 6, opacity: 1, interactive: false, pane: 'routePane' }).addTo(routeLayer);
  }
  // 데이터가 불확실한 구간은 주황 점선으로 덧그림
  const conf = S.route.conf;
  if (conf?.spans.length) {
    const unc = [];
    for (const [a, b] of conf.spans) {
      const pts = [];
      for (let x = a; x < b; x += 3) { const q = pointAt(S.route, x); if (q.level === lv) pts.push([q.lat, q.lng]); }
      const q = pointAt(S.route, b); if (q.level === lv) pts.push([q.lat, q.lng]);
      if (pts.length > 1) unc.push(pts);
    }
    if (unc.length) L.polyline(unc, { color: '#e37400', weight: 6, opacity: 1, dashArray: '3 7', lineCap: 'butt', interactive: false, pane: 'routePane' }).addTo(routeLayer);
  }
  // 이미 지나온 부분은 회색
  if (S.progress > 1) {
    const done = [];
    for (const sg of S.route.segments) {
      const s0 = S.route.cum[sg.i];
      if (s0 >= S.progress || sg.level !== lv) continue;
      const end = s0 + sg.len <= S.progress ? sg.to : pointAt(S.route, S.progress);
      done.push([[sg.from.lat, sg.from.lng], [end.lat, end.lng]]);
    }
    if (done.length) L.polyline(done, { color: '#9aa0a6', weight: 6, opacity: 1, interactive: false, pane: 'routePane' }).addTo(routeLayer);
  }
  // 층 이동 지점: 가까이 붙은 것(30m 안)은 한 표지로 합치고, 표지는 점 옆(오른쪽 위)에 두어 목적지 핀을 가리지 않게 함
  const marks = [];
  for (const st of S.route.steps) {
    if (st.kind !== 'level' || !st.point) continue;
    const label = `${st.toLevel > st.level ? '▲' : '▼'} ${levelName(st.toLevel)}`;
    const near = marks.find((m) => distance(m.p, st.point) < 30);
    if (near) near.labels.push(label);
    else marks.push({ p: st.point, labels: [label] });
  }
  // 꺾는 곳(크게)과 경로를 따라 아는 간판 전부. 이름표는 화면에서 겹치지 않게 중요한 것부터 놓고, 못 놓은 건 점만.
  drawRouteSigns(lv);
  drawRefPair(lv);
  for (const m of marks) {
    L.circleMarker([m.p.lat, m.p.lng], { radius: 5, color: '#1a73e8', weight: 2, fillColor: '#fff', fillOpacity: 1, interactive: false, pane: 'routePane' }).addTo(routeLayer);
    L.marker([m.p.lat, m.p.lng], {
      icon: L.divIcon({ className: '', html: `<div class="lvl-icon">${m.labels.join(' → ')}</div>`, iconSize: null, iconAnchor: [-8, 26] }),
      interactive: false,
    }).addTo(routeLayer);
  }
}

function drawMarkers() {
  if (S.pos) {
    const h = S.heading?.heading;
    const html = `<div class="me-icon ${S.posLevel !== S.level ? 'other-floor' : ''}">${h != null ? `<div class="arrow" style="transform:rotate(${Math.round(h)}deg)"></div>` : ''}<div class="dot"></div></div>`;
    const icon = L.divIcon({ className: '', html, iconSize: [28, 28], iconAnchor: [14, 14] });
    if (!meMarker) meMarker = L.marker([S.pos.lat, S.pos.lng], { icon, zIndexOffset: 1000, interactive: false }).addTo(markLayer);
    else { meMarker.setLatLng([S.pos.lat, S.pos.lng]); meMarker.setIcon(icon); }
  }
  if (S.dest) {
    const icon = L.divIcon({ className: '', html: '<div class="dest-icon">📍</div>', iconSize: [30, 30], iconAnchor: [15, 28] });
    if (!destMarker) destMarker = L.marker([S.dest.lat, S.dest.lng], { icon }).addTo(markLayer).on('click', () => actions.destInfo());
    else { destMarker.setLatLng([S.dest.lat, S.dest.lng]); }
  }
}

function redrawAll() {
  renderFloors();
  drawFloor();
  drawRoute();
  drawTrail();
  drawMarkers();
  updatePanel();
}

// ───────── 아래 패널 ─────────
let simRendering = false;
function navMode() { return !!(S.route && (S.tracking || S.sim) && S.pos); }
function updatePanel() {
  if (S.sim && !simRendering) { simRendering = true; try { simRender(); } finally { simRendering = false; } }
  const h = S.heading;
  // 안내 중(경로 + 걸음 추적 + 위치)에는 화면을 단순하게: 큰 안내 한 장과 꼭 필요한 버튼만
  const nav = navMode();
  if (document.body.classList.contains('nav') !== nav) {
    document.body.classList.toggle('nav', nav);
    if (S.area) setTimeout(drawFloor, 0); // 이름표 줄이기·늘리기
  }
  setHtml($('btnPhoto').querySelector('span'), nav ? '간판으로<br>다시 맞추기' : '간판으로<br>위치 잡기');
  renderLegend();
  $('stPos').textContent = S.pos ? `📍 ${S.posSource || '위치 잡힘'}` : '위치 미정 — 간판을 찍거나 지도에서 찍어 주세요';
  const other = S.pos && S.posLevel !== S.level;
  $('stFloor').textContent = S.pos ? `층 ${levelName(S.posLevel)}${other ? ` (보는 층 ${levelName(S.level)} · 눌러서 돌아가기)` : ''}` : `보는 층 ${levelName(S.level)}`;
  $('stFloor').classList.toggle('link', !!other);
  $('stSteps').textContent = `👣 ${S.steps}걸음 · 보폭 ${stride().toFixed(2)}m`;
  const sc = $('stCal');
  if (sc) {
    sc.hidden = !strideCal;
    if (strideCal) sc.textContent = `📏 보폭 재는 중 ${Math.round(strideCal.cal.dist)}m${strideCal.cal.stride ? ` · ${strideCal.cal.stride.toFixed(2)}m` : ''}`;
  }
  const hd = $('stHeading');
  if (h && h.heading != null) {
    const warn = h.interference > 0.35;
    hd.className = warn ? 'warn' : '';
    const src = h.source === 'gps' ? 'GPS로 보정' : h.source === 'compass' ? `나침반${h.compassAcc != null && h.compassAcc >= 0 ? ` ±${Math.round(h.compassAcc)}°` : ''}` : h.source === 'gyro' ? '자이로만' : '';
    hd.textContent = `🧭 ${compassWord(h.heading)} ${Math.round(h.heading)}°${src ? ` · ${src}` : ''}${warn ? ' · 나침반 간섭 큼' : ''}`;
  } else hd.textContent = '';
  $('btnDest').disabled = !S.dest;
  const tb = $('btnTrack');
  tb.classList.toggle('on', S.tracking);
  setHtml(tb.querySelector('span'), S.tracking ? '걸음 추적<br>멈추기' : '걸음 추적<br>시작');

  const box = $('instruction');
  if (S.route) {
    const nx = S.holdAt || S.cp || nextInstruction(S.route, S.progress);
    const remainAll = Math.max(0, S.route.total - S.progress);
    box.hidden = false;
    $('instrIcon').textContent = S.cp ? '👀' : nx.kind === 'level' ? (nx.toLevel > nx.level ? '⬆️' : '⬇️') : nx.kind === 'arrive' ? '🏁' : nx.kind === 'turn' ? (nx.dir > 0 ? '↱' : '↰') : '↑';
    if (S.cp) {
      const soon = S.cp.at - S.progress > 3;
      $('instrText').textContent = cpLandmarks(S.cp).length ? (soon ? '곧 갈림길 · 위 목록의 간판이 보이는지 봐 주세요' : '갈림길 근처예요 · 보이는 간판을 골라 눌러 주세요') : '갈림길에 닿으면 눌러 주세요';
      $('instrSub').textContent = `거기서 ${S.cp.text.replace(/^.*앞에서 /, '')} · 눌러서 확인`;
    } else {
      const rem = nx.remaining ?? 0;
      const steps = Math.max(1, Math.round(rem / stride()));
      $('instrText').textContent = S.holdAt ? nx.text : rem < 4 ? `지금 ${nx.text}` : `약 ${steps}걸음 뒤 ${nx.text}`;
      const conf = S.route.conf;
      $('instrSub').textContent = `${S.holdAt ? '' : `${fmtDist(rem)} · `}남은 ${fmtDist(remainAll)} · ${summarize(S.route)}${conf && conf.share > 0.05 ? ` · 추정 구간 ${Math.round(conf.share * 100)}%` : ''}`;
    }
    box.classList.remove('guide');
    box.classList.toggle('cp', !!S.cp);
  } else {
    // 경로가 없을 때: 다음에 할 일을 띠에 보여 줌
    const g = nextStepGuide();
    box.hidden = !g;
    box.classList.add('guide');
    if (g) {
      $('instrIcon').textContent = g.icon;
      $('instrText').textContent = g.text;
      $('instrSub').textContent = g.sub || '';
    }
  }
  const needPos = !!S.dest && !S.pos;
  $('btnPhoto').classList.toggle('hint', needPos);
  $('btnPick').classList.toggle('hint', needPos);
  // 아래 패널 높이에 맞춰 지도 버튼·알림 위치 조정
  const ph = $('panel').offsetHeight;
  if (ph) {
    $('mapButtons').style.bottom = `${ph + 10}px`;
    $('legend').style.bottom = `${ph + 10}px`;
    $('toast').style.bottom = `${ph + 14}px`;
  }
}

// ───────── 범례 ─────────
function renderLegend() {
  const el = $('legend');
  if (!el) return;
  const nav = document.body.classList.contains('nav');
  if (!nav) S.legendOpenInNav = false;
  const hide = nav ? !S.legendOpenInNav : !!S.settings.legendHidden;
  el.classList.toggle('mini', !!hide);
  const hasTrail = S.settings.showTrail && (S.trail.app.length > 1 || S.trail.pdr.length > 1 || S.trail.gps.length > 1);
  const want = hide ? 'mini' : `full${S.route ? 'r' : ''}${undergroundView() ? 'u' : ''}${hasTrail ? 't' : ''}`;
  if (el.dataset.k === want) return;
  el.dataset.k = want;
  el.innerHTML = hide
    ? '<button data-act="legendToggle">범례</button>'
    : `<div class="lg"><i class="d" style="background:#188038"></i>출구·역</div>
       <div class="lg"><i class="d" style="background:#c5221f"></i>가게</div>
       <div class="lg"><i class="d" style="background:#1967d2"></i>화장실·안내 등</div>
       <div class="lg"><i class="l" style="background:#f29900"></i>계단·엘리베이터</div>
       ${S.route ? '<div class="lg"><i class="l" style="background:#1a73e8"></i>경로</div><div class="lg"><i class="l dash"></i>추정 구간</div><div class="lg"><i class="l" style="background:#8ab4f8"></i>다른 층 경로</div>' : ''}
       ${hasTrail ? `<div class="lg"><i class="l" style="background:${TRAIL_STYLE.app.color}"></i>걸어온 길</div><div class="lg"><i class="l" style="background:repeating-linear-gradient(90deg, ${TRAIL_STYLE.pdr.color} 0 4px, transparent 4px 8px)"></i>걸음+방위계</div>${S.trail.gps.length > 1 ? `<div class="lg"><i class="l" style="background:${TRAIL_STYLE.gps.color}"></i>GPS</div>` : ''}` : ''}
       <button data-act="legendToggle">접기</button>`;
}
actions.legendToggle = () => {
  if (document.body.classList.contains('nav')) S.legendOpenInNav = !S.legendOpenInNav;
  else { S.settings.legendHidden = !S.settings.legendHidden; saveSettings(S.settings); }
  renderLegend();
};

function nextStepGuide() {
  if (!S.area && S.areaMetas?.length) return { icon: '🗺️', text: '받아 둔 지도를 불러와 주세요', sub: `받은 지도 ${S.areaMetas.length}개 · 눌러서 목록 열기 (다시 받을 필요 없어요)`, act: 'areas' };
  if (!S.area) return { icon: '🗺️', text: '먼저 이 지역 지도를 받아 주세요', sub: '☰ 메뉴 → 이 지역 지도 받기 (눌러서 열기)', act: 'menu' };
  if (!S.dest) return { icon: '🔍', text: '위 검색창에서 목적지를 찾아 주세요', sub: '가게 이름, 역 이름, 출구 번호 모두 돼요', act: 'search' };
  if (!S.pos) {
    const fl = S.dest.level != null ? ` (${levelName(S.dest.level)})` : '';
    return { icon: '📍', text: '이제 지금 위치를 잡아 주세요', sub: `🎯 ${S.dest.name || '목적지'}${fl} · 📷 간판 찍기·이름 입력 또는 📍 지도에서 누르기 (먼저 층을 골라요)`, act: 'pick' };
  }
  return { icon: '⚠️', text: '경로를 찾지 못했어요', sub: '눌러서 다시 계산 · 지도 범위를 넓혀 받으면 나아질 수 있어요', act: 'reroute' };
}

// ───────── 보폭 ─────────
function stride() {
  return S.settings.strideM > 0.3 ? S.settings.strideM : strideFromHeight(S.settings.heightCm || 170);
}

// ───────── 위치 ─────────
function setPosition(p, level, source) {
  S.recordRoute = true; // 사람이 위치를 정해 경로가 바뀌면 최근 경로에 남김(걷는 중 자동 재계산은 제외)
  S.pos = { lat: p.lat, lng: p.lng };
  S.posLevel = level ?? S.posLevel ?? S.level;
  S.level = S.posLevel;
  S.posSource = source;
  S.posAt = Date.now();
  S.wrongWay = 0;
  hideBanner();
  S.holdAt = null;
  S.cp = null;
  S.refPair = null;
  let onRoute = false;
  if (S.route) {
    const pr = projectOnRoute(S.route, S.pos);
    if (!pr || pr.dist > 25 || (pr.level !== S.posLevel && pr.dist > 8)) {
      strideFromFix(null, S.pos, false); // 경로 밖: 지난 확인 지점과의 직선거리로
      computeRoute(true);
      onRoute = !!S.route;
    } else {
      // 보폭: 지난 확인 지점부터 경로를 따라 잰 거리 ÷ 그 사이 걸음 수
      strideFromFix(pr.s, S.pos, true);
      S.progress = pr.s;
      onRoute = true;
    }
  } else strideFromFix(null, S.pos, false);
  markFix(onRoute);
  trailFix(S.pos, S.posLevel);
  updDeclination();
  map.setView([p.lat, p.lng], Math.max(map.getZoom(), 18));
  if (!S.route && S.dest) computeRoute();
  else redrawAll();
  S.recordRoute = false;
}

// ───────── 목적지·경로 ─────────
function setDest(d) {
  closeSheet();
  // Google 결과처럼 층을 모르면, 이름이 비슷한 가까운 OSM 장소에서 층을 빌려 옴
  if (d.level == null && S.area) {
    let best = null;
    for (const p of S.area.pois) {
      if (p.levelGuessed) continue;
      const dd = distance(d, p);
      if (dd > 60) continue;
      const sim = d.name && [p.name, p.nameJa, p.nameEn, p.nameKo, p.brand].some((n) => n && (norm(n).includes(norm(d.name)) || norm(d.name).includes(norm(n))));
      const sc = dd - (sim ? 100 : 0);
      if (!best || sc < best.sc) best = { p, sc, sim };
    }
    if (best?.sim) { d.level = best.p.levels[0]; d.levelFrom = `「${poiLabel(best.p)}」의 층`; }
  }
  S.dest = d;
  if (destMarker) { markLayer.removeLayer(destMarker); destMarker = null; }
  if (S.pos) computeRoute();
  else {
    map.setView([d.lat, d.lng], 18);
    if (d.level != null) S.level = d.level;
    toast('목적지를 정했어요. 이제 지금 위치를 잡아 주세요', 3000);
    redrawAll();
  }
}

function computeRoute(silent = false) {
  if (!S.dest || !S.pos) return;
  if (!S.area) { toast('먼저 메뉴에서 "이 지역 지도 받기"를 해 주세요'); return; }
  const r = findRoute(S.area, S.pos, S.posLevel, S.dest, S.dest.level, { avoidStairs: S.settings.avoidStairs, preferUnderground: S.settings.preferUnderground !== false });
  if (!r) {
    S.route = null;
    toast('이 지역 지도 데이터로는 경로를 찾지 못했어요. 지도 범위를 넓혀 다시 받거나, 구글 지도 링크를 써 주세요', 5000);
    redrawAll();
    return;
  }
  r.conf = routeConfidence(r);
  S.route = r;
  S.progress = 0;
  S.holdAt = null;
  S.cp = null;
  S.cpDone = new Set();
  hideBanner();
  S.progress = 0;
  markFix(true);
  if (!silent || S.recordRoute) saveRouteHistory(r);
  S.recordRoute = false;
  if (!silent) {
    const b = L.latLngBounds(r.points.map((p) => [p.lat, p.lng]));
    map.fitBounds(b, { paddingTopLeft: [20, 80], paddingBottomRight: [60, 220] });
    const z = zoneShare(r);
    if (S.settings.preferUnderground !== false && r.total > 150 && z.surface > 0.4) {
      toast(`지하 통로 데이터가 이 구간에서 끊겨 있어 바깥 길이 ${Math.round(z.surface * 100)}% 섞였어요. 메뉴 → 지하 통로 확인에서 데이터 상태를 볼 수 있어요`, 6000);
    } else if (r.conf.share > 0.25) {
      toast(`경로의 ${Math.round(r.conf.share * 100)}%는 지도 데이터가 불확실해요 (주황 점선). 안내를 누르면 구글 길찾기로도 비교할 수 있어요`, 6000);
    } else toast(`경로: ${summarize(r)}${S.dest.level == null ? ' · 목적지 층은 추정' : ''}`, 4000);
  } else toast('경로를 다시 계산했어요');
  if (!S.tracking && !silent) autoStartTracking();
  redrawAll();
}

// ───────── 최근 경로 ─────────
function saveRouteHistory(r) {
  try {
    const fromName = String(S.posSource || '').replace(/ \(최근 경로\)$/, '').replace(/^「(.*)」 앞$/, '$1') || '찍은 곳';
    routeHistory.add({
      from: { name: fromName, lat: S.pos.lat, lng: S.pos.lng, level: S.posLevel },
      to: { name: S.dest.name || '목적지', lat: S.dest.lat, lng: S.dest.lng, level: S.dest.level ?? null, poiId: S.dest.poiId, placeId: S.dest.placeId, source: S.dest.source },
      areaKey: S.areaKey,
      total: r.total,
      summary: summarize(r),
    });
  } catch (e) { console.warn('경로 기록 실패', e); }
}
const lvTxt = (l) => (l == null ? '' : `${levelName(l)} `);
function showHistory({ keepFocus = false } = {}) {
  const list = routeHistory.list();
  S.searchPurpose = 'dest';
  openSheet(list.length ? '종류로 찾기 · 최근 경로' : '종류로 찾기', (S.area ? `<p class="muted" style="margin:0">가까운 곳 찾기</p>${categoryChips()}` : '') + (list.length ? `<h3 class="sub">최근 경로</h3><ul class="list">${list.map((h) => `<li>
      <div class="t">${esc(lvTxt(h.from.level))}${esc(h.from.name)} → ${esc(lvTxt(h.to.level))}${esc(h.to.name)}</div>
      <div class="s">${esc(h.summary || '')}${h.summary ? ' · ' : ''}${new Date(h.at).toLocaleString('ko-KR', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })}</div>
      <div class="btns"><button class="btn primary" data-act="histLoad" data-id="${esc(h.id)}">경로 다시 보기</button><button class="btn" data-act="histDest" data-id="${esc(h.id)}">목적지만 쓰기</button><button class="btn danger" data-act="histDel" data-id="${esc(h.id)}">지우기</button></div>
    </li>`).join('')}</ul>
    <div class="btns"><button class="btn danger" data-act="histClear">기록 모두 지우기</button></div>
    <p class="muted">경로를 찾을 때마다 여기에 남아요 (최근 30개, 이 휴대폰에만 저장).</p>`
    : '<p class="muted">최근 경로가 아직 없어요. 경로를 찾으면 여기에 남아요.</p>'));
  if (keepFocus) $('searchInput').focus();
}
$('btnHistory').onclick = () => showHistory();
actions.history = () => showHistory();

// 기록의 경로가 있는 지역 지도를 준비: 지금 지도에 있으면 그대로, 아니면 그때 쓴 지역(또는 두 점을 담은 받아 둔 지역)을 불러옴
async function ensureAreaFor(h) {
  const pts = [h.from, h.to];
  if (S.area && pts.every((p) => inBBox(S.area.bbox, p))) return true;
  const all = await refreshAreaMetas();
  const rec = all.find((a) => a.key === h.areaKey && pts.every((p) => inBBox(a.bbox, p))) || all.find((a) => pts.every((p) => inBBox(a.bbox, p)));
  if (!rec) return false;
  return !!(await loadAreaKey(rec.key, { fit: false }));
}
function histDestObj(h) {
  return { name: h.to.name, lat: h.to.lat, lng: h.to.lng, level: h.to.level, poiId: h.to.poiId || undefined, placeId: h.to.placeId || undefined, source: h.to.source || 'history' };
}
actions.histLoad = async (d) => {
  const h = routeHistory.get(d.id);
  if (!h) return;
  closeSheet();
  if (!(await ensureAreaFor(h))) {
    map.fitBounds(L.latLngBounds([[h.from.lat, h.from.lng], [h.to.lat, h.to.lng]]).pad(0.3));
    toast('이 경로가 있는 지역 지도가 없어요. 메뉴 → "지금 화면 받기"로 받은 뒤 다시 불러와 주세요', 5000);
    return;
  }
  S.route = null;
  S.dest = histDestObj(h);
  S.pick = null;
  hideBanner();
  // setPosition 이 목적지가 있으면 경로를 새로 계산함(지금 지도 데이터 기준)
  setPosition({ lat: h.from.lat, lng: h.from.lng }, h.from.level ?? 0, `「${h.from.name}」 앞 (최근 경로)`);
};
actions.histDest = async (d) => {
  const h = routeHistory.get(d.id);
  if (!h) return;
  closeSheet();
  await ensureAreaFor(h);
  setDest(histDestObj(h));
};
actions.histDel = (d) => { routeHistory.remove(d.id); showHistory(); };
actions.histClear = () => {
  if (!confirm('최근 경로 기록을 모두 지울까요?')) return;
  routeHistory.clear();
  showHistory();
};

// ───────── 검색 ─────────
$('searchForm').onsubmit = (e) => {
  e.preventDefault();
  $('searchInput').blur();
  const q = $('searchInput').value.trim();
  if (q) runSearch(q, 'dest');
  else showHistory(); // 빈 검색 → 종류로 찾기 + 최근 경로
};
// 검색창을 새로 누르면 이전 글을 지우고 종류 버튼·최근 경로를 바로 보여 줌
$('searchInput').addEventListener('focus', () => {
  const inp = $('searchInput');
  if (inp.value) inp.value = '';
  if (S.area && $('sheet').hidden) showHistory({ keepFocus: true });
});

function categoryChips() {
  return `<div class="chips cats">${CATEGORIES.map((c) => `<button class="chip" data-act="catSearch" data-id="${c.id}">${c.label}</button>`).join('')}</div>`;
}
actions.catSearch = (d) => { const c = CATEGORIES.find((x) => x.id === d.id); if (c) { $('searchInput').blur(); runSearch(c.words[0], S.searchPurpose || 'dest', c); } };
function poiSub(poi, dist) {
  const en = poi.nameEn && poi.nameEn !== poiLabel(poi) ? `${poi.nameEn} · ` : '';
  return `${en}${typeKo(poi.type)} · ${poi.levelGuessed ? '층?' : poi.levels.map(levelName).join('·')} · ${fmtDist(dist)}`;
}

async function runSearch(q, purpose, cat = categoryOf(q)) {
  const near = S.pos || (() => { const c = map.getCenter(); return { lat: c.lat, lng: c.lng }; })();
  S.searchPurpose = purpose;
  const title = cat ? `가까운 ${cat.label.replace(/^\S+\s/, '')}` : purpose === 'dest' ? `"${q}" 목적지 검색` : `"${q}" — 지금 이 근처인가요?`;
  const guide = cat ? null : guideFor(q);
  const guideHtml = guide ? `<div class="guideBox"><b>${guide.kind === 'place' ? '🚉' : '🚆'} ${esc(guide.title)}</b><br>${esc(guide.info)}</div>` : '';
  const body = openSheet(guide ? (guide.kind === 'place' ? `"${q}" 찾기` : `"${q}" 타는 곳`) : title, `${guide ? '' : categoryChips()}${guideHtml}<ul class="list" id="resOsm"></ul><div id="resGoogle"><p class="muted"><span class="spinner"></span>Google에서 찾는 중…</p></div>`);
  let osm;
  if (!S.area) osm = [];
  else if (cat) osm = categorySearch(S.area, cat, near, 20);
  else if (guide) {
    // 열차 이름 → 타는 곳 이름들로 찾아 합침 (승강장 번호 순, 그다음 개찰구·구역)
    const seen = new Map();
    guide.terms.forEach((t, ti) => {
      // 거리 감점 없이 이름만으로 고르고(반쯤 맞는 '1번 승강장' 같은 것은 버림), 거리는 따로 잼
      for (const r of koSearch(S.area, t, null, searchPois, 10)) {
        if (r.score < 45 || seen.has(r.poi.id)) continue;
        const dist = near ? Math.hypot((near.lat - r.poi.lat) * 111320, (near.lng - r.poi.lng) * 91000) : 0;
        seen.set(r.poi.id, { ...r, dist, how: 'guide', rank: ti });
      }
    });
    osm = [...seen.values()].sort((a, b) => a.rank - b.rank || a.dist - b.dist).slice(0, 20);
  } else osm = koSearch(S.area, q, near, searchPois, 20);
  const howWord = { dict: '한국어 이름으로 찾음', sound: '비슷한 소리로 찾음', word: '낱말 일부로 찾음' };
  body.querySelector('#resOsm').innerHTML = osm.length
    ? osm.map(({ poi, dist, how }) => resultItem({
      name: poiLabel(poi), sub: `${poiSub(poi, dist)}${howWord[how] ? ` · ${howWord[how]}` : ''}`,
      badge: '층 지도', act: purpose, id: poi.id, src: 'osm',
    })).join('')
    : `<li class="muted">${!S.area ? '받아 둔 지도 데이터가 없어요 (메뉴 → 이 지역 지도 받기).'
      : guide ? '받아 둔 지도에서 이 승강장·개찰구를 찾지 못했어요. 승강장 번호는 12월 17일 16판부터 받은 지도에 들어가요 (☰ → 지금 화면 받기 → 그래도 새로 받기). 오사카역 서쪽, 그랑그린 오사카 아래쪽이에요.'
      : cat ? `받아 둔 지도에 ${esc(cat.label.replace(/^\S+\s/, ''))} 정보가 없어요. 화장실·코인로커는 12월 17일 이후 받은 지도부터 나와요 (☰ → 지금 화면 받기 → 그래도 새로 받기).`
      : '받아 둔 지도 데이터에서는 못 찾았어요. 일본어나 영어 이름으로도 쳐 보세요.'}</li>`;
  const gbox = body.querySelector('#resGoogle');
  if (cat) q = `${cat.words[cat.words.length - 1]}`; // Google에는 영어 종류 이름으로
  if (guide) q = guide.google; // 열차 이름 대신 타는 곳 이름으로
  if (!S.settings.googleKey) { gbox.innerHTML = '<p class="muted">Google 장소 검색을 쓰려면 메뉴 → 설정에서 Google API 키를 넣어 주세요.</p>'; return; }
  try {
    const list = await G.searchPlaces(S.settings.googleKey, q, near);
    S.googleResults = list;
    if (!$('sheet').hidden && gbox.isConnected) {
      gbox.innerHTML = list.length ? `<ul class="list">${list.map((p, i) => resultItem({
        name: p.name, sub: `${p.address || ''}${p.dist != null ? ` · ${fmtDist(p.dist)}` : ''}`, badge: 'Google', act: purpose, id: String(i), src: 'google', g: true,
      })).join('')}</ul>` : '<p class="muted">Google 결과 없음</p>';
    }
  } catch (e) {
    if (gbox.isConnected) gbox.innerHTML = `<p class="muted">Google 검색 실패: ${esc(e.message)}</p>`;
  }
}
function resultItem({ name, sub, badge, act, id, src, g }) {
  const btns = act === 'dest'
    ? `<button class="btn primary" data-act="pickResult" data-src="${src}" data-id="${esc(id)}" data-as="dest">목적지로</button>
       <button class="btn" data-act="pickResult" data-src="${src}" data-id="${esc(id)}" data-as="pos">지금 여기</button>`
    : `<button class="btn primary" data-act="pickResult" data-src="${src}" data-id="${esc(id)}" data-as="pos">여기가 지금 위치</button>
       <button class="btn" data-act="pickResult" data-src="${src}" data-id="${esc(id)}" data-as="dest">목적지로</button>`;
  return `<li><div class="t">${esc(name)}<span class="badge ${g ? 'g' : ''}">${badge}</span></div><div class="s">${esc(sub)}</div><div class="btns">${btns}</div></li>`;
}
actions.pickResult = (d) => {
  let target;
  if (d.src === 'osm') {
    const p = poiById(d.id);
    if (!p) return;
    target = poiToDest(p);
  } else {
    const g = S.googleResults?.[Number(d.id)];
    if (!g) return;
    target = { name: g.name, lat: g.lat, lng: g.lng, level: null, placeId: g.placeId, photos: g.photos, mapsUrl: g.mapsUrl, source: 'google' };
  }
  if (d.as === 'dest') setDest(target);
  else {
    closeSheet();
    askHereFloor(target);
  }
};

// ───────── 사진으로 위치 잡기 ─────────
$('photoInput').onchange = async (e) => {
  const file = e.target.files?.[0];
  e.target.value = '';
  if (!file) return;
  if (!S.area) { toast('먼저 메뉴 → "이 지역 지도 받기"를 해 주세요'); return; }
  const { base64, dataUrl } = await fileToJpegBase64(file);
  const body = openSheet('간판으로 위치 잡기', `<img class="photoPreview" src="${dataUrl}" alt="찍은 사진"><div id="visionOut"><p><span class="spinner"></span>사진 속 간판·안내판을 읽는 중…</p></div>`);
  const out = body.querySelector('#visionOut');
  if (!S.settings.geminiKey) {
    out.innerHTML = `<p class="muted">Gemini API 키가 없어 사진을 자동으로 읽을 수 없어요. 보이는 간판 이름을 입력해 주세요.</p>${signInputHtml()}`;
    return;
  }
  try {
    const near = S.pos || (() => { const c = map.getCenter(); return { lat: c.lat, lng: c.lng }; })();
    const r = await locateFromPhoto({ apiKey: S.settings.geminiKey, model: S.settings.geminiModel, base64, area: S.area, near, level: S.chosenLevel ?? (S.pos ? S.posLevel : null) });
    S.vision = r;
    const floor = parseFloorText(r.floorHint);
    const chips = [...new Set([...r.visibleText, ...r.exitNumbers])].slice(0, 20);
    out.innerHTML = `
      ${r.scene ? `<p>${esc(r.scene)}</p>` : ''}
      ${floor != null ? `<p>사진에서 읽은 층: <b>${levelName(floor)}</b></p>` : ''}
      ${r.matches.length ? `<ul class="list">${r.matches.slice(0, 6).map((m, i) => `
        <li><div class="t">${esc(poiLabel(m.poi))}<span class="badge">${Math.round(m.confidence * 100)}%</span></div>
        <div class="s">${esc(m.poi.type)} · ${m.poi.levelGuessed ? '층?' : m.poi.levels.map(levelName).join('·')} · ${esc(m.reason)}</div>
        <div class="btns"><button class="btn primary" data-act="visionPick" data-i="${i}">여기 맞아요</button></div></li>`).join('')}</ul>`
        : '<p class="muted">받아 둔 지도 데이터에서 맞는 곳을 찾지 못했어요. 아래 글자를 눌러 다시 찾아 보세요.</p>'}
      ${chips.length ? `<p class="muted">사진에서 읽은 글자 (누르면 아래 입력칸에 들어가요)</p><div class="chips">${chips.map((t) => `<button class="chip" data-act="chipAdd" data-q="${esc(t)}">${esc(t)}</button>`).join('')}</div>` : ''}
      ${signInputHtml()}`;
  } catch (err) {
    out.innerHTML = `<p class="muted">사진 읽기 실패: ${esc(err.message)}</p>${signInputHtml()}`;
  }
};
// ───────── 간판 이름으로 위치 잡기 (여러 개) ─────────
const SIGN_MAX = 5;
function signRowHtml(v = '') {
  return `<input type="text" class="signText" value="${esc(v)}" placeholder="예: 出口 A3, ユニクロ, 스타벅스" autocomplete="off" enterkeyhint="next">`;
}
function signInputHtml(prefill = []) {
  const rows = prefill.slice(0, SIGN_MAX);
  while (rows.length < 2) rows.push('');
  return `<form class="form" id="signForm"><label>지금 보이는 간판·출구 이름 (2개 이상이면 더 정확해요)</label>
    <div id="signRows">${rows.map(signRowHtml).join('')}</div>
    <div class="btns" style="display:flex;gap:6px;margin-top:8px;flex-wrap:wrap">
      <button class="btn" type="button" data-act="signAdd">+ 간판 더 넣기</button>
      <button class="btn primary" type="submit">이 간판들로 위치 찾기</button>
    </div>
    <div class="help">같은 이름 가게(체인점)가 여러 곳이어도, 함께 보이는 간판들이 서로 가까이 모인 곳을 찾아 위치를 좁혀요. 한국어로 써도 돼요.</div>
  </form><div id="signOut"></div>`;
}
function openSignSheet(prefill = []) {
  const body = openSheet('간판 이름으로 위치 잡기', `<p class="muted" style="margin-top:0">${levelName(S.chosenLevel ?? S.level)}에서 찾아요. 사진 없이, 눈에 보이는 간판이나 출구 번호를 적어 주세요.</p>${signInputHtml(prefill)}`);
  setTimeout(() => body.querySelector('.signText')?.focus(), 50);
}
actions.signAdd = () => {
  const rows = document.getElementById('signRows');
  if (!rows) return;
  if (rows.querySelectorAll('.signText').length >= SIGN_MAX) { toast(`간판은 ${SIGN_MAX}개까지 넣을 수 있어요`); return; }
  rows.insertAdjacentHTML('beforeend', signRowHtml());
  rows.lastElementChild.focus();
};
actions.chipAdd = (d) => {
  const rows = document.getElementById('signRows');
  if (!rows) return;
  const inputs = [...rows.querySelectorAll('.signText')];
  if (inputs.some((i) => i.value.trim() === d.q)) return;
  let el = inputs.find((i) => !i.value.trim());
  if (!el) {
    if (inputs.length >= SIGN_MAX) { toast(`간판은 ${SIGN_MAX}개까지 넣을 수 있어요`); return; }
    rows.insertAdjacentHTML('beforeend', signRowHtml());
    el = rows.lastElementChild;
  }
  el.value = d.q;
};
actions.chipSearch = (d) => actions.chipAdd(d);
function signLevel() { return S.chosenLevel ?? (S.pos ? S.posLevel : S.level); }
function runSignLocate(texts) {
  const out = document.getElementById('signOut');
  if (!out) return;
  if (!S.area) { out.innerHTML = '<p class="muted">먼저 메뉴 → "이 지역 지도 받기"를 해 주세요.</p>'; return; }
  const lv = signLevel();
  const near = S.pos || (() => { const c = map.getCenter(); return { lat: c.lat, lng: c.lng }; })();
  const r = locateBySigns(S.area, texts, { level: lv, near });
  S.signResult = r;
  const n = texts.length;
  const miss = r.missing.length ? `<p class="muted">받아 둔 지도에 없는 이름: ${r.missing.map((t) => `「${esc(t)}」`).join(' ')} — 다른 표기(영어·일본어)로 적어 보세요.</p>` : '';
  if (!r.results.length) {
    out.innerHTML = `${miss}<p class="muted">맞는 곳을 찾지 못했어요. 출구 번호나 큰 가게 이름을 넣어 보거나, 📍 지도에서 위치 찍기를 써 주세요.</p>`;
    return;
  }
  const single = r.results[0].picks.length === 1;
  let head = '';
  if (single && r.results.length > 1) head = `<p><b>같은 이름이 ${r.results.length}곳 있어요.</b> ${n < 2 ? '함께 보이는 간판을 하나 더 넣으면 하나로 좁혀져요.' : '넣은 간판들이 서로 멀어서 함께 맞추지 못했어요.'}</p>`;
  else if (!single && r.results.length === 1) head = `<p><b>넣은 간판 ${r.results[0].picks.length}개가 함께 보이는 곳은 한 곳이에요.</b></p>`;
  else if (!single) head = `<p><b>간판들이 함께 보이는 곳이 ${r.results.length}곳 있어요.</b> 위쪽일수록 더 잘 맞아요.</p>`;
  out.innerHTML = `${head}${miss}<ul class="list">${r.results.map((c, i) => {
    const names = c.picks.map((p) => `「${esc(poiLabel(p.poi))}」`).join(' + ');
    const lvs = [...new Set(c.picks.flatMap((p) => (p.poi.levelGuessed ? [] : p.poi.levels)))];
    const facts = [
      c.picks.length > 1 ? `간판끼리 ${fmtDist(c.spread)} 안` : esc(typeKo(c.picks[0].poi.type)),
      lvs.length ? lvs.map(levelName).join('·') : '층 정보 없음',
      c.distFromNear != null ? `${S.pos ? '지금 위치' : '지도 가운데'}에서 ${fmtDist(c.distFromNear)}` : '',
      c.unused?.length ? `${c.unused.map((t) => `「${esc(t)}」`).join(' ')}은 멀어서 뺐어요` : '',
    ].filter(Boolean).join(' · ');
    return `<li><div class="t">${i === 0 && !single ? '⭐ ' : ''}${names}</div><div class="s">${facts}</div>
      <div class="btns"><button class="btn primary" data-act="signPick" data-i="${i}">여기 맞아요</button></div></li>`;
  }).join('')}</ul>`;
}
actions.signPick = (d) => {
  const c = S.signResult?.results[Number(d.i)];
  if (!c) return;
  closeSheet();
  const lv = signLevel();
  // 간판들 가운데 자리를 그 층 통로 위로 붙임
  const ne = nearestEdge(S.area, c.center, lv, { maxDist: 30 });
  const q = ne && ne.edge.levels.includes(lv) ? ne.point : c.center;
  const label = c.picks.map((p) => `「${poiLabel(p.poi)}」`).join('·');
  setPosition(q, lv, c.picks.length > 1 ? `${label} 간판 사이` : `${label} 간판 근처`);
  refFromSigns(c.picks.map((p) => p.poi), S.pos || q, lv);
};
document.addEventListener('submit', (e) => {
  if (e.target.id === 'signForm') {
    e.preventDefault();
    const texts = [...e.target.querySelectorAll('.signText')].map((i) => i.value.trim()).filter(Boolean);
    if (!texts.length) { toast('보이는 간판 이름을 하나 이상 넣어 주세요'); return; }
    document.activeElement?.blur?.();
    runSignLocate(texts);
  }
});
actions.visionPick = (d) => {
  const m = S.vision?.matches[Number(d.i)];
  if (!m) return;
  closeSheet();
  const fl = parseFloorText(S.vision.floorHint);
  // 직접 고른 층을 가장 믿음
  const lv = S.chosenLevel ?? (!m.poi.levelGuessed ? (fl != null && m.poi.levels.includes(fl) ? fl : m.poi.levels[0]) : (fl ?? S.level));
  setPosition(m.poi, lv, `「${poiLabel(m.poi)}」 간판 근처`);
  refFromSigns([m.poi], S.pos || m.poi, lv);
};

// ───────── 지도에서 위치·방향 찍기 ─────────
// 출발 층 고르기: 위치를 잡기 전에 "지금 몇 층인가요?"를 먼저 물음
function floorChoices() {
  const lv = (S.area?.levels || [0]).filter((l) => l < 0).sort((a, b) => b - a); // B1, B2, …
  return [...lv, 0];
}
function askFloor(next, { extra = [], def: wanted = null, title = '지금 몇 층에 있나요?' } = {}) {
  const choices = [...new Set([...extra.filter((l) => l > 0), ...floorChoices()])].sort((a, b) => b - a);
  const def = wanted != null && choices.includes(wanted) ? wanted
    : S.chosenLevel != null && choices.includes(S.chosenLevel) ? S.chosenLevel : choices.includes(-1) ? -1 : 0;
  const alt = next === 'photo' ? '<button data-act="signInstead">✏️ 사진 대신 이름 입력</button>' : next === 'signs' ? '<button data-act="photoInstead">📷 사진으로</button>' : '';
  showBanner(`<b>${esc(title)}</b>${next === 'signs' ? '<br><span class="muted">보이는 간판 이름을 적어서 위치를 잡아요</span>' : ''}<div class="row floorPick">${choices.map((l) => `<button class="${l === def ? 'primary' : ''}" data-act="chooseFloor" data-lv="${l}" data-next="${next}">${levelName(l)}</button>`).join('')}</div><div class="row">${alt}<button data-act="cancelPick">취소</button></div>`);
}
// 검색 결과·장소에서 "지금 여기"를 고른 경우: 그 장소의 층을 그대로 쓰지 않고 지금 서 있는 층을 물음
// (예: 2층에 프런트가 있는 호텔 '앞'에 서 있으면 실제로는 1F)
function askHereFloor(target) {
  S.pendingHere = target;
  const lv = target.level;
  const def = lv != null ? (lv < 0 ? lv : 0) : null;
  askFloor('here', { extra: lv != null ? [lv] : [], def, title: `「${target.name}」 근처, 지금 몇 층에 있나요?` });
}
actions.chooseFloor = (d) => {
  const lv = Number(d.lv);
  S.chosenLevel = lv;
  S.level = lv;
  S.showAllFloors = false;
  redrawAll();
  if (d.next === 'photo' && !S.settings.geminiKey) {
    // Gemini 키가 없으면 사진을 읽을 수 없으니 바로 이름 입력으로
    hideBanner();
    openSignSheet();
    toast('Gemini 키가 없어 사진 대신 간판 이름을 적어 주세요', 3500);
  } else if (d.next === 'photo') {
    hideBanner();
    $('photoInput').click(); // 버튼을 누른 그 순간에 카메라를 열어야 Safari가 허용함
  } else if (d.next === 'signs') {
    hideBanner();
    openSignSheet();
  } else if (d.next === 'here' && S.pendingHere) {
    hideBanner();
    const t = S.pendingHere;
    S.pendingHere = null;
    // 그 층 통로 위로 붙임(25m 안). 없으면 장소 좌표 그대로
    const ne = nearestEdge(S.area, t, lv, { maxDist: 25 });
    const p = ne && ne.edge.levels.includes(lv) ? { ...t, lat: ne.point.lat, lng: ne.point.lng } : t;
    setPosition(p, lv, `「${t.name}」 앞`);
  } else {
    S.pick = 'pos';
    showBanner(`<b>${levelName(lv)}</b>에서 지금 서 있는 곳을 지도에서 눌러 주세요. ${levelName(lv)} 통로가 진하게 보여요.<div class="row"><button data-act="cancelPick">취소</button></div>`);
  }
};
$('btnPick').onclick = () => { if (!S.area) { toast('먼저 메뉴 → "이 지역 지도 받기"를 해 주세요'); return; } askFloor('pick'); };
$('btnPhoto').onclick = () => {
  if (!S.area) { toast('먼저 메뉴 → "이 지역 지도 받기"를 해 주세요'); return; }
  askFloor('photo');
};
actions.signInstead = () => askFloor('signs');
actions.photoInstead = () => askFloor('photo');
actions.cancelPick = () => { S.pick = null; S.pendingHere = null; hideBanner(); };
map.on('click', (e) => {
  if (!S.pick) return;
  const p = { lat: e.latlng.lat, lng: e.latlng.lng };
  if (S.pick === 'pos') {
    S.pick = null;
    // 가까운 길 위로 살짝 붙임
    let q = p;
    const lv = S.chosenLevel ?? S.level;
    if (S.area) {
      const ne = nearestEdge(S.area, p, lv, { maxDist: 25 });
      if (ne && ne.edge.levels.includes(lv)) q = ne.point;
      else toast(`찍은 곳 근처에 ${levelName(lv)} 통로 데이터가 없어요. 찍은 자리 그대로 ${levelName(lv)}로 잡았어요`, 4500);
    }
    setPosition(q, lv, '지도에서 찍은 위치');
  } else if (S.pick === 'face') {
    S.pick = null;
    hideBanner();
    const b = bearing(S.pos, p);
    if (S.heading?.calibrate(b, '지도에서 찍은 방향')) toast(`방향을 ${compassWord(b)}(${Math.round(b)}°)으로 맞췄어요`);
    else toast('방향 센서가 아직 켜지지 않았어요. 먼저 "걸음 추적 시작"을 눌러 주세요');
    updatePanel();
  }
});

// ───────── 실시간 나침반 (화면 위, 켜고 끌 수 있음) ─────────
const headingPanelThrottled = throttle(() => { drawMarkers(); updatePanel(); }, 250);
function ensureHeading() {
  if (!S.heading) S.heading = new HeadingTracker({ onChange: () => { renderCompass(); if (S.tracking || S.pos) headingPanelThrottled(); } });
}
function startCompass() {
  if (!S.settings.showCompass) { renderCompass(); return; }
  ensureHeading();
  updDeclination();
  S.heading.start();
  renderCompass();
  // 아이폰은 처음에 한 번 버튼을 눌러 센서를 허락해야 값이 들어옴
  setTimeout(() => { if (S.heading && S.heading.compass == null && S.heading.rel == null) { S.compassNeedsTap = true; renderCompass(); } }, 1500);
}
function renderCompass() {
  const el = $('compass');
  if (!el) return;
  el.hidden = !S.settings.showCompass;
  if (el.hidden) return;
  const h = S.heading?.heading;
  const dial = el.querySelector('.cmpDial'), deg = el.querySelector('.cmpDeg');
  if (h == null) {
    dial.style.transform = '';
    deg.textContent = S.compassNeedsTap ? '켜기' : '';
    el.className = 'off';
    return;
  }
  S.compassNeedsTap = false;
  dial.style.transform = `rotate(${(-h).toFixed(1)}deg)`;
  const t = `${Math.round(h)}°`;
  if (deg.textContent !== t) deg.textContent = t;
  const hd = S.heading;
  const cls = hd.source === 'gps' ? 'gps' : hd.interference >= 0.35 || hd.source === 'gyro' ? 'warn' : 'ok';
  if (el.className !== cls) el.className = cls;
  el.title = `${compassWord(h)} ${Math.round(h)}° (진북)`;
}
$('compass').onclick = async () => {
  if (S.compassNeedsTap || S.heading?.heading == null) {
    const perm = await requestSensorPermission();
    if (!perm.ok) { toast('방향 센서 권한이 필요해요. Safari 설정에서 "동작 및 방향 접근"을 허용해 주세요', 5000); return; }
    S.compassNeedsTap = false;
    ensureHeading();
    S.heading.start();
    renderCompass();
    return;
  }
  $('btnHeading').onclick();
};
actions.compassToggle = () => {
  S.settings.showCompass = !S.settings.showCompass;
  saveSettings(S.settings);
  if (S.settings.showCompass) startCompass();
  else { renderCompass(); if (!S.tracking) S.heading?.stop(); }
  $('btnMenu').click();
  toast(S.settings.showCompass ? '화면 위에 실시간 나침반을 보여 줘요' : '실시간 나침반을 껐어요');
};

// ───────── 방향 맞추기 ─────────
$('btnHeading').onclick = () => {
  const h = S.heading;
  const compassOk = h?.compassReliable;
  openSheet('방향 맞추기', `
    <p class="muted">지하에서는 철골·전기 설비 때문에 나침반이 자주 틀립니다. 이 앱은 휴대폰 자이로(회전 센서)로 방향 변화를 따라가고, 아래 방법 중 하나로 기준을 맞춥니다. 경로를 따라 걸을 때는 통로 방향으로 조금씩 저절로 맞춰져요.</p>
    <ul class="list">
      <li><div class="t">바라보는 곳을 지도에서 찍기 (추천)</div><div class="s">휴대폰을 몸 앞쪽으로 들고, 눈앞에 보이는 통로 끝이나 가게를 지도에서 누르세요.</div>
        <div class="btns"><button class="btn primary" data-act="faceMap" ${S.pos ? '' : 'disabled'}>지도에서 찍기</button></div></li>
      <li><div class="t">나침반 값 쓰기</div><div class="s">${h?.compass != null ? `지금 나침반 ${Math.round(h.compassTrue)}°(진북) · 오차 ${h.compassAcc != null && h.compassAcc >= 0 ? `±${Math.round(h.compassAcc)}°` : '모름'} · ${compassOk ? '간섭 적음' : '<b style="color:#d93025">간섭 의심</b>'}` : '나침반 값 없음 (걸음 추적을 먼저 시작)'}${h?.compassAcc > 20 || h?.compassAcc < 0 ? '<br>나침반 오차가 커요. 휴대폰을 공중에서 8자를 그리듯 몇 번 돌리면 아이폰이 나침반을 다시 맞춰요. 설정 → 개인정보 보호 및 보안 → 위치 서비스 → 시스템 서비스 → "나침반 보정"이 켜져 있어야 해요.' : ''}</div>
        <div class="btns"><button class="btn" data-act="faceCompass" ${h?.compass != null ? '' : 'disabled'}>나침반으로 맞추기</button></div></li>
      <li><div class="t">경로 방향 쓰기</div><div class="s">지금 경로가 가리키는 통로 방향을 보고 서 있을 때.</div>
        <div class="btns"><button class="btn" data-act="faceRoute" ${S.route ? '' : 'disabled'}>경로 방향으로 맞추기</button></div></li>
    </ul>
    <p class="muted">현재 기준: ${esc(h?.calibratedBy || '없음')}${h ? ` · 진북 보정(편각) ${h.declination >= 0 ? '+' : ''}${h.declination.toFixed(1)}°${Math.abs(h.bias) >= 1 ? ` · 나침반 치우침 ${h.bias >= 0 ? '+' : ''}${h.bias.toFixed(0)}°` : ''}` : ''}</p>
    <p class="muted">아이폰 나침반은 자북 기준이라 지도(진북)와 서울·오사카에서 8~9° 차이 나요. 이 앱은 그만큼 저절로 바로잡고, 나침반이 믿을 만할 때는 몇 초에 걸쳐 나침반 쪽으로 맞춰요. 밖에서 걸으면 GPS로 잰 걸은 방향과 비교해 휴대폰을 든 각도까지 바로잡아요.</p>`);
};
actions.faceMap = () => {
  if (!S.tracking) { toast('먼저 "걸음 추적 시작"을 눌러 센서를 켜 주세요'); return; }
  closeSheet();
  S.pick = 'face';
  showBanner('휴대폰이 향한 쪽의 지점(통로 끝, 가게 등)을 지도에서 눌러 주세요.<div class="row"><button data-act="cancelPick">취소</button></div>');
};
actions.faceCompass = () => { closeSheet(); if (S.heading?.calibrateFromCompass()) toast('나침반 값으로 맞췄어요'); updatePanel(); };
actions.faceRoute = () => {
  closeSheet();
  const pt = pointAt(S.route, S.progress);
  if (S.heading?.calibrate(pt.bearing, '경로 방향')) toast(`경로 방향(${compassWord(pt.bearing)})으로 맞췄어요`);
  else toast('먼저 "걸음 추적 시작"을 눌러 주세요');
  updatePanel();
};

// ───────── 걸음 추적 ─────────
$('btnTrack').onclick = async () => {
  if (S.tracking) return stopTracking();
  await startTracking();
};
// 경로가 정해지면 걸음 추적을 저절로 시작 (아이폰은 처음 한 번은 버튼을 눌러 권한을 줘야 해서, 안 되면 안내 띠로 한 번 누르게 함)
async function autoStartTracking() {
  if (S.tracking || S.autoTrackAsked) return;
  const ok = await startTracking({ quiet: true });
  if (!ok) {
    S.autoTrackAsked = true;
    showBanner('걸으면 점이 따라가도록 <b>걸음 추적</b>을 켤까요? 센서 권한을 한 번 물어요.<div class="row"><button class="primary" data-act="trackNow">켜기</button><button data-act="hideBanner">나중에</button></div>');
  }
}
actions.trackNow = async () => { hideBanner(); await startTracking(); };
async function startTracking({ quiet = false } = {}) {
  const perm = await requestSensorPermission();
  if (!perm.ok) {
    if (!quiet) toast('동작·방향 센서 권한이 필요해요. Safari 설정에서 "동작 및 방향 접근"을 허용해 주세요', 5000);
    return false;
  }
  ensureHeading();
  if (!S.stepper) S.stepper = new StepDetector({ sensitivity: S.settings.sensitivity, onStep: onStep });
  S.stepper.sensitivity = S.settings.sensitivity;
  updDeclination();
  S.heading.start();
  S.stepper.start();
  S.tracking = true;
  S.trackStartSteps = S.steps;
  startGpsTrail();
  try { S.wakeLock = await navigator.wakeLock?.request('screen'); } catch { /* 지원 안 함 */ }
  toast(S.route ? '걸음 추적을 켰어요. 걸으면 점이 경로를 따라가요' : '걸음 수와 방향으로 위치를 추정해요');
  updatePanel();
  return true;
}
function stopTracking() {
  if (!S.settings.showCompass) S.heading?.stop(); // 나침반을 켜 두었으면 방향 센서는 계속
  S.stepper?.stop();
  S.tracking = false;
  stopGpsTrail();
  S.trackCal = null;
  S.wakeLock?.release?.();
  S.wakeLock = null;
  updatePanel();
}
document.addEventListener('visibilitychange', async () => {
  // 다른 앱에 다녀오면 화면 꺼짐 막기가 풀리므로 다시 걸어 둠 (GPS 보폭 측정 중)
  if (document.visibilityState === 'visible' && strideCal && (!strideCal.wakeLock || strideCal.wakeLock.released)) {
    try { strideCal.wakeLock = await navigator.wakeLock?.request('screen'); } catch { /* 무시 */ }
  }
  if (document.visibilityState === 'visible' && S.tracking && (!S.wakeLock || S.wakeLock.released)) {
    try { S.wakeLock = await navigator.wakeLock?.request('screen'); } catch { /* 무시 */ }
  }
});

function onStep() {
  S.steps++;
  if (!S.pos) { updatePanel(); return; }
  const st = stride();
  if (S.route) stepAlongRoute(st);
  else stepFree(st);
  trailStep(st);
  drawMarkers();
  if (S.steps % 2 === 0) drawTrail();
  updatePanel();
  if (S.route && S.steps % 3 === 0) drawRoute();
}

// 경로 모드: 걸음 수만큼 경로를 따라 앞으로 (나침반이 틀려도 괜찮음)
function stepAlongRoute(st) {
  const r = S.route;
  if (S.holdAt) return; // 층 이동 확인 대기
  const before = S.progress;
  S.progress = Math.min(r.total, S.progress + st);
  // 갈림길 확인 대기 중이면 그 지점에서 멈춤 (보여요를 누를 때까지)
  if (S.cp) {
    if (S.progress >= S.cp.at) {
      S.progress = S.cp.at;
      S.cpExtra = (S.cpExtra || 0) + 1;
      if (S.cpExtra === 25) showCheckpoint(S.cp, true);
    }
  } else {
    const cp = r.steps.find((x) => x.kind === 'turn' && x.at > 12 && x.at < r.total - 8 && !S.cpDone?.has(x.at) && x.at - S.progress <= cpAhead() && x.at > before - 0.01 && !r.steps.some((y) => y.kind === 'level' && y.at >= before - 0.01 && y.at < x.at));
    if (cp) { S.cp = cp; S.cpExtra = 0; showCheckpoint(cp); }
  }
  // 층 이동 지점에 닿으면 멈추고 확인
  const lvStep = r.steps.find((x) => x.kind === 'level' && x.at > before - 0.01 && x.at <= S.progress);
  if (lvStep) {
    S.progress = lvStep.at;
    S.holdAt = lvStep;
    showBanner(`<b>${esc(lvStep.text)}</b><br>다 이동했으면 알려 주세요.<div class="row"><button class="primary" data-act="levelDone">${levelName(lvStep.toLevel)} 도착</button><button data-act="levelNotYet">아직</button></div>`);
  }
  const pt = pointAt(r, S.progress);
  S.pos = { lat: pt.lat, lng: pt.lng };
  if (!S.holdAt && pt.level !== S.posLevel) S.posLevel = pt.level;
  S.posSource = '걸음 수로 추정';
  if (S.posLevel !== S.level && !S.holdAt) {
    S.level = S.posLevel;
    renderFloors();
    drawFloor();
    drawRoute();
  }
  // 방향을 아직 안 맞췄으면: 경로를 따라 몇 걸음 걸은 방향이 곧 통로 방향 → 저절로 맞춤
  // (지하에서 처음 나침반 값은 자주 틀려서, 처음 값만 있는 상태면 걸은 방향을 믿음)
  const cb = S.heading?.calibratedBy;
  if (S.heading && (!cb || cb === '나침반(처음 값)') && S.steps - (S.trackStartSteps || 0) >= 6 && pt.bearing != null) {
    if (S.heading.calibrate(pt.bearing, '걸은 방향(자동)')) toast('걸은 방향으로 방향을 저절로 맞췄어요');
  }
  // 방향 확인: 통로와 비슷하면 자이로 기준을 살짝 맞추고, 반대면 경고
  const h = S.heading?.heading;
  if (h != null && pt.bearing != null) {
    const diff = Math.abs(angleDiff(h, pt.bearing));
    if (diff < 30) { S.heading.nudge(pt.bearing, 0.08); S.wrongWay = 0; }
    else if (diff > 110) S.wrongWay++;
    else S.wrongWay = Math.max(0, S.wrongWay - 1);
    if (S.wrongWay === 8 && !S.holdAt) {
      showBanner('경로와 다른 쪽으로 걷는 것 같아요. 휴대폰을 몸 앞쪽으로 들고 있는지 확인하고, 헷갈리면 간판을 찍어 위치를 다시 잡아 주세요.<div class="row"><button data-act="hideBanner">닫기</button></div>');
    }
  }
  if (!S.cp && S.progress >= r.total - 3 && before < r.total - 3) {
    showBanner(`🏁 <b>${esc(S.dest?.name || '목적지')}</b> 근처에 도착했어요.<div class="row"><button class="primary" data-act="destInfo">사진·360°로 확인</button><button data-act="hideBanner">닫기</button></div>`);
  }
}
actions.hideBanner = () => hideBanner();

// ───────── 갈림길 확인 카드 ─────────
// 걸음 수만으로는 오차가 쌓이므로, 꺾는 곳마다 눈에 보이는 표지로 위치를 한 번 눌러 맞춤
// 걸음으로 잰 위치의 오차: 지난 확인 지점부터 걸은 거리의 15% + 5m (8~40m).
// 점이 실제보다 늦을 수 있으니, 이만큼 앞에서 미리 간판이 보이는지 물어봄
function stepErr() {
  const f = S.lastFix;
  const since = f && f.onRoute ? Math.max(0, S.progress - f.progress) : f?.pos && S.pos ? distance(f.pos, S.pos) : S.progress;
  return Math.max(8, Math.min(40, Math.round(since * 0.15 + 5)));
}
function cpAhead() { return stepErr(); }
// ───────── 방향 말하기 ─────────
// d: 바라보는 쪽에서 가야 할 쪽까지 각도 (오른쪽이 +)
function relWord(d) {
  d = ((d % 360) + 540) % 360 - 180;
  const a = Math.abs(d);
  const side = d > 0 ? '오른쪽' : '왼쪽';
  const word = a <= 22.5 ? '정면' : a <= 67.5 ? `${side} 앞` : a <= 112.5 ? side : a <= 157.5 ? `${side} 뒤` : '뒤쪽';
  let h = Math.round(((d + 360) % 360) / 30) % 12;
  if (h === 0) h = 12;
  return { word, clock: `${h}시 방향` };
}
// 경로의 s 지점에서 앞으로(또는 지나온) 방향
function routeBearAt(s, ahead = 12) {
  const r = S.route;
  if (!r) return null;
  const a = pointAt(r, Math.max(0, Math.min(r.total, s)));
  const b = pointAt(r, Math.max(0, Math.min(r.total, s + ahead)));
  if (distance(a, b) < 2) return null;
  return ahead > 0 ? bearing(a, b) : bearing(b, a);
}

// ───────── 갈림길 카드: 보이는 간판 고르기 ─────────
// 이름표 겹침 피하기: 화면(px) 상자로 대강 잼
function labelBox(ll, text, dx, dy, h = 22) {
  const p = map.latLngToLayerPoint(ll);
  let w = 14;
  for (const ch of text) w += /[\x00-\x7f]/.test(ch) ? 7.5 : 13.5;
  return { x0: p.x + dx, y0: p.y + dy, x1: p.x + dx + w, y1: p.y + dy + h };
}
function boxHit(b, list) {
  return list.some((o) => b.x0 < o.x1 + 2 && b.x1 > o.x0 - 2 && b.y0 < o.y1 + 2 && b.y1 > o.y0 - 2);
}
function drawRouteSigns(lv) {
  const r = S.route;
  if (!r) return;
  const placed = [];
  const turnNo = new Map(cpTurns(r).map((x, k) => [x.at, k + 1]));
  // 1) 꺾는 곳: 크게 (번호 + 방향 화살표)
  for (const st of r.steps) {
    if (st.kind !== 'turn' || !st.point || (st.level != null && st.level !== lv)) continue;
    if (st.at < S.progress - 1 && !(S.cp && S.cp.at === st.at)) continue;
    const no = turnNo.get(st.at);
    const cur = S.cp && S.cp.at === st.at;
    const html = `<div class="turn-big${cur ? ' cur' : ''}">${no ? `<b>${no}</b>` : ''}<span>${st.dir > 0 ? '↱' : '↰'}</span></div>`;
    L.marker([st.point.lat, st.point.lng], {
      interactive: false, zIndexOffset: cur ? 700 : 450,
      icon: L.divIcon({ className: '', html, iconSize: [52, 34], iconAnchor: [26, 17] }),
    }).addTo(routeLayer);
    const p = map.latLngToLayerPoint([st.point.lat, st.point.lng]);
    placed.push({ x0: p.x - 22, y0: p.y - 17, x1: p.x + 22, y1: p.y + 17 });
  }
  // 2) 이름표 후보: 지금 묻는 갈림길 간판 → 다른 갈림길 간판 → 경로 옆 간판(앞쪽부터)
  const cands = [];
  const seen = new Set();
  const keyOf = (lm) => `${lm.lat.toFixed(6)},${lm.lng.toFixed(6)}`;
  for (const cp of cpTurns(r)) {
    if (S.cpDone?.has(cp.at) || cp.at < S.progress - 1 || (cp.level != null && cp.level !== lv)) continue;
    const cur = S.cp && S.cp.at === cp.at;
    cpLandmarks(cp).forEach((lm, i) => {
      if (lm?.lat == null || (seen.has(keyOf(lm)) && !cur)) return;
      seen.add(keyOf(lm));
      cands.push({ lm, tag: `${turnNo.get(cp.at)}-${i + 1}`, cls: cur ? 'cp-mark' : 'cp-mark pre', must: cur, z: cur ? 650 - i : 400 - i });
    });
  }
  r._lms ??= S.area ? routeLandmarks(S.area, r) : [];
  const ahead = r._lms.filter((lm) => lm.level === lv && lm.at >= S.progress - 5 && !seen.has(keyOf(lm)));
  for (const lm of ahead) cands.push({ lm, tag: '', cls: `rt-lm${lm.exit ? ' exit' : ''}`, must: false, z: 150 });
  let shown = 0, dots = 0;
  for (const c of cands) {
    const text = `${c.tag ? c.tag + ' ' : ''}${c.lm.label}`;
    // 오른쪽 → 왼쪽 → 위 → 아래 순으로 빈자리를 찾음
    const w0 = labelBox([c.lm.lat, c.lm.lng], text, 0, 0);
    const w = w0.x1 - w0.x0;
    let b = null, off = null;
    for (const [dx, dy] of [[8, -11], [-w - 8, -11], [-w / 2, -48], [-w / 2, 26]]) {
      const bb = labelBox([c.lm.lat, c.lm.lng], text, dx, dy);
      if (!boxHit(bb, placed)) { b = bb; off = [dx, dy]; break; }
    }
    if (!b && c.must) { off = [8, -11]; b = labelBox([c.lm.lat, c.lm.lng], text, 8, -11); }
    const fits = !!b;
    L.circleMarker([c.lm.lat, c.lm.lng], { radius: c.cls.startsWith('cp') ? 5 : 3.5, color: c.cls.startsWith('cp') ? '#e37400' : c.lm.exit ? '#188038' : '#5f6368', weight: 2, fillColor: '#fff', fillOpacity: 1, interactive: false, pane: 'routePane' }).addTo(routeLayer);
    if (!fits) { dots++; continue; }
    placed.push(b);
    shown++;
    L.marker([c.lm.lat, c.lm.lng], {
      interactive: false, zIndexOffset: c.z,
      icon: L.divIcon({ className: '', html: `<div class="${c.cls}">${c.tag ? `<b>${c.tag}</b> ` : ''}${esc(c.lm.label)}</div>`, iconSize: null, iconAnchor: [-Math.round(off[0]), -Math.round(off[1])] }),
    }).addTo(routeLayer);
  }
  r._signStat = { shown, dots, total: cands.length };
}
// 확인 카드를 띄우는 갈림길들 (번호는 이 순서)
function cpTurns(r) {
  return r ? r.steps.filter((x) => x.kind === 'turn' && x.at > 12 && x.at < r.total - 8) : [];
}
function cpNo(cp) { return cpTurns(S.route).findIndex((x) => x.at === cp.at) + 1; }
function cpLandmarks(cp) {
  return cp.lms?.length ? cp.lms : cp.lm ? [cp.lm] : [];
}
function showCheckpoint(cp, longWait = false) {
  const turn = cp.text.replace(/^.*앞에서 /, '');
  const head = longWait ? '<b>한참 걸었는데 아직이에요. 혹시 지나쳤나요?</b><br>' : '';
  const lms = cpLandmarks(cp);
  if (!lms.length) {
    showBanner(`${head}<b>꺾어지는 갈림길이 보이나요?</b><br>거기서 ${esc(turn)}
      <div class="row"><button class="primary" data-act="cpHere">보여요 · 여기예요</button><button data-act="cpNotYet">아직</button><button data-act="cpPhoto">다른 간판</button></div>`);
  } else {
    const inB = cp.inBear ?? routeBearAt(cp.at, -10);
    const items = lms.map((lm, i) => {
      const d = distance(cp.point, lm);
      const where = d < 4 ? '꺾는 곳 바로 옆' : inB != null ? `가는 방향 ${relWord(angleDiff(inB, bearing(cp.point, lm))).word} ${fmtDist(d)}` : `꺾는 곳에서 ${fmtDist(d)}`;
      return `<button class="lmItem" data-act="cpSee" data-i="${i}"><span class="lmNum">${cpNo(cp) || ''}-${i + 1}</span><span class="lmTxt"><b>${esc(landmarkText(lm))}</b><small>${esc([lm.type, where].filter(Boolean).join(' · '))}</small></span></button>`;
    }).join('');
    const rem = Math.max(0, cp.at - S.progress);
    const title = rem > 3 && !longWait
      ? `<b>곧 갈림길이에요. 이 중 보이는 게 있나요?</b><div class="bsub">걸음으로 잰 위치는 ±${stepErr()}m쯤 틀릴 수 있어서 미리 물어요 (점 기준 약 ${Math.max(1, Math.round(rem / stride()))}걸음 앞). 보이면 그 간판 근처, 꺾는 곳에 왔을 때 눌러 주세요 · 지도의 번호와 같아요 (거기서 ${esc(turn)})</div>`
      : `<b>갈림길 근처예요. 이 중 보이는 게 있으면 눌러 주세요</b><div class="bsub">그걸 기준으로 갈 방향을 알려 드려요 · 지도의 번호와 같아요 (거기서 ${esc(turn)})</div>`;
    showBanner(`${head}${title}
      <div class="lmList">${items}</div>
      <div class="row"><button data-act="cpNotYet">아직 안 보여요</button><button data-act="cpHere">갈림길만 보여요</button><button data-act="cpPhoto">다른 간판</button></div>`);
  }
  drawRoute();
  updatePanel();
}

// ───────── 시뮬레이션: 경로를 가상으로 걷기 ─────────
// 가상의 사람이 '실제 보폭'으로 경로를 따라 걷고, 앱은 그 걸음 수만 받아 평소처럼 안내함.
// 사람은 갈림길(확인 전)과 층 이동 지점에서 멈춰 기다림. 회색 점이 가상의 실제 위치.
const SIM_SPEEDS = [1, 2, 4, 8];
actions.simStart = () => {
  closeSheet();
  if (S.sim) { simStop(); toast('시뮬레이션을 끝냈어요'); return; }
  if (!S.route || !S.pos) { toast('먼저 출발 위치와 목적지를 정해 경로를 만들어 주세요. 그 경로를 가상으로 걸어요', 4500); return; }
  if (S.tracking) stopTracking();
  S.sim = { p: S.progress, stride: Math.round((stride() + 0.06) * 100) / 100, speed: 1, running: true, wait: null, timer: null };
  simSchedule();
  simRender();
  updatePanel();
  toast('시뮬레이션 시작: 실제 보폭을 앱 보폭보다 6cm 길게 두었어요. 갈림길에서 간판을 고르면 보폭이 다시 계산돼요', 5000);
};
function simSchedule() {
  const sim = S.sim;
  if (!sim) return;
  clearInterval(sim.timer);
  sim.timer = sim.running ? setInterval(simTick, Math.round(500 / sim.speed)) : null;
}
function simStop() {
  if (!S.sim) return;
  clearInterval(S.sim.timer);
  S.sim = null;
  if (simMarker) { simMarker.remove(); simMarker = null; }
  $('simBar').hidden = true;
  updatePanel();
}
// 가상의 사람이 멈춰야 할 다음 지점 (확인 안 한 갈림길, 아직 안 한 층 이동)
function simNextBlock(p) {
  const r = S.route;
  return r.steps.find((x) => x.at > p - 0.01 && (
    (x.kind === 'turn' && x.at > 12 && x.at < r.total - 8 && !S.cpDone?.has(x.at)) ||
    (x.kind === 'level' && S.progress <= x.at + 0.01)));
}
function simTick(force = false) {
  const sim = S.sim;
  if (!sim) return;
  if (!S.route) { simStop(); return; }
  const r = S.route;
  if (!force && !sim.running) return;
  const blk = simNextBlock(sim.p);
  if (blk && sim.p >= blk.at - 0.01) {
    sim.p = blk.at;
    // 사람이 먼저 왔는데 앱의 점이 아직 뒤면 'early': 카드를 먼저 열어 맞춤
    // 사람이 갈림길·계단에 오면 (앱의 점이 아직 뒤여도) 그 카드를 바로 띄움: 할 일은 카드 하나
    if (blk.kind === 'level') {
      if (!S.holdAt) actions.levelEarly({ at: blk.at });
      sim.wait = 'level';
    } else {
      if (!(S.cp && S.cp.at === blk.at)) {
        hideBanner();
        S.cp = blk;
        S.cpExtra = 0;
        showCheckpoint(blk);
        updatePanel();
      }
      sim.wait = 'card';
    }
    simRender();
    return false;
  }
  // 층 이동을 마쳤으면 사람도 그 끝으로
  if (S.progress > sim.p + 1 && r.steps.some((x) => x.kind === 'level' && x.at >= sim.p - 0.01 && x.at < S.progress)) sim.p = S.progress;
  if (sim.p >= r.total - 0.3) { sim.wait = 'arrived'; sim.running = false; simSchedule(); simRender(); return false; }
  sim.p = Math.min(r.total, blk ? Math.min(sim.p + sim.stride, blk.at) : sim.p + sim.stride);
  sim.wait = null;
  onStep();
  simRender();
  return true;
}
let simMarker = null;
function simRender() {
  const sim = S.sim;
  const bar = $('simBar');
  if (!sim || !S.route) { bar.hidden = true; return; }
  const pt = pointAt(S.route, sim.p);
  const err = S.pos ? distance(pt, S.pos) : 0;
  const icon = L.divIcon({ className: '', html: '<div class="sim-dot" title="실제 위치(가상)"></div>', iconSize: [18, 18], iconAnchor: [9, 9] });
  if (pt.level === S.level) {
    if (!simMarker) simMarker = L.marker([pt.lat, pt.lng], { icon, interactive: false, zIndexOffset: 900 }).addTo(markLayer);
    else simMarker.setLatLng([pt.lat, pt.lng]);
  } else if (simMarker) { simMarker.remove(); simMarker = null; }
  const blk = simNextBlock(sim.p);
  const bannerUp = !$('banner').hidden;
  const lvTo = S.holdAt ? levelName(S.holdAt.toLevel) : '';
  const todo = {
    card: bannerUp ? '👆 갈림길에 왔어요. 위 노란 카드에서 보이는 간판을 하나 누르세요' : '갈림길에 왔어요. 아래 버튼으로 카드를 열어 간판을 고르세요',
    early: '갈림길에 왔어요. 아래 버튼으로 카드를 열어 간판을 고르세요',
    level: bannerUp ? `👆 층 이동하는 곳에 왔어요. 위 노란 카드에서 "${lvTo} 도착"을 누르세요` : '층 이동하는 곳에 왔어요. 아래 버튼으로 카드를 여세요',
    earlyLevel: '층 이동하는 곳에 왔어요. 아래 버튼을 누르세요',
    arrived: '🏁 목적지에 왔어요. "끝"을 누르면 시뮬레이션을 마쳐요',
  }[sim.wait];
  const msg = todo || (sim.running ? `걷는 중 · ${blk ? `다음 ${blk.kind === 'level' ? '층 이동' : '갈림길'}까지 ${fmtDist(Math.max(0, blk.at - sim.p))}` : `도착까지 ${fmtDist(Math.max(0, S.route.total - sim.p))}`}` : '멈춤 · ▶ 걷기를 누르면 다시 걸어요');
  bar.hidden = false;
  if (!bar.querySelector('.simHead')) { bar.innerHTML = '<div class="simHead"></div><div class="simMsg"></div><div class="simBtns"></div>'; bar._h = null; }
  setHtml(bar.querySelector('.simHead'), `🧪 시뮬레이션 · 보폭 실제 ${sim.stride.toFixed(2)}m / 앱 ${stride().toFixed(2)}m · 점 차이 ${fmtDist(err)}`);
  const bannerOff = $('banner').hidden;
  let link = '';
  if (sim.wait === 'early' && blk) link = `<button class="simAct" data-act="simEarly" data-at="${blk.at}">갈림길 카드 열기</button>`;
  else if (sim.wait === 'earlyLevel' && blk) link = `<button class="simAct" data-act="levelEarly" data-at="${blk.at}">층 이동 카드 열기</button>`;
  else if ((sim.wait === 'card' || sim.wait === 'level') && bannerOff) link = `<button class="simAct" data-act="simReopen">카드 다시 열기</button>`;
  bar.classList.toggle('todo', !!todo && sim.wait !== 'arrived');
  setHtml(bar.querySelector('.simMsg'), `${esc(msg)}${link}`);
  setHtml(bar.querySelector('.simBtns'), `<button data-act="simToggle">${sim.running ? '⏸ 멈춤' : '▶ 걷기'}</button>
      <button data-act="simSpeed">${sim.speed}배속</button>
      <button data-act="simStep10">+10걸음</button>
      <button data-act="simStride" data-d="-0.02">보폭−</button>
      <button data-act="simStride" data-d="0.02">보폭+</button>
      <button data-act="simStart">끝</button>`);
}
actions.simReopen = () => { $('instruction').click(); if (S.sim) simRender(); };
actions.simToggle = () => {
  if (!S.sim) return;
  S.sim.running = !S.sim.running;
  if (S.sim.running && S.sim.wait === 'arrived') S.sim.wait = null;
  simSchedule();
  simRender();
};
actions.simSpeed = () => {
  if (!S.sim) return;
  S.sim.speed = SIM_SPEEDS[(SIM_SPEEDS.indexOf(S.sim.speed) + 1) % SIM_SPEEDS.length];
  simSchedule();
  simRender();
};
actions.simStep10 = () => { for (let i = 0; i < 10; i++) if (simTick(true) === false) break; };
actions.simStride = (d) => {
  if (!S.sim) return;
  S.sim.stride = Math.min(1.1, Math.max(0.4, Math.round((S.sim.stride + Number(d.d)) * 100) / 100));
  simRender();
};
actions.simEarly = (d) => {
  const st = S.route?.steps.find((x) => Math.abs(x.at - Number(d.at)) < 0.01);
  if (!st) return;
  S.cp = st;
  S.cpExtra = 0;
  showCheckpoint(st);
  if (S.sim?.wait === 'early') S.sim.wait = 'card';
  simRender();
};

// ───────── 보폭 기록 (그래프용) ─────────
// src: gps(지상 GPS 100m 묶음) · route(경로를 따라 잰 두 확인 지점) · line(직선거리) · manual(직접 정함)
const STRIDE_HIST_MAX = 300;
function pushStrideHist(e) {
  const h = (S.settings.strideHistory || []).concat({ at: Date.now(), ...e, s: Math.round(e.s * 1000) / 1000, app: Math.round(stride() * 100) / 100 }).slice(-STRIDE_HIST_MAX);
  S.settings.strideHistory = h;
}
const HIST_COLOR = { gps: '#1a73e8', route: '#e37400', line: '#8e24aa', manual: '#5f6368' };
const HIST_NAME = { gps: 'GPS 100m', route: '확인 지점(경로)', line: '확인 지점(직선)', manual: '직접 정함' };
function svgEsc(t) { return String(t).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c])); }
// 지금까지 걸어온 보폭: 점 = 측정 한 번, 초록 선 = 그때 앱이 쓴 보폭
function strideHistSvg(hist) {
  if (!hist?.length) return '<p class="muted">아직 기록이 없어요. GPS로 걷거나, 지하에서 간판으로 위치를 두 번 잡으면 쌓여요.</p>';
  const W = 320, H = 170, L0 = 34, R0 = 8, T0 = 10, B0 = 26;
  const ys = hist.flatMap((e) => [e.s, e.app]).filter((v) => v > 0);
  let lo = Math.min(...ys, stride()) - 0.04, hi = Math.max(...ys, stride()) + 0.04;
  if (hi - lo < 0.2) { const m = (hi + lo) / 2; lo = m - 0.1; hi = m + 0.1; }
  const n = hist.length;
  const X = (i) => L0 + (n === 1 ? (W - L0 - R0) / 2 : (i * (W - L0 - R0)) / (n - 1));
  const Y = (v) => T0 + ((hi - v) * (H - T0 - B0)) / (hi - lo);
  let g = '';
  for (let k = 0; k <= 4; k++) {
    const v = lo + ((hi - lo) * k) / 4;
    g += `<line x1="${L0}" x2="${W - R0}" y1="${Y(v).toFixed(1)}" y2="${Y(v).toFixed(1)}" stroke="#e0e0e0"/><text x="${L0 - 4}" y="${(Y(v) + 4).toFixed(1)}" font-size="10" text-anchor="end" fill="#5f6368">${v.toFixed(2)}</text>`;
  }
  const app = hist.map((e, i) => `${X(i).toFixed(1)},${Y(e.app).toFixed(1)}`).join(' ');
  g += `<polyline points="${app}" fill="none" stroke="#188038" stroke-width="2.5"/>`;
  hist.forEach((e, i) => { g += `<circle cx="${X(i).toFixed(1)}" cy="${Y(e.s).toFixed(1)}" r="3.5" fill="${HIST_COLOR[e.src] || '#5f6368'}"><title>${svgEsc(`${new Date(e.at).toLocaleString('ko-KR')} · ${HIST_NAME[e.src] || ''} ${e.s.toFixed(2)}m${e.d ? ` (${Math.round(e.d)}m ÷ ${e.n}걸음)` : ''}`)}</title></circle>`; });
  const day = (t) => { const d = new Date(t); return `${d.getMonth() + 1}/${d.getDate()}`; };
  g += `<text x="${L0}" y="${H - 8}" font-size="10" fill="#5f6368">${day(hist[0].at)}</text><text x="${W - R0}" y="${H - 8}" font-size="10" text-anchor="end" fill="#5f6368">${day(hist[n - 1].at)}</text>`;
  const used = [...new Set(hist.map((e) => e.src))];
  const legend = used.map((k) => `<span><i style="background:${HIST_COLOR[k]}"></i>${HIST_NAME[k] || k}</span>`).join('') + '<span><i class="ln" style="background:#188038"></i>앱이 쓴 보폭</span>';
  const last = hist.slice(-10);
  const avg = last.reduce((a, e) => a + e.s, 0) / last.length;
  return `<div class="strideGraph"><svg viewBox="0 0 ${W} ${H}" width="100%" role="img" aria-label="보폭 기록 그래프">${g}</svg><div class="sgLegend">${legend}</div>
    <div class="muted">기록 ${n}번 · 최근 ${last.length}번 평균 ${avg.toFixed(2)}m · 지금 앱 보폭 ${stride().toFixed(2)}m</div></div>`;
}
// 이번 GPS 측정: 걸은 거리별 보폭 (최근 40m 구간)
function strideLiveSvg(pts, cur) {
  if (pts.length < 2) return '';
  const W = 320, H = 120, L0 = 34, R0 = 8, T0 = 8, B0 = 22;
  const ys = pts.map((p) => p.y).concat(cur || []);
  let lo = Math.min(...ys) - 0.03, hi = Math.max(...ys) + 0.03;
  if (hi - lo < 0.15) { const m = (hi + lo) / 2; lo = m - 0.075; hi = m + 0.075; }
  const x1 = pts[pts.length - 1].x || 1;
  const X = (x) => L0 + (x * (W - L0 - R0)) / x1;
  const Y = (v) => T0 + ((hi - v) * (H - T0 - B0)) / (hi - lo);
  let g = '';
  for (const v of [lo + 0.01, (lo + hi) / 2, hi - 0.01]) g += `<line x1="${L0}" x2="${W - R0}" y1="${Y(v).toFixed(1)}" y2="${Y(v).toFixed(1)}" stroke="#e0e0e0"/><text x="${L0 - 4}" y="${(Y(v) + 4).toFixed(1)}" font-size="10" text-anchor="end" fill="#5f6368">${v.toFixed(2)}</text>`;
  if (cur) g += `<line x1="${L0}" x2="${W - R0}" y1="${Y(cur).toFixed(1)}" y2="${Y(cur).toFixed(1)}" stroke="#188038" stroke-dasharray="4 4"/>`;
  g += `<polyline points="${pts.map((p) => `${X(p.x).toFixed(1)},${Y(p.y).toFixed(1)}`).join(' ')}" fill="none" stroke="#1a73e8" stroke-width="2"/>`;
  g += `<text x="${L0}" y="${H - 6}" font-size="10" fill="#5f6368">0m</text><text x="${W - R0}" y="${H - 6}" font-size="10" text-anchor="end" fill="#5f6368">${Math.round(x1)}m</text>`;
  return `<div class="strideGraph"><svg viewBox="0 0 ${W} ${H}" width="100%" role="img" aria-label="이번 측정 보폭 그래프">${g}</svg><div class="sgLegend"><span><i class="ln" style="background:#1a73e8"></i>이번 측정 (최근 40m씩)</span><span><i class="ln" style="background:#188038"></i>앱 보폭</span></div></div>`;
}

// ───────── 보폭: 확인한 두 지점 사이 거리 ÷ 그 사이 걸음 수 ─────────
const STRIDE_LOG_MAX = 5;
function markFix(onRoute) {
  S.lastFix = { progress: S.progress, steps: S.steps, pos: S.pos ? { lat: S.pos.lat, lng: S.pos.lng } : null, onRoute: !!onRoute };
}
// dist: 두 확인 지점 사이 실제 거리(m), n: 그 사이 걸음 수
function recordStride(dist, n, how) {
  if (!S.settings.autoCalibrateStride || !(n >= 15) || !(dist > 0)) return false;
  const m = dist / n;
  if (m < 0.35 || m > 1.1) return false;
  const log = (S.settings.strideLog || []).concat({ d: Math.round(dist * 10) / 10, n, how, t: Date.now() }).slice(-STRIDE_LOG_MAX);
  const D = log.reduce((x, e) => x + e.d, 0);
  const N = log.reduce((x, e) => x + e.n, 0);
  S.settings.strideLog = log;
  S.settings.strideM = Math.round((D / N) * 100) / 100;
  S.settings.strideSource = 'auto';
  pushStrideHist({ src: how === '경로' ? 'route' : 'line', s: m, d: dist, n });
  saveSettings(S.settings);
  toast(`보폭 ${S.settings.strideM}m = ${Math.round(D)}m ÷ ${N}걸음${log.length > 1 ? ` (최근 ${log.length}구간 합)` : ''}`, 4000);
  return true;
}
// 지난 확인 지점부터 이번 지점까지: 둘 다 경로 위면 경로를 따라 잰 거리, 아니면 직선거리
function strideFromFix(progress, pos, onRoute) {
  const f = S.lastFix;
  if (!f) return false;
  const n = S.steps - f.steps;
  if (f.onRoute && onRoute) return recordStride(Math.abs(progress - f.progress), n, '경로');
  if (f.pos && pos) return recordStride(distance(f.pos, pos), n, '직선');
  return false;
}

function confirmCheckpoint(cp, source) {
  hideBanner();
  if (!cp || !S.route) return false;
  const pt0 = pointAt(S.route, cp.at);
  if (!strideFromFix(cp.at, pt0, true)) toast('위치를 맞췄어요');
  S.progress = cp.at;
  S.cpDone.add(cp.at);
  S.cp = null;
  const pt = pointAt(S.route, S.progress);
  S.pos = { lat: pt.lat, lng: pt.lng };
  S.posSource = source;
  markFix(true);
  trailFix(S.pos, S.posLevel);
  map.panTo([pt.lat, pt.lng]);
  redrawAll();
  return true;
}
actions.cpHere = () => {
  const cp = S.cp;
  if (!confirmCheckpoint(cp, '갈림길 (확인)')) return;
  const go = routeBearAt(cp.at + 0.5);
  const inB = cp.inBear ?? routeBearAt(cp.at, -10);
  if (go != null && inB != null) {
    const r = relWord(angleDiff(inB, go));
    toast(`걸어온 방향 기준 ${r.word === '정면' ? '그대로 앞으로' : `${r.word}(${r.clock})으로`} 가세요`, 3500);
  }
};
actions.cpSee = (d) => {
  const cp = S.cp;
  const lm = cp && cpLandmarks(cp)[Number(d.i)];
  if (!lm) return;
  if (!confirmCheckpoint(cp, `「${lm.label}」 보고 확인`)) return;
  const dd = distance(cp.point, lm);
  const facing = dd >= 4 ? bearing(cp.point, lm) : (cp.inBear ?? routeBearAt(cp.at, -10));
  setRefPair({
    kind: 'one', near: dd < 4, level: cp.level,
    a: { lat: cp.point.lat, lng: cp.point.lng, label: '꺾는 곳' },
    b: { lat: lm.lat, lng: lm.lng, label: lm.label },
    from: cp.point, facing, go: routeBearAt(cp.at + 0.5), until: cp.at + 30,
  });
};
actions.cpEarly = (d) => {
  const st = S.route?.steps[Number(d.i)];
  if (!st) return;
  closeSheet();
  S.cp = st;
  S.cpExtra = 0;
  showCheckpoint(st);
};

// ───────── 두 지점 기준 방향 (지도에 두 지점·직선·갈 방향 화살표) ─────────
function refText(rp) {
  if (rp.go == null || rp.facing == null) return null;
  const r = relWord(angleDiff(rp.facing, rp.go));
  const look = rp.kind === 'pair' ? `「${rp.a.label}」에서 「${rp.b.label}」 쪽을 바라볼 때`
    : rp.near ? `「${rp.b.label}」 앞에서 걸어온 방향을 바라볼 때` : `「${rp.b.label}」 쪽을 바라보고`;
  if (r.word === '정면') return `${look} 그쪽으로 곧장 가세요`;
  if (r.word === '뒤쪽') return `${look} 뒤로 돌아서 가세요 (6시 방향)`;
  return `${look} ${r.word}(${r.clock})으로 가세요`;
}
function setRefPair(rp) {
  S.refPair = rp;
  const txt = refText(rp);
  rp.text = txt;
  showBanner(`<b>🧭 ${esc(txt || (rp.kind === 'pair' ? `「${rp.a.label}」과 「${rp.b.label}」을 지도에 표시했어요` : `「${rp.b.label}」을 지도에 표시했어요`))}</b>
    <div class="bsub">${rp.kind === 'pair' ? '두 간판' : '지금 자리와 간판'}을 잇는 선(보라)${txt ? '과 갈 방향(초록 화살표)' : ''}을 지도에 그렸어요.${txt ? '' : ' 목적지를 정하면 갈 방향도 알려 드려요.'}</div>
    <div class="row"><button class="primary" data-act="refOk">알겠어요</button></div>`);
  if (rp.level != null && rp.level !== S.level) { S.level = rp.level; }
  redrawAll();
  const pts = [[rp.a.lat, rp.a.lng], [rp.b.lat, rp.b.lng], [rp.from.lat, rp.from.lng]];
  if (rp.go != null) { const tip = offset(rp.from, rp.go, 20); pts.push([tip.lat, tip.lng]); }
  map.fitBounds(L.latLngBounds(pts), { paddingTopLeft: [30, 150], paddingBottomRight: [70, 260], maxZoom: 20 });
}
actions.refOk = () => { hideBanner(); };
function drawRefPair(lv) {
  const rp = S.refPair;
  if (!rp) return;
  if (rp.until != null && S.progress > rp.until) { S.refPair = null; return; }
  if (rp.level != null && rp.level !== lv) return;
  const A = [rp.a.lat, rp.a.lng], B = [rp.b.lat, rp.b.lng];
  L.polyline([A, B], { color: '#8e24aa', weight: 4, opacity: 0.9, dashArray: '2 8', lineCap: 'round', interactive: false, pane: 'routePane' }).addTo(routeLayer);
  const mk = (p, html) => L.marker(p, { interactive: false, zIndexOffset: 600, icon: L.divIcon({ className: '', html, iconSize: null, iconAnchor: [-6, 12] }) }).addTo(routeLayer);
  for (const [p, lab, tag] of [[A, rp.a.label, rp.kind === 'pair' ? 'A' : '●'], [B, rp.b.label, rp.kind === 'pair' ? 'B' : '👀']]) {
    L.circleMarker(p, { radius: 6, color: '#8e24aa', weight: 3, fillColor: '#fff', fillOpacity: 1, interactive: false, pane: 'routePane' }).addTo(routeLayer);
    mk(p, `<div class="ref-mark">${tag} ${esc(lab)}</div>`);
  }
  if (rp.go != null) {
    const tip = offset(rp.from, rp.go, 18);
    L.polyline([[rp.from.lat, rp.from.lng], [tip.lat, tip.lng]], { color: '#188038', weight: 7, opacity: 0.95, interactive: false, pane: 'routePane' }).addTo(routeLayer);
    L.marker([tip.lat, tip.lng], { interactive: false, zIndexOffset: 650, icon: L.divIcon({ className: '', html: `<div class="ref-arrow" style="transform:rotate(${Math.round(rp.go)}deg)">▲</div>`, iconSize: [24, 24], iconAnchor: [12, 12] }) }).addTo(routeLayer);
  }
}
// 간판으로 위치를 잡은 뒤: 두 간판(또는 지금 자리와 간판)을 기준으로 갈 방향
function refFromSigns(pois, q, lv) {
  if (!pois.length) return;
  const go = S.route ? routeBearAt(S.progress) : null;
  if (pois.length >= 2) {
    let best = [pois[0], pois[1]], bd = -1;
    for (let i = 0; i < pois.length; i++) for (let j = i + 1; j < pois.length; j++) {
      const dd = distance(pois[i], pois[j]);
      if (dd > bd) { bd = dd; best = [pois[i], pois[j]]; }
    }
    const [A, B] = best;
    setRefPair({ kind: 'pair', level: lv, a: { lat: A.lat, lng: A.lng, label: poiLabel(A) }, b: { lat: B.lat, lng: B.lng, label: poiLabel(B) },
      from: q, facing: bd >= 3 ? bearing(A, B) : null, go, until: S.route ? S.progress + 30 : null });
  } else {
    const B = pois[0];
    const dd = distance(q, B);
    setRefPair({ kind: 'one', near: dd < 4, level: lv, a: { lat: q.lat, lng: q.lng, label: '지금 여기' }, b: { lat: B.lat, lng: B.lng, label: poiLabel(B) },
      from: q, facing: dd >= 4 ? bearing(q, B) : (S.route ? routeBearAt(S.progress, -10) : null), go, until: S.route ? S.progress + 30 : null });
  }
}
actions.cpNotYet = () => {
  hideBanner();
  toast('보이면 아래 안내를 눌러 주세요. 그때까지 점은 갈림길 앞에서 기다려요', 3500);
  updatePanel();
};
actions.cpPhoto = () => { hideBanner(); $('btnPhoto').click(); };
actions.cpSkip = () => { const cp = S.cp; hideBanner(); if (!cp) return; S.cpDone.add(cp.at); S.cp = null; drawRoute(); updatePanel(); };

actions.levelDone = () => {
  const st = S.holdAt;
  hideBanner();
  if (!st) return;
  const r = S.route;
  // 층 이동 구간이 끝나는 지점으로 건너뜀
  let i = r.segments.findIndex((sg) => r.cum[sg.i] >= st.at - 0.01);
  if (i < 0) i = 0;
  while (i < r.segments.length && (r.segments[i].edge.connector || r.segments[i].level !== st.toLevel)) i++;
  S.progress = i < r.segments.length ? r.cum[i] : r.total;
  S.holdAt = null;
  const pt = pointAt(r, S.progress);
  S.pos = { lat: pt.lat, lng: pt.lng };
  S.posLevel = st.toLevel;
  S.level = st.toLevel;
  markFix(true);
  trailFix(S.pos, S.posLevel);
  redrawAll();
};
// 점이 닿기 전에 사람이 먼저 계단·승강기 앞에 옴: 여기까지 거리 ÷ 걸음으로 보폭도 계산
actions.levelEarly = (d) => {
  const r = S.route;
  const st = r?.steps.find((x) => x.kind === 'level' && Math.abs(x.at - Number(d.at)) < 0.01);
  if (!st || S.holdAt) return;
  closeSheet();
  const pt0 = pointAt(r, st.at);
  strideFromFix(st.at, pt0, true);
  if (S.cp && S.cp.at <= st.at) { S.cpDone.add(S.cp.at); S.cp = null; }
  S.progress = st.at;
  S.holdAt = st;
  S.pos = { lat: pt0.lat, lng: pt0.lng };
  S.posSource = '층 이동하는 곳 확인';
  markFix(true);
  map.panTo([pt0.lat, pt0.lng]);
  redrawAll();
  showBanner(`<b>${esc(st.text)}</b><br>다 이동했으면 알려 주세요.<div class="row"><button class="primary" data-act="levelDone">${levelName(st.toLevel)} 도착</button><button data-act="levelNotYet">아직</button></div>`);
  if (S.sim) { if (S.sim.wait === 'earlyLevel' && Math.abs(S.sim.p - st.at) < 0.5) S.sim.wait = 'level'; simRender(); }
};
actions.levelNotYet = () => {
  hideBanner();
  // 계속 기다림: 배너를 다시 띄울 수 있게 작은 안내만
  toast('층 이동을 마치면 아래 안내를 눌러 확인해 주세요');
};
$('instruction').onclick = () => {
  if (S.cp) { showCheckpoint(S.cp); return; }
  if (S.holdAt) {
    showBanner(`<b>${esc(S.holdAt.text)}</b><div class="row"><button class="primary" data-act="levelDone">${levelName(S.holdAt.toLevel)} 도착</button><button data-act="levelNotYet">아직</button></div>`);
  } else if (S.route) {
    const c = S.route.conf || { share: 0, reasons: [] };
    const sure = Math.round((1 - c.share) * 100);
    const confHtml = `<div class="conf ${c.share > 0.25 ? 'low' : ''}"><b>경로 데이터: 확실 ${sure}%${c.share > 0.01 ? ` · 추정 ${100 - sure}%` : ''}</b>
      ${c.reasons.length ? `<div class="s">추정 이유: ${esc(c.reasons.join(', '))} (지도에 주황 점선)</div>` : '<div class="s">모든 구간이 층 정보가 있는 통로 데이터로 이어져요.</div>'}
      ${S.dest?.level == null ? '<div class="s">목적지 층은 추정이에요.</div>' : ''}
      ${S.pos && S.dest ? `<div class="s"><a href="${esc(G.googleDirectionsLink(S.pos, S.dest))}" target="_blank" rel="noopener">구글 길찾기로 비교하기</a> (지하 통로는 구글도 부정확할 수 있어요)</div>` : ''}</div>`;
    openSheet('경로 안내', `${confHtml}<ul class="list">${S.route.steps.map((st, i) => `<li><div class="t">${esc(st.text)}</div><div class="s">약 ${Math.max(1, Math.round(st.at / stride()))}걸음째 (${fmtDist(st.at)}) · ${levelName(st.level)}${st.kind === 'turn' && cpNo(st) && cpLandmarks(st).length ? `<div class="s">👀 갈림길 ${cpNo(st)}에서 볼 간판: ${cpLandmarks(st).map((lm, j) => `${cpNo(st)}-${j + 1} ${esc(landmarkText(lm))}`).join(', ')}</div>` : ''}${st.kind === 'turn' && !S.cpDone?.has(st.at) && st.at > S.progress - 1 && S.cp?.at !== st.at ? ` · <button class="linkBtn" data-act="cpEarly" data-i="${i}">이 갈림길에 왔어요</button>` : ''}${st.kind === 'level' && S.holdAt?.at !== st.at && st.at > S.progress + 1 ? ` · <button class="linkBtn" data-act="levelEarly" data-at="${st.at}">층 이동하는 곳에 왔어요</button>` : ''}</div></li>`).join('')}</ul>
      <div class="btns"><button class="btn" data-act="reroute">지금 위치에서 다시 계산</button><button class="btn danger" data-act="clearRoute">안내 끝내기</button></div>`);
  } else {
    const g = nextStepGuide();
    if (g?.act === 'menu') $('btnMenu').click();
    else if (g?.act === 'areas') showAreas();
    else if (g?.act === 'search') $('searchInput').focus();
    else if (g?.act === 'pick') $('btnPick').click();
    else if (g?.act === 'reroute') computeRoute();
  }
};
actions.reroute = () => { closeSheet(); computeRoute(); };
actions.clearRoute = () => { closeSheet(); simStop(); S.route = null; S.holdAt = null; S.cp = null; S.refPair = null; hideBanner(); redrawAll(); };

// 자유 모드: 방향 + 보폭으로 이동하고 가까운 통로에 붙임
let warnedNoHeading = false;
function stepFree(st) {
  const h = S.heading?.heading;
  if (h == null) {
    if (!warnedNoHeading) { toast('방향을 알 수 없어 걸음 수만 세고 있어요. 🧭 방향 맞추기를 해 주세요'); warnedNoHeading = true; }
    return;
  }
  let p = offset(S.pos, h, st);
  if (S.area) {
    const ne = nearestEdge(S.area, p, S.posLevel, { maxDist: 10 });
    if (ne && ne.edge.levels.includes(S.posLevel)) {
      // 통로 방향으로 붙이고, 통로 방향에 맞춰 자이로 기준을 살짝 보정
      const a = S.area.nodes.get(ne.edge.a), b = S.area.nodes.get(ne.edge.b);
      const eb = bearing(a, b);
      const along = Math.abs(angleDiff(h, eb)) < 90 ? eb : (eb + 180) % 360;
      if (Math.abs(angleDiff(h, along)) < 25) S.heading.nudge(along, 0.05);
      p = { lat: p.lat * 0.4 + ne.point.lat * 0.6, lng: p.lng * 0.4 + ne.point.lng * 0.6 };
    }
  }
  S.pos = p;
  S.posSource = '걸음·방향으로 추정';
}

// ───────── 목적지 사진·360° ─────────
$('btnDest').onclick = () => actions.destInfo();
$('stFloor').onclick = () => actions.myFloor();
$('stSteps').onclick = () => actions.strideSet();
$('stCal').onclick = () => actions.strideCal();
// 장소 사진 (Google 장소 사진). 이름과 좌표로 80m 안의 Google 장소를 찾아 그 사진을 보여 줌
async function loadPlacePhotos(box, d) {
  const key = S.settings.googleKey;
  try {
    let place = d.placeId ? d : null;
    if (!place) {
      place = await G.placeAt(key, d, d.name);
      if (place && place.dist > 80) place = null;
    }
    const photos = place ? await G.placePhotos(key, place) : [];
    if (!box?.isConnected) return;
    box.innerHTML = photos.length
      ? `<div class="photos">${photos.map((p) => `<figure><img src="${esc(p.url)}" loading="lazy" alt=""><figcaption>${p.credit ? `사진: ${esc(p.credit)}` : ''}</figcaption></figure>`).join('')}</div>`
      : '<p class="muted">Google에 등록된 사진을 찾지 못했어요.</p>';
  } catch (e) {
    if (box?.isConnected) box.innerHTML = `<p class="muted">사진을 불러오지 못했어요. 지하라 인터넷이 약할 수 있어요. (${esc(e.message)})</p>`;
  }
}

actions.destInfo = async () => {
  hideBanner();
  const d = S.dest;
  if (!d) return;
  const gm = G.googleMapsLink(d);
  const body = openSheet(d.name || '목적지', `
    <p class="muted">${d.level != null ? `층: ${levelName(d.level)}${d.levelFrom ? ` (${esc(d.levelFrom)})` : ''}` : '층 정보 없음'}${S.pos ? ` · 직선거리 ${fmtDist(distance(S.pos, d))}` : ''}</p>
    <div class="btns" style="display:flex;gap:6px;flex-wrap:wrap;margin-bottom:10px">
      <a class="btn" href="${esc(gm)}" target="_blank" rel="noopener">구글 지도에서 열기</a>
      ${S.pos ? `<a class="btn" href="${esc(G.googleDirectionsLink(S.pos, d))}" target="_blank" rel="noopener">구글 길찾기</a>` : ''}
    </div>
    <h3 style="font-size:15px;margin:8px 0">사진</h3><div id="destPhotos"><p class="muted"><span class="spinner"></span>불러오는 중…</p></div>
    <h3 style="font-size:15px;margin:14px 0 4px">목적지 근처 360° 둘러보기</h3><p class="muted" style="margin:0 0 4px">Google 거리뷰는 대부분 지상이나 가게 안에서 찍은 사진이에요. 지하 통로에는 거의 없어서, 가장 가까운 지상 사진이 나올 수 있어요.</p><div id="panoInfo" class="muted"><span class="spinner"></span>가까운 360° 사진을 찾는 중…</div><div id="pano"></div>`);
  const key = S.settings.googleKey;
  if (!key) {
    body.querySelector('#destPhotos').innerHTML = '<p class="muted">사진과 360° 보기는 Google API 키가 필요해요 (메뉴 → 설정). 위의 "구글 지도에서 열기"로도 볼 수 있어요.</p>';
    body.querySelector('#panoInfo').textContent = '';
    body.querySelector('#pano').remove();
    return;
  }
  loadPlacePhotos(body.querySelector('#destPhotos'), d);
  // 360°
  try {
    const pano = await G.findPanorama(key, d);
    const info = body.querySelector('#panoInfo');
    if (!info?.isConnected) return;
    if (!pano) {
      info.textContent = '근처에 360° 사진이 없어요. 위의 사진이나 "구글 지도에서 열기"로 확인해 주세요.';
      body.querySelector('#pano').remove();
      return;
    }
    info.innerHTML = `${pano.dist < 15 ? '목적지 바로 앞' : `목적지에서 ${fmtDist(pano.dist)} 떨어진 곳`}의 360° 사진${pano.description ? ` · ${esc(pano.description)}` : ''}. 손가락으로 돌려 보세요${pano.dist >= 15 ? ' (처음 화면은 목적지 쪽을 향해요)' : ''}.`;
    await G.showPanorama(key, body.querySelector('#pano'), pano);
  } catch (e) {
    const info = body.querySelector('#panoInfo');
    if (info?.isConnected) info.textContent = `360° 사진을 불러오지 못했어요: ${e.message}`;
  }
};

// ───────── 지역 지도 받기 ─────────
function bboxFromMap() {
  const b = map.getBounds();
  return { s: b.getSouth(), w: b.getWest(), n: b.getNorth(), e: b.getEast() };
}
function areaKeyOf(b) {
  return [b.s, b.w, b.n, b.e].map((x) => x.toFixed(4)).join(',');
}
const MAX_AREA_DIAG = 5500; // m. 이보다 넓으면 데이터가 너무 커짐
let downloadCtl = null;
// 받아 둔 지역 요약(데이터 없이 범위만) — 겹침 확인·자동 전환용으로 메모리에 들고 있음
async function refreshAreaMetas() {
  try {
    const list = await areaStore.list();
    S.areaMetas = list.map((a) => ({ key: a.key, name: a.name, savedAt: a.savedAt, bbox: a.data?.bbox, pois: a.data?.stats?.pois, bytes: approxBytes(a.data) }))
      .filter((a) => a.bbox)
      .sort((a, b) => b.savedAt - a.savedAt);
  } catch (e) {
    console.warn(e);
    S.areaMetas = S.areaMetas || [];
  }
  return S.areaMetas;
}
async function loadAreaKey(key, { fit = true } = {}) {
  const rec = await areaStore.get(key);
  if (!rec) return null;
  const area = deserializeArea(rec.data);
  lastArea.set(key);
  useArea(area, key);
  if (fit) { const b = area.bbox; map.fitBounds([[b.s, b.w], [b.n, b.e]]); }
  return rec;
}
const fmtDate = (t) => new Date(t).toLocaleString('ko-KR', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });

async function downloadArea(force = false) {
  const b = bboxFromMap();
  const diag = distance({ lat: b.s, lng: b.w }, { lat: b.n, lng: b.e });
  if (diag > MAX_AREA_DIAG) { toast(`범위가 너무 넓어요. 지도를 조금 확대해서 다시 눌러 주세요 (대각선 ${MAX_AREA_DIAG / 1000}km 이하, 지금 ${(diag / 1000).toFixed(1)}km)`, 4500); return; }
  if (diag < 150) { toast('범위가 너무 좁아요. 조금 축소해 주세요'); return; }
  // 이미 받은 지역과 겹치면 다시 받지 않음
  if (!force) {
    const cov = coverage(await refreshAreaMetas(), b);
    if (cov.frac >= 0.9 || cov.union >= 0.95) {
      const r = cov.best;
      const single = cov.frac >= 0.9;
      if (single && r.key !== S.areaKey) await loadAreaKey(r.key, { fit: false });
      openSheet('이미 받은 지역이에요', `<p>지금 화면은 ${single ? `받아 둔 <b>${esc(r.name)}</b> (${fmtDate(r.savedAt)})에 들어 있어서 다시 받지 않았어요. 그 지도를 쓰고 있어요.` : '받아 둔 지도 여러 개에 이미 들어 있어서 다시 받지 않았어요. 지도를 옮기면 그 자리의 받은 지도로 저절로 바뀌어요.'}</p>
        <div class="btns"><button class="btn" data-act="areas">받은 지도 목록</button><button class="btn" data-act="downloadForce">그래도 새로 받기</button></div>
        <p class="muted">새로 받으면 최신 데이터로 바뀌고, 새 범위 안에 통째로 들어가는 예전 지도는 저절로 지워져요.</p>`);
      return;
    }
  }
  const tiles = splitBBox(b).length;
  const body = openSheet('이 지역 지도 받기', `<p id="dlMsg"><span class="spinner"></span>OpenStreetMap에서 통로·층·가게 정보를 받는 중…</p>
    <div class="muted" id="dlProg">범위 대각선 ${(diag / 1000).toFixed(1)}km · ${tiles}칸으로 나눠 받아요 (칸당 10~60초)</div>
    <div style="height:8px;background:#f1f3f4;border-radius:4px;margin:10px 0"><div id="dlBar" style="height:8px;width:0;background:#1a73e8;border-radius:4px;transition:width .3s"></div></div>
    <div class="btns"><button class="btn danger" data-act="cancelDownload">중단</button></div>`);
  downloadCtl = new AbortController();
  try { await navigator.storage?.persist?.(); } catch { /* 지원 안 함 */ }
  try {
    const json = await fetchAreaTiled(b, {
      signal: downloadCtl.signal,
      onProgress: ({ done, total, elements, split }) => {
        const prog = body.querySelector('#dlProg');
        const bar = body.querySelector('#dlBar');
        if (prog) prog.textContent = `${done}/${total}칸 받음 · 항목 ${elements.toLocaleString()}개${split ? ' · 자료가 많아 칸을 더 잘게 나눴어요' : ''}`;
        if (bar) bar.style.width = `${Math.round((done / total) * 100)}%`;
      },
    });
    const msg = body.querySelector('#dlMsg');
    if (msg) msg.innerHTML = '<span class="spinner"></span>받은 데이터를 정리·저장하는 중…';
    await new Promise((r) => setTimeout(r, 30)); // 화면 갱신
    const area = buildArea(json, b);
    const st = area.pois.filter((p) => p.type === '역');
    const center = map.getCenter();
    const nearSt = st.sort((x, y) => distance(center, x) - distance(center, y))[0];
    const name = nearSt ? `${poiLabel(nearSt)} 주변` : `지역 ${center.lat.toFixed(3)}, ${center.lng.toFixed(3)}`;
    const key = areaKeyOf(b);
    let saved = true;
    let removed = [];
    try {
      await areaStore.put(key, name, serializeArea(area));
      lastArea.set(key);
      // 새 범위 안에 통째로 들어가는 예전 지도는 지워 중복을 없앰
      removed = supersededBy(await refreshAreaMetas(), b, key);
      for (const r of removed) await areaStore.del(r.key);
      if (removed.length) await refreshAreaMetas();
    } catch (e) {
      saved = false;
      console.warn(e);
    }
    useArea(area, key);
    body.innerHTML = `<p><b>${esc(name)}</b> ${saved ? '저장 완료 (오프라인에서도 사용 가능)' : '— 지금은 쓸 수 있지만 휴대폰에 저장하지 못했어요 (저장 공간 부족). 받아 둔 지역을 몇 개 지우거나 범위를 줄여 주세요.'}</p>
      ${removed.length ? `<p class="muted">새 범위 안에 들어가는 예전 지도 ${removed.length}개(${removed.map((r) => esc(r.name)).join(', ')})는 지웠어요.</p>` : ''}
      <p class="muted">통로 ${area.stats.edges.toLocaleString()}구간 · 장소 ${area.stats.pois.toLocaleString()}곳 · 층 ${area.levels.map(levelName).join(', ')}</p>
      ${ugSummaryHtml(area).html}`;
  } catch (e) {
    const aborted = downloadCtl?.signal.aborted;
    body.innerHTML = aborted
      ? '<p>받기를 중단했어요.</p>'
      : `<p>지도를 받지 못했어요.</p><p class="muted">${esc(e.message)}</p><p class="muted">지도 자료는 무료 공용 서버(OpenStreetMap Overpass)에서 받는데, 요즘 붐비거나 막는 일이 잦아요. 잠시 뒤 다시 하거나, 지도를 조금 확대해 범위를 줄여 보세요. 지하에서는 인터넷이 약할 수 있으니 지상에서 받아 두세요.</p>
        <div class="btns"><button class="btn primary" data-act="download">다시 받기</button></div>`;
  } finally {
    downloadCtl = null;
  }
}
actions.cancelDownload = () => downloadCtl?.abort();
function useArea(area, key) {
  S.area = area;
  S.areaKey = key;
  if (!S.pos && area.levels.includes(-1)) S.level = -1; // 이 앱은 지하용: 처음엔 B1을 보여 줌
  else if (!area.levels.includes(S.level)) S.level = area.levels.includes(-1) ? -1 : area.levels[0];
  if (S.dest && S.pos) computeRoute(true);
  redrawAll();
}
async function showAreas() {
  const list = await refreshAreaMetas();
  const total = list.reduce((t, a) => t + (a.bytes || 0), 0);
  const kmOf = (b) => `${(distance({ lat: b.s, lng: b.w }, { lat: b.s, lng: b.e }) / 1000).toFixed(1)}×${(distance({ lat: b.s, lng: b.w }, { lat: b.n, lng: b.w }) / 1000).toFixed(1)}km`;
  openSheet('받은 지도', list.length ? `<p class="muted">${list.length}개 · 약 ${fmtBytes(total)} · 이 휴대폰에 저장돼 있어 앱을 다시 열어도 다시 받을 필요 없어요.</p>
    <ul class="list">${list.map((a) => `<li><div class="t">${esc(a.name)}${a.key === S.areaKey ? '<span class="badge">사용 중</span>' : ''}</div>
    <div class="s">${fmtDate(a.savedAt)} 받음 · ${kmOf(a.bbox)} · 장소 ${a.pois?.toLocaleString() ?? '?'}곳 · 약 ${fmtBytes(a.bytes)}</div>
    <div class="btns">${a.key === S.areaKey ? '' : `<button class="btn primary" data-act="loadArea" data-key="${esc(a.key)}">불러오기</button>`}<button class="btn" data-act="areaShow" data-key="${esc(a.key)}">범위 보기</button><button class="btn danger" data-act="delArea" data-key="${esc(a.key)}">삭제</button></div></li>`).join('')}</ul>
    <div class="btns"><button class="btn danger" data-act="delAllAreas">모두 삭제</button></div>`
    : '<p class="muted">아직 받은 지도가 없어요. 메뉴 → "지금 화면 받기"로 받아 주세요.</p>');
}
actions.loadArea = async (d) => {
  closeSheet();
  await loadAreaKey(d.key);
};
let areaRect = null;
actions.areaShow = (d) => {
  const a = (S.areaMetas || []).find((x) => x.key === d.key);
  if (!a) return;
  closeSheet();
  const b = a.bbox;
  if (areaRect) areaRect.remove();
  areaRect = L.rectangle([[b.s, b.w], [b.n, b.e]], { color: '#1a73e8', weight: 3, fill: true, fillOpacity: 0.08, dashArray: '8 6', interactive: false }).addTo(map);
  map.fitBounds([[b.s, b.w], [b.n, b.e]]);
  toast(`「${a.name}」 범위예요`, 3000);
  setTimeout(() => { areaRect?.remove(); areaRect = null; }, 6000);
};
function dropCurrentArea() {
  S.area = null; S.areaKey = null; S.route = null; S.holdAt = null;
  hideBanner();
  redrawAll();
}
actions.delArea = async (d) => {
  const a = (S.areaMetas || []).find((x) => x.key === d.key);
  if (!confirm(`「${a?.name || '이 지역'}」 지도를 지울까요? 다시 쓰려면 새로 받아야 해요.`)) return;
  await areaStore.del(d.key);
  if (lastArea.get() === d.key) localStorage.removeItem('ugnav.lastArea');
  if (d.key === S.areaKey) dropCurrentArea();
  showAreas();
};
actions.delAllAreas = async () => {
  if (!confirm('받은 지도를 모두 지울까요?')) return;
  for (const a of S.areaMetas || []) await areaStore.del(a.key);
  localStorage.removeItem('ugnav.lastArea');
  dropCurrentArea();
  showAreas();
};

// 지도를 옮겨 지금 지도 밖으로 나가면, 그 자리를 담은 받은 지도로 저절로 바꿈(다시 받지 않도록)
let switching = false;
map.on('moveend', async () => {
  if (switching || downloadCtl || S.route || !S.areaMetas?.length) return;
  const c = map.getCenter();
  const p = { lat: c.lat, lng: c.lng };
  if (S.area && inBBox(S.area.bbox, p)) return;
  const r = S.areaMetas.find((a) => a.key !== S.areaKey && inBBox(a.bbox, p));
  if (!r) return;
  switching = true;
  try {
    if (await loadAreaKey(r.key, { fit: false })) toast(`받아 둔 「${r.name}」 지도로 바꿨어요`, 2500);
  } finally { switching = false; }
});

// ───────── 지하 통로 데이터 확인 ─────────
function ugSummaryHtml(area) {
  const rep = undergroundReport(area);
  const d = describeUnderground(rep, levelName);
  return { rep, html: `<p class="${d.level === 'ok' ? '' : 'warnText'}">${d.level === 'ok' ? '✅' : '⚠️'} ${esc(d.text)}</p>` };
}
actions.ugReport = () => {
  if (!S.area) { toast('먼저 메뉴 → "이 지역 지도 받기"를 해 주세요'); return; }
  const { rep, html } = ugSummaryHtml(S.area);
  const top = rep.components.slice(0, 6);
  openSheet('지하 통로 확인', `${html}
    ${top.length ? `<ul class="list">${top.map((c, i) => `<li><div class="t">덩어리 ${i + 1}: ${fmtDist(c.lenM)}</div><div class="s">${[...c.levels].sort((a, b) => b - a).map(levelName).join('·')}</div>${c.center ? `<div class="btns"><button class="btn" data-act="ugJump" data-lat="${c.center.lat}" data-lng="${c.center.lng}" data-lv="${Math.max(...c.levels)}">지도에서 보기</button></div>` : ''}</li>`).join('')}</ul>` : ''}
    <p class="muted">덩어리끼리는 지하로 이어져 있지 않아요. 경로가 덩어리 사이를 지나면 계단으로 올라가 바깥 길로 이어져요. 데이터는 OpenStreetMap 그대로예요.</p>`);
};
actions.ugJump = (d) => { closeSheet(); S.level = Number(d.lv); map.setView([Number(d.lat), Number(d.lng)], 17); redrawAll(); };

// ───────── 메뉴·설정 ─────────
function trailSummary() {
  const t = S.trail;
  const f = (k) => `${TRAIL_STYLE[k].name} ${fmtDist(trailLen(t[k]))}`;
  const parts = [f('app'), f('pdr')];
  if (t.gps.length) parts.push(f('gps'));
  let gap = '';
  const lg = t.gps[t.gps.length - 1], lp = t.pdr[t.pdr.length - 1];
  if (lg && lp && Math.abs(lg.t - lp.t) < 60000) gap = ` · 지금 GPS와 걸음+방위계 차이 ${fmtDist(distance(lg, lp))}`;
  return `경로가 있든 없든 걸음 추적 중 지나온 길을 그려요. 청록 실선 = 앱 위치, 갈색 점선 = 걸음 수와 방위계만으로 이은 길, 분홍 = GPS(밖에서만). ${parts.join(' · ')}${gap}`;
}
actions.trailToggle = () => {
  S.settings.showTrail = !S.settings.showTrail;
  saveSettings(S.settings);
  drawTrail();
  renderLegend();
  $('btnMenu').click();
  toast(S.settings.showTrail ? '걸어온 길을 지도에 보여 줘요' : '걸어온 길을 숨겼어요');
};
actions.trailFit = () => {
  const pts = [...S.trail.app, ...S.trail.pdr, ...S.trail.gps].filter((q) => q.lv === S.level || S.level >= 0 && S.trail.gps.includes(q));
  if (pts.length < 2) { toast('이 층에 그릴 걸어온 길이 아직 없어요'); return; }
  closeSheet();
  if (!S.settings.showTrail) { S.settings.showTrail = true; saveSettings(S.settings); }
  drawTrail();
  map.fitBounds(L.latLngBounds(pts.map((q) => [q.lat, q.lng])), { padding: [40, 40] });
};
actions.trailClear = () => {
  if (!confirm('걸어온 길 기록(앱 위치·걸음+방위계·GPS)을 모두 지울까요?')) return;
  S.trail = { app: [], pdr: [], gps: [] };
  S.pdrPos = null;
  try { localStorage.removeItem(TRAIL_KEY); } catch { /* 무시 */ }
  drawTrail();
  closeSheet();
  toast('걸어온 길을 지웠어요');
};
const PLACES = [
  ['우메다 (梅田) 지하상가', 34.7025, 135.4980],
  ['난바 (難波) 난바워크', 34.6662, 135.5020],
  ['신사이바시 크리스타 나가호리', 34.6738, 135.5008],
  ['텐노지 (天王寺) 아베치카', 34.6462, 135.5140],
  ['교토역 포르타', 34.9856, 135.7590],
  ['도쿄역 야에스 지하가', 35.6805, 139.7695],
  ['신주쿠역 지하', 35.6905, 139.7000],
  ['서울 코엑스몰', 37.5116, 127.0594],
  ['서울 강남역 지하상가', 37.4979, 127.0276],
];
$('btnMenu').onclick = () => {
  openSheet('메뉴', `
    <ul class="list">
      <li><div class="t">최근 경로</div><div class="s">찾아 본 경로를 눌러 다시 불러와요 (위쪽 🕘 버튼과 같아요).</div>
        <div class="btns"><button class="btn" data-act="history">최근 경로 보기 (${routeHistory.list().length})</button></div></li>
      <li><div class="t">이 지역 지도 받기</div><div class="s">지금 화면 범위의 통로·층·가게 정보를 받아 저장해요. 지하로 내려가기 전에 지상에서 해 두세요.</div>
        <div class="btns"><button class="btn primary" data-act="download">지금 화면 받기</button><button class="btn" data-act="areas">받은 지도 목록 (${(S.areaMetas || []).length})</button></div>
        <div class="s">이미 받은 범위면 다시 받지 않고 받아 둔 지도를 써요.</div></li>
      <li><div class="t">지하 통로 확인</div><div class="s">받아 둔 지역에 지하 통로 데이터가 얼마나 있고, 이어져 있는지 봐요.</div>
        <div class="btns"><button class="btn" data-act="ugReport">확인하기</button></div></li>
      <li><div class="t">지도 이동</div><div class="chips">${PLACES.map((p, i) => `<button class="chip" data-act="jump" data-i="${i}">${esc(p[0])}</button>`).join('')}</div></li>
      <li><div class="t">지상에서 GPS로 시작 (선택)</div><div class="s">밖에 있을 때만 쓸모 있어요. 지하에서는 간판 사진이나 지도 찍기를 쓰세요.</div>
        <div class="btns"><button class="btn" data-act="gps">GPS로 위치 잡기 (◎ 버튼과 같음)</button></div></li>
      <li><div class="t">보폭 · 지금 ${stride().toFixed(2)}m (${strideSourceText()})</div><div class="s">걸음 수로 위치를 셀 때 쓰는 한 걸음 길이예요. 숫자로 직접 정하거나, GPS가 잘 잡히는 밖에서 100m 이상 걸어 배우게 할 수 있어요.${(S.settings.strideSamples || []).length ? ` GPS로 ${S.settings.strideSamples.length}번 학습했어요.` : ''}</div>
        <div class="btns"><button class="btn primary" data-act="strideSet">직접 정하기</button><button class="btn" data-act="strideCal">GPS로 맞추기 (지상)</button></div></li>
      ${strideCal || S.tracking ? `<li><div class="t">🌙 주머니 모드</div><div class="s">${strideCal ? '보폭 측정' : '걸음 추적'} 중에 화면을 켠 채 까맣게 덮어요 (화면이 꺼지면 걸음을 못 세요). 두 번 두드리면 돌아와요</div><div class="btns"><button class="btn" data-act="pocketOn">켜기</button></div></li>` : ''}
      <li><div class="t">🧭 실시간 나침반</div><div class="s">화면 위 왼쪽에 작은 나침반을 늘 보여 줘요 (빨간 N이 진북, 위 삼각형이 휴대폰이 향한 쪽). 테두리 초록 = 나침반 믿을 만함, 파랑 = GPS로 보정, 주황 = 간섭이 있어 자이로만. 누르면 방향 맞추기.</div><div class="btns"><button class="btn" data-act="compassToggle">${S.settings.showCompass ? '끄기' : '켜기'}</button></div></li>
      <li><div class="t">👣 걸어온 길</div><div class="s">${trailSummary()}</div><div class="btns"><button class="btn" data-act="trailToggle">${S.settings.showTrail ? '지도에서 숨기기' : '지도에 보이기'}</button><button class="btn" data-act="trailFit">전체 보기</button><button class="btn danger" data-act="trailClear">지우기</button></div></li>
      <li><div class="t">🧪 시뮬레이션 (걷지 않고 시험)</div><div class="s">만든 경로를 가상으로 걸어 봐요. 갈림길 카드·간판 고르기·층 이동·보폭 계산을 집에서 시험할 수 있어요</div><div class="btns"><button class="btn" data-act="simStart">${S.sim ? '시뮬레이션 끝내기' : '시작'}</button></div></li>
      <li><div class="t">설정</div><div class="s">API 키, 키·보폭, 계단 피하기, 배경지도</div><div class="btns"><button class="btn" data-act="settings">설정 열기</button></div></li>
    </ul>
    <p class="muted">지도 데이터 © OpenStreetMap 기여자 · 사진/360° © Google 및 촬영자 · 앱 버전 ${APP_VERSION}</p>`);
};
actions.download = () => { closeSheet(); setTimeout(() => downloadArea(false), 50); };
actions.downloadForce = () => { closeSheet(); setTimeout(() => downloadArea(true), 50); };
actions.areas = () => showAreas();
actions.jump = (d) => { const p = PLACES[Number(d.i)]; closeSheet(); map.setView([p[1], p[2]], 17); toast('지도를 옮겼어요. 메뉴 → "지금 화면 받기"로 이 지역 데이터를 받아 주세요', 4000); };
// ───────── GPS (지상에서만 쓸모 있음) ─────────
function gpsErrText(e) {
  if (!navigator.geolocation) return '이 기기·브라우저에서는 GPS를 쓸 수 없어요.';
  if (e?.code === 1) return '위치 권한이 꺼져 있어요. 아이폰 설정 → 개인정보 보호 및 보안 → 위치 서비스를 켜고, 그 안의 "Safari 웹 사이트"를 "앱을 사용하는 동안"으로, "정확한 위치"를 켜 주세요. 그래도 안 되면 Safari 주소창 왼쪽 "가가" → 웹 사이트 설정 → 위치 → 허용으로 바꿔 주세요.';
  if (e?.code === 3) return '시간 안에 GPS가 안 잡혔어요. 하늘이 보이는 곳에서 다시 해 보세요 (건물 안·지하에서는 잘 안 잡혀요).';
  return 'GPS 위치를 찾지 못했어요. 하늘이 보이는 곳에서 다시 해 보세요 (건물 안·지하에서는 잘 안 잡혀요).';
}
// 20초까지 받아 보며 가장 정확한 값을 고름 (15m 안이면 바로 끝). 정확도 높은 모드가 안 되면 일반 모드로 한 번 더.
let gpsJob = null;
function getGpsFix(onProgress) {
  return new Promise((resolve, reject) => {
    if (!navigator.geolocation) { reject({ code: 0 }); return; }
    let best = null, done = false, wid = null, timer = null;
    const finish = (fn, v) => {
      if (done) return;
      done = true;
      if (wid != null) navigator.geolocation.clearWatch(wid);
      clearTimeout(timer);
      gpsJob = null;
      fn(v);
    };
    gpsJob = { cancel: () => finish(reject, { code: -1 }) };
    const low = () => navigator.geolocation.getCurrentPosition(
      (p) => finish(resolve, p),
      (e) => finish(reject, e),
      { enableHighAccuracy: false, maximumAge: 120000, timeout: 10000 },
    );
    wid = navigator.geolocation.watchPosition(
      (p) => {
        if (!best || p.coords.accuracy < best.coords.accuracy) best = p;
        onProgress?.(best);
        if (best.coords.accuracy <= 15) finish(resolve, best);
      },
      (e) => {
        if (e.code === 1) { finish(reject, e); return; }
        if (best) { finish(resolve, best); return; }
        if (wid != null) { navigator.geolocation.clearWatch(wid); wid = null; }
        clearTimeout(timer);
        low();
      },
      { enableHighAccuracy: true, maximumAge: 0, timeout: 20000 },
    );
    timer = setTimeout(() => {
      if (best) finish(resolve, best);
      else { if (wid != null) { navigator.geolocation.clearWatch(wid); wid = null; } low(); }
    }, 20000);
  });
}
actions.gpsCancel = () => { gpsJob?.cancel(); hideBanner(); };
actions.gps = async () => {
  closeSheet();
  if (!navigator.geolocation) { toast(gpsErrText(), 5000); return; }
  if (gpsJob) return;
  showBanner(`<b>📡 GPS 위치를 찾는 중…</b><div class="bsub" id="gpsMsg">하늘이 보이는 곳이면 몇 초면 돼요 (최대 20초)</div><div class="row"><button data-act="gpsCancel">취소</button></div>`);
  let p;
  try {
    p = await getGpsFix((b) => { const m = $('gpsMsg'); if (m) m.textContent = `지금 오차 ±${Math.round(b.coords.accuracy)}m · 더 정확해지길 기다리는 중`; });
  } catch (e) {
    if (e?.code === -1) return;
    showBanner(`<b>GPS가 안 잡혔어요</b><div class="bsub">${esc(gpsErrText(e))}</div><div class="row"><button class="primary" data-act="gps">다시 해 보기</button><button data-act="bannerClose">닫기</button></div>`);
    return;
  }
  const q = { lat: p.coords.latitude, lng: p.coords.longitude };
  const acc = Math.round(p.coords.accuracy);
  S.gpsPending = { ...q, acc };
  if (acc > 60) {
    showBanner(`<b>GPS 오차가 커요 (±${acc}m)</b><div class="bsub">건물 안이나 지하일 수 있어요. 이 위치를 1F로 쓸까요?</div><div class="row"><button class="primary" data-act="gpsUse">이 위치로</button><button data-act="gps">다시 찾기</button><button data-act="bannerClose">취소</button></div>`);
    map.setView([q.lat, q.lng], Math.max(map.getZoom(), 17));
    return;
  }
  actions.gpsUse();
};
actions.gpsUse = () => {
  const g = S.gpsPending;
  hideBanner();
  if (!g) return;
  S.gpsPending = null;
  setPosition({ lat: g.lat, lng: g.lng }, 0, `GPS (±${g.acc}m)`);
  const covered = (S.area && inBBox(S.area.bbox, g)) || (S.areaMetas || []).some((a) => inBBox(a.bbox, g));
  if (!covered) {
    showBanner(`<b>📍 GPS로 위치를 잡았어요 (±${g.acc}m, 1F)</b><div class="bsub">여기는 받아 둔 지도 밖이에요. 이 주변 지도를 받으면 길찾기를 할 수 있어요.</div><div class="row"><button class="primary" data-act="gpsDownload">이 화면 지도 받기</button><button data-act="bannerClose">닫기</button></div>`);
  } else toast(`📍 GPS로 위치를 잡았어요 (±${g.acc}m, 1F)`, 3500);
};
actions.bannerClose = () => hideBanner();
actions.gpsDownload = () => { hideBanner(); actions.download(); };
// ───────── 보폭 직접 정하기 ─────────
function strideSourceText() {
  const s = S.settings;
  if (!(s.strideM > 0.3)) return `키 ${s.heightCm || 170}cm로 계산`;
  return { manual: '직접 정함', gps: 'GPS로 학습', auto: '확인 지점 사이 거리 ÷ 걸음으로 계산' }[s.strideSource] || '저장된 값';
}
actions.strideSet = () => {
  const s = S.settings;
  const v = stride().toFixed(2);
  openSheet('보폭 직접 정하기', `<form class="form" id="strideForm">
    <p class="muted" style="margin-top:0">지금 보폭 <b>${v}m</b> · ${esc(strideSourceText())}</p>
    <label>그동안 걸어온 보폭</label>
    ${strideHistSvg(s.strideHistory)}
    <label>한 걸음 길이 (m)</label>
    <div class="stepper">
      <button type="button" class="btn" data-act="strideNudge" data-d="-0.05">−5cm</button>
      <button type="button" class="btn" data-act="strideNudge" data-d="-0.01">−1cm</button>
      <input type="number" name="strideM" id="strideInput" value="${v}" step="0.01" min="0.3" max="1.2" inputmode="decimal">
      <button type="button" class="btn" data-act="strideNudge" data-d="0.01">+1cm</button>
      <button type="button" class="btn" data-act="strideNudge" data-d="0.05">+5cm</button>
    </div>
    <div class="help">보통 어른은 0.6~0.8m. 걸음 추적 때 점이 실제보다 앞서 가면 줄이고, 뒤처지면 늘려 주세요.</div>
    <label>또는 거리와 걸음 수로 계산</label>
    <div class="stepper">
      <input type="number" id="strideDist" placeholder="거리 m" min="1" inputmode="decimal">
      <span class="muted">m를</span>
      <input type="number" id="strideSteps" placeholder="걸음" min="1" inputmode="numeric">
      <span class="muted">걸음</span>
      <button type="button" class="btn" data-act="strideCompute">계산</button>
    </div>
    <div class="help">예: 승강장 표시, 보도블록 줄 수처럼 길이를 아는 곳을 세며 걸어 보세요. 20m 이상이면 더 정확해요.${S.steps ? ` 걸음 추적이 센 걸음: 지금까지 ${S.steps}걸음.` : ''}</div>
    <label class="check"><input type="checkbox" name="autoCalibrateStride" ${s.autoCalibrateStride ? 'checked' : ''}> 걸으면서 자동 계산 (간판·갈림길로 위치를 확인할 때마다, 지난 확인 지점과의 거리 ÷ 그 사이 걸음 수. 끄면 이 값을 그대로 써요)</label>
    ${s.strideLog?.length ? `<div class="help"><b>최근 계산</b> (최근 ${s.strideLog.length}구간을 합쳐 씀)<br>${s.strideLog.map((e) => `${e.d}m ÷ ${e.n}걸음 = ${(e.d / e.n).toFixed(2)}m (${esc(e.how === '경로' ? '경로를 따라 잰 거리' : '직선거리')})`).join('<br>')}<br>합계 ${Math.round(s.strideLog.reduce((x, e) => x + e.d, 0))}m ÷ ${s.strideLog.reduce((x, e) => x + e.n, 0)}걸음</div>` : ''}
    <div class="btns" style="display:flex;gap:6px;margin-top:14px;flex-wrap:wrap">
      <button class="btn primary" type="submit">저장</button>
      <button class="btn" type="button" data-act="strideCal">GPS로 맞추기 (지상)</button>
      ${s.strideM > 0.3 ? '<button class="btn" type="button" data-act="strideReset">키로 계산하기로 되돌리기</button>' : ''}
    </div>
    <p class="help">나중에 GPS로 맞추면 그 값으로 바뀌고, GPS로 맞춘 뒤에도 여기서 다시 직접 정할 수 있어요.</p>
  </form>`);
};
actions.strideNudge = (d) => {
  const el = document.getElementById('strideInput');
  if (!el) return;
  const v = Math.min(1.2, Math.max(0.3, (Number(el.value) || stride()) + Number(d.d)));
  el.value = v.toFixed(2);
};
actions.strideCompute = () => {
  const dist = Number(document.getElementById('strideDist')?.value);
  const n = Number(document.getElementById('strideSteps')?.value);
  if (!(dist > 0 && n > 0)) { toast('거리(m)와 걸음 수를 모두 넣어 주세요'); return; }
  const v = dist / n;
  if (v < 0.3 || v > 1.2) { toast(`${v.toFixed(2)}m는 보폭으로 너무 ${v < 0.3 ? '짧아요' : '길어요'}. 숫자를 확인해 주세요`); return; }
  document.getElementById('strideInput').value = v.toFixed(2);
  toast(`보폭 ${v.toFixed(2)}m로 계산했어요. 저장을 눌러 주세요`);
};
actions.strideReset = () => {
  S.settings.strideM = 0;
  S.settings.strideSource = '';
  S.settings.strideLog = []; // 새 기준: 지난 계산 기록은 버림
  saveSettings(S.settings);
  updatePanel();
  toast(`키로 계산한 보폭 ${stride().toFixed(2)}m를 써요`);
  actions.strideSet();
};
document.addEventListener('submit', (e) => {
  if (e.target.id !== 'strideForm') return;
  e.preventDefault();
  const f = new FormData(e.target);
  const v = Number(f.get('strideM'));
  if (!(v >= 0.3 && v <= 1.2)) { toast('보폭은 0.30~1.20m 사이로 넣어 주세요'); return; }
  S.settings.strideM = Math.round(v * 100) / 100;
  S.settings.strideSource = 'manual';
  pushStrideHist({ src: 'manual', s: S.settings.strideM });
  S.settings.strideLog = []; // 새 기준: 지난 계산 기록은 버림
  S.settings.autoCalibrateStride = f.get('autoCalibrateStride') === 'on';
  saveSettings(S.settings);
  if (S.pos) markFix(!!S.route); // 새 보폭부터 다시 셈
  closeSheet();
  updatePanel();
  toast(`보폭을 ${S.settings.strideM.toFixed(2)}m로 정했어요${S.settings.autoCalibrateStride ? '' : ' (자동 보정 꺼짐)'}`);
});

// ───────── 지상에서 GPS로 보폭 학습 ─────────
actions.strideCal = () => {
  const n = (S.settings.strideSamples || []).length;
  if (strideCal) {
    openSheet('지상에서 보폭 재는 중', `<div id="calBox"></div>
      <div class="btns"><button class="btn primary" data-act="pocketOn">🌙 주머니 모드</button><button class="btn" data-act="closeSheet">닫기 (계속 재요)</button><button class="btn" data-act="strideCalStop">측정 끝내기</button></div>
      <p class="muted">주머니 모드: 화면을 켠 채 까맣게 덮어요. 화면이 꺼지면 아이폰이 걸음 센서와 GPS를 멈추기 때문이에요. 두 번 두드리면 돌아와요.</p>
      <label>그동안 걸어온 보폭</label><div id="calHist">${strideHistSvg(S.settings.strideHistory)}</div>`);
    renderCal();
    return;
  }
  openSheet('지상에서 보폭 맞추기', `
    <p>GPS가 잘 잡히는 <b>밖</b>에서, 지하에서 쓸 때처럼 휴대폰을 손에 들고 평소 걸음으로 걸어 주세요. <b>켜 둔 동안 계속</b> 재고, <b>100m마다</b> 그 구간 보폭을 기록해 앱 보폭(최근 5구간을 거리로 가중 평균)을 고쳐요. 이 창을 닫아도 계속 재고, 아래 상태줄의 📏를 누르면 다시 볼 수 있어요.</p>
    <p class="muted">화면이 꺼지면 걸음 센서가 멈춰서 화면은 켜 둔 채로 있게 해요. 지금 보폭 ${stride().toFixed(2)}m (${strideSourceText()})${n ? ` · GPS로 ${n}구간 학습` : ''}</p>
    <div id="calBox"></div>
    <div class="btns">
      <button class="btn primary" data-act="strideCalStart">측정 시작</button>
      <button class="btn" data-act="strideSet">숫자로 직접 정하기</button>
      ${n ? '<button class="btn danger" data-act="strideCalClear">GPS 학습 기록 지우기</button>' : ''}
    </div>
    <label>그동안 걸어온 보폭</label><div id="calHist">${strideHistSvg(S.settings.strideHistory)}</div>`);
};
// ───────── 주머니 모드: 화면을 켠 채 까맣게 덮음 (화면이 꺼지면 아이폰이 걸음 센서·GPS를 멈추므로) ─────────
let pocket = null;
function pocketText() {
  if (strideCal) return `📏 보폭 재는 중 · ${Math.round(strideCal.cal.dist)}m${strideCal.cal.stride ? ` · ${strideCal.cal.stride.toFixed(2)}m` : ''}`;
  if (S.tracking) return `👣 걸음 추적 중 · ${S.steps}걸음`;
  return '';
}
actions.pocketOn = async () => {
  if (!strideCal && !S.tracking) { toast('보폭 측정이나 걸음 추적 중에 쓸 수 있어요'); return; }
  closeSheet();
  hideBanner();
  const lock = strideCal ? strideCal.wakeLock : S.wakeLock;
  const held = lock && !lock.released;
  if (!held) {
    // 한 번 더 걸어 봄 (누른 순간이라 허용될 수 있음)
    try {
      const l = await navigator.wakeLock?.request('screen');
      if (strideCal) strideCal.wakeLock = l; else S.wakeLock = l;
    } catch { /* 지원 안 함 */ }
  }
  const ok = (strideCal ? strideCal.wakeLock : S.wakeLock) && !(strideCal ? strideCal.wakeLock : S.wakeLock).released;
  const el = document.createElement('div');
  el.id = 'pocket';
  el.innerHTML = `<div class="pkTxt"></div><div class="pkHint">두 번 두드리면 돌아와요${ok ? '' : '<br>이 아이폰에서는 화면 꺼짐을 막지 못했어요. 설정 → 디스플레이 및 밝기 → 자동 잠금을 "안 함"으로 바꿔 주세요'}</div>`;
  document.body.appendChild(el);
  let last = 0;
  const tap = (e) => {
    e.preventDefault();
    const now = Date.now();
    if (now - last < 450) { actions.pocketOff(); return; }
    last = now;
    el.classList.add('peek');
    clearTimeout(el._peek);
    el._peek = setTimeout(() => el.classList.remove('peek'), 2500);
  };
  el.addEventListener('touchend', tap, { passive: false });
  el.addEventListener('click', tap);
  el.addEventListener('touchmove', (e) => e.preventDefault(), { passive: false });
  const upd = () => { const t = el.querySelector('.pkTxt'); if (t) t.textContent = pocketText(); };
  upd();
  pocket = { el, timer: setInterval(() => { upd(); if (!strideCal && !S.tracking) actions.pocketOff(); }, 2000) };
};
actions.pocketOff = () => {
  if (!pocket) return;
  clearInterval(pocket.timer);
  pocket.el.remove();
  pocket = null;
  updatePanel();
};
// 100m 묶음 하나를 저장하고 앱 보폭을 고침
function saveGpsChunk(ch) {
  const samples = (S.settings.strideSamples || []).concat({ stride: Math.round(ch.stride * 1000) / 1000, dist: Math.round(ch.dist), steps: ch.steps, at: Date.now() }).slice(-10);
  S.settings.strideSamples = samples;
  const before = stride();
  S.settings.strideM = averageStride(samples);
  S.settings.strideSource = 'gps';
  S.settings.strideLog = []; // 새 기준: 지난 계산 기록은 버림
  pushStrideHist({ src: 'gps', s: ch.stride, d: ch.dist, n: ch.steps });
  saveSettings(S.settings);
  if (strideCal) strideCal.chunks = (strideCal.chunks || 0) + 1;
  updatePanel();
  const h = $('calHist');
  if (h) h.innerHTML = strideHistSvg(S.settings.strideHistory);
  toast(`📏 ${Math.round(ch.dist)}m 구간 보폭 ${ch.stride.toFixed(2)}m → 앱 보폭 ${before.toFixed(2)}m에서 ${S.settings.strideM.toFixed(2)}m로`, 3500);
}
actions.strideCalStart = async () => {
  if (!navigator.geolocation) { toast(gpsErrText(), 5000); return; }
  const perm = await requestSensorPermission();
  if (!perm.ok) { toast('동작·방향 센서 권한이 필요해요. Safari 설정에서 "동작 및 방향 접근"을 허용해 주세요', 5000); return; }
  if (strideCal) stopStrideCal();
  const cal = new StrideCalibrator();
  const st = {
    cal, stepCount: 0, acc: null, gotFix: false, error: '', chunks: 0, startedAt: Date.now(),
    stepper: new StepDetector({ sensitivity: S.settings.sensitivity, onStep: (n) => { st.stepCount = n; renderCal(); } }),
  };
  strideCal = st;
  st.stepper.start();
  st.watchId = navigator.geolocation.watchPosition(
    (p) => {
      if (strideCal !== st) return;
      st.gotFix = true;
      st.error = '';
      st.acc = p.coords.accuracy;
      cal.addFix({ lat: p.coords.latitude, lng: p.coords.longitude, acc: p.coords.accuracy, t: p.timestamp || Date.now() }, st.stepCount);
      const ch = cal.takeChunk(100);
      if (ch) saveGpsChunk(ch);
      renderCal();
    },
    (e) => { if (strideCal === st) { st.error = gpsErrText(e); renderCal(); } },
    { enableHighAccuracy: true, maximumAge: 0, timeout: 30000 },
  );
  try { st.wakeLock = await navigator.wakeLock?.request('screen'); } catch { /* 지원 안 함 */ }
  actions.strideCal();
  updatePanel();
};
const renderCal = throttle(() => {
  const st = strideCal;
  const box = $('calBox');
  if (!st || !box) return;
  const c = st.cal;
  const s = c.stride;
  let msg;
  if (st.error && !st.gotFix) msg = `GPS를 쓸 수 없어요. ${esc(st.error)}`;
  else if (!st.gotFix) msg = '<span class="spinner"></span>GPS 신호를 기다리는 중…';
  else if (st.acc > c.maxAcc) msg = `GPS 오차가 커서(±${Math.round(st.acc)}m) 지금 구간은 빼고 있어요. 탁 트인 곳으로 가 주세요.`;
  else msg = `계속 걸어 주세요. 다음 기록까지 ${Math.max(0, Math.ceil(100 - c.cDist))}m${st.chunks ? ` · 지금까지 ${st.chunks}구간 기록` : ''}`;
  setHtml(box, `<div class="calStats">
      <div><b>${st.stepCount}</b><span>걸음</span></div>
      <div><b>${Math.round(c.dist)}m</b><span>GPS 거리</span></div>
      <div><b>${s ? s.toFixed(2) + 'm' : '—'}</b><span>이번 측정 보폭</span></div>
      <div><b>${st.acc != null ? '±' + Math.round(st.acc) + 'm' : '—'}</b><span>GPS 오차</span></div>
    </div>
    <div class="progressBar"><div style="width:${Math.min(100, c.cDist)}%"></div></div>
    <p class="muted">${msg}</p>
    ${strideLiveSvg(c.rolling(40), stride())}`);
  updatePanel();
}, 500);
function stopStrideCal() {
  const st = strideCal;
  if (!st) return;
  strideCal = null;
  st.stepper.stop();
  if (st.watchId != null) navigator.geolocation.clearWatch(st.watchId);
  st.wakeLock?.release?.();
  updatePanel();
}
// 끝낼 때 남은 구간도 50m 넘으면 기록
actions.strideCalStop = () => {
  const st = strideCal;
  if (!st) { actions.strideCal(); return; }
  const left = st.cal.cDist >= 50 ? st.cal.takeChunk(50, true) : null;
  if (left) saveGpsChunk(left);
  const c = st.cal, chunks = st.chunks;
  stopStrideCal();
  openSheet('지상에서 보폭 맞추기', `<p>측정을 끝냈어요. ${chunks ? `${chunks}구간을 기록했고, 앱 보폭은 <b>${stride().toFixed(2)}m</b>예요.` : '100m를 채운 구간이 없어 앱 보폭은 그대로예요.'}</p>
    <p class="muted">이번 측정 ${c.stride ? c.stride.toFixed(2) + 'm' : '—'} (${Math.round(c.dist)}m, ${c.steps}걸음)</p>
    <label>그동안 걸어온 보폭</label>${strideHistSvg(S.settings.strideHistory)}
    <div class="btns"><button class="btn" data-act="strideCalStart">다시 재기</button><button class="btn" data-act="closeSheet">닫기</button></div>`);
};
actions.strideCalSave = actions.strideCalStop;
actions.strideCalCancel = () => { stopStrideCal(); actions.strideCal(); };
actions.strideCalClear = () => {
  if (!confirm('GPS 보폭 학습 기록을 지우고 키로 계산한 보폭으로 돌아갈까요?')) return;
  S.settings.strideSamples = [];
  S.settings.strideM = 0;
  S.settings.strideSource = '';
  S.settings.strideLog = []; // 새 기준: 지난 계산 기록은 버림
  saveSettings(S.settings);
  updatePanel();
  actions.strideCal();
};
actions.closeSheet = () => closeSheet();
actions.settings = () => {
  const s = S.settings;
  const has = (k) => (k ? '✅ 켜짐' : '⚪ 꺼짐 (키 없음)');
  openSheet('설정', `<div class="keyStatus">
    <div><b>키 없이 되는 것</b> · 지도 받기, 층별 지하 지도, 길찾기, 걸음 추적, 지도에서 위치 찍기, 한국어·종류 검색</div>
    <div><b>Gemini 키</b> ${has(s.geminiKey)} · 간판 사진으로 위치 잡기</div>
    <div><b>Google 키</b> ${has(s.googleKey)} · Google 장소 검색, 목적지·가게 사진, 360° 보기</div>
  </div>
  <form class="form" id="settingsForm">
    <label>Google API 키 (장소 검색·사진·360°·구글 배경지도)</label>
    <input type="password" name="googleKey" value="${esc(s.googleKey)}" autocomplete="off" placeholder="AIza…">
    <div class="help">Google Cloud에서 Maps JavaScript API, Places API (New), (선택) Map Tiles API를 켜고 만든 키. README 참고.</div>
    <label>Gemini API 키 (간판 사진 읽기)</label>
    <input type="password" name="geminiKey" value="${esc(s.geminiKey)}" autocomplete="off" placeholder="AIza…">
    <div class="help">Google AI Studio에서 무료로 만들 수 있어요.</div>
    <label>Gemini 모델 이름</label>
    <input type="text" name="geminiModel" value="${esc(s.geminiModel)}">
    <label>키 (cm) — 보폭 계산용</label>
    <input type="number" name="heightCm" value="${esc(s.heightCm)}" min="120" max="220">
    <label>보폭 (m) — 0이면 키로 계산</label>
    <input type="number" name="strideM" value="${esc(s.strideM)}" step="0.01" min="0" max="1.2" inputmode="decimal">
    <div class="help">지금 쓰는 보폭: ${stride().toFixed(2)}m (${strideSourceText()}). <a href="#" data-act="strideSet">거리와 걸음 수로 계산하기</a></div>
    <label class="check"><input type="checkbox" name="autoCalibrateStride" ${s.autoCalibrateStride ? 'checked' : ''}> 걸으면서 보폭 자동 계산 (확인한 두 지점 사이 거리 ÷ 걸음 수. 끄면 정한 값을 그대로 써요)</label>
    <label>걸음 감지 민감도 (작을수록 예민)</label>
    <input type="number" name="sensitivity" value="${esc(s.sensitivity)}" step="0.1" min="0.5" max="2.5">
    <label class="check"><input type="checkbox" name="preferUnderground" ${s.preferUnderground !== false ? 'checked' : ''}> 지하 통로 우선 (바깥 길은 되도록 피함)</label>
    <label class="check"><input type="checkbox" name="avoidStairs" ${s.avoidStairs ? 'checked' : ''}> 계단 피하기 (캐리어·유모차: 엘리베이터·에스컬레이터 우선)</label>
    <label class="check"><input type="checkbox" name="showSurface" ${s.showSurface ? 'checked' : ''}> 지하층에서도 지상 지도 보기 (끄면 지하 통로만 보여요. 지도 오른쪽 '지상' 버튼으로도 바꿀 수 있어요)</label>
    <label>배경지도</label>
    <select name="baseLayer"><option value="osm" ${s.baseLayer === 'osm' ? 'selected' : ''}>OpenStreetMap (키 필요 없음)</option><option value="google" ${s.baseLayer === 'google' ? 'selected' : ''}>Google (Map Tiles API 필요)</option></select>
    <div class="btns" style="display:flex;gap:6px;margin-top:16px"><button class="btn primary" type="submit">저장</button><button class="btn danger" type="button" data-act="clearKeys">키 지우기</button></div>
    <p class="help">키는 이 휴대폰 브라우저에만 저장되고, Google 서버에만 보내져요.</p>
  </form>`);
};
document.addEventListener('submit', (e) => {
  if (e.target.id !== 'settingsForm') return;
  e.preventDefault();
  const f = new FormData(e.target);
  const s = S.settings;
  const prevBase = s.baseLayer, prevKey = s.googleKey;
  s.googleKey = String(f.get('googleKey') || '').trim();
  s.geminiKey = String(f.get('geminiKey') || '').trim();
  s.geminiModel = String(f.get('geminiModel') || 'gemini-2.5-flash').trim();
  s.heightCm = Number(f.get('heightCm')) || 170;
  const newStride = Number(f.get('strideM')) || 0;
  if (Math.abs(newStride - (s.strideM || 0)) > 0.001) { s.strideSource = newStride > 0.3 ? 'manual' : ''; s.strideLog = []; }
  s.strideM = newStride;
  s.sensitivity = Math.min(2.5, Math.max(0.5, Number(f.get('sensitivity')) || 1));
  s.avoidStairs = f.get('avoidStairs') === 'on';
  s.preferUnderground = f.get('preferUnderground') === 'on';
  s.showSurface = f.get('showSurface') === 'on';
  s.autoCalibrateStride = f.get('autoCalibrateStride') === 'on';
  s.baseLayer = String(f.get('baseLayer'));
  saveSettings(s);
  if (S.stepper) S.stepper.sensitivity = s.sensitivity;
  if (prevBase !== s.baseLayer || prevKey !== s.googleKey) setBaseLayer();
  drawFloor();
  closeSheet();
  toast('저장했어요');
  if (S.route) computeRoute(true);
  updatePanel();
});
actions.clearKeys = () => {
  S.settings.googleKey = '';
  S.settings.geminiKey = '';
  saveSettings(S.settings);
  closeSheet();
  setBaseLayer();
  toast('키를 지웠어요');
};

$('btnSurface').onclick = () => {
  S.settings.showSurface = !S.settings.showSurface;
  saveSettings(S.settings);
  drawFloor();
  toast(S.settings.showSurface ? '지상 지도를 함께 보여 줘요' : '지하 지도만 보여 줘요');
};
// ◎: 위치가 없거나 지상(1F 이상)이면 GPS로 찾고, 지하에 있으면 GPS가 안 되니 지금 위치로 지도만 옮김
$('btnCenter').onclick = () => {
  if (S.pos && (S.posLevel < 0 || S.sim || S.tracking)) {
    S.level = S.posLevel; map.setView([S.pos.lat, S.pos.lng], Math.max(map.getZoom(), 18)); redrawAll();
    if (S.posLevel < 0) toast('지하에서는 GPS가 안 잡혀서 지금 위치로 옮겼어요. 위치는 📷 간판이나 📍 지도로 다시 잡아요', 3500);
    return;
  }
  if (S.pos) { S.level = S.posLevel; map.setView([S.pos.lat, S.pos.lng], Math.max(map.getZoom(), 18)); }
  actions.gps();
};

// ───────── 기타 ─────────
function throttle(fn, ms) {
  // 처음 호출은 바로, 그 뒤 ms 안의 호출은 마지막 것 한 번만 실행
  let t = 0, timer = null, last = null;
  return (...a) => {
    const now = Date.now();
    last = a;
    if (now - t > ms) { t = now; fn(...a); return; }
    if (!timer) timer = setTimeout(() => { timer = null; t = Date.now(); fn(...last); }, ms - (now - t));
  };
}

// ───────── 시작 ─────────
// 앱을 열 때: 지금 GPS 위치를 한 번 물어봄 (지하라 안 잡히면 지난번에 보던 곳)
function quickGps(ms = 10000) {
  return new Promise((res) => {
    if (!navigator.geolocation) { res(null); return; }
    let done = false;
    const fin = (v) => { if (!done) { done = true; res(v); } };
    setTimeout(() => fin(null), ms + 500);
    navigator.geolocation.getCurrentPosition(
      (p) => fin({ lat: p.coords.latitude, lng: p.coords.longitude, acc: p.coords.accuracy }),
      () => fin(null),
      { enableHighAccuracy: true, maximumAge: 60000, timeout: ms },
    );
  });
}
const VIEW_KEY = 'ugnav.view';
map.on('moveend', () => { try { const c = map.getCenter(); localStorage.setItem(VIEW_KEY, JSON.stringify([c.lat, c.lng, map.getZoom()])); } catch { /* 무시 */ } });
async function startAtGps(gpsP) {
  const g = await gpsP;
  if (!g) return false;
  if (S.pos) return false; // 그사이 위치를 정했으면 건드리지 않음
  const covered = (S.area && inBBox(S.area.bbox, g)) || (S.areaMetas || []).find((a) => inBBox(a.bbox, g));
  if (covered && covered.key && covered.key !== S.areaKey) await loadAreaKey(covered.key, { fit: false });
  if (g.acc <= 30) {
    setPosition({ lat: g.lat, lng: g.lng }, 0, `GPS (±${Math.round(g.acc)}m)`);
  } else {
    map.setView([g.lat, g.lng], Math.max(map.getZoom(), 17));
  }
  if (!covered) {
    showBanner(`<b>📍 지금 GPS 위치에서 시작했어요 (±${Math.round(g.acc)}m)</b><div class="bsub">여기는 받아 둔 지도가 없어요. 이 주변 지도를 받으면 길찾기를 할 수 있어요.</div><div class="row"><button class="primary" data-act="gpsDownload">이 화면 지도 받기</button><button data-act="bannerClose">닫기</button></div>`);
  } else toast(`📍 지금 GPS 위치에서 시작했어요 (±${Math.round(g.acc)}m${g.acc <= 30 ? ', 1F' : ', 오차가 커서 지도만 옮김'})`, 3500);
  return true;
}

(async function init() {
  // 지난번에 보던 곳에서 시작 (처음 열면 오사카역)
  try { const v = JSON.parse(localStorage.getItem(VIEW_KEY) || 'null'); if (Array.isArray(v) && v.length === 3) map.setView([v[0], v[1]], v[2]); } catch { /* 무시 */ }
  const gpsP = S.settings.startAtGps === false ? Promise.resolve(null) : quickGps();
  await setBaseLayer();
  try { await navigator.storage?.persist?.(); } catch { /* 지원 안 함: 저장한 지도가 지워지지 않게 요청 */ }
  try {
    // 마지막에 쓴 지도를 불러옴. 없으면 가장 최근에 받은 지도. (앱을 열 때마다 다시 받지 않음)
    const metas = await refreshAreaMetas();
    const k = lastArea.get();
    const key = (k && metas.some((m) => m.key === k)) ? k : metas[0]?.key;
    if (key) await loadAreaKey(key, { fit: !localStorage.getItem(VIEW_KEY) });
  } catch (e) {
    console.warn(e);
  }
  redrawAll();
  startCompass();
  const atGps = await startAtGps(gpsP);
  if (!S.area && !atGps) {
    toast(S.areaMetas?.length ? '받아 둔 지도를 불러오지 못했어요. ☰ 메뉴 → 받은 지도 목록에서 골라 주세요' : '메뉴(☰) → 지도 이동으로 지역을 고른 뒤 "지금 화면 받기"를 눌러 주세요', 5000);
  }
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('sw.js').catch(() => {});
  }
})();

// 디버그용
window.__ugnav = S;
window.__ugnavMap = map;
