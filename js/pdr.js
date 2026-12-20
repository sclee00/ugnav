// 걸음 수(보행자 추측항법, PDR)와 방향 추적
// - 걸음: 가속도 크기의 봉우리(peak)를 세어 걸음으로 봄
// - 방향: 지하에서는 자기장 간섭이 심하므로 자이로 기반 '상대 방향'을 쓰고,
//         나침반·지도·경로로 기준(offset)을 맞춤
import { normDeg, angleDiff } from './geo.js';

export class StepDetector {
  constructor({ sensitivity = 1.0, onStep } = {}) {
    this.sensitivity = sensitivity; // 클수록 둔감
    this.onStep = onStep;
    this.count = 0;
    this.smooth = 9.81;
    this.baseline = 9.81;
    this.rising = false;
    this.lastPeakAt = 0;
    this.lastValley = 9.81;
    this._h = (e) => this.handle(e);
  }
  start() { window.addEventListener('devicemotion', this._h); }
  stop() { window.removeEventListener('devicemotion', this._h); }
  reset() { this.count = 0; }
  handle(e) {
    const a = e.accelerationIncludingGravity;
    if (!a || a.x == null) return;
    const mag = Math.sqrt(a.x * a.x + a.y * a.y + a.z * a.z);
    const prev = this.smooth;
    this.smooth = this.smooth * 0.75 + mag * 0.25; // 저역 통과
    this.baseline = this.baseline * 0.98 + mag * 0.02; // 느린 평균
    const now = e.timeStamp || performance.now();
    const thr = 1.1 * this.sensitivity;
    if (this.smooth > prev) {
      if (!this.rising) this.lastValley = prev;
      this.rising = true;
    } else if (this.rising) {
      // 봉우리 통과
      this.rising = false;
      const peak = prev;
      const dt = now - this.lastPeakAt;
      if (peak - this.baseline > thr * 0.5 && peak - this.lastValley > thr && dt > 280) {
        this.lastPeakAt = now;
        this.count++;
        this.onStep?.(this.count);
      }
    }
  }
}

/**
 * alpha/beta/gamma → 휴대폰 위쪽(세워 들면 뒷면 카메라) 방향의 방위.
 * W3C 방향 센서 명세의 계산식. 휴대폰을 거의 평평하게 들면 360-alpha 를 씀.
 * (세워 들었을 때와 눕혔을 때 값이 이어지도록 두 식이 같은 기준을 씀)
 */
export function relHeading(alpha, beta, gamma) {
  if (beta == null || gamma == null) return normDeg(360 - alpha);
  const r = Math.PI / 180;
  const x = beta * r, y = gamma * r, z = alpha * r;
  const cY = Math.cos(y), cZ = Math.cos(z), sX = Math.sin(x), sY = Math.sin(y), sZ = Math.sin(z);
  const vx = -cZ * sY - sZ * sX * cY;
  const vy = -sZ * sY + cZ * sX * cY;
  if (Math.hypot(vx, vy) < 0.35) return normDeg(360 - alpha);
  return normDeg((Math.atan2(vx, vy) * 180) / Math.PI);
}

/**
 * 방향 추적.
 * iOS Safari: event.webkitCompassHeading(자기 나침반), event.alpha(자이로 기반 상대각)
 * 상대 방향 = 360 - alpha. 절대 방향 = 상대 방향 + offset.
 */
