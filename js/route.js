// 층을 고려한 보행 경로 계산 (A*) 과 안내 문장 만들기
import { distance, bearing, angleDiff, projectToSegment, fmtDist } from './geo.js';
import { levelName } from './levels.js';
import { poiLabel, typeKo } from './osm.js';

/** 간이 이진 힙 */
class Heap {
  constructor() { this.a = []; }
  get size() { return this.a.length; }
  push(item, pri) {
    const a = this.a;
    a.push([pri, item]);
    let i = a.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (a[p][0] <= a[i][0]) break;
      [a[p], a[i]] = [a[i], a[p]];
      i = p;
    }
  }
  pop() {
    const a = this.a;
    const top = a[0];
    const last = a.pop();
    if (a.length) {
      a[0] = last;
      let i = 0;
      for (;;) {
        const l = 2 * i + 1, r = l + 1;
        let m = i;
        if (l < a.length && a[l][0] < a[m][0]) m = l;
        if (r < a.length && a[r][0] < a[m][0]) m = r;
        if (m === i) break;
        [a[m], a[i]] = [a[i], a[m]];
        i = m;
      }
    }
    return top[1];
  }
}

/**
 * 점에서 가장 가까운 길(선분)을 찾음.
 * level 이 주어지면 그 층의 길을 우선(다른 층은 40m 벌점).
 */
export function nearestEdge(area, p, level = null, { maxDist = 300 } = {}) {
  let best = null;
  for (let i = 0; i < area.edges.length; i++) {
    const e = area.edges[i];
    const a = area.nodes.get(e.a);
    const b = area.nodes.get(e.b);
    // 빠른 거르기: 위경도 차이가 큰 선분 생략(~ 400m)
    if (Math.abs(a.lat - p.lat) > 0.004 && Math.abs(b.lat - p.lat) > 0.004) continue;
    if (Math.abs(a.lng - p.lng) > 0.005 && Math.abs(b.lng - p.lng) > 0.005) continue;
    const pr = projectToSegment(p, a, b);
    let score = pr.dist;
    if (level != null && !e.levels.includes(level)) score += 40;
    if (e.connector) score += 5; // 계단 위에 시작점을 두지 않도록
    if (!best || score < best.score) best = { edgeIndex: i, edge: e, ...pr, score };
  }
  if (!best || best.dist > maxDist) return null;
  return best;
}

/**
 * 점 근처 길 후보 여러 개 (가장 가까운 것 + 그보다 slack m 이내로 조금 먼 것들).
 * 가장 가까운 길이 막다른 길·반대 방향 통로여서 멀리 돌아갔다 되돌아오는 경로를 막기 위함
 */
export function nearestEdges(area, p, level = null, { maxDist = 300, slack = 20, k = 4 } = {}) {
  const all = [];
  for (let i = 0; i < area.edges.length; i++) {
    const e = area.edges[i];
    const a = area.nodes.get(e.a);
    const b = area.nodes.get(e.b);
    if (Math.abs(a.lat - p.lat) > 0.004 && Math.abs(b.lat - p.lat) > 0.004) continue;
    if (Math.abs(a.lng - p.lng) > 0.005 && Math.abs(b.lng - p.lng) > 0.005) continue;
    const pr = projectToSegment(p, a, b);
    if (pr.dist > maxDist) continue;
    let score = pr.dist;
    if (level != null && !e.levels.includes(level)) score += 40;
    if (e.connector) score += 5;
    all.push({ edgeIndex: i, edge: e, ...pr, score });
  }
  if (!all.length) return [];
  all.sort((x, y) => x.score - y.score);
  const lim = all[0].score + slack;
  const out = [];
  const ways = new Set();
  for (const c of all) {
    if (c.score > lim || out.length >= k) break;
    // 같은 길(way)에서는 가장 가까운 한 곳만
    const w = Object.getPrototypeOf(c.edge);
    if (ways.has(w) && w !== Object.prototype) continue;
    ways.add(w);
    out.push(c);
  }
  return out;
}

/**
 * 선분의 종류: under(지하), indoor(지상이지만 건물·역 안), surface(바깥 길)
 * 이 앱은 GPS가 안 되는 곳을 위한 것이므로 기본으로 지하·실내 통로를 강하게 선호함
 */
