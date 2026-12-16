// 받아 둔 지역끼리 겹침 계산 (중복으로 받지 않기 위함)
import { distance } from './geo.js';

/** 위경도 사각형 넓이(㎡ 근사) */
export function bboxArea(b) {
  if (!b || b.n <= b.s || b.e <= b.w) return 0;
  const mid = (b.s + b.n) / 2;
  const h = distance({ lat: b.s, lng: b.w }, { lat: b.n, lng: b.w });
  const w = distance({ lat: mid, lng: b.w }, { lat: mid, lng: b.e });
  return h * w;
}
export function bboxIntersect(a, b) {
  const r = { s: Math.max(a.s, b.s), w: Math.max(a.w, b.w), n: Math.min(a.n, b.n), e: Math.min(a.e, b.e) };
  return r.n > r.s && r.e > r.w ? r : null;
}
/** b 중 a 가 덮는 비율 (0~1) */
export function coveredFrac(b, a) {
  const i = bboxIntersect(a, b);
  const tot = bboxArea(b);
  return i && tot ? bboxArea(i) / tot : 0;
}
/** a 가 b 를 (거의) 다 품는지 — 경계 오차 약 10m 허용 */
export function bboxContains(a, b, tolDeg = 0.0001) {
  return a.s <= b.s + tolDeg && a.w <= b.w + tolDeg && a.n >= b.n - tolDeg && a.e >= b.e - tolDeg;
}
export const inBBox = (b, p) => !!b && p.lat >= b.s && p.lat <= b.n && p.lng >= b.w && p.lng <= b.e;

/**
 * 새로 받으려는 범위 b 를 이미 받은 지역이 덮는지.
 * @param recs [{key, name, savedAt, bbox}]
 * @returns {best, frac, union} best: 가장 많이 덮는 지역, union: 여러 지역을 합쳐 덮는 비율(근사, 격자 표본)
 */
export function coverage(recs, b) {
  let best = null, frac = 0;
  for (const r of recs) {
    const f = coveredFrac(b, r.bbox);
    if (f > frac) { frac = f; best = r; }
  }
  // 여러 지역을 합친 덮임 비율: 12×12 격자 점으로 근사
  let hit = 0;
  const N = 12;
  for (let i = 0; i < N; i++) {
    for (let j = 0; j < N; j++) {
      const p = { lat: b.s + ((b.n - b.s) * (i + 0.5)) / N, lng: b.w + ((b.e - b.w) * (j + 0.5)) / N };
      if (recs.some((r) => inBBox(r.bbox, p))) hit++;
    }
  }
  return { best, frac, union: hit / (N * N) };
}

/** 새 지역 nb 가 통째로 품는(그래서 필요 없어진) 예전 지역들 */
export function supersededBy(recs, nb, newKey) {
  return recs.filter((r) => r.key !== newKey && bboxContains(nb, r.bbox));
}

/** 저장 데이터 크기(바이트) 대략 */
export function approxBytes(data) {
  if (!data) return 0;
  let n = 0;
  for (const k of ['eA', 'eB', 'eLen', 'eWay', 'nId', 'nLat', 'nLng']) n += data[k]?.byteLength || 0;
  n += (data.pois?.length || 0) * 160 + (data.ways?.length || 0) * 120 + (data.shapes?.length || 0) * 400;
  if (!data.eA && data.edges) n += data.edges.length * 120 + (data.nodes?.length || 0) * 40; // 첫 버전 형식
  return n;
}
export function fmtBytes(n) {
  if (n >= 1e6) return `${(n / 1e6).toFixed(1)}MB`;
  if (n >= 1e3) return `${Math.round(n / 1e3)}KB`;
  return `${n}B`;
}
