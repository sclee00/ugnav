// OSM level 태그 해석과 층 이름 표기
// OSM 관례: level=0 은 지상층(1F), level=-1 은 지하 1층(B1)

/**
 * "-1", "-2;-1", "-1-0", "B1", "1F" 등을 숫자 배열로 바꿈. 해석 불가면 [].
 */
export function parseLevels(raw) {
  if (raw == null) return [];
  const s = String(raw).trim();
  if (!s) return [];
  const out = new Set();
  for (const part of s.split(/[;,]/)) {
    const p = part.trim();
    if (!p) continue;
    // 범위: "-2--1", "-1-0", "0-2"
    const range = p.match(/^(-?\d+(?:\.\d+)?)-(-?\d+(?:\.\d+)?)$/);
    if (range) {
      let a = Math.round(parseFloat(range[1]));
      let b = Math.round(parseFloat(range[2]));
      if (a > b) [a, b] = [b, a];
      for (let i = a; i <= b; i++) out.add(i);
      continue;
    }
    const num = p.match(/^-?\d+(?:\.\d+)?$/);
    if (num) {
      out.add(Math.round(parseFloat(p)));
      continue;
    }
    const b = p.match(/^B(\d+)F?$/i); // B1, B2F
    if (b) {
      out.add(-parseInt(b[1], 10));
      continue;
    }
    const f = p.match(/^(\d+)F$/i); // 1F, 2F
    if (f) {
      out.add(parseInt(f[1], 10) - 1);
      continue;
    }
  }
  return [...out].sort((x, y) => x - y);
}

/** 숫자 층 → 표시 이름 (0→1F, -1→B1) */
export function levelName(lv) {
  if (lv == null || Number.isNaN(lv)) return '?';
  if (lv < 0) return `B${-lv}`;
  return `${lv + 1}F`;
}

/** 사람이 쓴 층 표기("B1", "지하1층", "地下2階", "2F", "1층")를 숫자로. 실패하면 null */
export function parseFloorText(text) {
  if (!text) return null;
  const s = String(text).normalize('NFKC').replace(/\s/g, '').toUpperCase();
  let m = s.match(/^B(\d+)F?$/) || s.match(/지하(\d+)층?/) || s.match(/地下(\d+)階?/);
  if (m) return -parseInt(m[1], 10);
  m = s.match(/^(\d+)F$/) || s.match(/^(\d+)층$/) || s.match(/^(\d+)階$/);
  if (m) return parseInt(m[1], 10) - 1;
  m = s.match(/^-?\d+$/);
  if (m) return parseInt(s, 10);
  return null;
}

/**
 * 태그 묶음에서 층을 추정. level 태그가 없으면 tunnel/layer/indoor 로 추정.
 * @returns {{levels:number[], guessed:boolean}}
 */
export function levelsFromTags(tags = {}) {
  const lv = parseLevels(tags.level ?? tags['level:ref'] ?? tags['repeat_on']);
  if (lv.length) return { levels: lv, guessed: false };
  const layer = parseInt(tags.layer, 10);
  if (!Number.isNaN(layer) && layer < 0) return { levels: [layer], guessed: true };
  if (tags.tunnel === 'yes') {
    return { levels: [-1], guessed: true };
  }
  if (tags.location === 'underground') return { levels: [-1], guessed: true };
  return { levels: [0], guessed: true };
}