export function edgeZone(e) {
  // 지하 층만 적힌 길은 지하. '-1;0' 처럼 지상까지 걸친 길은 지하 입구 쪽이라 실내로 봄
  if (e.levels.some((l) => l < 0)) return e.levels.some((l) => l >= 0) && !e.connector ? 'indoor' : 'under';
  if (e.indoor || e.kind === 'corridor' || e.kind === 'elevator' || e.kind === 'escalator' || e.kind === 'platform') return 'indoor';
  return 'surface';
}
export const ZONE_COST = { under: 1, indoor: 1.6, surface: 4 };

function edgeCost(e, opts) {
  let c = e.len * e.factor;
  if (opts.preferUnderground !== false) c *= ZONE_COST[edgeZone(e)];
  if (e.kind === 'steps') c *= opts.avoidStairs ? 12 : 1.4;
  if (e.kind === 'escalator') c *= 1.1;
  if (e.kind === 'elevator') c += 25;
  return c;
}

/**
 * 출발점·도착점(위경도+층) 사이 경로.
 * @returns {null | {points, segments, total, cum, steps}}
 */
const APPROACH_FACTOR = 1.5; // 길 데이터 밖(찍은 점 → 통로)을 걷는 거리에 주는 벌점
const LEVEL_JUMP_COST = 30;  // 계단·엘리베이터 없이 층이 바뀌는 곳(데이터상 이어진 곳)에 주는 벌점

function shareLevel(e1, e2) {
  for (const l of e1.levels) if (e2.levels.includes(l)) return true;
  return false;
}

export function findRoute(area, start, startLevel, goal, goalLevel, opts = {}) {
  const sc = nearestEdges(area, start, startLevel);
  const gc = nearestEdges(area, goal, goalLevel);
  if (!sc.length || !gc.length) return null;

  // S, T 는 실제 출발점·도착점. 근처 길 후보마다 가상 노드(S0, S1… / T0, T1…)를 끼워 넣고
  // 출발점 → 후보까지는 직선으로 걷는 짧은 '접근' 구간으로 이음
  const S = 'S', T = 'T';
  const virt = new Map([[S, { lat: start.lat, lng: start.lng }], [T, { lat: goal.lat, lng: goal.lng }]]);
  const extra = new Map(); // id → [{to, cost, edge}]
  const addExtra = (from, to, cost, edge) => {
    if (!extra.has(from)) extra.set(from, []);
    extra.get(from).push({ to, cost, edge });
  };
  const splitEdge = (id, pr) => {
    const e = pr.edge;
    const ca = edgeCost(e, opts) * pr.t;
    const cb = edgeCost(e, opts) * (1 - pr.t);
    if (e.oneway !== -1) { addExtra(e.a, id, ca, e); addExtra(id, e.b, cb, e); }
    if (e.oneway !== 1) { addExtra(e.b, id, cb, e); addExtra(id, e.a, ca, e); }
  };
  const approach = (c, lv) => ({
    len: c.dist, factor: 1, oneway: 0, connector: false, kind: 'approach', name: '', indoor: false,
    levels: [lv != null && c.edge.levels.includes(lv) ? lv : c.edge.levels[0]],
  });
  const sIds = sc.map((c, i) => {
    const id = 'S' + i;
    virt.set(id, c.point);
    const ap = approach(c, startLevel);
    addExtra(S, id, c.dist * APPROACH_FACTOR + (c.score - c.dist), ap);
    splitEdge(id, c);
    return id;
  });
  const tIds = gc.map((c, i) => {
    const id = 'T' + i;
    virt.set(id, c.point);
    const ap = approach(c, goalLevel);
    addExtra(id, T, c.dist * APPROACH_FACTOR + (c.score - c.dist), ap);
    splitEdge(id, c);
    return id;
  });
  // 출발·도착 후보가 같은 선분 위에 있으면 바로 잇기
  sc.forEach((s, i) => gc.forEach((g, j) => {
    if (s.edgeIndex !== g.edgeIndex) return;
    const e = s.edge;
    const forward = g.t >= s.t;
    const ok = (forward && e.oneway !== -1) || (!forward && e.oneway !== 1);
    if (ok) addExtra(sIds[i], tIds[j], edgeCost(e, opts) * Math.abs(g.t - s.t), e);
  }));

  const pos = (id) => virt.get(id) || area.nodes.get(id);
  const goalPt = virt.get(T);
  const gScore = new Map([[S, 0]]);
  const came = new Map();
  const heap = new Heap();
  heap.push(S, distance(start, goalPt));
  const closed = new Set();
  let found = false;
  let guard = 0;

  while (heap.size) {
    const cur = heap.pop();
    if (cur === T) { found = true; break; }
    if (closed.has(cur)) continue;
    closed.add(cur);
    if (++guard > 400000) break;
    const gcost = gScore.get(cur);
    const prevEdge = came.get(cur)?.edge;
    const neighbors = [];
    for (const ei of area.adj.get(cur) || []) {
      const e = area.edges[ei];
      if (e.a === cur && e.oneway !== -1) neighbors.push({ to: e.b, cost: edgeCost(e, opts), edge: e });
      else if (e.b === cur && e.oneway !== 1) neighbors.push({ to: e.a, cost: edgeCost(e, opts), edge: e });
    }
    for (const x of extra.get(cur) || []) neighbors.push(x);
    for (const nb of neighbors) {
      if (closed.has(nb.to)) continue;
      let cost = gcost + nb.cost;
      if (area.elevatorNodes.has(nb.to)) cost += 15;
      // 계단·엘리베이터 없이 다른 층 길로 바로 넘어가는 곳은 되도록 피함
      if (prevEdge && !prevEdge.connector && !nb.edge.connector && !area.elevatorNodes.has(cur) && !shareLevel(prevEdge, nb.edge)) cost += LEVEL_JUMP_COST;
      if (cost < (gScore.get(nb.to) ?? Infinity)) {
        gScore.set(nb.to, cost);
        came.set(nb.to, { from: cur, edge: nb.edge });
        heap.push(nb.to, cost + distance(pos(nb.to), goalPt));
      }
    }
  }
  if (!found) return null;

  const ids = [T];
  const edgesOnPath = [];
  let c = T;
  while (c !== S) {
    const st = came.get(c);
    edgesOnPath.push(st.edge);
    c = st.from;
    ids.push(c);
  }
  ids.reverse();
  edgesOnPath.reverse();
  return buildRouteGeometry(area, ids, edgesOnPath, pos, startLevel, goalLevel, start, goal);
}

