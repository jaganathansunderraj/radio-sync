// Audio transmitter: plays a sub-harmonic of the station's carrier and keys its
// amplitude so each pulse edge leaves the speaker at the right UTC instant.
//
// Timing chain for an edge due at true UTC time U:
//   U  --(ReferenceClock offset)-->  performance.now() timeline
//      --(OutputClock: getOutputTimestamp)-->  AudioContext timeline of the
//      sample that will be *heard* then (output latency included)
//      --(AudioParam automation)-->  exact sample in the output stream.
// The mapping is re-measured every tick, so audio-clock drift is tracked.

import { STATIONS, buildMinute, isHighAt } from './timecode.js';

const TICK_MS = 100;
const LOOKAHEAD_MS = 2500; // schedule this far ahead (survives throttled timers)
const RAMP_S = 0.0005; //     each edge is a 1 ms linear ramp centred on its instant

const gcd = (a, b) => { while (b) [a, b] = [b, a % b]; return a; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const median = (xs) => { const s = [...xs].sort((a, b) => a - b); return s[s.length >> 1]; };

// Highest odd sub-harmonic below the audio band edge (Time Station Emulator's rule):
// 40 kHz -> 13.33 kHz (/3), 60 kHz -> 20 kHz (/3), 68.5 kHz -> 13.7 kHz (/5), 77.5 kHz -> 15.5 kHz (/5).
export function autoDivisor(carrierHz) {
  return carrierHz / 3 <= 20_000 ? 3 : 5;
}

// One seamless loop of the tone: exactly `cycles` periods in `length` samples.
// With `quantizeScale`, samples are truncated to that many steps (an integer
// LPCM-like waveform, which some devices need to radiate the harmonic).
export function makeCarrierBuffer(ctx, toneNum, toneDen, quantizeScale) {
  // tone frequency = toneNum / toneDen Hz, both integers
  const fs = Math.round(ctx.sampleRate);
  const num = toneNum;
  const den = toneDen * fs; // cycles per sample = num / den
  const g = gcd(num, den);
  const cycles = num / g;
  const length = den / g;
  const buf = ctx.createBuffer(1, length, ctx.sampleRate);
  const data = buf.getChannelData(0);
  for (let n = 0; n < length; n++) {
    const v = Math.sin((2 * Math.PI * cycles * n) / length);
    data[n] = quantizeScale ? Math.trunc(v * quantizeScale) / quantizeScale : v;
  }
  return buf;
}

// Maps the performance.now() timeline to the AudioContext timeline of the
// sample being heard at that moment:  ctxMs = perfMs + d.
class OutputClock {
  constructor(ctx) {
    this.ctx = ctx;
    this.samples = [];
    this.method = null;
    this.startedAt = performance.now();
    this.useTimestamp = typeof ctx.getOutputTimestamp === 'function';
  }

  update() {
    const ctx = this.ctx;
    const perfNow = performance.now();
    let d = null;
    if (this.useTimestamp) {
      const ts = ctx.getOutputTimestamp();
      if (ts && ts.contextTime > 0 && ts.performanceTime > 0) {
        d = ts.contextTime * 1000 - ts.performanceTime;
        const latency = ctx.currentTime * 1000 - (perfNow + d);
        if (latency < -5 || latency > 2000) d = null; // implausible: ignore this reading
        else this.method = 'output-timestamp';
      }
      if (d == null && perfNow - this.startedAt > 1500 && this.method !== 'output-timestamp') {
        this.useTimestamp = false; // never became valid on this browser
      }
    }
    if (!this.useTimestamp && ctx.currentTime > 0) {
      const lat = ctx.outputLatency || ctx.baseLatency || 0;
      d = ctx.currentTime * 1000 - perfNow - lat * 1000;
      this.method = ctx.outputLatency ? 'output-latency' : ctx.baseLatency ? 'base-latency' : 'uncompensated';
    }
    if (d != null) {
      this.samples.push(d);
      if (this.samples.length > 25) this.samples.shift();
    }
  }

  get ready() { return this.samples.length >= 3; }

  get d() { return median(this.samples); }

  // Delay from "scheduled now" (currentTime) to "heard": the compensated latency.
  get latencyMs() {
    return this.ctx.currentTime * 1000 - (performance.now() + this.d);
  }
}

export class Transmitter {
  constructor(clock) {
    this.clock = clock;
    this.running = false;
  }

  async start(cfg) {
    if (this.running) await this.stop();
    const station = STATIONS[cfg.stationId];
    const AC = window.AudioContext || window.webkitAudioContext;
    try { if (navigator.audioSession) navigator.audioSession.type = 'playback'; } catch { /* iOS only */ }
    const ctx = new AC({ latencyHint: 'playback' });
    if (ctx.state !== 'running') await ctx.resume();

    let divisor = cfg.divisor === 'auto' ? autoDivisor(station.carrierHz) : Number(cfg.divisor);
    let toneNum = station.carrierHz;
    let toneDen = divisor;
    if (cfg.audible) { toneNum = 1000; toneDen = 1; divisor = null; }
    const toneHz = toneNum / toneDen;
    if (toneHz >= ctx.sampleRate / 2) {
      await ctx.close();
      throw new Error(`A ${(toneHz / 1000).toFixed(2)} kHz tone needs more than this device's ${ctx.sampleRate / 1000} kHz audio output. Choose a larger divisor.`);
    }
    const quantizeScale = cfg.quantize && divisor ? Math.round(ctx.sampleRate / divisor) : 0;

    const src = ctx.createBufferSource();
    src.buffer = makeCarrierBuffer(ctx, toneNum, toneDen, quantizeScale);
    src.loop = true;
    const gain = ctx.createGain();
    gain.gain.value = 0;
    src.connect(gain);
    gain.connect(ctx.destination);
    const analyser = ctx.createAnalyser(); // output meter: proves an inaudible tone is playing
    analyser.fftSize = 1024;
    gain.connect(analyser);
    src.start();

    Object.assign(this, {
      cfg,
      station,
      ctx,
      src,
      gain,
      analyser,
      meterBuf: new Float32Array(analyser.fftSize),
      toneHz,
      divisor,
      lowLevel: cfg.onOff ? 0 : station.lowLevel,
      master: cfg.audible ? 0.1 : 1, // the audible test tone must not be full scale
      out: new OutputClock(ctx),
      level: 0, //            carrier level after the last scheduled edge
      lastEventT: 0, //       latest AudioParam event time (keeps events ordered)
      nextSecondUtc: null,
      frames: new Map(),
      scheduledSeconds: 0,
      skippedSeconds: 0,
      running: true,
    });
    this.timer = setInterval(() => this._tick(), TICK_MS);
    this._tick();
  }

  async stop() {
    if (!this.running) return;
    this.running = false;
    clearInterval(this.timer);
    const { ctx, gain, src } = this;
    try {
      const t = ctx.currentTime;
      const p = gain.gain;
      if (p.cancelAndHoldAtTime) p.cancelAndHoldAtTime(t); else { p.cancelScheduledValues(t); p.setValueAtTime(p.value, t); }
      p.linearRampToValueAtTime(0, t + 0.03);
      await sleep(80);
      src.stop();
    } finally {
      await ctx.close();
    }
  }

  // Pattern currently on air (for the UI).
  frameFor(minuteUtc) {
    if (!this.frames.has(minuteUtc)) {
      this.frames.set(minuteUtc, buildMinute(this.cfg.stationId, minuteUtc, { dut1Tenths: 0 }));
      for (const k of this.frames.keys()) if (k < minuteUtc - 120_000) this.frames.delete(k);
    }
    return this.frames.get(minuteUtc);
  }

  // Call after a large change in the clock offset: drop everything scheduled
  // with the old estimate and continue from the next whole second.
  realign() {
    if (!this.running) return;
    const t = this.ctx.currentTime + 0.02;
    this.gain.gain.cancelScheduledValues(t);
    this.lastEventT = t;
    this.level = null;
    this.nextSecondUtc = null;
    this._tick();
  }

  utcToCtx(utcMs) {
    const perf = utcMs - this.clock.offsetMs - performance.timeOrigin;
    return (perf + this.out.d) / 1000;
  }

  // Peak level (0-1) of the signal being sent to the speaker over the last ~20 ms.
  outputPeak() {
    if (!this.running) return 0;
    this.analyser.getFloatTimeDomainData(this.meterBuf);
    let peak = 0;
    for (const v of this.meterBuf) peak = Math.max(peak, Math.abs(v));
    return peak;
  }

  status() {
    if (!this.running) return null;
    return {
      sampleRate: this.ctx.sampleRate,
      toneHz: this.toneHz,
      divisor: this.divisor,
      method: this.out.method,
      latencyMs: this.out.ready ? this.out.latencyMs : null,
      scheduledSeconds: this.scheduledSeconds,
      skippedSeconds: this.skippedSeconds,
      contextState: this.ctx.state,
    };
  }

  _tick() {
    if (!this.running) return;
    if (this.ctx.state === 'suspended') this.ctx.resume().catch(() => {});
    this.out.update();
    if (!this.out.ready) return;
    const nowUtc = this.clock.now();
    if (this.nextSecondUtc == null) this.nextSecondUtc = Math.ceil((nowUtc + 300) / 1000) * 1000;
    while (this.nextSecondUtc <= nowUtc + LOOKAHEAD_MS) {
      this._scheduleSecond(this.nextSecondUtc);
      this.nextSecondUtc += 1000;
    }
  }

  _scheduleSecond(secondUtc) {
    const t0 = this.utcToCtx(secondUtc);
    if (t0 < this.ctx.currentTime + 0.03) { // fell behind (e.g. tab was frozen): skip it
      this.skippedSeconds++;
      this.level = null;
      return;
    }
    const minuteUtc = secondUtc - (secondUtc % 60_000);
    const sec = this.frameFor(minuteUtc).seconds[(secondUtc - minuteUtc) / 1000];
    const points = new Set([0]);
    for (const [a, b] of sec.low) { points.add(a); if (b < 1000) points.add(b); }
    for (const p of [...points].sort((x, y) => x - y)) {
      const target = (isHighAt(sec, p) ? 1 : this.lowLevel) * this.master;
      if (target !== this.level) {
        this._edge(t0 + p / 1000, this.level, target);
        this.level = target;
      }
    }
    this.scheduledSeconds++;
  }

  _edge(t, from, to) {
    const p = this.gain.gain;
    const minStep = 1 / this.ctx.sampleRate;
    const start = Math.max(t - RAMP_S, this.lastEventT + minStep);
    if (from == null) { // after a gap the current level is unknown: jump
      p.setValueAtTime(to, start);
      this.lastEventT = start;
      return;
    }
    const end = Math.max(t + RAMP_S, start + minStep);
    p.setValueAtTime(from, start);
    p.linearRampToValueAtTime(to, end);
    this.lastEventT = end;
  }
}
