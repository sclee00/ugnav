// 사진 속 간판·안내판으로 현재 위치 맞추기 (Google Gemini API)
import { distance } from './geo.js';
import { levelName } from './levels.js';
import { poiLabel } from './osm.js';

/** 사진 파일을 긴 변 maxSide 의 JPEG base64 로 줄임 */
export async function fileToJpegBase64(file, maxSide = 1280) {
  const bmp = await createImageBitmap(file).catch(() => null);
  let w, h, draw;
  if (bmp) {
    w = bmp.width; h = bmp.height; draw = (ctx, cw, ch) => ctx.drawImage(bmp, 0, 0, cw, ch);
  } else {
    const url = URL.createObjectURL(file);
    const img = await new Promise((res, rej) => { const i = new Image(); i.onload = () => res(i); i.onerror = rej; i.src = url; });
    w = img.naturalWidth; h = img.naturalHeight; draw = (ctx, cw, ch) => ctx.drawImage(img, 0, 0, cw, ch);
  }
  const k = Math.min(1, maxSide / Math.max(w, h));
  const c = document.createElement('canvas');
  c.width = Math.round(w * k); c.height = Math.round(h * k);
  draw(c.getContext('2d'), c.width, c.height);
  const dataUrl = c.toDataURL('image/jpeg', 0.82);
  return { base64: dataUrl.split(',')[1], dataUrl };
}

/** 후보 POI 목록 (가까운 순) */
export function candidatePois(area, near, max = 220) {
  const list = area.pois.filter((p) => p.name || p.nameJa || p.nameEn || p.ref || p.brand);
  if (near) list.sort((a, b) => distance(near, a) - distance(near, b));
  return list.slice(0, max);
}

function buildPrompt(cands, ctx) {
  const lines = cands.map((p, i) => {
    const names = [p.name, p.nameJa, p.nameEn, p.nameKo, p.brand].filter(Boolean);
    const uniq = [...new Set(names)].join(' / ');
    const lv = p.levelGuessed ? '' : ` [${p.levels.map(levelName).join(',')}]`;
    return `${i}|${uniq}${p.ref ? ` ref=${p.ref}` : ''}${lv}|${p.type}`;
  });
  return `당신은 지하상가·지하철역 안에서 길을 잃은 여행자를 돕는 위치 판별기입니다.
사진에 보이는 간판, 상호, 안내판, 출구 번호(예: 出口 A3, Exit 5), 층 표시(B1, 地下2階 등), 노선 표시를 읽고,
아래 "근처 장소 목록"에서 사진 속 장소와 같은 곳을 고르세요. 상호는 일본어·영어·한국어 표기가 섞여 있을 수 있습니다.
화살표가 있는 안내판은 '그 안내판이 가리키는 곳'이 아니라 '안내판이 서 있는 위치'가 중요합니다. 가리키는 대상만 보이면 confidence를 낮게 주세요.
목록에 없는 상호라도 visible_text 에는 꼭 적으세요.
${ctx.level != null ? `사용자가 지금 있다고 생각하는 층: ${levelName(ctx.level)}` : ''}

근처 장소 목록 (번호|이름들 [층]|종류):
${lines.join('\n')}

JSON 으로만 답하세요:
{
  "visible_text": ["사진에서 읽은 글자들(원문 그대로)"],
  "floor_hint": "사진에서 읽은 층 표시 (예: B1, 2F) 또는 null",
  "exit_numbers": ["보이는 출구 번호"],
  "matches": [{"index": 번호, "confidence": 0~1, "reason": "한국어로 짧게"}],
  "scene": "한국어로 한 문장: 무엇이 보이는지, 간판이 정면/왼쪽/오른쪽 몇 m 쯤인지"
}`;
}

/**
 * Gemini 호출 → { visibleText, floorHint, exitNumbers, matches:[{poi, confidence, reason}], scene }
 */
export async function locateFromPhoto({ apiKey, model, base64, area, near, level }) {
  if (!apiKey) throw new Error('Gemini API 키가 없어요 (설정에서 넣어 주세요)');
  const cands = candidatePois(area, near);
  const body = {
    contents: [{
      role: 'user',
      parts: [
        { text: buildPrompt(cands, { level }) },
        { inline_data: { mime_type: 'image/jpeg', data: base64 } },
      ],
    }],
    generationConfig: { responseMimeType: 'application/json', temperature: 0.1 },
  };
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model || 'gemini-2.5-flash')}:generateContent`;
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    const t = await res.text().catch(() => '');
    throw new Error(`Gemini 오류 HTTP ${res.status} ${t.slice(0, 200)}`);
  }
  const j = await res.json();
  const text = j.candidates?.[0]?.content?.parts?.map((p) => p.text || '').join('') || '{}';
  let out;
  try {
    out = JSON.parse(text.replace(/^```json\s*|\s*```$/g, ''));
  } catch {
    throw new Error('Gemini 응답을 읽지 못했어요: ' + text.slice(0, 120));
  }
  const matches = (out.matches || [])
    .filter((m) => Number.isInteger(m.index) && cands[m.index])
    .map((m) => ({ poi: cands[m.index], confidence: Number(m.confidence) || 0, reason: m.reason || '' }))
    .sort((a, b) => b.confidence - a.confidence);
  return {
    visibleText: out.visible_text || [],
    floorHint: out.floor_hint || null,
    exitNumbers: out.exit_numbers || [],
    scene: out.scene || '',
    matches,
    label: (p) => poiLabel(p),
  };
}
