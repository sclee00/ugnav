// 거리·방위 계산 등 지리 유틸리티 (외부 의존성 없음)
const R = 6371008.8; // 지구 평균 반지름(m)
const toRad = (d) => (d * Math.PI) / 180;
const toDeg = (r) => (r * 180) / Math.PI;

/** 두 점 사이 거리(m) */
export function distance(a, b) {
  const dLat = toRad(b.lat - a.lat);
  const dLng = toRad(b.lng - a.lng);
  const s =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(s)));
}

/** a에서 b를 바라보는 방위각(0=북, 시계방향, 도) */
export function bearing(a, b) {
  const y = Math.sin(toRad(b.lng - a.lng)) * Math.cos(toRad(b.lat));
  const x =
    Math.cos(toRad(a.lat)) * Math.sin(toRad(b.lat)) -
    Math.sin(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.cos(toRad(b.lng - a.lng));
  return normDeg(toDeg(Math.atan2(y, x)));
}

/** 각도를 0~360 범위로 */
export function normDeg(d) {
  return ((d % 360) + 360) % 360;
}

/** 두 방위의 차이(-180~180) */
export function angleDiff(a, b) {
  let d = normDeg(b) - normDeg(a);
  if (d > 180) d -= 360;
  if (d < -180) d += 360;
  return d;
}

/** 출발점에서 방위·거리만큼 이동한 점 (짧은 거리용 평면 근사) */
export function offset(p, bearingDeg, meters) {
  const dn = Math.cos(toRad(bearingDeg)) * meters;
  const de = Math.sin(toRad(bearingDeg)) * meters;
  return {
    lat: p.lat + toDeg(dn / R),
    lng: p.lng + toDeg(de / (R * Math.cos(toRad(p.lat)))),
  };
}

/** 기준점 기준 로컬 평면 좌표(m) */
export function toXY(origin, p) {
  return {
    x: toRad(p.lng - origin.lng) * R * Math.cos(toRad(origin.lat)),
    y: toRad(p.lat - origin.lat) * R,
  };
}

/**
 * 점 p를 선분 a-b에 투영. t(0~1), 투영점, 거리(m)를 돌려줌.
 */
export function projectToSegment(p, a, b) {
  const o = a;
  const A = { x: 0, y: 0 };
  const B = toXY(o, b);
  const P = toXY(o, p);
  const len2 = B.x * B.x + B.y * B.y;
  let t = len2 === 0 ? 0 : (P.x * B.x + P.y * B.y) / len2;
  t = Math.max(0, Math.min(1, t));
  const point = { lat: a.lat + (b.lat - a.lat) * t, lng: a.lng + (b.lng - a.lng) * t };
  const dx = P.x - (A.x + B.x * t);
  const dy = P.y - (A.y + B.y * t);
  return { t, point, dist: Math.sqrt(dx * dx + dy * dy) };
}

/** 방위를 한국어 8방위로 */
export function compassWord(deg) {
  const words = ['북', '북동', '동', '남동', '남', '남서', '서', '북서'];
  return words[Math.round(normDeg(deg) / 45) % 8];
}

/** 미터 표기 */
export function fmtDist(m) {
  if (m == null || !isFinite(m)) return '-';
  if (m < 1000) return `${Math.round(m)}m`;
  return `${(m / 1000).toFixed(1)}km`;
}