/** 점 목록·구간별 층·누적거리 */
function buildRouteGeometry(area, ids, edgesOnPath, pos, startLevel, goalLevel, start, goal) {
  const points = ids.map((id) => ({ ...pos(id), id }));
  // 구간 층 정하기: 단일 층 선분은 그 층, 연결 선분(계단 등)은 앞뒤 문맥으로
  // 여러 층이 적힌 '긴' 통로(연결 통로 아님)는 앞 구간의 층을 이어 받거나, 그 층이 없으면 가장 가까운 층
  const segLevels = edgesOnPath.map((e) => (e.levels.length === 1 && !e.connector ? e.levels[0] : null));
  let last = startLevel ?? segLevels.find((l) => l != null) ?? 0;
  for (let i = 0; i < segLevels.length; i++) {
    const e = edgesOnPath[i];
    if (segLevels[i] == null && !e.connector && e.levels.length > 1) {
      segLevels[i] = e.levels.includes(last) ? last : e.levels.reduce((b, l) => (Math.abs(l - last) < Math.abs(b - last) ? l : b));
    }
    if (segLevels[i] == null) segLevels[i] = last;
    else last = segLevels[i];
  }
  // 연결 선분 다음 층으로 바뀌는 지점 표시
  const segments = [];
  const cum = [0];
  let total = 0;
  for (let i = 0; i < edgesOnPath.length; i++) {
    const a = points[i], b = points[i + 1];
    const d = distance(a, b);
    total += d;
    cum.push(total);
    segments.push({ i, from: a, to: b, len: d, edge: edgesOnPath[i], level: segLevels[i] });
  }
  // 연결 선분(계단·에스컬레이터·엘리베이터)은 "다음 층"을 표시
  for (let i = 0; i < segments.length; i++) {
    const sg = segments[i];
    if (sg.edge.connector) {
      const next = segments.slice(i + 1).find((x) => !x.edge.connector);
      sg.toLevel = next ? next.level : goalLevel ?? sg.level;
    }
  }
  const endLevel = goalLevel ?? (segments.length ? segments[segments.length - 1].level : startLevel);
  const route = { points, segments, cum, total, startLevel, endLevel, start, goal };
  route.steps = buildInstructions(area, route);
  return route;
}

