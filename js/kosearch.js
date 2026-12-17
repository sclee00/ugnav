// 한국어로 찾기: 일본 지하상가의 장소 이름은 일본어·영어라 한국어로 치면 잘 안 맞음.
// 1) 자주 쓰는 한국어 → 일본어·영어 사전, 2) 소리(자음 뼈대) 비교, 3) 종류(화장실·출구…) 검색.
import { norm, typeKo } from './osm.js';

export { typeKo };

// ───────── 0) 열차 이름 → 타는 곳 ─────────
// 열차 이름은 지도 데이터에 장소로 들어 있지 않아서, 타는 곳(승강장·개찰구) 이름으로 바꿔 찾음.
// 오사카역: 특급 하루카(간사이공항)·구로시오는 2023년부터 지하 우메키타 구역 21~24번 승강장에서 탐 (보통 하루카는 21번).
export const TRAIN_GUIDES = [
  {
    id: 'haruka',
    match: /하루카|はるか|ハルカ|haruka|칸쿠\s*특급|간사이\s*공항\s*특급|関空特急/i,
    title: '특급 하루카 (간사이공항행)',
    info: '오사카역에서는 지하 우메키타 구역의 21~24번 승강장(보통 21번)에서 타요. 역 안에서는 「のりかえ 21-24」 「うめきた地下出口」 표지를 따라 아래층으로 내려가요. 개찰구 이름은 「うめきた地下口」이에요.',
    terms: ['21번 승강장', '22번 승강장', '23번 승강장', '24번 승강장', 'うめきた地下口', 'うめきた地下', 'うめきた', 'umekita'],
    google: '大阪駅 うめきた地下口',
  },
  {
    id: 'umekita',
    kind: 'place',
    match: /우메키타|うめきた|ウメキタ|梅北|umekita|grand\s*green|그랑\s*그린|グラングリーン/i,
    title: '오사카역 우메키타 지하 구역 (Umekita)',
    info: '2023년에 생긴 오사카역 서쪽의 지하 구역이에요. 특급 하루카·구로시오가 서는 21~24번 승강장이 여기 있어요. 역 안에서는 「のりかえ 21-24」 「うめきた地下出口」 표지를 따라가고, 바깥(그랑그린 오사카 쪽)에서는 「うめきた地下口」 개찰구로 들어가요.',
    terms: ['うめきた地下口', 'うめきた地下', 'うめきた', 'umekita', 'グラングリーン', 'grand green', '21번 승강장', '22번 승강장', '23번 승강장', '24번 승강장'],
    google: '大阪駅 うめきた地下口',
  },
  {
    id: 'kuroshio',
    match: /구로시오|쿠로시오|くろしお|kuroshio/i,
    title: '특급 구로시오 (와카야마·시라하마행)',
    info: '오사카역에서는 하루카와 같은 지하 우메키타 구역의 21~24번 승강장에서 타요. 「のりかえ 21-24」 「うめきた地下出口」 표지를 따라가요.',
    terms: ['21번 승강장', '22번 승강장', '23번 승강장', '24번 승강장', 'うめきた地下口', 'うめきた地下', 'うめきた', 'umekita'],
    google: '大阪駅 うめきた地下口',
  },
];
export function guideFor(q) {
  return TRAIN_GUIDES.find((g) => g.match.test(String(q || ''))) || null;
}

