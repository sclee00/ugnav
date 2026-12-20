// OpenStreetMap(Overpass) 데이터 받기 + 보행 그래프 만들기
import { distance } from './geo.js';
import { levelsFromTags, levelName } from './levels.js';

// 공용 Overpass 서버 (2026년 기준). kumi.systems는 private.coffee로, mail.ru는 vk.com으로 옮겨 감.
// overpass-api.de는 붐비고 막는 일이 잦아 뒤로 둠. 마지막으로 된 서버를 먼저 씀.
export const OVERPASS_ENDPOINTS = [
  'https://overpass.private.coffee/api/interpreter',
  'https://maps.vk.com/osm/tools/overpass/api/interpreter',
  'https://overpass-api.de/api/interpreter',
];
const PREF_KEY = 'ugnav.overpassServer';
function orderedEndpoints() {
  let pref = null;
  try { pref = globalThis.localStorage?.getItem(PREF_KEY); } catch { /* 없음 */ }
  return pref && OVERPASS_ENDPOINTS.includes(pref) ? [pref, ...OVERPASS_ENDPOINTS.filter((u) => u !== pref)] : OVERPASS_ENDPOINTS.slice();
}
function hostOf(u) { try { return new URL(u).host; } catch { return u; } }
// 서버 오류를 사람이 읽을 말로
function whyKo(e) {
  const m = String(e?.message || e || '');
  const code = Number((m.match(/HTTP (\d{3})/) || [])[1]);
  if (code === 429) return '요청이 많아 잠시 막힘';
  if (code === 504 || code === 503 || /시간 초과|timed out|timeout/i.test(m)) return '시간 초과(붐빔)';
  if (code === 406 || code === 403) return '접속을 막음';
  if (code) return `오류 ${code}`;
  if (/abort/i.test(m)) return '응답이 너무 느림';
  return '연결 안 됨';
}

const WALK_HIGHWAYS = [
  'footway', 'pedestrian', 'steps', 'corridor', 'path', 'living_street',
  'residential', 'service', 'unclassified', 'tertiary', 'secondary', 'primary',
  'elevator', 'platform', 'track',
];
// 차도는 인도가 따로 그려지지 않은 경우를 위해 넣되, 비용을 높게 둠
const ROAD_FACTOR = {
  residential: 1.25, service: 1.3, unclassified: 1.3, tertiary: 1.4,
  secondary: 1.6, primary: 1.8, track: 1.5,
};

/** bbox = {s, w, n, e} */
export function buildQuery(b) {
  const bb = `${b.s},${b.w},${b.n},${b.e}`;
  return `[out:json][timeout:90];
(
  way["highway"~"^(${WALK_HIGHWAYS.join('|')})$"](${bb});
  way["indoor"~"^(corridor|area|room|level)$"](${bb});
  way["railway"="platform"](${bb});
  way["public_transport"="platform"](${bb});
)->.w;
.w out geom;
(
  node["highway"="elevator"](${bb});
  nwr["shop"](${bb});
  nwr["amenity"](${bb});
  nwr["tourism"](${bb});
  nwr["office"]["name"](${bb});
  nwr["railway"~"^(subway_entrance|station|train_station_entrance)$"](${bb});
  nwr["public_transport"="station"](${bb});
  node["entrance"](${bb});
  nwr["indoor"]["name"](${bb});
  nwr["leisure"]["name"](${bb});
)->.p;
.p out center tags;`;
}