/** 일본어 이름이면 영어 이름을 함께 (간판에 영어가 같이 적힌 경우가 많음) */
export function landmarkInfo(poi) {
  const main = poi.nameKo || poiLabel(poi);
  const en = poi.nameEn && poi.nameEn !== main && /[^\x00-\x7f]/.test(main) ? poi.nameEn : '';
  return { id: poi.id, label: main, en, type: typeKo(poi.type), lat: poi.lat, lng: poi.lng };
}
export function landmarkText(lm) {
  return lm ? `「${lm.label}」${lm.en ? `(${lm.en})` : ''}` : '';
}

/**
 * 갈림길 근처의 표지 여러 개 (갈림길 카드에서 "이 중 보이는 것" 고르기용).
 * 하나만 고르면 그게 안 보일 때가 많아서, 가까운 순(출구·역은 앞쪽)으로 n개를 이름이 겹치지 않게 고름.
 */
export function nearbyLandmarks(area, p, level, maxDist = 30, n = 5) {
  const cand = [];
  for (const poi of area.pois) {
    if (!poi.name && !poi.ref && !poi.nameEn) continue;
    if (level != null && !poi.levelGuessed && !poi.levels.includes(level)) continue;
    const d = distance(p, poi);
    if (d > maxDist) continue;
    const exit = (poi.type || '').includes('출입구') || poi.type === '역';
    cand.push({ poi, d, score: d - (exit ? 10 : 0) - (poi.levelGuessed ? 0 : 3) - (poi.nameEn ? 2 : 0) });
  }
  cand.sort((a, b) => a.score - b.score);
  const out = [];
  const seen = new Set();
  for (const c of cand) {
    const info = landmarkInfo(c.poi);
    if (seen.has(info.label)) continue;
    seen.add(info.label);
    out.push({ ...info, d: c.d });
    if (out.length >= n) break;
  }
  return out;
}

/**
 * 경로를 따라 보이는 간판 전부 (경로에서 maxDist m 안, 같은 층).
 * 같은 이름은 40m 넘게 떨어진 경우만 따로 둠. 진행거리(at) 순.
 */
export function routeLandmarks(area, route, maxDist = 18) {
  const out = [];
  for (const poi of area.pois) {
    if (!poi.name && !poi.ref && !poi.nameEn) continue;
    let best = null;
    for (const sg of route.segments) {
      if (sg.edge.connector) continue;
      if (!poi.levelGuessed && !poi.levels.includes(sg.level)) continue;
      const pr = projectToSegment(poi, sg.from, sg.to);
      if (pr.dist <= maxDist && (!best || pr.dist < best.d)) best = { d: pr.dist, at: route.cum[sg.i] + pr.t * sg.len, level: sg.level };
    }
    if (!best) continue;
    const exit = (poi.type || '').includes('출입구') || poi.type === '역';
    out.push({ ...landmarkInfo(poi), ...best, exit });
  }
  out.sort((a, b) => a.at - b.at);
  const kept = [];
  for (const lm of out) {
    const same = kept.find((k) => k.label === lm.label && distance(k, lm) < 40);
    if (same) { if (lm.d < same.d) Object.assign(same, lm); continue; }
    kept.push(lm);
  }
  return kept;
}

/**
 * 갈림길 근처에서 눈에 잘 띄는 표지 고르기.
 * 출구 번호·역 출입구가 가장 좋고(안내판에 크게 적힘), 다음이 이름 있는 가게.
 */
