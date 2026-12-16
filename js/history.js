// 검색한 경로 기록 (localStorage). 같은 출발·도착(15m 안, 같은 층)은 하나로 합쳐 맨 위로 올림
import { distance } from './geo.js';

const KEY = 'ugnav.history.v1';
export const HISTORY_MAX = 30;

function read() {
  try {
    const a = JSON.parse(localStorage.getItem(KEY) || '[]');
    return Array.isArray(a) ? a : [];
  } catch {
    return [];
  }
}
function write(a) {
  try { localStorage.setItem(KEY, JSON.stringify(a)); } catch { /* 저장 공간 부족 등 */ }
}

const pt = (p) => ({ name: String(p.name || '').slice(0, 80), lat: +p.lat, lng: +p.lng, level: p.level ?? null });
const same = (a, b) => distance(a, b) < 15 && (a.level ?? null) === (b.level ?? null);

export const routeHistory = {
  list: () => read(),
  /** entry: {from:{name,lat,lng,level}, to:{name,lat,lng,level,poiId?,placeId?,source?}, areaKey, total, summary} */
  add(entry) {
    const e = {
      id: Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
      at: Date.now(),
      from: pt(entry.from),
      to: { ...pt(entry.to), poiId: entry.to.poiId || null, placeId: entry.to.placeId || null, source: entry.to.source || null },
      areaKey: entry.areaKey || null,
      total: entry.total ?? null,
      summary: entry.summary || '',
    };
    // 같은 출발·도착은 하나로. 같은 목적지로 1시간 안에 다시 찾은 경로(걷다가 위치를 다시 잡은 경우)도 하나로
    const a = read().filter((x) => !(same(x.to, e.to) && (same(x.from, e.from) || e.at - x.at < 3600e3)));
    a.unshift(e);
    write(a.slice(0, HISTORY_MAX));
    return e;
  },
  get: (id) => read().find((x) => x.id === id) || null,
  remove: (id) => write(read().filter((x) => x.id !== id)),
  clear: () => write([]),
};
