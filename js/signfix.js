// 보이는 간판 여러 개로 지금 위치 잡기
// 같은 이름의 가게(체인점)가 여러 곳 있어도, 함께 보이는 간판들이 서로 가까이 모여 있는 곳은 보통 하나뿐이라
// "모든 간판이 한눈에 보이는 자리"를 찾으면 위치가 정해짐.
import { distance } from './geo.js';
import { koSearch } from './kosearch.js';
import { searchPois } from './osm.js';

const SEE_M = 70; // 한 자리에서 함께 보일 만한 거리 (간판끼리 최대 거리)
const PER_TEXT = 12; // 글 하나당 후보 수

/** 글 하나에 맞는 장소 후보 (이름 맞음 점수만, 거리 감점 없이) */
export function signCandidates(area, text, level = null) {
  const res = koSearch(area, text, null, searchPois, 40);
  return res
    .map((r) => {
      const onLevel = level == null || r.poi.levelGuessed || r.poi.levels.includes(level);
      return { poi: r.poi, score: r.score + (onLevel ? 0 : -25) + (r.poi.levelGuessed ? -3 : 0), how: r.how, onLevel };
    })
    .filter((c) => c.score >= 30)
    .sort((a, b) => b.score - a.score)
    .slice(0, PER_TEXT);
}

function centroid(pois) {
  const n = pois.length;
  return { lat: pois.reduce((s, p) => s + p.lat, 0) / n, lng: pois.reduce((s, p) => s + p.lng, 0) / n };
}

/**
 * texts: 보이는 간판·출구 이름들 (2개 이상이면 서로 가까운 조합을 찾음)
 * 돌려줌: { results: [{ picks:[{text, poi}], center, spread, score, distFromNear, unused }], missing: [지도에 없는 글] }
 */
export function locateBySigns(area, texts, { level = null, near = null, limit = 6 } = {}) {
  const items = texts.map((t) => String(t || '').trim()).filter(Boolean);
  const per = items.map((t) => ({ text: t, cands: signCandidates(area, t, level) }));
  const found = per.filter((x) => x.cands.length);
  const missing = per.filter((x) => !x.cands.length).map((x) => x.text);
  if (!found.length) return { results: [], missing };

  // 모든 간판이 함께 보이는 조합부터 찾고, 없으면 간판 하나씩 빼 가며 찾음
  let combos = [];
  for (let k = found.length; k >= 1 && !combos.length; k--) {
    for (const sub of subsets(found, k)) combos.push(...combosFor(sub));
  }
  combos.sort((a, b) => b.score - a.score);
  // 거의 같은 자리(20m 안)는 하나만
  const out = [];
  for (const c of combos) {
    if (out.some((o) => distance(o.center, c.center) < 20)) continue;
    c.distFromNear = near ? distance(near, c.center) : null;
    c.unused = found.filter((f) => !c.picks.some((p) => p.text === f.text)).map((f) => f.text); // 함께 맞추지 못한 간판
    out.push(c);
    if (out.length >= limit) break;
  }
  return { results: out, missing };
}

function subsets(arr, k) {
  const out = [];
  const rec = (start, cur) => {
    if (cur.length === k) { out.push(cur.slice()); return; }
    for (let i = start; i < arr.length; i++) { cur.push(arr[i]); rec(i + 1, cur); cur.pop(); }
  };
  rec(0, []);
  return out;
}

function combosFor(found) {
  const combos = [];
  const pick = [];
  const walk = (i, scoreSum) => {
    if (i === found.length) {
      const pois = pick.map((c) => c.poi);
      let spread = 0;
      for (let a = 0; a < pois.length; a++) for (let b = a + 1; b < pois.length; b++) spread = Math.max(spread, distance(pois[a], pois[b]));
      // 이름이 잘 맞을수록, 간판끼리 가까울수록 좋음. 함께 맞춘 간판이 많을수록 더 믿음
      const score = scoreSum / pick.length - spread / 4 + (pick.length - 1) * 15;
      combos.push({ picks: pick.map((c, k) => ({ text: found[k].text, poi: c.poi, how: c.how, onLevel: c.onLevel })), center: centroid(pois), spread, score });
      return;
    }
    for (const c of found[i].cands) {
      if (pick.some((p) => p.poi.id === c.poi.id)) continue; // 같은 장소를 두 간판에 겹쳐 쓰지 않음
      if (pick.some((p) => distance(p.poi, c.poi) > SEE_M)) continue; // 함께 보이기엔 너무 멂
      pick.push(c);
      walk(i + 1, scoreSum + c.score);
      pick.pop();
    }
  };
  walk(0, 0);
  return combos;
}