/** Overpass 호출 (여러 서버 차례로 시도, 마지막으로 된 서버부터) */
export async function fetchArea(bbox, { signal, perServerMs = 60000 } = {}) {
  const q = buildQuery(bbox);
  const fails = [];
  for (const url of orderedEndpoints()) {
    try {
      // 한 서버가 오래 붙잡지 않도록 제한 (바깥 '중단'도 함께 반영)
      const ctl = new AbortController();
      const timer = setTimeout(() => ctl.abort(), perServerMs);
      const onAbort = () => ctl.abort();
      signal?.addEventListener('abort', onAbort, { once: true });
      let res, json;
      try {
        res = await fetch(url, {
          method: 'POST',
          body: 'data=' + encodeURIComponent(q),
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          signal: ctl.signal,
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        json = await res.json();
      } finally {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
      }
      // 200인데 '시간 초과·메모리 부족'으로 중간에 끊긴 결과는 실패로 봄
      if (json?.remark && /runtime error|timed out|out of memory|Query run out/i.test(json.remark)) throw new Error('시간 초과 (서버가 중간에 끊음)');
      try { globalThis.localStorage?.setItem(PREF_KEY, url); } catch { /* 무시 */ }
      return json;
    } catch (e) {
      if (signal?.aborted) throw e;
      fails.push(`${hostOf(url)}: ${whyKo(e)}`);
    }
  }
  const err = new Error(`지도 서버 ${fails.length}곳 모두 실패 (${fails.join(', ')})`);
  err.fails = fails;
  throw err;
}

/** 큰 범위를 한 변 maxSideM 이하의 칸으로 나눔 */
export function splitBBox(b, maxSideM = 1300) {
  const midLat = (b.s + b.n) / 2;
  const hM = distance({ lat: b.s, lng: b.w }, { lat: b.n, lng: b.w });
  const wM = distance({ lat: midLat, lng: b.w }, { lat: midLat, lng: b.e });
  const rows = Math.max(1, Math.ceil(hM / maxSideM));
  const cols = Math.max(1, Math.ceil(wM / maxSideM));
  const out = [];
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      out.push({
        s: b.s + ((b.n - b.s) * r) / rows,
        n: b.s + ((b.n - b.s) * (r + 1)) / rows,
        w: b.w + ((b.e - b.w) * c) / cols,
        e: b.w + ((b.e - b.w) * (c + 1)) / cols,
      });
    }
  }
  // 가운데 칸부터 받으면, 중간에 멈춰도 쓸모 있는 데이터가 먼저 남음
  const cy = (b.s + b.n) / 2, cx = (b.w + b.e) / 2;
  out.sort((p, q) => Math.hypot((p.s + p.n) / 2 - cy, (p.w + p.e) / 2 - cx) - Math.hypot((q.s + q.n) / 2 - cy, (q.w + q.e) / 2 - cx));
  return out;
}

const sleep = (ms, signal) => new Promise((res, rej) => {
  const t = setTimeout(res, ms);
  signal?.addEventListener('abort', () => { clearTimeout(t); rej(new DOMException('중단', 'AbortError')); }, { once: true });
});

/**
 * 넓은 범위를 칸별로 차례로 받아 하나로 합침.
 * onProgress({done, total, elements}) 로 진행 상황을 알림.
 * 서버가 바쁘다고(429/504) 하면 잠시 기다렸다 다시 시도.
 */
export async function fetchAreaTiled(bbox, { signal, onProgress, maxSideM = 1300, fetchTile = fetchArea } = {}) {
  const tiles = splitBBox(bbox, maxSideM);
  const seen = new Set();
  const elements = [];
  for (let i = 0; i < tiles.length; i++) {
    onProgress?.({ done: i, total: tiles.length, elements: elements.length });
    let json;
    for (let attempt = 0; ; attempt++) {
      try {
        json = await fetchTile(tiles[i], { signal });
        break;
      } catch (e) {
        if (signal?.aborted) throw e;
        // 서울 강남처럼 자료가 빽빽하면 한 칸이 너무 커서 시간 초과가 남 → 4칸으로 쪼개 다시 (한 변 350m까지)
        const t = tiles[i];
        const side = distance({ lat: t.s, lng: t.w }, { lat: t.n, lng: t.w });
        const slow = (e.fails || [String(e.message)]).some((f) => /시간 초과|느림/.test(f));
        if (slow && side > 600) {
          const sub = splitBBox(t, side / 2 + 1);
          tiles.splice(i, 1, ...sub);
          onProgress?.({ done: i, total: tiles.length, elements: elements.length, split: true });
          attempt = -1;
          continue;
        }
        if (attempt >= 2) throw e;
        await sleep(4000 * (attempt + 1), signal); // 서버 혼잡 시 잠시 쉬었다 다시
      }
    }
    for (const el of json.elements || []) {
      // 같은 길이 '선 모양(geometry)'과 '중심점(center)' 두 형태로 올 수 있어 구분해서 중복 제거
      const key = `${el.type}/${el.id}/${el.geometry ? 'g' : 'c'}`;
      if (seen.has(key)) continue;
      seen.add(key);
      elements.push(el);
    }
    if (i + 1 < tiles.length) await sleep(800, signal); // 공용 서버 배려
  }
  onProgress?.({ done: tiles.length, total: tiles.length, elements: elements.length });
  return { elements };
}

