// 설정(localStorage) + 지역 데이터 저장(IndexedDB)
const SETTINGS_KEY = 'ugnav.settings.v1';

export const DEFAULT_SETTINGS = {
  googleKey: '',
  geminiKey: '',
  geminiModel: 'gemini-2.5-flash',
  heightCm: 170,
  strideM: 0, // 0이면 키로 계산
  strideSource: '', // manual(직접) | gps | auto(걸으며 보정) | ''(키로 계산)
  strideLog: [],
  strideHistory: [], // 보폭 기록 그래프용 {at, src, s, d, n, app} 최근 300개
  sensitivity: 1.0,
  avoidStairs: false,
  preferUnderground: true, // 지하·실내 통로 우선 (지상은 GPS가 되므로)
  showCompass: true, // 화면 위 작은 실시간 나침반
  showTrail: true, // 걸어온 길(앱 위치·걸음+방위계·GPS)을 지도에 그릴지
  showSurface: false, // 지하층을 볼 때 지상 지도(배경)도 보여 줄지
  baseLayer: 'osm', // osm | google
  autoCalibrateStride: true,
  strideSamples: [], // 지상 GPS 보폭 학습 기록 { stride, dist, steps, at }
};

export function loadSettings() {
  try {
    return { ...DEFAULT_SETTINGS, ...JSON.parse(localStorage.getItem(SETTINGS_KEY) || '{}') };
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
}
export function saveSettings(s) {
  localStorage.setItem(SETTINGS_KEY, JSON.stringify(s));
}

const DB_NAME = 'ugnav';
const STORE = 'areas';

function openDb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(STORE, { keyPath: 'key' });
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function tx(mode, fn) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const t = db.transaction(STORE, mode);
    const st = t.objectStore(STORE);
    const req = fn(st);
    t.oncomplete = () => resolve(req?.result);
    t.onerror = () => reject(t.error);
  });
}

export const areaStore = {
  put: (key, name, data) => tx('readwrite', (st) => st.put({ key, name, savedAt: Date.now(), data })),
  get: (key) => tx('readonly', (st) => st.get(key)),
  del: (key) => tx('readwrite', (st) => st.delete(key)),
  list: () => tx('readonly', (st) => st.getAll()),
};

const LAST_KEY = 'ugnav.lastArea';
export const lastArea = {
  get: () => localStorage.getItem(LAST_KEY),
  set: (k) => localStorage.setItem(LAST_KEY, k),
};
