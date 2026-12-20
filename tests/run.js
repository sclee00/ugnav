// 경로 계산 자체 시험 (node tests/run.js). 인터넷·의존성 필요 없음.
import { buildArea, searchPois, serializeArea, deserializeArea } from '../js/osm.js';
import { findRoute, pointAt, projectOnRoute, nextInstruction, summarize } from '../js/route.js';
import { offset, distance } from '../js/geo.js';

let fails = 0;
const ok = (c, msg) => { console.log(`${c ? '✓' : '✗'} ${msg}`); if (!c) fails++; };

// 가상의 2층 구조: 지상(level 0) 길 → 계단 → 지하 1층(B1) 통로, 에스컬레이터(지하→지상 한쪽 방향), 엘리베이터 노드
const O = { lat: 34.7000, lng: 135.5000 };
const P = (e, n) => { const a = offset(O, 90, e); const b = offset(a, 0, n); return { lat: b.lat, lon: b.lng }; };
const N = {
  1: P(0, 0), 2: P(100, 0), 3: P(200, 0),        // 지상 길
  4: P(100, -10),                                  // 계단 아래(B1)
  5: P(100, -20), 6: P(200, -20), 7: P(300, -20),  // B1 통로
  8: P(300, 0),                                     // 에스컬레이터 위(지상)
  9: P(200, -40),                                   // 엘리베이터 (B1↔B2)
  10: P(250, -40),                                  // B2 통로 끝
};
const way = (id, nodes, tags) => ({ type: 'way', id, nodes, tags, geometry: nodes.map((n) => N[n]) });
const json = {
  elements: [
    way(100, [1, 2, 3], { highway: 'footway' }),
    way(101, [2, 4], { highway: 'steps', level: '-1;0' }),
    way(102, [4, 5, 6, 7], { highway: 'footway', level: '-1', tunnel: 'yes' }),
    way(103, [7, 8], { highway: 'steps', conveying: 'forward', level: '-1;0' }), // B1→지상만
    way(104, [6, 9], { highway: 'footway', level: '-1' }),
    way(105, [9, 10], { highway: 'footway', level: '-2' }),
    way(106, [8, 3], { highway: 'footway' }),
    { type: 'node', id: 9, lat: N[9].lat, lon: N[9].lon, tags: { highway: 'elevator', level: '-2;-1' } },
    { type: 'node', id: 900, ...P(205, -22), tags: { shop: 'bakery', name: 'ベーカリー大阪', 'name:en': 'Bakery Osaka', level: '-1' } },
    { type: 'node', id: 901, ...P(250, -42), tags: { shop: 'books', name: '本屋', level: '-2' } },
    { type: 'node', id: 902, ...P(300, 2), tags: { railway: 'subway_entrance', ref: 'A3', name: '梅田駅' } },
  ],
};

const area = buildArea(json, { s: 0, w: 0, n: 1, e: 1 });
ok(area.levels.join(',') === '0,-1,-2', `층 목록 ${area.levels}`);
ok(area.edges.length === 2 + 1 + 3 + 1 + 1 + 1 + 1, `선분 수 ${area.edges.length}`);
ok(area.pois.length === 4, `POI 수 ${area.pois.length}`);

const s1 = searchPois(area, 'bakery');
ok(s1[0]?.poi.name === 'ベーカリー大阪', '영문 이름으로 일본 상호 검색');
ok(searchPois(area, 'ﾍﾞｰｶﾘｰ')[0]?.poi.id === 'node/900', '반각 가타카나 검색(NFKC)');
ok(searchPois(area, '出口A3')[0]?.poi.ref === 'A3', '출구 번호 검색');

