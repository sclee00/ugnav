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
    this.compass = null; // 자기 나침반 방향
    this.compassAcc = null;
    this.offset = null; // 절대 = 상대 + offset
    this.calibratedBy = null;
    this.interference = 0; // 0~1, 클수록 나침반 신뢰도 낮음
    this._lastPair = null;
    this._h = (e) => this.handle(e);
  }
  start() {
    window.addEventListener('deviceorientation', this._h);
  }
  stop() { window.removeEventListener('deviceorientation', this._h); }
  handle(e) {
    if (e.alpha != null) this.rel = relHeading(e.alpha, e.beta, e.gamma);
    if (e.webkitCompassHeading != null && e.webkitCompassHeading >= 0) {
      this.compass = e.webkitCompassHeading;
      this.compassAcc = e.webkitCompassAccuracy;
    } else if (e.absolute && e.alpha != null) {
      // 안드로이드 등: absolute=true 면 alpha 가 자기 북 기준
      this.compass = normDeg(360 - e.alpha);
    }
    this.checkInterference();
    // 기준이 없으면 처음 한 번은 나침반으로 대충 잡음
    if (this.offset == null && this.rel != null && this.compass != null) {
      this.offset = normDeg(this.compass - this.rel);
      this.calibratedBy = '나침반(처음 값)';
    }
    this.onChange?.(this.heading);
  }
  /** 자이로 변화량과 나침반 변화량이 어긋나면 간섭으로 봄 */
  checkInterference() {
    if (this.rel == null || this.compass == null) return;
    const now = performance.now();
    if (!this._lastPair) { this._lastPair = { t: now, rel: this.rel, c: this.compass }; return; }
    if (now - this._lastPair.t < 1000) return;
    const dRel = angleDiff(this._lastPair.rel, this.rel);
    const dC = angleDiff(this._lastPair.c, this.compass);
    const mismatch = Math.abs(angleDiff(dRel, dC));
    const bad = mismatch > 12 ? 1 : mismatch > 6 ? 0.5 : 0;
    this.interference = this.interference * 0.8 + bad * 0.2;
    this._lastPair = { t: now, rel: this.rel, c: this.compass };
  }
  get heading() {
    if (this.rel == null || this.offset == null) return this.compass;
    return normDeg(this.rel + this.offset);
  }
  /** 지금 휴대폰이 향한 방향이 trueBearing 이라고 알려 줌 */
  calibrate(trueBearing, by) {
    if (this.rel == null) return false;
    this.offset = normDeg(trueBearing - this.rel);
    this.calibratedBy = by;
    return true;
  }
  /** 경로 방향 등으로 조금씩 보정 */
  nudge(trueBearing, weight = 0.1) {
    if (this.rel == null || this.offset == null) return;
    const target = normDeg(trueBearing - this.rel);
    this.offset = normDeg(this.offset + angleDiff(this.offset, target) * weight);
  }
  calibrateFromCompass() {
    if (this.compass == null) return false;
    return this.calibrate(this.compass, '나침반');
  }
  get compassReliable() {
    return this.compass != null && this.interference < 0.35 && (this.compassAcc == null || (this.compassAcc >= 0 && this.compassAcc <= 25));
  }
}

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