// ───────── 1) 사전 ─────────
// 지명·백화점·체인·일반 낱말. 왼쪽 한국어가 검색어에 들어 있으면 오른쪽 말로도 찾음
export const KO_DICT = {
  '우메다': ['梅田', 'umeda'], '우메키타': ['うめきた', 'umekita'], '그랑그린': ['グラングリーン', 'grand green'], '오사카역': ['大阪駅', 'osaka station', 'osaka'], '오사카': ['大阪', 'osaka'],
  '히가시우메다': ['東梅田', 'higashi-umeda'], '니시우메다': ['西梅田', 'nishi-umeda'], '기타신치': ['北新地', 'kitashinchi'],
  '난바': ['難波', 'なんば', 'namba'], '신사이바시': ['心斎橋', 'shinsaibashi'], '텐노지': ['天王寺', 'tennoji'], '덴노지': ['天王寺', 'tennoji'],
  '요도야바시': ['淀屋橋', 'yodoyabashi'], '혼마치': ['本町', 'hommachi'], '닛폰바시': ['日本橋', 'nippombashi'], '도톤보리': ['道頓堀', 'dotonbori'],
  '한큐': ['阪急', 'hankyu'], '한신': ['阪神', 'hanshin'], '케이한': ['京阪', 'keihan'], '긴테츠': ['近鉄', 'kintetsu'], '난카이': ['南海', 'nankai'],
  '미도스지': ['御堂筋', 'midosuji'], '타니마치': ['谷町', 'tanimachi'], '다니마치': ['谷町', 'tanimachi'], '요츠바시': ['四つ橋', 'yotsubashi'],
  '센니치마에': ['千日前', 'sennichimae'], '사카이스지': ['堺筋', 'sakaisuji'], '나가호리': ['長堀', 'nagahori'],
  '다이마루': ['大丸', 'daimaru'], '다카시마야': ['高島屋', 'takashimaya'], '한큐백화점': ['阪急百貨店', '阪急うめだ本店', 'hankyu department'],
  '한신백화점': ['阪神百貨店', '阪神梅田本店', 'hanshin department'], '요도바시': ['ヨドバシ', 'yodobashi'], '빅카메라': ['ビックカメラ', 'bic camera'],
  '그랜드프론트': ['グランフロント', 'grand front'], '루쿠아': ['ルクア', 'lucua'], '헵파이브': ['HEP FIVE', 'hep'], '헵': ['HEP', 'hep'],
  '화이티': ['ホワイティ', 'whity'], '디아몰': ['ディアモール', 'diamor'], '디아모르': ['ディアモール', 'diamor'],
  '한큐삼번가': ['阪急三番街', 'hankyu sanbangai'], '삼번가': ['三番街', 'sanbangai'], '돈키호테': ['ドン・キホーテ', 'ドンキ', 'don quijote'],
  '로손': ['ローソン', 'lawson'], '패밀리마트': ['ファミリーマート', 'familymart'], '훼미리마트': ['ファミリーマート', 'familymart'],
  '세븐일레븐': ['セブン-イレブン', 'セブンイレブン', '7-eleven'], '세븐': ['セブン', '7-eleven'],
  '스타벅스': ['スターバックス', 'starbucks'], '맥도날드': ['マクドナルド', "mcdonald's", 'mcdonalds'], '도토루': ['ドトール', 'doutor'],
  '유니클로': ['ユニクロ', 'uniqlo'], '무인양품': ['無印良品', 'muji'], '무지': ['無印良品', 'muji'], '다이소': ['ダイソー', 'daiso'],
  '마츠키요': ['マツモトキヨシ', 'matsumoto kiyoshi'], '마쓰모토키요시': ['マツモトキヨシ', 'matsumoto kiyoshi'], '스기약국': ['スギ薬局'],
  '이치란': ['一蘭', 'ichiran'], '쿠라스시': ['くら寿司', 'kura sushi'], '스시로': ['スシロー', 'sushiro'], '요시노야': ['吉野家', 'yoshinoya'],
  '마츠야': ['松屋', 'matsuya'], '스키야': ['すき家', 'sukiya'], '코코이치': ['CoCo壱番屋', 'coco ichibanya'],
  '호텔': ['ホテル', 'hotel'], '백화점': ['百貨店', 'department'], '역': ['駅', 'station'], '지하철': ['地下鉄', 'metro', 'subway'],
  '출구': ['出口', 'exit'], '입구': ['入口', 'entrance'], '개찰구': ['改札', 'gate'], '중앙': ['中央', 'central', 'chuo'],
  '동쪽': ['東', 'east'], '서쪽': ['西', 'west'], '남쪽': ['南', 'south'], '북쪽': ['北', 'north'],
  '동': ['東'], '서': ['西'], '남': ['南'], '북': ['北'], '광장': ['広場', 'plaza', 'hiroba'],
};