// 1) 지상 node1 근처 → B1 빵집: 계단으로 내려가야 함
const start = { lat: N[1].lat, lng: N[1].lon };
const bakery = area.pois.find((p) => p.id === 'node/900');
const r1 = findRoute(area, start, 0, bakery, -1);
ok(!!r1, '경로 1 찾음');
ok(r1 && r1.steps.some((s) => s.kind === 'level' && s.toLevel === -1 && s.text.includes('계단')), '계단으로 B1 내려가기 안내');
ok(r1 && Math.abs(r1.total - 215) < 15, `경로 1 길이 ${r1 && Math.round(r1.total)}m (약 215m)`);
console.log('   ', r1.steps.map((s) => s.text).join(' → '), '|', summarize(r1));

// 2) B1 node7 근처 → 지상 node8: 에스컬레이터 정방향(위로) 사용 가능
const r2 = findRoute(area, { lat: N[7].lat, lng: N[7].lon }, -1, { lat: N[8].lat, lng: N[8].lon }, 0);
ok(r2 && r2.steps.some((s) => s.text.includes('에스컬레이터')), '에스컬레이터로 올라가기');

// 3) 지상 node8 → B1 node7: 에스컬레이터는 반대 방향이라 못 탐 → 계단으로 돌아감
const r3 = findRoute(area, { lat: N[8].lat, lng: N[8].lon }, 0, { lat: N[7].lat, lng: N[7].lon }, -1);
ok(r3 && !r3.segments.some((s) => s.edge.kind === 'escalator'), '거꾸로 가는 에스컬레이터는 피함');
ok(r3 && r3.total > 250, `돌아가는 길 ${r3 && Math.round(r3.total)}m`);

// 4) B2 서점까지: 엘리베이터 노드로 층 이동
const books = area.pois.find((p) => p.id === 'node/901');
const r4 = findRoute(area, start, 0, books, -2);
ok(r4 && r4.endLevel === -2, 'B2 도착');
ok(r4 && r4.segments.some((s) => s.level === -2), 'B2 구간 포함');
ok(r4 && r4.steps.some((s) => s.text.startsWith('엘리베이터로 B2')), '엘리베이터로 B2 안내');
console.log('   ', r4.steps.map((s) => s.text).join(' → '));

// 5) 진행거리 ↔ 좌표
const mid = pointAt(r1, 150);
const back = projectOnRoute(r1, mid);
ok(Math.abs(back.s - 150) < 1, `진행거리 왕복 ${back.s.toFixed(1)}`);
ok(mid.level === -1, `150m 지점은 B1 (${mid.level})`);
const nx = nextInstruction(r1, 10);
ok(nx && nx.remaining > 0, `다음 안내: ${nx.text} (${Math.round(nx.remaining)}m)`);

// 6) 계단 피하기
const r5 = findRoute(area, start, 0, bakery, -1, { avoidStairs: true });
ok(!!r5, '계단 피하기 옵션에서도 경로(대안 없으면 계단 사용)');

// 7) 직렬화
const a2 = deserializeArea(structuredClone(serializeArea(area)));
ok(findRoute(a2, start, 0, bakery, -1)?.total === r1.total, '저장 후 복원해도 같은 경로');

ok(distance(start, bakery) > 0, 'geo');