function nearbyLandmark(area, p, level, maxDist = 20) {
  let best = null;
  for (const poi of area.pois) {
    if (!poi.name && !poi.ref && !poi.nameEn) continue;
    if (level != null && !poi.levelGuessed && !poi.levels.includes(level)) continue;
    const d = distance(p, poi);
    if (d > maxDist) continue;
    const exit = (poi.type || '').includes('출입구') || poi.type === '역';
    // 거리 + 종류 가산: 출구는 10m 더 가까운 것처럼, 층이 확실하면 3m
    const score = d - (exit ? 10 : 0) - (poi.levelGuessed ? 0 : 3) - (poi.nameEn ? 2 : 0);
    if (!best || score < best.score) best = { poi, d, score };
  }
  return best ? landmarkInfo(best.poi) : null;
}

const KIND_WORD = { steps: '계단으로', escalator: '에스컬레이터로', elevator: '엘리베이터로' };

/** 턴·층 이동 안내 목록 */
export function buildInstructions(area, route) {
  const out = [];
  const segs = route.segments;
  if (!segs.length) return out;
  out.push({ at: 0, level: segs[0].level, text: `${levelName(segs[0].level)}에서 출발` });
  let acc = 0;
  let prevBear = null;
  let prevName = '';
  for (let i = 0; i < segs.length; i++) {
    const sg = segs[i];
    const prev = segs[i - 1];
    const at = route.cum[i];
    // 층 이동
    if (sg.edge.connector && (!prev || !prev.edge.connector)) {
      const word = KIND_WORD[sg.edge.kind] || '연결 통로로';
      const to = sg.toLevel;
      const dir = to > sg.level ? '올라가기' : to < sg.level ? '내려가기' : '이동';
      out.push({
        at, level: sg.level, toLevel: to, kind: 'level', point: sg.from,
        text: `${word} ${levelName(to)}까지 ${dir}`,
      });
      prevBear = null;
      acc = 0;
      continue;
    }
    // 연결 선분 없이 한 지점(엘리베이터 등)에서 층이 바뀌는 경우
    if (prev && !prev.edge.connector && !sg.edge.connector && prev.level !== sg.level) {
      const isElev = area.elevatorNodes.has(sg.from.id);
      const dir = sg.level > prev.level ? '올라가기' : '내려가기';
      out.push({
        at, level: prev.level, toLevel: sg.level, kind: 'level', point: sg.from,
        text: `${isElev ? '엘리베이터로' : '층 이동 통로로'} ${levelName(sg.level)}까지 ${dir}`,
      });
      prevBear = null;
      acc = 0;
    }
    if (sg.len < 0.5) continue;
    const b = bearing(sg.from, sg.to);
    if (prevBear != null && !sg.edge.connector) {
      const d = angleDiff(prevBear, b);
      if (Math.abs(d) >= 35 && acc >= 4) {
        const turn = Math.abs(d) > 150 ? '되돌아가세요'
          : d > 0 ? (d > 120 ? '오른쪽 뒤로 꺾으세요' : '오른쪽으로 도세요')
          : (d < -120 ? '왼쪽 뒤로 꺾으세요' : '왼쪽으로 도세요');
        const lms = nearbyLandmarks(area, sg.from, sg.level, 30, 5);
        const lm = lms[0] && lms[0].d <= 20 ? lms[0] : null; // 안내 글에는 가까운 것만
        const via = sg.edge.name && sg.edge.name !== prevName ? sg.edge.name : '';
        out.push({
          at, level: sg.level, kind: 'turn', dir: d, point: sg.from, lm, lms, inBear: prevBear, outBear: b, via,
          text: `${lm ? `${landmarkText(lm)} 앞에서 ` : ''}${turn}${via ? ` (「${via}」 쪽)` : ''}`,
        });
        acc = 0;
      }
    }
    acc += sg.len;
    prevBear = b;
    if (!sg.edge.connector && sg.edge.kind !== 'approach') prevName = sg.edge.name || prevName;
  }
  const lm = nearbyLandmark(area, route.points[route.points.length - 1], route.endLevel, 25);
  out.push({ at: route.total, level: route.endLevel, kind: 'arrive', lm, text: `도착${lm ? ` (${landmarkText(lm)} 근처)` : ''}` });
  // 층 이동 지점에도 가까운 표지를 붙여 둠 (확인 카드용)
  for (const st of out) if (st.kind === 'level' && st.point && !st.lm) st.lm = nearbyLandmark(area, st.point, st.level, 15);
  // 각 안내까지의 거리 문구
  for (let i = 0; i < out.length - 1; i++) out[i].distToNext = out[i + 1].at - out[i].at;
  return out;
}