const POI_KEYS = ['shop', 'amenity', 'tourism', 'office', 'railway', 'public_transport', 'entrance', 'indoor', 'leisure', 'highway'];

function poiType(t) {
  if (t.railway === 'subway_entrance' || t.railway === 'train_station_entrance') return '역 출입구';
  if (t.railway === 'station' || t.public_transport === 'station') return '역';
  if (t.highway === 'elevator') return '엘리베이터';
  if (t.entrance) return '출입구';
  for (const k of POI_KEYS) if (t[k]) return `${k}:${t[k]}`;
  return '';
}

const FOOT_OK = ['yes', 'designated', 'permissive', 'official'];
const UNNAMED_OK = new Set(['amenity:toilets', 'amenity:locker', 'amenity:luggage_locker', 'amenity:left_luggage', 'amenity:atm', 'amenity:information']);

function isWalkable(t) {
  if (t.area === 'yes' && t.highway !== 'pedestrian') return false;
  if (t.foot === 'no' || t.foot === 'private' || t.foot === 'use_sidepath') return false;
  // access=no 라도 foot=yes 면 걸을 수 있음
  if ((t.access === 'no' || t.access === 'private') && !FOOT_OK.includes(t.foot)) return false;
  if (t.motorroad === 'yes') return false; // 자동차 전용 도로(고가 도로 등)
  // 선로는 제외 (승강장은 따로 허용)
  if (t.railway && t.railway !== 'platform' && t.public_transport !== 'platform') return false;
  if (t.highway === 'service' && ['drive-through', 'emergency_access'].includes(t.service)) return false;
  if (t.highway && WALK_HIGHWAYS.includes(t.highway)) {
    if (t.highway === 'primary' || t.highway === 'secondary') {
      if (t.sidewalk === 'no' || t.sidewalk === 'none') return false;
    }
    return true;
  }
  if (t.indoor === 'corridor') return true;
  if (t.railway === 'platform' || t.public_transport === 'platform') return true;
  return false;
}

/** 층이 둘 이상 적힌 길을 '층 연결 통로'로 볼 최대 길이 */
export const CONNECTOR_MAX_M = 80;

function wayLength(geom) {
  let d = 0;
  for (let i = 0; i + 1 < geom.length; i++) d += distance(geom[i], geom[i + 1]);
  return d;
}

/**
 * 예전에 저장한 지역 데이터: 여러 층에 걸친 '긴' 길이 계단처럼 층 연결로 잘못 잡혀 있을 수 있어
 * 불러올 때 다시 판정함 (계단·에스컬레이터·엘리베이터는 그대로)
 */
export function fixConnectors(edges) {
  const len = new Map();
  for (const e of edges) {
    const w = Object.getPrototypeOf(e);
    if (w === Object.prototype) continue;
    len.set(w, (len.get(w) || 0) + e.len);
  }
  for (const [w, L] of len) {
    if (w.kind === 'steps' || w.kind === 'escalator' || w.kind === 'elevator') continue;
    if (w.levels.length > 1 && L > CONNECTOR_MAX_M && !w.ramp) w.connector = false;
  }
}

function isClosed(nodes) {
  return nodes.length > 3 && nodes[0] === nodes[nodes.length - 1];
}

/**
 * Overpass JSON → { nodes: Map id→{lat,lng}, edges[], adj: Map id→[edgeIdx], pois[], shapes[], levels[] }
 */