export class HeadingTracker {
  constructor({ onChange } = {}) {
    this.onChange = onChange;
    this.rel = null; // 자이로 상대 방향
    this.compass = null; // 자기 나침반 방향 (자북 기준)
    this.compassAcc = null;
    this.declination = 0; // 편각: 진북 = 자북 + 편각 (서울·오사카 약 -8~-9°)
    this.bias = 0; // GPS·경로로 알아낸 나침반의 치우침 (들고 있는 각도·근처 철골 등)
    this.offset = null; // 절대 = 상대 + offset
    this.calibratedBy = null;
    this.source = null; // 지금 방향을 무엇으로 맞추고 있는지
    this.interference = 0; // 0~1, 클수록 나침반 신뢰도 낮음
    this._lastPair = null;
    this._lastT = null;
    this._h = (e) => this.handle(e);
  }
  start() {
    window.addEventListener('deviceorientation', this._h);
  }
  stop() { window.removeEventListener('deviceorientation', this._h); this._lastT = null; }
  /** 진북 기준 나침반 값 (편각 + 치우침 반영) */
  get compassTrue() {
    return this.compass == null ? null : normDeg(this.compass + this.declination + this.bias);
  }
  handle(e, now = (typeof performance !== 'undefined' ? performance.now() : Date.now())) {
    if (e.alpha != null) this.rel = relHeading(e.alpha, e.beta, e.gamma);
    if (e.webkitCompassHeading != null && e.webkitCompassHeading >= 0) {
      this.compass = e.webkitCompassHeading;
      this.compassAcc = e.webkitCompassAccuracy;
    } else if (e.absolute && e.alpha != null) {
      // 안드로이드 등: absolute=true 면 alpha 가 자기 북 기준
      this.compass = normDeg(360 - e.alpha);
    }
    this.checkInterference(now);
    const dt = this._lastT == null ? 0 : Math.min(1, Math.max(0, (now - this._lastT) / 1000));
    this._lastT = now;
    if (this.rel != null && this.compass != null) {
      const target = normDeg(this.compassTrue - this.rel);
      if (this.offset == null) {
        // 처음 한 번은 나침반으로 잡음
        this.offset = target;
        this.calibratedBy = '나침반(처음 값)';
        this.source = 'compass';
      } else {
        // 상보 필터: 자이로로 부드럽게 따라가되, 나침반이 믿을 만하면 몇 초에 걸쳐 나침반 쪽으로 끌어당김
        // (예전에는 처음 값만 쓰고 끝까지 자이로만 믿어서, 처음 값이 틀리거나 자이로가 흘러가면 계속 틀렸음)
        let tau = this.compassTau();
        // 자이로는 천천히 흘러갈 뿐이라, 갑자기 30° 넘게 어긋나면 나침반 쪽 간섭일 가능성이 큼 → 아주 천천히만 따라감
        if (tau && Math.abs(angleDiff(this.offset, target)) > 30) tau *= 6;
        if (tau && dt > 0) {
          const k = 1 - Math.exp(-dt / tau);
          this.offset = normDeg(this.offset + angleDiff(this.offset, target) * k);
          if (this.source !== 'gps' || this._gpsAt == null || now - this._gpsAt > 30000) this.source = 'compass';
        } else if (this.source === 'compass') this.source = 'gyro';
      }
    }
    this.onChange?.(this.heading);
  }
  /** 나침반을 얼마나 빨리 따라갈지(초). 못 믿을 때는 null = 자이로만 */
  compassTau() {
    if (this.compass == null) return null;
    const acc = this.compassAcc;
    if (acc != null && (acc < 0 || acc > 30)) return null; // 아이폰이 '정확도 모름·나쁨'이라고 함
    if (this.interference >= 0.5) return null; // 자이로와 나침반이 따로 놂 → 철골·전선 간섭
    let tau = acc != null && acc <= 10 ? 2 : acc != null && acc <= 20 ? 4 : 8;
    if (this.interference >= 0.25) tau *= 4;
    return tau;
  }
  /** 자이로 변화량과 나침반 변화량이 어긋나면 간섭으로 봄 */
  checkInterference(now = (typeof performance !== 'undefined' ? performance.now() : Date.now())) {
    if (this.rel == null || this.compass == null) return;
    if (!this._lastPair) { this._lastPair = { t: now, rel: this.rel, c: this.compass }; return; }
    if (now - this._lastPair.t < 1000) return;
    const dRel = angleDiff(this._lastPair.rel, this.rel);
    const dC = angleDiff(this._lastPair.c, this.compass);
    const mismatch = Math.abs(angleDiff(dRel, dC));
    const bad = mismatch > 12 ? 1 : mismatch > 6 ? 0.5 : 0;
    this.interference = this.interference * 0.65 + bad * 0.35;
    this._lastPair = { t: now, rel: this.rel, c: this.compass };
  }
  get heading() {
    if (this.rel == null || this.offset == null) return this.compassTrue;
    return normDeg(this.rel + this.offset);
  }
  /** 지금 휴대폰이 향한 방향이 trueBearing 이라고 알려 줌 (나침반 치우침도 함께 고쳐서 필터가 되돌리지 않게) */
  calibrate(trueBearing, by) {
    if (this.rel == null) return false;
    this.offset = normDeg(trueBearing - this.rel);
    if (this.compass != null) this.bias = angleDiff(normDeg(this.compass + this.declination), trueBearing);
    this.calibratedBy = by;
    return true;
  }
  /** 경로 방향 등으로 조금씩 보정 */
  nudge(trueBearing, weight = 0.1) {
    if (this.rel == null || this.offset == null) return;
    const d = angleDiff(this.heading, trueBearing) * weight;
    this.offset = normDeg(this.offset + d);
    this.bias = clampDeg(this.bias + d, 45);
  }
  /** GPS로 잰 걸은 방향과 비교해 틀어진 만큼(delta°) 바로잡음 */
  correctBy(delta, by = 'GPS') {
    if (this.offset == null) return;
    this.offset = normDeg(this.offset + delta);
    this.bias = clampDeg(this.bias + delta, 45);
    this.calibratedBy = by;
    this.source = 'gps';
    this._gpsAt = typeof performance !== 'undefined' ? performance.now() : Date.now();
  }
  calibrateFromCompass() {
    if (this.compass == null) return false;
    this.bias = 0;
    return this.calibrate(normDeg(this.compass + this.declination), '나침반');
  }
  get compassReliable() {
    return this.compass != null && this.interference < 0.35 && (this.compassAcc == null || (this.compassAcc >= 0 && this.compassAcc <= 25));
  }
}
function clampDeg(v, lim) { return Math.max(-lim, Math.min(lim, v)); }

/** iOS 13+ 센서 권한 요청 (반드시 버튼 클릭 안에서 호출) */
export async function requestSensorPermission() {
  const results = [];
  try {
    if (typeof DeviceMotionEvent !== 'undefined' && typeof DeviceMotionEvent.requestPermission === 'function') {
      results.push(await DeviceMotionEvent.requestPermission());
    }
    if (typeof DeviceOrientationEvent !== 'undefined' && typeof DeviceOrientationEvent.requestPermission === 'function') {
      results.push(await DeviceOrientationEvent.requestPermission());
    }
  } catch (e) {
    return { ok: false, error: e.message || String(e) };
  }
  return { ok: results.every((r) => r === 'granted'), results };
}

/** 키(cm) → 보폭(m) 대략값 */
export function strideFromHeight(cm) {
  return Math.round(cm * 0.415) / 100;
}