/** 경로 위 진행거리(m) → 좌표·층 */
export function pointAt(route, s) {
  const { cum, segments } = route;
  if (!segments.length) return { lat: route.points[0].lat, lng: route.points[0].lng, level: route.startLevel, segIndex: 0 };
  s = Math.max(0, Math.min(route.total, s));
  let lo = 0, hi = segments.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (cum[mid + 1] < s) lo = mid + 1; else hi = mid;
  }
  const sg = segments[lo];
  const t = sg.len ? (s - cum[lo]) / sg.len : 0;
  const lvl = sg.edge.connector && t > 0.5 ? sg.toLevel : sg.level;
  return {
    lat: sg.from.lat + (sg.to.lat - sg.from.lat) * t,
    lng: sg.from.lng + (sg.to.lng - sg.from.lng) * t,
    level: lvl,
    segIndex: lo,
    bearing: bearing(sg.from, sg.to),
  };
}

/** 좌표를 경로에 투영 → 진행거리. 근처 구간만 보려면 around/window 지정 */
export function projectOnRoute(route, p, around = null, window = Infinity) {
  let best = null;
  for (const sg of route.segments) {
    const s0 = route.cum[sg.i];
    if (around != null && (s0 + sg.len < around - window || s0 > around + window)) continue;
    const pr = projectToSegment(p, sg.from, sg.to);
    if (!best || pr.dist < best.dist) best = { s: s0 + pr.t * sg.len, dist: pr.dist, level: sg.level };
  }
  return best;
}

/** 현재 진행거리 기준 다음 안내 */
export function nextInstruction(route, s) {
  for (const st of route.steps) {
    if (st.at > s + 2) return { ...st, remaining: st.at - s };
  }
  return { ...route.steps[route.steps.length - 1], remaining: Math.max(0, route.total - s) };
}

/** 경로 중 지하·실내·바깥 길이 비율 */
export function zoneShare(route) {
  const m = { under: 0, indoor: 0, surface: 0 };
  for (const sg of route.segments) m[sg.edge ? edgeZone(sg.edge) : (sg.level < 0 ? 'under' : 'surface')] += sg.len;
  const t = route.total || 1;
  return { under: m.under / t, indoor: m.indoor / t, surface: m.surface / t, meters: m };
}

export function summarize(route) {
  const changes = route.steps.filter((x) => x.kind === 'level').length;
  const z = zoneShare(route);
  return `${fmtDist(route.total)} · 약 ${Math.max(1, Math.round(route.total / 70))}분${changes ? ` · 층 이동 ${changes}번` : ''} · 지하 ${Math.round(z.under * 100)}%`;
}

/**
 * 경로 데이터가 얼마나 믿을 만한지.
 * 추정 구간: 길 데이터 밖을 가로지르는 구간, 층 정보가 없는 실내·지하 통로, 계단 없이 층이 바뀌는 곳.
 * @returns {{ uncertainM, share, spans: Array<[number, number]>, reasons: string[] }}
 */
export function routeConfidence(route) {
  const spans = [];
  const reasons = new Set();
  let unc = 0;
  const mark = (s0, s1, why) => {
    unc += s1 - s0;
    reasons.add(why);
    const last = spans[spans.length - 1];
    if (last && s0 - last[1] < 1) last[1] = s1; else spans.push([s0, s1]);
  };
  route.segments.forEach((sg, i) => {
    const s0 = route.cum[sg.i ?? i], s1 = s0 + sg.len;
    const e = sg.edge;
    if (!e) return;
    if (e.kind === 'approach' && sg.len > 15) mark(s0, s1, '길 데이터 밖을 가로지름');
    else if (e.levelGuessed && (e.indoor || sg.level < 0)) mark(s0, s1, '층 정보 없는 통로');
    else {
      const prev = route.segments[i - 1];
      if (prev && prev.edge && !prev.edge.connector && !e.connector && prev.level !== sg.level) mark(s0, Math.min(s1, s0 + 10), '계단 없이 층이 바뀜');
    }
  });
  const share = route.total ? unc / route.total : 0;
  return { uncertainM: unc, share, spans, reasons: [...reasons] };
}
