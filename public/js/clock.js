// Reference clock: estimates how far this device's clock is from true UTC.
//
//   trueUtcMs = localNow() + offsetMs        (± uncertaintyMs)
//
// localNow() is built on performance.now() (monotonic, sub-ms) rather than
// Date.now(), so the estimate is immune to the OS stepping the wall clock.
//
// Sources, best first:
//   1. server.py on this network (/api/time): NTP-style exchange with
//      millisecond timestamps; the server itself is corrected to UTC by chrony.
//   2. Cloudflare's edge clock (whole seconds only): requests are timed to
//      land on second boundaries and the offset is narrowed by bisection.
//   3. The device clock, unverified.

const sleep = (ms) => new Promise((r) => setTimeout(r, Math.max(0, ms)));

export const localNow = () => performance.timeOrigin + performance.now();

export class ReferenceClock {
  constructor() {
    this.offsetMs = 0;
    this.uncertaintyMs = null; // null = unknown
    this.source = 'device';
    this.detail = 'Device clock, not checked against a time server';
    this.upstream = null; // server.py's own reference, if used
    this.lastSyncAt = 0;
    this.history = []; // recent sync results, for display
    this._syncing = null;
  }

  now() {
    return localNow() + this.offsetMs;
  }

  sync(opts) {
    if (!this._syncing) {
      this._syncing = this._sync(opts).finally(() => { this._syncing = null; });
    }
    return this._syncing;
  }

  async _sync({ quick = false } = {}) {
    let result = null;
    try {
      result = await this._fromLocalServer(quick ? 6 : 14);
    } catch { /* not served by server.py, or it is unreachable */ }
    if (!result) {
      try { result = await this._fromCloudflare(); } catch { /* offline */ }
    }
    if (result) {
      this.offsetMs = result.offsetMs;
      this.uncertaintyMs = result.uncertaintyMs;
      this.source = result.source;
      this.detail = result.detail;
      this.upstream = result.upstream || null;
      this.lastSyncAt = localNow();
      this.history.push({ at: this.lastSyncAt, offsetMs: result.offsetMs, uncertaintyMs: result.uncertaintyMs });
      if (this.history.length > 20) this.history.shift();
    } else if (this.source !== 'device' && localNow() - this.lastSyncAt > 10 * 60_000) {
      // Keep using a recent estimate through brief outages; give up after 10 min.
      this.offsetMs = 0;
      this.uncertaintyMs = null;
      this.source = 'device';
      this.detail = 'Time server unreachable; using the device clock';
    }
    return this;
  }

  async _fromLocalServer(samples) {
    const url = new URL('api/time', document.baseURI).href;
    const one = async () => {
      const t0 = localNow();
      const res = await fetch(url, { cache: 'no-store' });
      const t3 = localNow();
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const j = await res.json();
      if (typeof j.recv !== 'number' || typeof j.send !== 'number') throw new Error('bad reply');
      const delay = (t3 - t0) - (j.send - j.recv);
      return { offset: ((j.recv - t0) + (j.send - t3)) / 2, delay, j };
    };
    await one(); // warm-up: opens the keep-alive connection
    let best = null;
    for (let i = 0; i < samples; i++) {
      const s = await one();
      if (!best || s.delay < best.delay) best = s;
      await sleep(15 + Math.random() * 25);
    }
    const upstreamBound = best.j.errorBoundMs;
    const linkBound = best.delay / 2;
    return {
      offsetMs: best.offset,
      uncertaintyMs: upstreamBound == null ? null : linkBound + upstreamBound,
      source: 'server',
      detail: `Local time server (${best.j.source}), round trip ${best.delay.toFixed(1)} ms`,
      upstream: { source: best.j.source, errorBoundMs: upstreamBound, linkBoundMs: linkBound },
    };
  }

  async _fromCloudflare() {
    // The server reports floor(seconds). A reply stamped S that was processed
    // between local times t0 and t3 means: offset ∈ [S - t3, S + 1000 - t0].
    // Aim each request so the server's second boundary (for the current
    // midpoint estimate) falls inside it; each reply roughly halves the range.
    const url = 'https://www.cloudflare.com/cdn-cgi/trace';
    const one = async () => {
      const t0 = localNow();
      const res = await fetch(url, { cache: 'no-store', mode: 'cors' });
      const text = await res.text();
      const t3 = localNow();
      const m = /(?:^|\n)ts=(\d+)(?:\.(\d+))?/.exec(text);
      if (!m) throw new Error('no ts');
      const S = Number(m[1]) * 1000 + (m[2] ? Number((m[2] + '00').slice(0, 3)) : 0);
      return { lo: S - t3, hi: S + 1000 - t0, rtt: t3 - t0 };
    };
    await one(); // warm-up: TLS handshake
    let first = await one();
    let lo = first.lo;
    let hi = first.hi;
    let rtt = first.rtt;
    for (let i = 0; i < 12 && hi - lo > rtt + 4; i++) {
      const mid = (lo + hi) / 2;
      // Next local time at which the server clock (≈ local + mid) crosses a second.
      const boundary = Math.ceil((localNow() + mid + rtt + 30) / 1000) * 1000 - mid;
      await sleep(boundary - rtt / 2 - localNow());
      const s = await one();
      rtt = Math.min(rtt, s.rtt);
      const nlo = Math.max(lo, s.lo);
      const nhi = Math.min(hi, s.hi);
      if (nlo > nhi) { lo = s.lo; hi = s.hi; } else { lo = nlo; hi = nhi; } // edge servers disagree: restart
    }
    return {
      offsetMs: (lo + hi) / 2,
      uncertaintyMs: (hi - lo) / 2,
      source: 'cloudflare',
      detail: 'Cloudflare edge clock (second boundaries bisected)',
    };
  }
}
