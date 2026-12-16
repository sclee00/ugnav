// OpenStreetMap(Overpass) 데이터 받기 + 보행 그래프 만들기
import { distance } from './geo.js';
import { levelsFromTags, levelName } from './levels.js';

export const OVERPASS_ENDPOINTS = [
  'https://overpass-api.de/api/interpreter',
  'https://overpass.kumi.systems/api/interpreter',
  'https://maps.mail.ru/osm/tools/overpass/api/interpreter',
];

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

/** Overpass 호출 (여러 서버 차례로 시도) */
export async function fetchArea(bbox, { signal } = {}) {
  const q = buildQuery(bbox);
  let lastErr;
  for (const url of OVERPASS_ENDPOINTS) {
    try {
      const res = await fetch(url, {
        method: 'POST',
        body: 'data=' + encodeURIComponent(q),
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        signal,
      });
      if (!res.ok) throw new Error(`${url} → HTTP ${res.status}`);
      return await res.json();
    } catch (e) {
      if (signal?.aborted) throw e;
      lastErr = e;
    }
  }
  throw lastErr || new Error('Overpass 서버에 연결하지 못했어요');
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

function isWalkable(t) {
  if (t.area === 'yes' && t.highway !== 'pedestrian') return false;
  if (t.access === 'no' || t.access === 'private') return false;
  if (t.foot === 'no') return false;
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
      const connector = isSteps || isElevatorWay || levels.length > 1;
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
      for (let i = 0; i + 1 < el.nodes.length; i++) {
        const a = el.nodes[i];
        const b = el.nodes[i + 1];
        const len = distance(geom[i], geom[i + 1]);
        const edge = {
          a, b, len, factor, oneway,
          wayId: el.id,
          levels,
          levelGuessed: guessed,
          connector,
          kind: isEscalator ? 'escalator' : isSteps ? 'steps' : isElevatorWay ? 'elevator' : t.highway || 'corridor',
          name: t.name || '',
          indoor: !!(t.indoor || t.tunnel || guessed === false && levels[0] < 0),
        };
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
    if (!t.name && !t.ref && !t['name:ja'] && !t['name:en'] && t.highway !== 'elevator') continue;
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

/** IndexedDB에 넣을 수 있도록 직렬화 */
export function serializeArea(area) {
  return {
    ...area,
    nodes: [...area.nodes.entries()],
    adj: [...area.adj.entries()],
    elevatorNodes: [...area.elevatorNodes],
  };
}
export function deserializeArea(o) {
  return {
    ...o,
    nodes: new Map(o.nodes),
    adj: new Map(o.adj),
    elevatorNodes: new Set(o.elevatorNodes),
  };
}

/** 문자열 정규화(전각→반각, 소문자, 공백 제거) */
export function norm(s) {
  return String(s || '').normalize('NFKC').toLowerCase().replace(/[\s・·\-_'"「」『』()（）]/g, '');
}

export function poiLabel(p) {
  const nm = p.name || p.nameJa || p.nameEn || p.nameKo || p.brand || '';
  const ref = p.ref ? ` (${p.ref})` : '';
  return (nm + ref).trim() || p.type || '이름 없음';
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