// 7-1) 지하 우선: 바깥 길이 조금 짧아도 지하 통로로 가서 출구 바로 앞 계단으로 올라감
{
  const { zoneShare } = await import('../js/route.js');
  const { undergroundReport, nearestUnderground } = await import('../js/underground.js');
  const O2 = { lat: 34.70, lng: 135.50 };
  const P2 = (e, n) => { const q = offset(offset(O2, 90, e), 0, n); return { lat: q.lat, lon: q.lng }; };
  const M = { 1: P2(0, 0), 2: P2(0, 3), 3: P2(300, 3), 4: P2(10, 0), 5: P2(320, 0), 6: P2(320, 3), 7: P2(500, 80), 8: P2(520, 80) };
  const W = (id, nodes, tags) => ({ type: 'way', id, nodes, tags, geometry: nodes.map((n) => M[n]) });
  const ar = buildArea({ elements: [
    W(1, [1, 2], { highway: 'steps', level: '-1;0' }), // 출발점 바로 옆 계단
    W(2, [2, 3], { highway: 'footway' }), // 바깥 길 300m
    W(3, [3, 6], { highway: 'footway' }),
    W(4, [1, 4, 5], { highway: 'footway', indoor: 'yes', level: '-1' }), // 지하 통로 320m
    W(5, [5, 6], { highway: 'steps', level: '-1;0' }), // 출구 계단
    W(6, [7, 8], { highway: 'corridor', level: '-1' }), // 떨어진 지하 통로 조각
  ] });
  const st = { lat: M[1].lat, lng: M[1].lon }, ex = { lat: M[6].lat, lng: M[6].lon };
  const plain = findRoute(ar, st, -1, ex, 0, { preferUnderground: false });
  const pref = findRoute(ar, st, -1, ex, 0, {});
  ok(zoneShare(plain).surface > 0.8, `지하 우선 끔: 바깥 길 ${Math.round(zoneShare(plain).surface * 100)}%`);
  ok(zoneShare(pref).under > 0.9 && pref.total < plain.total + 40, `지하 우선(기본): 지하 ${Math.round(zoneShare(pref).under * 100)}%, ${Math.round(pref.total)}m`);
  const rep = undergroundReport(ar);
  ok(rep.components.length === 2 && rep.links >= 2, `지하 통로 덩어리 ${rep.components.length}개, 연결 계단 ${rep.links}곳`);
  const nu = nearestUnderground(ar, { lat: M[4].lat + 0.00005, lng: M[4].lon }, 20);
  ok(nu && nu.level === -1, '찍은 곳 근처 지하 통로 찾기');
}

