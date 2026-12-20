// 서비스 워커: 앱 파일과 본 지도 타일을 저장해 지하(인터넷 약함)에서도 열리게 함
const VERSION = 'ugnav-v29';
const SHELL = [
  './', './index.html', './style.css', './manifest.webmanifest',
  './vendor/leaflet.js', './vendor/leaflet.css',
  './vendor/images/marker-icon.png', './vendor/images/marker-shadow.png', './vendor/images/layers.png',
  './js/app.js', './js/geo.js', './js/levels.js', './js/osm.js', './js/route.js', './js/pdr.js',
  './js/vision.js', './js/google.js', './js/store.js', './js/stridecal.js', './js/underground.js',
  './js/history.js', './js/kosearch.js', './js/signfix.js',
  './js/areas.js',
  './icons/icon.svg', './icons/icon-180.png', './icons/icon-192.png', './icons/icon-512.png',
];
const TILE_CACHE = 'ugnav-tiles';
const TILE_MAX = 3000;

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(VERSION).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});
self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== VERSION && k !== TILE_CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

async function trimTiles() {
  const c = await caches.open(TILE_CACHE);
  const keys = await c.keys();
  for (let i = 0; i < keys.length - TILE_MAX; i++) await c.delete(keys[i]);
}

self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET') return;
  // OSM 타일: 본 것만 저장(일괄 내려받기는 하지 않음 — OSM 이용 정책)
  if (url.hostname === 'tile.openstreetmap.org') {
    e.respondWith(
      caches.open(TILE_CACHE).then(async (c) => {
        const hit = await c.match(e.request);
        if (hit) return hit;
        const res = await fetch(e.request);
        if (res.ok) { c.put(e.request, res.clone()); trimTiles(); }
        return res;
      }),
    );
    return;
  }
  // 앱 파일: 네트워크 우선, 안 되면 저장본
  if (url.origin === self.location.origin) {
    e.respondWith(
      fetch(e.request, { cache: 'no-cache' }) // 브라우저 캐시(최대 10분)를 건너뛰고 새 파일 확인
        .then((res) => { const copy = res.clone(); caches.open(VERSION).then((c) => c.put(e.request, copy)); return res; })
        .catch(() => caches.match(e.request, { ignoreSearch: true })),
    );
  }
});
