// 지상에서 GPS로 보폭 학습
// 걸음 수와 GPS 이동 거리를 비교해 보폭(m/걸음)을 계산.
// - 정확도가 나쁜 GPS 값(오차 maxAcc 초과)은 버림
// - GPS 흔들림이 거리로 쌓이지 않도록, 기준점에서 anchorM 이상 움직였을 때만 거리를 더함
// - 순간이동처럼 빠른 값(maxSpeed 초과)은 버리고 구간을 새로 시작
import { distance } from './geo.js';

export class StrideCalibrator {
  constructor({ maxAcc = 15, anchorM = 12, maxSpeed = 3, maxGapS = 20, minDist = 100, minSteps = 60 } = {}) {
    Object.assign(this, { maxAcc, anchorM, maxSpeed, maxGapS, minDist, minSteps });
    this.dist = 0; // 믿을 만한 구간의 누적 거리
    this.steps = 0; // 같은 구간들의 걸음 수
    this.anchor = null; // { lat, lng, t, steps }
    this.lastAcc = null;
    this.rejected = 0;
    this.segments = 0;
  }
  /** 걸음 수(누적)와 GPS 값을 넣음. 반환: 이번 값을 썼는지 */
  addFix({ lat, lng, acc, t }, stepCount) {
    this.lastAcc = acc;
    if (!(acc <= this.maxAcc)) { this.rejected++; this.anchor = null; this.buf = []; return false; }
    // 최근 3개 값을 평균해 흔들림을 줄임 (위치·시각·걸음 모두 가운데 값 기준)
    this.buf = (this.buf || []).concat({ lat, lng, t, steps: stepCount }).slice(-3);
    if (this.buf.length < 3) return true;
    const k = this.buf.length;
    const p = {
      lat: this.buf.reduce((a, b) => a + b.lat, 0) / k,
      lng: this.buf.reduce((a, b) => a + b.lng, 0) / k,
      t: this.buf[1].t,
      steps: this.buf[1].steps,
    };
    if (!this.anchor) { this.anchor = p; this.segments++; return true; }
    const d = distance(this.anchor, p);
    const dt = (t - this.anchor.t) / 1000;
    if (dt > this.maxGapS && d < this.anchorM) {
      // 오래 멈춰 있었음 → 그동안의 걸음(제자리걸음 등)은 버리고 기준점만 옮김
      this.anchor = p;
      return true;
    }
    if (d < this.anchorM) return true;
    if (dt <= 0 || d / dt > this.maxSpeed) { this.rejected++; this.anchor = null; this.buf = []; return false; }
    const n = p.steps - this.anchor.steps;
    if (n <= 0) { this.anchor = p; return true; }
    // 한 구간의 보폭이 말이 안 되면(0.3m 미만, 1.3m 초과) 버림
    const s = d / n;
    if (s < 0.3 || s > 1.3) { this.rejected++; this.anchor = p; return false; }
    this.dist += d;
    this.steps += n;
    this.anchor = p;
    return true;
  }
  get stride() { return this.steps > 0 ? this.dist / this.steps : null; }
  get ready() {
    const s = this.stride;
    return this.dist >= this.minDist && this.steps >= this.minSteps && s != null && s >= 0.35 && s <= 1.1;
  }
}

/** 여러 번 학습한 결과를 거리로 가중 평균 (최근 5번) */
export function averageStride(samples) {
  const recent = (samples || []).slice(-5);
  let w = 0, sum = 0;
  for (const x of recent) { w += x.dist; sum += x.stride * x.dist; }
  return w > 0 ? Math.round((sum / w) * 100) / 100 : null;
}