export function buildArea(json, bbox) {
  const nodes = new Map();
  const edges = [];
  const adj = new Map();
  const shapes = []; // 층별 평면(실내 공간 윤곽)
  const pois = [];
  const levelSet = new Set();
  const seenPoi = new Set();

  const addAdj = (id, ei) => {
    let l = adj.get(id);
    if (!l) adj.set(id, (l = []));
    l.push(ei);
  };

  for (const el of json.elements || []) {
    const t = el.tags || {};
    if (el.type === 'way' && el.geometry && el.nodes) {
      const { levels, guessed } = levelsFromTags(t);
      const geom = el.geometry.map((g) => ({ lat: g.lat, lng: g.lon }));
      const closed = isClosed(el.nodes);

      // 실내 공간 윤곽(방·통로 면)
      if (t.indoor && t.indoor !== 'corridor' && closed) {
        shapes.push({ id: el.id, levels, kind: t.indoor, name: t.name || '', geom });
        levels.forEach((l) => levelSet.add(l));
      }
      if (t.indoor === 'corridor' && closed && !t.highway) {
        shapes.push({ id: el.id, levels, kind: 'corridor', name: t.name || '', geom });
        levels.forEach((l) => levelSet.add(l));
        continue; // 면으로 그려진 통로는 경로 계산에 쓰지 않음(한계)
      }
      if (!isWalkable(t)) continue;

      const isSteps = t.highway === 'steps';
      const conveying = t.conveying; // yes/forward/backward/reversible
      const isEscalator = isSteps && conveying && conveying !== 'no';
      const isElevatorWay = t.highway === 'elevator';
      // 여러 층에 걸친 길: 짧으면 층을 잇는 통로, 길면(예: '0;1' 처럼 층을 두 개 적은 긴 통로) 그냥 통로로 봄
      const connector = isSteps || isElevatorWay || (levels.length > 1 && (wayLength(geom) <= CONNECTOR_MAX_M || !!t.incline || t.ramp === 'yes'));
      let factor = ROAD_FACTOR[t.highway] || 1;
      let oneway = 0; // 1: 정방향만, -1: 역방향만
      if (isEscalator) {
        if (conveying === 'forward') oneway = 1;
        else if (conveying === 'backward') oneway = -1;
      } else if (t.oneway === 'yes' && (t.highway === 'footway' || t.highway === 'corridor')) {
        oneway = 1;
      } else if (t.oneway === '-1') {
        oneway = -1;
      }
      levels.forEach((l) => levelSet.add(l));

      for (let i = 0; i < el.nodes.length; i++) {
        if (!nodes.has(el.nodes[i])) nodes.set(el.nodes[i], geom[i]);
      }
      // 길(way) 공통 속성은 한 번만 만들고, 선분은 이를 원형(prototype)으로 공유 → 메모리 절약
      const attrs = {
        factor, oneway,
        wayId: el.id,
        levels,
        levelGuessed: guessed,
        connector,
        kind: isEscalator ? 'escalator' : isSteps ? 'steps' : isElevatorWay ? 'elevator' : t.highway || 'corridor',
        name: t.name || '',
        indoor: !!(t.indoor || t.tunnel || (guessed === false && levels[0] < 0)),
        ramp: !!(t.incline || t.ramp === 'yes'),
      };
      for (let i = 0; i + 1 < el.nodes.length; i++) {
        const a = el.nodes[i];
        const b = el.nodes[i + 1];
        const edge = Object.create(attrs);
        edge.a = a;
        edge.b = b;
        edge.len = distance(geom[i], geom[i + 1]);
        const ei = edges.length;
        edges.push(edge);
        addAdj(a, ei);
        addAdj(b, ei);
      }
    }
  }

  // 관심 지점(POI)
  for (const el of json.elements || []) {
    const t = el.tags || {};
    // 승강장(플랫폼): 번호가 있으면 '21번 승강장'처럼 찾을 수 있게 가운데 지점을 장소로 남김
    if (el.type === 'way' && el.geometry && (t.railway === 'platform' || t.public_transport === 'platform')) {
      const refs = String(t.ref || t.local_ref || '').split(/[;,/]/).map((x) => x.trim()).filter(Boolean);
      if (!refs.length && !t.name) continue;
      const mid = el.geometry[Math.floor(el.geometry.length / 2)];
      const { levels: plv, guessed: pg } = levelsFromTags(t);
      for (const r of refs.length ? refs : ['']) {
        const pkey = `way/${el.id}#${r}`;
        if (seenPoi.has(pkey)) continue;
        seenPoi.add(pkey);
        pois.push({
          id: pkey, lat: mid.lat, lng: mid.lon,
          name: t.name || '', nameJa: t['name:ja'] || '', nameEn: t['name:en'] || (r ? `Platform ${r}` : ''),
          nameKo: r ? `${r}번 승강장` : '', brand: '', ref: r, type: '승강장', levels: plv, levelGuessed: pg,
        });
        if (!pg) plv.forEach((l) => levelSet.add(l));
      }
      continue;
    }
    // 이름 없는 장소는 버리되, 화장실·코인로커·ATM·엘리베이터·출입구처럼 종류만으로 쓸모 있는 것은 남김
    const useful = t.highway === 'elevator' || t.tourism === 'information' || UNNAMED_OK.has(`amenity:${t.amenity}`) || t.entrance === 'main' || t.railway === 'subway_entrance' || t.railway === 'train_station_entrance';
    if (!t.name && !t.ref && !t['name:ja'] && !t['name:en'] && !useful) continue;
    const lat = el.lat ?? el.center?.lat;
    const lon = el.lon ?? el.center?.lon;
    if (lat == null || lon == null) continue;
    const key = `${el.type}/${el.id}`;
    if (seenPoi.has(key)) continue;
    if (el.type === 'way' && el.geometry && !el.center) continue; // 위의 길 데이터는 건너뜀
    seenPoi.add(key);
    const { levels, guessed } = levelsFromTags(t);
    pois.push({
      id: key,
      lat, lng: lon,
      name: t.name || '',
      nameJa: t['name:ja'] || '',
      nameEn: t['name:en'] || '',
      nameKo: t['name:ko'] || '',
      brand: t.brand || '',
      ref: t.ref || t['ref:exit'] || '',
      type: poiType(t),
      levels,
      levelGuessed: guessed,
    });
    if (!guessed) levels.forEach((l) => levelSet.add(l));
  }

  // 엘리베이터 노드는 층 이동 표시용
  const elevatorNodes = new Set();
  for (const el of json.elements || []) {
    if (el.type === 'node' && el.tags?.highway === 'elevator') elevatorNodes.add(el.id);
  }

  const levels = [...levelSet].sort((a, b) => b - a); // 위층부터
  if (!levels.length) levels.push(0);
  return {
    bbox,
    fetchedAt: Date.now(),
    nodes, edges, adj, pois, shapes, levels, elevatorNodes,
    stats: { nodes: nodes.size, edges: edges.length, pois: pois.length, shapes: shapes.length },
  };
}

