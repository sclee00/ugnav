// Google 서비스: 장소 검색·사진(Places), 360° 거리뷰(Street View), 배경지도 타일(Map Tiles)
// 모두 사용자가 설정에 붙여 넣은 API 키로 동작
import { bearing, distance } from './geo.js';

let loading = null;
let loadedKey = null;

/** Maps JavaScript API 불러오기 */
export function loadMapsJs(key) {
  if (!key) return Promise.reject(new Error('Google API 키가 없어요 (설정에서 넣어 주세요)'));
  if (loading && loadedKey === key) return loading;
  loadedKey = key;
  loading = new Promise((resolve, reject) => {
    const cb = '__ugnavMapsReady';
    window[cb] = () => resolve(window.google.maps);
    window.gm_authFailure = () => reject(new Error('Google API 키 인증 실패 (키·허용 도메인·사용 설정한 API 확인)'));
    const s = document.createElement('script');
    s.src = `https://maps.googleapis.com/maps/api/js?key=${encodeURIComponent(key)}&v=weekly&loading=async&language=ko&callback=${cb}`;
    s.async = true;
    s.onerror = () => reject(new Error('Google Maps 스크립트를 불러오지 못했어요 (인터넷 연결 확인)'));
    document.head.appendChild(s);
  });
  return loading;
}

/** 장소 텍스트 검색 (Places API (New)) */
export async function searchPlaces(key, query, near, radius = 1500) {
  const maps = await loadMapsJs(key);
  const { Place } = await maps.importLibrary('places');
  const req = {
    textQuery: query,
    fields: ['id', 'displayName', 'formattedAddress', 'location', 'photos', 'googleMapsURI', 'types'],
    maxResultCount: 10,
    language: 'ko',
  };
  if (near) req.locationBias = { center: { lat: near.lat, lng: near.lng }, radius };
  const { places } = await Place.searchByText(req);
  return (places || []).map((p) => ({
    source: 'google',
    placeId: p.id,
    name: p.displayName,
    address: p.formattedAddress,
    lat: p.location.lat(),
    lng: p.location.lng(),
    mapsUrl: p.googleMapsURI,
    photos: p.photos || [],
    dist: near ? distance(near, { lat: p.location.lat(), lng: p.location.lng() }) : null,
  }));
}

/** 장소 사진 URL 목록 */
export async function placePhotos(key, place, max = 8) {
  let photos = place.photos;
  if (!photos?.length && place.placeId) {
    const maps = await loadMapsJs(key);
    const { Place } = await maps.importLibrary('places');
    const p = new Place({ id: place.placeId });
    await p.fetchFields({ fields: ['photos'] });
    photos = p.photos || [];
  }
  return (photos || []).slice(0, max).map((ph) => ({
    url: ph.getURI({ maxWidth: 1200, maxHeight: 1200 }),
    credit: (ph.authorAttributions || []).map((a) => a.displayName).join(', '),
  }));
}

/** 이름이 없을 때 좌표로 가장 가까운 Google 장소 찾기(사진용) */
export async function placeAt(key, p, name) {
  const list = await searchPlaces(key, name || '상점', p, 60);
  return list.sort((a, b) => a.dist - b.dist)[0] || null;
}

/**
 * 목적지 주변 360° 파노라마 찾기.
 * Google 공식 + 사용자 촬영 360° 사진(실내 포함)을 함께 찾음. 가까운 반경부터 넓혀 감.
 */
export async function findPanorama(key, dest) {
  const maps = await loadMapsJs(key);
  const sv = await maps.importLibrary('streetView');
  const svc = new sv.StreetViewService();
  for (const radius of [30, 80, 200, 500]) {
    try {
      const { data } = await svc.getPanorama({
        location: { lat: dest.lat, lng: dest.lng },
        radius,
        preference: sv.StreetViewPreference.NEAREST,
        sources: [sv.StreetViewSource.DEFAULT],
      });
      const ll = { lat: data.location.latLng.lat(), lng: data.location.latLng.lng() };
      return {
        pano: data.location.pano,
        latLng: ll,
        description: data.location.description || data.location.shortDescription || '',
        dist: distance(ll, dest),
        heading: distance(ll, dest) > 3 ? bearing(ll, dest) : 0,
        copyright: data.copyright || '',
      };
    } catch {
      // 다음 반경으로
    }
  }
  return null;
}

/** 360° 파노라마를 div 에 띄움 */
export async function showPanorama(key, el, pano) {
  const maps = await loadMapsJs(key);
  const sv = await maps.importLibrary('streetView');
  return new sv.StreetViewPanorama(el, {
    pano: pano.pano,
    pov: { heading: pano.heading, pitch: 0 },
    zoom: 0,
    addressControl: true,
    fullscreenControl: true,
    motionTracking: false,
    motionTrackingControl: true,
    linksControl: true,
    panControl: true,
  });
}

/** Map Tiles API 세션 (Google 배경지도) */
export async function createTileSession(key) {
  const res = await fetch(`https://tile.googleapis.com/v1/createSession?key=${encodeURIComponent(key)}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ mapType: 'roadmap', language: 'ko-KR', region: 'JP' }),
  });
  if (!res.ok) throw new Error(`Map Tiles API 오류 HTTP ${res.status} (Map Tiles API 사용 설정 확인)`);
  const j = await res.json();
  return {
    url: `https://tile.googleapis.com/v1/2dtiles/{z}/{x}/{y}?session=${j.session}&key=${encodeURIComponent(key)}`,
    expiry: Number(j.expiry) * 1000,
  };
}

/** 구글 지도 앱/웹에서 열기 링크 */
export function googleMapsLink(dest) {
  const q = encodeURIComponent(`${dest.lat},${dest.lng}`);
  if (dest.placeId) {
    return `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(dest.name || `${dest.lat},${dest.lng}`)}&query_place_id=${encodeURIComponent(dest.placeId)}`;
  }
  return `https://www.google.com/maps/search/?api=1&query=${q}`;
}

/** 걷기 길찾기를 구글 지도에서 (지상 구간 확인용) */
export function googleDirectionsLink(from, dest) {
  const o = from ? `&origin=${from.lat},${from.lng}` : '';
  return `https://www.google.com/maps/dir/?api=1${o}&destination=${dest.lat},${dest.lng}&travelmode=walking`;
}