function dictAlternatives(q) {
  // 검색어 안의 사전 낱말을 모두 바꿔 끼운 변형들 ("우메다역" → "梅田駅", "umedastation" …)
  const keys = Object.keys(KO_DICT).map(norm).sort((a, b) => b.length - a.length);
  const raw = Object.fromEntries(Object.entries(KO_DICT).map(([k, v]) => [norm(k), v]));
  let variants = [{ text: norm(q), used: 0 }];
  for (const k of keys) {
    const next = [];
    for (const v of variants) {
      if (!v.text.includes(k)) { next.push(v); continue; }
      for (const alt of raw[k]) next.push({ text: v.text.split(k).join(norm(alt)), used: v.used + 1 });
    }
    variants = next.slice(0, 40);
  }
  const list = variants.filter((v) => v.used > 0).map((v) => ({ text: v.text, whole: !/[\uac00-\ud7a3]/.test(v.text) }));
  return { list };
}

// ───────── 2) 소리 비교: 자음 뼈대 ─────────
// 한국어 표기 "스타벅스"와 일본어 "スターバックス", 영어 "Starbucks"를 모두 S-T-P-K-S 로 바꿔 비교.
// 비슷한 소리(ㄱ·ㅋ / g·k, ㅈ·ㅊ / j·ch·ts·z, ㄹ / r·l, ㅂ·ㅍ·ㅎ / b·p·v·f·h)는 같은 글자로.
// (한국어는 f를 ㅍ으로, 일본어 フ를 후로 적으므로 셋을 합침)
const CHO = ['K', 'K', 'N', 'T', 'T', 'R', 'M', 'P', 'P', 'S', 'S', '', 'J', 'J', 'J', 'K', 'T', 'P', 'P'];
const JONG = ['', 'K', 'K', 'K', 'N', 'N', 'N', 'T', 'R', 'R', 'R', 'R', 'R', 'R', 'R', 'R', 'M', 'P', 'P', 'S', 'S', 'N', 'J', 'J', 'K', 'T', 'P', 'P'];
function hangulSkel(s) {
  let out = '';
  for (const ch of s) {
    const c = ch.codePointAt(0);
    if (c >= 0xac00 && c <= 0xd7a3) {
      const i = c - 0xac00;
      out += CHO[Math.floor(i / 588)] + JONG[i % 28];
    } else if (/[a-z0-9]/i.test(ch)) out += latinSkel(ch);
  }
  return collapse(out);
}

// 가나 → 로마자
const KANA = {
  あ: 'a', い: 'i', う: 'u', え: 'e', お: 'o', か: 'ka', き: 'ki', く: 'ku', け: 'ke', こ: 'ko', が: 'ga', ぎ: 'gi', ぐ: 'gu', げ: 'ge', ご: 'go',
  さ: 'sa', し: 'shi', す: 'su', せ: 'se', そ: 'so', ざ: 'za', じ: 'ji', ず: 'zu', ぜ: 'ze', ぞ: 'zo', た: 'ta', ち: 'chi', つ: 'tsu', て: 'te', と: 'to',
  だ: 'da', ぢ: 'ji', づ: 'zu', で: 'de', ど: 'do', な: 'na', に: 'ni', ぬ: 'nu', ね: 'ne', の: 'no', は: 'ha', ひ: 'hi', ふ: 'fu', へ: 'he', ほ: 'ho',
  ば: 'ba', び: 'bi', ぶ: 'bu', べ: 'be', ぼ: 'bo', ぱ: 'pa', ぴ: 'pi', ぷ: 'pu', ぺ: 'pe', ぽ: 'po', ま: 'ma', み: 'mi', む: 'mu', め: 'me', も: 'mo',
  や: 'ya', ゆ: 'yu', よ: 'yo', ら: 'ra', り: 'ri', る: 'ru', れ: 're', ろ: 'ro', わ: 'wa', を: 'o', ん: 'n', ゔ: 'vu',
  ぁ: 'a', ぃ: 'i', ぅ: 'u', ぇ: 'e', ぉ: 'o', ゃ: 'ya', ゅ: 'yu', ょ: 'yo', っ: '', ゎ: 'wa',
};
function kanaToRoma(s) {
  let out = '';
  for (const ch of s) {
    let c = ch.codePointAt(0);
    if (c >= 0x30a1 && c <= 0x30f6) c -= 0x60; // 가타카나 → 히라가나
    const h = String.fromCodePoint(c);
    if (KANA[h] != null) out += KANA[h];
    else if (ch === 'ー') out += '';
    else if (/[a-z0-9]/i.test(ch)) out += ch;
    else out += ' ';
  }
  return out;
}
function latinSkel(s) {
  const t = s.toLowerCase()
    .replace(/sh/g, 'S').replace(/ch/g, 'J').replace(/ts/g, 'J').replace(/th/g, 'T').replace(/ph/g, 'H').replace(/ck/g, 'K')
    .replace(/x/g, 'KS').replace(/q/g, 'K').replace(/c/g, 'K').replace(/[gk]/g, 'K').replace(/[dt]/g, 'T').replace(/[bpv]/g, 'P')
    .replace(/[fh]/g, 'P').replace(/[lr]/g, 'R').replace(/[jz]/g, 'J').replace(/s/g, 'S').replace(/m/g, 'M').replace(/n/g, 'N')
    .replace(/[^A-Z0-9]/g, '');
  return t;
}
function collapse(s) { return s.replace(/(.)\1+/g, '$1'); }
export function skeleton(s) {
  if (!s) return '';
  if (/[\uac00-\ud7a3]/.test(s)) return hangulSkel(s);
  if (/[\u3040-\u30ff]/.test(s)) return collapse(latinSkel(kanaToRoma(s)));
  if (/[a-z]/i.test(s)) return collapse(latinSkel(s));
  return '';
}