/**
 * IndexedDB에 넣을 수 있도록 직렬화.
 * 넓은 지역도 휴대폰에 저장할 수 있게 선분·노드는 숫자 배열(typed array)로 압축.
 */
export function serializeArea(area) {
  const ways = [];
  const wayIdx = new Map();
  const n = area.edges.length;
  const eA = new Float64Array(n), eB = new Float64Array(n), eLen = new Float32Array(n), eWay = new Int32Array(n);
  for (let i = 0; i < n; i++) {
    const e = area.edges[i];
    const attrs = Object.getPrototypeOf(e);
    let wi = wayIdx.get(attrs);
    if (wi == null) {
      wi = ways.length;
      wayIdx.set(attrs, wi);
      ways.push(attrs === Object.prototype ? { ...e } : { ...attrs });
    }
    eA[i] = e.a; eB[i] = e.b; eLen[i] = e.len; eWay[i] = wi;
  }
  const m = area.nodes.size;
  const nId = new Float64Array(m), nLat = new Float64Array(m), nLng = new Float64Array(m);
  let k = 0;
  for (const [id, p] of area.nodes) { nId[k] = id; nLat[k] = p.lat; nLng[k] = p.lng; k++; }
  return {
    v: 2,
    bbox: area.bbox, fetchedAt: area.fetchedAt, levels: area.levels, stats: area.stats,
    pois: area.pois, shapes: area.shapes,
    ways, eA, eB, eLen, eWay, nId, nLat, nLng,
    elevatorNodes: [...area.elevatorNodes],
  };
}

