// 받아 둔 지역에 지하 통로 데이터가 얼마나 있고, 서로 이어져 있는지 살펴봄
import { edgeZone } from './route.js';
import { distance } from './geo.js';

/**
 * @returns {{ totalM, byLevel: Map<number, number>, components: Array<{lenM, levels:Set<number>, center}>,
 *            largestShare, links, verdict: 'none'|'thin'|'broken'|'ok' }}
 */
export function undergroundReport(area) {
  const parent = new Map();
  const find = (x) => {
    let r = x;
    while (parent.get(r) !== r) r = parent.get(r);
    while (parent.get(x) !== r) { const n = parent.get(x); parent.set(x, r); x = n; }
    return r;
  };
  const add = (x) => { if (!parent.has(x)) parent.set(x, x); };
  const union = (a, b) => { add(a); add(b); const ra = find(a), rb = find(b); if (ra !== rb) parent.set(ra, rb); };

  const byLevel = new Map();
  let totalM = 0;
  let links = 0; // 지하 ↔ 지상을 잇는 계단·에스컬레이터·엘리베이터 수
  const under = [];
  for (const e of area.edges) {
    if (edgeZone(e) !== 'under') continue;
    under.push(e);
    totalM += e.len;
    for (const l of e.levels) if (l < 0) byLevel.set(l, (byLevel.get(l) || 0) + e.len / e.levels.filter((x) => x < 0).length);
    if (e.levels.some((l) => l >= 0)) links++;
    union(e.a, e.b);
  }
  // 지하 선분과 맞닿은 층 연결 선분(레벨 표기가 없는 계단 등)도 연결로 셈
  for (const e of area.edges) {
    if (!e.connector || edgeZone(e) === 'under') continue;
    if (parent.has(e.a) || parent.has(e.b)) links++;
  }
  const comp = new Map();
  for (const e of under) {
    const r = find(e.a);
    let c = comp.get(r);
    if (!c) comp.set(r, (c = { lenM: 0, levels: new Set(), lat: 0, lng: 0, n: 0 }));
    c.lenM += e.len;
    e.levels.forEach((l) => l < 0 && c.levels.add(l));
    const p = area.nodes.get(e.a);
    if (p) { c.lat += p.lat; c.lng += p.lng; c.n++; }
  }
  const components = [...comp.values()]
    .map((c) => ({ lenM: c.lenM, levels: c.levels, center: c.n ? { lat: c.lat / c.n, lng: c.lng / c.n } : null }))
    .sort((a, b) => b.lenM - a.lenM);
  const big = components.filter((c) => c.lenM >= 50);
  const largestShare = totalM ? components[0].lenM / totalM : 0;
  let verdict = 'ok';
  if (totalM < 100) verdict = 'none';
  else if (totalM < 600) verdict = 'thin';
  else if (big.length > 3 && largestShare < 0.6) verdict = 'broken';
  return { totalM, byLevel, components, bigCount: big.length, largestShare, links, verdict };
}

/** 사람이 읽을 한두 문장 */
export function describeUnderground(rep, levelName) {
  const lv = [...rep.byLevel.entries()].sort((a, b) => b[0] - a[0]).map(([l, m]) => `${levelName(l)} ${(m / 1000).toFixed(1)}km`).join(', ');
  if (rep.verdict === 'none') return { level: 'bad', text: '이 범위에는 지하 통로 데이터가 거의 없어요. OpenStreetMap에 지하상가가 그려져 있지 않으면 지상 길로만 안내할 수 있어요.' };
  const base = `지하 통로 ${(rep.totalM / 1000).toFixed(1)}km (${lv}) · 지상과 잇는 계단·에스컬레이터 ${rep.links}곳`;
  if (rep.verdict === 'thin') return { level: 'warn', text: `${base}. 지하 데이터가 적어서 경로 일부가 지상으로 나올 수 있어요.` };
  if (rep.verdict === 'broken') return { level: 'warn', text: `${base}. 지하 통로가 ${rep.bigCount}덩어리로 끊겨 있어(가장 큰 덩어리 ${Math.round(rep.largestShare * 100)}%) 덩어리 사이는 지상으로 이어질 수 있어요.` };
  return { level: 'ok', text: `${base}. 가장 큰 연결 덩어리가 ${Math.round(rep.largestShare * 100)}%예요.` };
}

/** 지점 근처의 지하 통로 (maxDist m 안) */
export function nearestUnderground(area, p, maxDist = 20) {
  let best = null;
  const dLat = maxDist / 111320 * 3;
  for (const e of area.edges) {
    if (edgeZone(e) !== 'under') continue;
    const a = area.nodes.get(e.a), b = area.nodes.get(e.b);
    if (!a || !b) continue;
    if (Math.abs(a.lat - p.lat) > dLat && Math.abs(b.lat - p.lat) > dLat) continue;
    // 선분 위 가장 가까운 점
    const kx = Math.cos((p.lat * Math.PI) / 180);
    const ax = (a.lng - p.lng) * kx, ay = a.lat - p.lat, bx = (b.lng - p.lng) * kx, by = b.lat - p.lat;
    const dx = bx - ax, dy = by - ay;
    const L = dx * dx + dy * dy;
    const t = L ? Math.max(0, Math.min(1, -(ax * dx + ay * dy) / L)) : 0;
    const q = { lat: a.lat + (b.lat - a.lat) * t, lng: a.lng + (b.lng - a.lng) * t };
    const d = distance(p, q);
    if (d <= maxDist && (!best || d < best.dist)) best = { edge: e, point: q, dist: d, level: Math.max(...e.levels.filter((l) => l < 0)) };
  }
  return best;
}