// 7-2) 경로 이상 사례: 출발점 바로 옆 막다른 길, 층 두 개 적힌 긴 통로, 선로, 계단 없는 층 점프
{
  const { buildInstructions } = await import('../js/route.js');
  const O3 = { lat: 34.71, lng: 135.50 };
  const P3 = (e, n) => { const q = offset(offset(O3, 90, e), 0, n); return { lat: q.lat, lon: q.lng }; };
  const M = {
    1: P3(0, 0), 2: P3(-300, 0),          // 큰길(서쪽으로 300m)
    3: P3(5, 4), 4: P3(90, 4),            // 출발점 바로 옆, 동쪽으로만 뻗은 막다른 길 (출발점에서 4m)
    5: P3(90, 0),                          // 막다른 길이 큰길과 만나는 곳(동쪽 끝)
    6: P3(-300, 1), 7: P3(-800, 1),       // 선로 (큰길과 나란히)
  };
  const W = (id, nodes, tags) => ({ type: 'way', id, nodes, tags, geometry: nodes.map((n) => M[n]) });
  const ar = buildArea({ elements: [
    W(1, [5, 1, 2], { highway: 'footway' }),             // 출발점에서 6m 떨어진 큰길
    W(2, [3, 4, 5], { highway: 'footway' }),             // 막다른 곁길: 동쪽 끝에서만 큰길과 이어짐
    W(3, [6, 7], { railway: 'rail', highway: 'footway' }),
  ] });
  const st = { lat: P3(10, 3).lat, lng: P3(10, 3).lon }, goal = { lat: M[2].lat, lng: M[2].lon };
  const r = findRoute(ar, st, 0, goal, 0);
  ok(r && r.total < 340, `출발점 옆 막다른 길로 돌아가지 않음 (${Math.round(r?.total)}m, 직선 310m)`);
  ok(!r.steps.some((x) => x.kind === 'turn' && /되돌아|뒤로/.test(x.text)), '처음에 되돌아가는 안내 없음');
  ok(!ar.edges.some((e) => e.wayId === 3), '선로(railway=rail)는 걷는 길에서 뺌');

  // 층 두 개 적힌 긴 통로('0;1', 400m)는 층 연결 통로가 아님
  const Q = { 1: P3(0, 50), 2: P3(400, 50), 3: P3(400, 60) };
  const W2 = (id, nodes, tags) => ({ type: 'way', id, nodes, tags, geometry: nodes.map((n) => Q[n]) });
  const ar2 = buildArea({ elements: [
    W2(1, [1, 2], { highway: 'footway', level: '0;1' }),
    W2(2, [2, 3], { highway: 'steps', level: '0;1' }),
  ] });
  ok(!ar2.edges[0].connector && ar2.edges[1].connector, '긴 2층 표기 통로는 일반 통로, 짧은 계단은 연결');
  const r2 = findRoute(ar2, { lat: Q[1].lat, lng: Q[1].lon }, 0, { lat: Q[2].lat, lng: Q[2].lon }, 0);
  ok(r2 && r2.segments.every((x) => x.level === 0) && !r2.steps.some((x) => x.kind === 'level'), '긴 2층 표기 통로를 걸어도 층 이동 안내 없음');
  // 예전에 저장한 데이터도 불러올 때 고쳐짐
  const old = serializeArea(ar2);
  old.ways.forEach((w) => { w.connector = true; });
  ok(!deserializeArea(structuredClone(old)).edges[0].connector, '예전 저장 데이터의 긴 통로도 불러올 때 일반 통로로');

  // 계단 없이 1F 길과 B1 통로가 한 점에서 이어진 데이터: 조금 돌아가도 계단 쪽을 택함
  const R = { 1: P3(0, 200), 2: P3(100, 200), 3: P3(200, 200), 4: P3(100, 195), 5: P3(105, 195) };
  const W3 = (id, nodes, tags) => ({ type: 'way', id, nodes, tags, geometry: nodes.map((n) => R[n]) });
  const ar3 = buildArea({ elements: [
    W3(1, [1, 2], { highway: 'footway' }),
    W3(2, [2, 3], { highway: 'corridor', level: '-1' }),     // 1F 길 끝에 계단 없이 붙은 B1 통로
    W3(3, [2, 4], { highway: 'footway' }),
    W3(4, [4, 5], { highway: 'steps', level: '-1;0' }),
    W3(5, [5, 3], { highway: 'corridor', level: '-1' }),
  ] });
  const r3 = findRoute(ar3, { lat: R[1].lat, lng: R[1].lon }, 0, { lat: R[3].lat, lng: R[3].lon }, -1);
  ok(r3 && r3.segments.some((x) => x.edge.kind === 'steps'), '계단 없는 층 점프보다 계단 길을 고름');
}

// 7-3) 받은 지도 겹침 확인
{
  const { coverage, supersededBy } = await import('../js/areas.js');
  const A = { key: 'a', bbox: { s: 34.70, w: 135.49, n: 34.71, e: 135.50 } };
  const B = { key: 'b', bbox: { s: 34.70, w: 135.50, n: 34.71, e: 135.51 } };
  const inner = { s: 34.702, w: 135.492, n: 34.708, e: 135.498 };
  ok(coverage([A, B], inner).frac > 0.99, '이미 받은 지도 안쪽 범위 → 다시 받지 않음');
  const across = { s: 34.702, w: 135.495, n: 34.708, e: 135.505 };
  const c = coverage([A, B], across);
  ok(c.frac < 0.6 && c.union > 0.95, `두 지도에 걸친 범위: 한 지도 ${Math.round(c.frac * 100)}%, 합치면 ${Math.round(c.union * 100)}%`);
  ok(coverage([A], { s: 34.72, w: 135.52, n: 34.73, e: 135.53 }).frac === 0, '떨어진 범위는 새로 받음');
  const big = { s: 34.69, w: 135.48, n: 34.72, e: 135.505 };
  ok(supersededBy([A, B], big, 'new').map((r) => r.key).join() === 'a', '새 지도가 통째로 품는 예전 지도만 지움');
}