// ───────── 3) 종류 검색 ─────────
export const CATEGORIES = [
  { id: 'toilet', label: '🚻 화장실', words: ['화장실', '토일렛', '변소', 'wc', 'toilet'], match: (t) => t === 'amenity:toilets' },
  { id: 'exit', label: '🚪 출구', words: ['출구', '출입구', '나가는곳', 'exit'], match: (t) => t.includes('출입구') },
  { id: 'station', label: '🚉 역', words: ['역', '전철역', '지하철역', 'station'], match: (t) => t === '역' || t === 'railway:station' || t === 'public_transport:station' },
  { id: 'conv', label: '🏪 편의점', words: ['편의점', '콘비니', '컨비니', 'convenience'], match: (t) => t === 'shop:convenience' },
  { id: 'cafe', label: '☕ 카페', words: ['카페', '커피', 'cafe', 'coffee'], match: (t) => t === 'amenity:cafe' },
  { id: 'food', label: '🍜 식당', words: ['식당', '음식점', '밥', '맛집', 'restaurant'], match: (t) => ['amenity:restaurant', 'amenity:fast_food', 'amenity:food_court'].includes(t) },
  { id: 'elev', label: '🛗 엘리베이터', words: ['엘리베이터', '승강기', 'elevator'], match: (t) => t === '엘리베이터' },
  { id: 'locker', label: '🧳 코인로커', words: ['코인로커', '로커', '락커', '보관함', 'locker'], match: (t) => ['amenity:locker', 'amenity:luggage_locker', 'amenity:left_luggage'].includes(t) },
  { id: 'atm', label: '🏧 ATM·은행', words: ['atm', '현금', '은행', '돈뽑기'], match: (t) => t === 'amenity:atm' || t === 'amenity:bank' },
  { id: 'drug', label: '💊 약국', words: ['약국', '드럭스토어', '드러그스토어', 'pharmacy', 'drugstore'], match: (t) => t === 'amenity:pharmacy' || t === 'shop:chemist' },
  { id: 'info', label: 'ℹ️ 안내소', words: ['안내소', '안내', '인포메이션', 'information'], match: (t) => t.startsWith('tourism:information') },
];
export function categoryOf(q) {
  const qn = norm(q);
  return CATEGORIES.find((c) => c.words.some((w) => norm(w) === qn)) || null;
}

/**
 * 한국어도 되는 장소 검색. 기존 searchPois 결과에 사전·소리 비교 결과를 보탬.
 * @returns [{poi, score, dist, how}]
 */