export function deserializeArea(o) {
  if (o.v !== 2) {
    // 첫 버전 형식
    return { ...o, nodes: new Map(o.nodes), adj: new Map(o.adj), elevatorNodes: new Set(o.elevatorNodes) };
  }
  const nodes = new Map();
  for (let i = 0; i < o.nId.length; i++) nodes.set(o.nId[i], { lat: o.nLat[i], lng: o.nLng[i] });
  const edges = new Array(o.eA.length);
  const adj = new Map();
  const addAdj = (id, ei) => { let l = adj.get(id); if (!l) adj.set(id, (l = [])); l.push(ei); };
  for (let i = 0; i < edges.length; i++) {
    const e = Object.create(o.ways[o.eWay[i]]);
    e.a = o.eA[i]; e.b = o.eB[i]; e.len = o.eLen[i];
    edges[i] = e;
    addAdj(e.a, i);
    addAdj(e.b, i);
  }
  fixConnectors(edges);
  return {
    bbox: o.bbox, fetchedAt: o.fetchedAt, levels: o.levels, stats: o.stats,
    pois: o.pois, shapes: o.shapes,
    nodes, edges, adj, elevatorNodes: new Set(o.elevatorNodes),
  };
}

/** 문자열 정규화(전각→반각, 소문자, 공백 제거) */
export function norm(s) {
  return String(s || '').normalize('NFKC').toLowerCase().replace(/[\s・·\-_'"「」『』()（）]/g, '');
}

// 종류 이름(한국어). 이름 없는 화장실 같은 장소의 표시용
const TYPE_KO = {
  'amenity:toilets': '화장실', 'amenity:locker': '코인로커', 'amenity:luggage_locker': '코인로커', 'amenity:left_luggage': '짐 보관소',
  'amenity:atm': 'ATM', 'amenity:bank': '은행', 'amenity:pharmacy': '약국', 'shop:chemist': '드럭스토어', 'amenity:cafe': '카페',
  'amenity:restaurant': '식당', 'amenity:fast_food': '패스트푸드', 'amenity:food_court': '푸드코트', 'shop:convenience': '편의점',
  'tourism:information': '안내소', 'amenity:information': '안내소', '엘리베이터': '엘리베이터', '출입구': '출입구', '역 출입구': '역 출입구', '역': '역', '승강장': '승강장',
  'shop:department_store': '백화점', 'shop:mall': '쇼핑몰', 'shop:supermarket': '슈퍼마켓', 'shop:clothes': '옷 가게', 'shop:shoes': '신발 가게',
  'shop:bakery': '빵집', 'shop:cosmetics': '화장품', 'amenity:bar': '바', 'amenity:pub': '술집', 'tourism:hotel': '호텔',
  'amenity:vending_machine': '자판기', 'amenity:charging_station': '충전소',
};
export function typeKo(type) {
  if (!type) return '';
  if (TYPE_KO[type]) return TYPE_KO[type];
  if (type.startsWith('shop:')) return '가게';
  if (type.startsWith('amenity:')) return '시설';
  return type;
}

export function poiLabel(p) {
  if (p.type === '승강장') return [p.name || p.nameJa, p.ref ? `${p.ref}번 승강장` : '승강장'].filter(Boolean).join(' ');
  const nm = p.name || p.nameJa || p.nameEn || p.nameKo || p.brand || '';
  const ref = p.ref ? ` (${p.ref})` : '';
  return (nm + ref).trim() || typeKo(p.type) || '이름 없음';
}

/** 이름으로 POI 검색. near가 있으면 가까운 순으로 가중 */
export function searchPois(area, query, near = null, limit = 30) {
  const q = norm(query);
  if (!q) return [];
  const out = [];
  for (const p of area.pois) {
    const fields = [p.name, p.nameJa, p.nameEn, p.nameKo, p.brand, p.ref].map(norm).filter(Boolean);
    let score = 0;
    for (const f of fields) {
      if (f === q) score = Math.max(score, 100);
      else if (f.startsWith(q)) score = Math.max(score, 70);
      else if (f.includes(q)) score = Math.max(score, 50);
      else if (q.length >= 3 && q.includes(f) && f.length >= 2) score = Math.max(score, 35);
    }
    // 출구 번호: "出口 A3" / "A3" → ref
    if (!score && p.ref && q.endsWith(norm(p.ref)) && norm(p.ref).length >= 1 && /\d/.test(p.ref)) score = 30;
    if (!score) continue;
    const d = near ? distance(near, p) : 0;
    out.push({ poi: p, score: score - Math.min(30, d / 50), dist: d });
  }
  out.sort((a, b) => b.score - a.score);
  return out.slice(0, limit);
}

export function describeLevels(levels) {
  return levels.map(levelName).join('·');
}