// 8) 지상 GPS 보폭 학습 (보폭 0.72m로 걸으며 GPS 흔들림·나쁜 값 섞음)
{
  const { StrideCalibrator, averageStride } = await import('../js/stridecal.js');
  const cal = new StrideCalibrator();
  const O = { lat: 34.70, lng: 135.49 };
  let rnd = 1; const r = () => ((rnd = (rnd * 16807) % 2147483647) / 2147483647 - 0.5);
  const truth = 0.72;
  for (let i = 0; i <= 240; i++) {
    const t = i * 1000;
    const steps = Math.round(i * 1.8); // 초당 1.8걸음
    const along = steps * truth;
    const p = offset(O, 60, along);
    const bad = i % 37 === 5; // 가끔 정확도 나쁜 값
    const jump = i === 120; // 순간이동 값
    const q = jump ? offset(p, 150, 80) : offset(p, r() * 360 + 180, Math.abs(r()) * 6);
    cal.addFix({ lat: q.lat, lng: q.lng, acc: bad ? 40 : 6 + Math.abs(r()) * 5, t }, steps);
  }
  ok(cal.ready, `GPS 보폭 학습 완료 (${Math.round(cal.dist)}m, ${cal.steps}걸음)`);
  ok(Math.abs(cal.stride - truth) < 0.05, `학습한 보폭 ${cal.stride.toFixed(3)} ≈ ${truth}`);
  ok(cal.rejected > 0, `나쁜 GPS 값 버림 ${cal.rejected}개`);
  const idle = new StrideCalibrator();
  for (let i = 0; i < 60; i++) { const q = offset(O, r() * 360 + 180, Math.abs(r()) * 5); idle.addFix({ lat: q.lat, lng: q.lng, acc: 8, t: i * 1000 }, i); }
  ok(idle.dist < 20 && !idle.ready, `제자리에서는 거리가 쌓이지 않음 (${idle.dist.toFixed(1)}m)`);
  ok(averageStride([{ stride: 0.7, dist: 100 }, { stride: 0.8, dist: 300 }]) === 0.78, '여러 번 학습 가중 평균');
}
// 지도 서버: 한 곳이 안 되면 다음 서버, 된 서버를 기억, 시간 초과면 칸을 쪼갬
{
  const { fetchArea, fetchAreaTiled, OVERPASS_ENDPOINTS } = await import('../js/osm.js');
  const store = {};
  globalThis.localStorage = { getItem: (k) => store[k] ?? null, setItem: (k, v) => { store[k] = String(v); } };
  const calls = [];
  globalThis.fetch = async (url) => {
    calls.push(url);
    if (url === OVERPASS_ENDPOINTS[0]) return { ok: false, status: 504, json: async () => ({}) };
    return { ok: true, status: 200, json: async () => ({ elements: [{ type: 'node', id: 1 }] }) };
  };
  const b = { s: 37.508, w: 127.056, n: 37.515, e: 127.064 };
  const j = await fetchArea(b, { perServerMs: 1000 });
  ok(j.elements.length === 1 && calls.length === 2 && store['ugnav.overpassServer'] === OVERPASS_ENDPOINTS[1], '첫 서버가 504면 다음 서버로, 된 서버를 기억');
  calls.length = 0;
  await fetchArea(b, { perServerMs: 1000 });
  ok(calls[0] === OVERPASS_ENDPOINTS[1] && calls.length === 1, '다음에는 된 서버부터');
  globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => ({ elements: [], remark: 'runtime error: Query timed out in "query" at line 3' }) });
  let msg = '';
  try { await fetchArea(b, { perServerMs: 1000 }); } catch (e) { msg = e.message; }
  ok(/모두 실패/.test(msg) && /시간 초과/.test(msg) && msg.includes('overpass.private.coffee'), '200인데 중간에 끊긴 결과는 실패로, 서버별 이유: ' + msg);
  // 큰 칸이 시간 초과면 4칸으로 쪼개 받음
  let n = 0;
  const big = { s: 37.505, w: 127.050, n: 37.5165, e: 127.0645 }; // 약 1.28km
  const fetchTile = async (t) => {
    n++;
    const side = distance({ lat: t.s, lng: t.w }, { lat: t.n, lng: t.w });
    if (side > 700) { const e = new Error('x'); e.fails = ['a: 시간 초과(붐빔)']; throw e; }
    return { elements: [{ type: 'node', id: n }] };
  };
  const tj = await fetchAreaTiled(big, { fetchTile });
  ok(tj.elements.length === 4, `빽빽한 곳은 칸을 쪼개 받음 (${tj.elements.length}칸)`);
}
// 편각 (WMM2025): 서울·오사카는 서쪽으로 8~9°
{
  const { magDeclination } = await import('../js/magdec.js');
  const seoul = magDeclination(37.51, 127.06, 2026.97), osaka = magDeclination(34.70, 135.50, 2026.97), ny = magDeclination(40.71, -74.0, 2025.0), london = magDeclination(51.5, -0.12, 2025.0);
  ok(seoul < -8.5 && seoul > -9.5 && osaka < -7.6 && osaka > -8.6 && ny < -12 && ny > -13.2 && london > 0.4 && london < 1.5, `편각: 서울 ${seoul.toFixed(1)}°, 오사카 ${osaka.toFixed(1)}°, 뉴욕 ${ny.toFixed(1)}°, 런던 ${london.toFixed(1)}°`);
}
// 방향: 나침반이 믿을 만하면 따라가고, 간섭이면 자이로만, 보정은 필터가 되돌리지 않음
{
  const { HeadingTracker } = await import('../js/pdr.js');
  const { angleDiff } = await import('../js/geo.js');
  globalThis.window ??= { addEventListener() {}, removeEventListener() {} };
  const h = new HeadingTracker();
  h.declination = -9;
  let t = 0;
  const ev = (alpha, comp, acc = 5) => { t += 50; h.handle({ alpha, beta: 0, gamma: 0, webkitCompassHeading: comp, webkitCompassAccuracy: acc }, t); };
  ev(0, 100);
  ok(Math.abs(angleDiff(h.heading, 91)) < 0.5, `처음엔 나침반 + 편각 (${h.heading.toFixed(1)}° = 100 - 9)`);
  // 자이로가 10° 흘러감(실제로는 안 돌았음) → 나침반 쪽으로 되돌아와야 함
  for (let i = 0; i < 200; i++) ev(10, 100);
  ok(Math.abs(angleDiff(h.heading, 91)) < 1, `자이로가 흘러가도 몇 초 안에 나침반 쪽으로 (${h.heading.toFixed(1)}°)`);
  // 간섭: 자이로는 그대로인데 나침반만 크게 흔들림 → 따라가지 않음
  const h2 = new HeadingTracker(); h2.declination = 0; t = 0;
  const ev2 = (alpha, comp) => { t += 100; h2.handle({ alpha, beta: 0, gamma: 0, webkitCompassHeading: comp, webkitCompassAccuracy: 10 }, t); };
  ev2(0, 50);
  for (let i = 0; i < 100; i++) ev2(0, 50 + i * 1.5); // 철골 옆을 지나며 나침반만 150° 돌아감
  ok(h2.interference >= 0.5 && Math.abs(angleDiff(h2.heading, 50)) < 12, `간섭 땐 자이로만 믿음 (간섭 ${h2.interference.toFixed(2)}, ${h2.heading.toFixed(1)}°)`);
  // 지도·GPS로 맞춘 값은 필터가 되돌리지 않음
  h.calibrate(120, '시험');
  for (let i = 0; i < 200; i++) ev(10, 100);
  ok(Math.abs(angleDiff(h.heading, 120)) < 1, `맞춘 방향 유지 (${h.heading.toFixed(1)}°, 치우침 ${h.bias.toFixed(1)}°)`);
}
console.log(fails ? `\n실패 ${fails}개` : '\n모두 통과');
process.exit(fails ? 1 : 0);