// 여러 단어 검색에서 빼는 흔한 낱말 (이것만으로는 어느 곳인지 알 수 없음)
const STOP_WORDS = new Set(['station', 'stn', 'sta', 'underground', 'subway', 'metro', 'exit', 'gate', 'entrance', 'the', 'of', 'at', 'to', 'in', 'platform', 'line', 'eki', 'mall', 'shopping', 'street', 'area', 'building', 'bldg', 'jr',
  '駅', '地下', '出口', '改札', '역', '지하', '출구', '개찰구', '쪽', '근처', '앞']);
function tokens(query) {
  return String(query || '').trim().split(/[\s,·/]+/).filter((t) => t && !STOP_WORDS.has(t.toLowerCase()) && (t.length >= 3 || /[\u3040-\u30ff\u4e00-\u9fff\uac00-\ud7a3]/.test(t) && t.length >= 2));
}

export function koSearch(area, query, near, baseSearch, limit = 30, _split = true) {
  const seen = new Map();
  const add = (r, how, bonus = 0) => {
    const cur = seen.get(r.poi.id);
    const sc = r.score + bonus;
    if (!cur || sc > cur.score) seen.set(r.poi.id, { ...r, score: sc, how });
  };
  for (const r of baseSearch(area, query, near, limit)) add(r, 'name');
  const { list } = dictAlternatives(query);
  for (const alt of list) for (const r of baseSearch(area, alt.text, near, limit)) add(r, 'dict', alt.whole ? 0 : -10);
  // 소리 비교 (한글이 들어 있을 때만, 뼈대 3글자 이상)
  if (/[\uac00-\ud7a3]/.test(query)) {
    const qs = skeleton(query.replace(/\s/g, ''));
    const syll = (query.match(/[\uac00-\ud7a3]/g) || []).length;
    if (qs.length >= 3 || (qs.length === 2 && syll >= 3)) {
      for (const p of area.pois) {
        let best = 0;
        for (const f of [p.name, p.nameJa, p.nameEn, p.brand]) {
          if (!f) continue;
          const fs = skeleton(f);
          if (fs.length < 2) continue;
          if (fs === qs) best = Math.max(best, qs.length >= 3 ? 55 : 45);
          else if (qs.length < 3) continue;
          else if (fs.startsWith(qs)) best = Math.max(best, 45);
          else if (qs.length >= 4 && fs.includes(qs)) best = Math.max(best, 35);
        }
        if (!best) continue;
        const d = near ? Math.hypot((near.lat - p.lat) * 111320, (near.lng - p.lng) * 91000) : 0;
        add({ poi: p, score: best - Math.min(30, d / 50), dist: d }, 'sound');
      }
    }
  }
  // 통째로는 없으면 낱말별로: "umekita underground station" → "umekita"
  // 여러 낱말에 걸린 곳이 위로
  if (!seen.size && _split && /\s/.test(String(query).trim())) {
    const tk = tokens(query);
    if (tk.length && tk.join(' ') !== String(query).trim()) {
      const hit = new Map();
      for (const t of tk) {
        for (const r of koSearch(area, t, near, baseSearch, limit, false)) {
          const cur = hit.get(r.poi.id);
          if (cur) { cur.score = Math.max(cur.score, r.score) + 15; cur.n++; } else hit.set(r.poi.id, { ...r, how: r.how === 'name' ? 'word' : r.how, n: 1 });
        }
      }
      return [...hit.values()].sort((a, b) => b.score - a.score).slice(0, limit);
    }
  }
  return [...seen.values()].sort((a, b) => b.score - a.score).slice(0, limit);
}

/** 종류로 찾기: 가까운 순 */
export function categorySearch(area, cat, near, limit = 20) {
  const out = [];
  for (const p of area.pois) {
    if (!cat.match(p.type || '')) continue;
    const d = near ? Math.hypot((near.lat - p.lat) * 111320, (near.lng - p.lng) * 91000) : 0;
    out.push({ poi: p, score: 0, dist: d, how: 'cat' });
  }
  return out.sort((a, b) => a.dist - b.dist).slice(0, limit);
}
