// 층을 고려한 보행 경로 계산 (A*) 과 안내 문장 만들기
import { distance, bearing, angleDiff, projectToSegment, fmtDist } from './geo.js';
import { levelName } from './levels.js';
import { poiLabel } from './osm.js';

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
 * 선분의 종류: under(지하), indoor(지상이지만 건물·역 안), surface(바깥 길)
 * 이 앱은 GPS가 안 되는 곳을 위한 것이므로 기본으로 지하·실내 통로를 강하게 선호함
 */
export function edgeZone(e) {
  if (e.levels.some((l) => l < 0)) return 'under';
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
export function findRoute(area, start, startLevel, goal, goalLevel, opts = {}) {
  const s = nearestEdge(area, start, startLevel);
  const g = nearestEdge(area, goal, goalLevel);
  if (!s || !g) return null;

  // 가상 노드 S / T 를 각 선분 위에 끼워 넣음
  const S = 'S', T = 'T';
  const virt = new Map(); // id → {lat,lng}
  virt.set(S, s.point);
  virt.set(T, g.point);
  const extra = new Map(); // id → [{to, cost, edge}]
  const addExtra = (from, to, cost, edge) => {
    if (!extra.has(from)) extra.set(from, []);
    extra.get(from).push({ to, cost, edge });
  };
  const splitEdge = (id, pr) => {
    const e = pr.edge;
    const ca = edgeCost(e, opts) * pr.t;
    const cb = edgeCost(e, opts) * (1 - pr.t);
    // 일방통행(에스컬레이터) 방향을 지킴
    if (e.oneway !== -1) { addExtra(e.a, id, ca, e); addExtra(id, e.b, cb, e); }
    if (e.oneway !== 1) { addExtra(e.b, id, cb, e); addExtra(id, e.a, ca, e); }
  };
  splitEdge(S, s);
  splitEdge(T, g);
  if (s.edgeIndex === g.edgeIndex) {
    const e = s.edge;
    const forward = g.t >= s.t;
    const ok = (forward && e.oneway !== -1) || (!forward && e.oneway !== 1);
    if (ok) addExtra(S, T, edgeCost(e, opts) * Math.abs(g.t - s.t), e);
  }

  const pos = (id) => virt.get(id) || area.nodes.get(id);
  const goalPt = g.point;
  const gScore = new Map([[S, 0]]);
  const came = new Map();
  const heap = new Heap();
  heap.push(S, distance(s.point, goalPt));
  const closed = new Set();
  let found = false;
  let guard = 0;

  while (heap.size) {
    const cur = heap.pop();
    if (cur === T) { found = true; break; }
    if (closed.has(cur)) continue;
    closed.add(cur);
    if (++guard > 400000) break;
    const gc = gScore.get(cur);
    const neighbors = [];
    for (const ei of area.adj.get(cur) || []) {
      const e = area.edges[ei];
      if (e.a === cur && e.oneway !== -1) neighbors.push({ to: e.b, cost: edgeCost(e, opts), edge: e });
      else if (e.b === cur && e.oneway !== 1) neighbors.push({ to: e.a, cost: edgeCost(e, opts), edge: e });
    }
    for (const x of extra.get(cur) || []) neighbors.push(x);
    for (const nb of neighbors) {
      if (closed.has(nb.to)) continue;
      let cost = gc + nb.cost;
      if (area.elevatorNodes.has(nb.to)) cost += 15;
      if (cost < (gScore.get(nb.to) ?? Infinity)) {
        gScore.set(nb.to, cost);
        came.set(nb.to, { from: cur, edge: nb.edge });
        heap.push(nb.to, cost + distance(pos(nb.to), goalPt));
      }
    }
  }
  if (!found) return null;

  // 경로 복원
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
  const segLevels = edgesOnPath.map((e) => (e.levels.length === 1 && !e.connector ? e.levels[0] : null));
  let last = startLevel ?? segLevels.find((l) => l != null) ?? 0;
  for (let i = 0; i < segLevels.length; i++) {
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

function nearbyLandmark(area, p, level, maxDist = 20) {
  let best = null;
  for (const poi of area.pois) {
    if (!poi.name && !poi.ref) continue;
    if (level != null && !poi.levelGuessed && !poi.levels.includes(level)) continue;
    const d = distance(p, poi);
    if (d <= maxDist && (!best || d < best.d)) best = { poi, d };
  }
  return best ? poiLabel(best.poi) : null;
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
        const lm = nearbyLandmark(area, sg.from, sg.level);
        out.push({
          at, level: sg.level, kind: 'turn', dir: d, point: sg.from,
          text: `${lm ? `「${lm}」 근처에서 ` : ''}${turn}`,
        });
        acc = 0;
      }
    }
    acc += sg.len;
    prevBear = b;
  }
  const lm = nearbyLandmark(area, route.points[route.points.length - 1], route.endLevel, 25);
  out.push({ at: route.total, level: route.endLevel, kind: 'arrive', text: `도착${lm ? ` (「${lm}」 근처)` : ''}` });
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
