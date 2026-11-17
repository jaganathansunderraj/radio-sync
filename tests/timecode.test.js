// Time-code tests. Run with:  gjs -m tests/timecode.test.js
// (any ES-module JavaScript runtime with full Intl time-zone data also works)
//
// Each frame is decoded from its pulse *durations* by a decoder written
// separately from the encoders, then compared with the expected civil time
// from the system time-zone database (Intl), so the encoders' DST rules are
// checked against an independent source.

import { buildMinute } from '../public/js/timecode.js';

const MIN = 60_000;
let failures = 0;
let checks = 0;
const out = typeof print === 'function' ? print : console.log;
function expect(cond, msg) {
  checks++;
  if (!cond) { failures++; if (failures <= 25) out(`FAIL: ${msg}`); }
}

// ---------------------------------------------------------------------------
// Expected values from Intl

const fmtCache = new Map();
function zoned(ms, tz) {
  if (!fmtCache.has(tz)) {
    fmtCache.set(tz, new Intl.DateTimeFormat('en-US', {
      timeZone: tz, year: 'numeric', month: 'numeric', day: 'numeric',
      hour: 'numeric', minute: 'numeric', weekday: 'short', hourCycle: 'h23',
    }));
  }
  const p = Object.fromEntries(fmtCache.get(tz).formatToParts(new Date(ms)).map((x) => [x.type, x.value]));
  const year = +p.year; const month = +p.month; const day = +p.day;
  const hour = +p.hour % 24; const minute = +p.minute;
  const dow = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(p.weekday);
  const doy = (Date.UTC(year, month - 1, day) - Date.UTC(year, 0, 1)) / 86_400_000 + 1;
  const offsetMin = Math.round((Date.UTC(year, month - 1, day, hour, minute) - Math.floor(ms / MIN) * MIN) / MIN);
  return { year, month, day, hour, minute, dow, doy, offsetMin };
}

// ---------------------------------------------------------------------------
// Pulse-duration helpers

const lowEnd = (s) => (s.low.length ? s.low[0][1] : 0); //   pulses starting at 0 ms
const lowStart = (s) => (s.low.length ? s.low[0][0] : 1000);
const offAt = (s, ms) => s.low.some(([a, b]) => ms >= a && ms < b);
const val = (bits, positions, weights) => positions.reduce((acc, p, i) => acc + (bits[p] ? weights[i] : 0), 0);
const xor = (bits, from, to) => { let p = 0; for (let i = from; i <= to; i++) p ^= bits[i]; return p; };

// ---------------------------------------------------------------------------
// Decoders (from the published formats)

function decodeJJY(f) {
  const bits = []; const markers = [];
  f.seconds.forEach((s, i) => {
    const hiMs = lowStart(s);
    expect(s.low.length === 1 && s.low[0][1] === 1000, `JJY sec ${i} must stay low until the end of the second`);
    if (hiMs === 200) markers.push(i); else bits[i] = hiMs === 500 ? 1 : hiMs === 800 ? 0 : NaN;
  });
  expect(markers.join() === '0,9,19,29,39,49,59', `JJY markers at ${markers}`);
  expect(xor(bits, 12, 18) === bits[36], 'JJY PA1 hour parity');
  expect(xor(bits, 1, 8) === bits[37], 'JJY PA2 minute parity');
  return {
    minute: val(bits, [1, 2, 3, 5, 6, 7, 8], [40, 20, 10, 8, 4, 2, 1]),
    hour: val(bits, [12, 13, 15, 16, 17, 18], [20, 10, 8, 4, 2, 1]),
    doy: val(bits, [22, 23, 25, 26, 27, 28, 30, 31, 32, 33], [200, 100, 80, 40, 20, 10, 8, 4, 2, 1]),
    year: val(bits, [41, 42, 43, 44, 45, 46, 47, 48], [80, 40, 20, 10, 8, 4, 2, 1]),
    dow: val(bits, [50, 51, 52], [4, 2, 1]),
  };
}

function decodeWWVB(f) {
  const bits = []; const markers = [];
  f.seconds.forEach((s, i) => {
    expect(s.low.length === 1 && s.low[0][0] === 0, `WWVB sec ${i} must drop at the start of the second`);
    const e = lowEnd(s);
    if (e === 800) markers.push(i); else bits[i] = e === 500 ? 1 : e === 200 ? 0 : NaN;
  });
  expect(markers.join() === '0,9,19,29,39,49,59', `WWVB markers at ${markers}`);
  return {
    minute: val(bits, [1, 2, 3, 5, 6, 7, 8], [40, 20, 10, 8, 4, 2, 1]),
    hour: val(bits, [12, 13, 15, 16, 17, 18], [20, 10, 8, 4, 2, 1]),
    doy: val(bits, [22, 23, 25, 26, 27, 28, 30, 31, 32, 33], [200, 100, 80, 40, 20, 10, 8, 4, 2, 1]),
    year: val(bits, [45, 46, 47, 48, 50, 51, 52, 53], [80, 40, 20, 10, 8, 4, 2, 1]),
    dut1Sign: `${bits[36]}${bits[37]}${bits[38]}`,
    leapYear: bits[55], leapSecond: bits[56], dst57: bits[57], dst58: bits[58],
  };
}

function decodeDCF77(f) {
  const bits = [];
  f.seconds.forEach((s, i) => {
    if (i === 59) { expect(s.low.length === 0, 'DCF77 second 59 unmodulated'); return; }
    expect(s.low.length === 1 && s.low[0][0] === 0, `DCF77 sec ${i} drop at start`);
    const e = lowEnd(s);
    bits[i] = e === 200 ? 1 : e === 100 ? 0 : NaN;
  });
  expect(bits[0] === 0 && bits[20] === 1, 'DCF77 bit 0 = 0, bit 20 = 1');
  expect(bits[17] !== bits[18], 'DCF77 Z1/Z2 complementary');
  expect(xor(bits, 21, 28) === 0, 'DCF77 P1');
  expect(xor(bits, 29, 35) === 0, 'DCF77 P2');
  expect(xor(bits, 36, 58) === 0, 'DCF77 P3');
  const bcd = (from, n) => { let v = 0; const w = [1, 2, 4, 8, 10, 20, 40, 80]; for (let k = 0; k < n; k++) v += bits[from + k] ? w[k] : 0; return v; };
  return {
    minute: bcd(21, 7), hour: bcd(29, 6), day: bcd(36, 6), dow: bcd(42, 3) % 7,
    month: bcd(45, 5), year: bcd(50, 8), cest: bits[17], a1: bits[16],
  };
}

function decodeMSF(f) {
  const A = []; const B = [];
  f.seconds.forEach((s, i) => {
    if (i === 0) { expect(s.low.length === 1 && s.low[0][0] === 0 && s.low[0][1] === 500, 'MSF minute marker 500 ms'); return; }
    expect(offAt(s, 50) && !offAt(s, 350), `MSF sec ${i} off 0-100 ms and on after 300 ms`);
    A[i] = offAt(s, 150) ? 1 : 0;
    B[i] = offAt(s, 250) ? 1 : 0;
  });
  expect([52, 53, 54, 55, 56, 57, 58, 59].map((i) => A[i]).join('') === '01111110', 'MSF minute identifier');
  expect(xor(A, 17, 24) ^ B[54], 'MSF year parity is odd');
  expect(xor(A, 25, 35) ^ B[55], 'MSF date parity is odd');
  expect(xor(A, 36, 38) ^ B[56], 'MSF weekday parity is odd');
  expect(xor(A, 39, 51) ^ B[57], 'MSF time parity is odd');
  return {
    year: val(A, [17, 18, 19, 20, 21, 22, 23, 24], [80, 40, 20, 10, 8, 4, 2, 1]),
    month: val(A, [25, 26, 27, 28, 29], [10, 8, 4, 2, 1]),
    day: val(A, [30, 31, 32, 33, 34, 35], [20, 10, 8, 4, 2, 1]),
    dow: val(A, [36, 37, 38], [4, 2, 1]),
    hour: val(A, [39, 40, 41, 42, 43, 44], [20, 10, 8, 4, 2, 1]),
    minute: val(A, [45, 46, 47, 48, 49, 50, 51], [40, 20, 10, 8, 4, 2, 1]),
    bst: B[58], warn: B[53],
  };
}

function decodeBPC(f) {
  const frames = [];
  for (let k = 0; k < 3; k++) {
    const sym = [];
    for (let i = 0; i < 20; i++) {
      const s = f.seconds[k * 20 + i];
      if (i === 0) { expect(s.low.length === 0, 'BPC frame marker unmodulated'); continue; }
      expect(s.low.length === 1 && s.low[0][0] === 0, `BPC sec ${i} drop at start`);
      sym[i] = lowEnd(s) / 100 - 1;
      expect(sym[i] >= 0 && sym[i] <= 3, `BPC symbol range ${sym[i]}`);
    }
    const ones = (v) => (v & 1) + ((v >> 1) & 1);
    let p1 = 0; for (let i = 1; i <= 9; i++) p1 += ones(sym[i]);
    let p2 = 0; for (let i = 11; i <= 18; i++) p2 += ones(sym[i]);
    expect((p1 & 1) === (sym[10] & 1), 'BPC P1 even parity');
    expect((p2 & 1) === (sym[19] & 1), 'BPC P2 even parity');
    frames.push({
      second: sym[1] * 20,
      hour: ((sym[3] << 2) | sym[4]) + ((sym[10] >> 1) ? 12 : 0),
      minute: (sym[5] << 4) | (sym[6] << 2) | sym[7],
      dow: ((sym[8] << 2) | sym[9]) % 7,
      day: (sym[11] << 4) | (sym[12] << 2) | sym[13],
      month: (sym[14] << 2) | sym[15],
      year: ((sym[19] >> 1) << 6) | (sym[16] << 4) | (sym[17] << 2) | sym[18],
    });
  }
  return frames;
}

// ---------------------------------------------------------------------------
// Test minutes

const minutes = new Set();
let seed = 12345;
const rand = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
const t2000 = Date.UTC(2000, 0, 1); const t2099 = Date.UTC(2099, 11, 31);
for (let i = 0; i < 4000; i++) minutes.add(Math.floor((t2000 + rand() * (t2099 - t2000)) / MIN) * MIN);
// Around every EU and US changeover 2020-2040 (±75 minutes), and day/year edges.
for (let y = 2020; y <= 2040; y++) {
  for (const m of [2, 9]) { // EU: last Sunday March/October 01:00 UTC
    const last = new Date(Date.UTC(y, m + 1, 0));
    const t = Date.UTC(y, m, last.getUTCDate() - last.getUTCDay(), 1);
    for (let k = -75; k <= 75; k++) minutes.add(t + k * MIN);
  }
  for (const [m, nth] of [[2, 2], [10, 1]]) { // US: whole UTC day around the change
    const first = new Date(Date.UTC(y, m, 1)).getUTCDay();
    const day = 1 + ((7 - first) % 7) + 7 * (nth - 1);
    for (let k = -26 * 60; k <= 50 * 60; k += 7) minutes.add(Date.UTC(y, m, day) + k * MIN);
  }
  for (const tz of [-9, -8, -1, 0, 1, 2, 3]) { // local midnights / new year in station zones
    for (const [mo, d] of [[0, 1], [2, 1], [1, 29], [11, 31]]) {
      const t = Date.UTC(y, mo, d) + tz * 3_600_000;
      for (let k = -3; k <= 3; k++) minutes.add(t + k * MIN);
    }
  }
}

// ---------------------------------------------------------------------------

const same = (got, exp, keys, label) => {
  for (const k of keys) expect(got[k] === exp[k], `${label}: ${k} got ${got[k]} expected ${exp[k]}`);
};

for (const M of minutes) {
  const iso = new Date(M).toISOString();

  // JJY (40 and 60 send the same code): JST of this minute
  for (const id of ['jjy40', 'jjy60']) {
    const z = zoned(M, 'Asia/Tokyo');
    same(decodeJJY(buildMinute(id, M)), { ...z, year: z.year % 100 }, ['minute', 'hour', 'doy', 'year', 'dow'], `${id} ${iso}`);
  }

  // WWVB: UTC of this minute; DST bits from America/New_York at 00:00Z and 24:00Z of the UTC day
  {
    const w = decodeWWVB(buildMinute('wwvb', M));
    const u = zoned(M, 'UTC');
    same(w, { ...u, year: u.year % 100 }, ['minute', 'hour', 'doy', 'year'], `wwvb ${iso}`);
    const dayStart = M - (M % 86_400_000);
    const nyDst = (t) => (zoned(t, 'America/New_York').offsetMin === -240 ? 1 : 0);
    const y = u.year;
    if (y >= 2007) { // the encoder implements the US rules in force since 2007
      expect(w.dst58 === nyDst(dayStart), `wwvb ${iso}: bit 58`);
      expect(w.dst57 === nyDst(dayStart + 86_400_000), `wwvb ${iso}: bit 57`);
    }
    expect(w.leapYear === ((y % 4 === 0 && y % 100 !== 0) || y % 400 === 0 ? 1 : 0), `wwvb ${iso}: leap year`);
    expect(w.dut1Sign === '101' && w.leapSecond === 0, `wwvb ${iso}: DUT1 sign / leap second`);
  }

  // MSF: UK civil time of the NEXT minute
  {
    const m = decodeMSF(buildMinute('msf', M));
    const z = zoned(M + MIN, 'Europe/London');
    same(m, { ...z, year: z.year % 100, bst: z.offsetMin === 60 ? 1 : 0 }, ['year', 'month', 'day', 'dow', 'hour', 'minute', 'bst'], `msf ${iso}`);
    const warn = zoned(M, 'Europe/London').offsetMin !== zoned(M + 61 * MIN, 'Europe/London').offsetMin ? 1 : 0;
    expect(m.warn === warn, `msf ${iso}: B53 warning`);
  }

  // DCF77: German civil time of the NEXT minute
  {
    const d = decodeDCF77(buildMinute('dcf77', M));
    const z = zoned(M + MIN, 'Europe/Berlin');
    same(d, { ...z, year: z.year % 100, cest: z.offsetMin === 120 ? 1 : 0 }, ['minute', 'hour', 'day', 'dow', 'month', 'year', 'cest'], `dcf77 ${iso}`);
    const a1 = zoned(M, 'Europe/Berlin').offsetMin !== zoned(M + 60 * MIN, 'Europe/Berlin').offsetMin ? 1 : 0;
    expect(d.a1 === a1, `dcf77 ${iso}: A1 announcement`);
  }

  // BPC: Beijing time at the start of each 20-second frame
  {
    const frames = decodeBPC(buildMinute('bpc', M));
    frames.forEach((fr, k) => {
      const z = zoned(M, 'Asia/Shanghai');
      same(fr, { ...z, year: z.year % 100, second: k * 20 }, ['second', 'hour', 'minute', 'dow', 'day', 'month', 'year'], `bpc ${iso} frame ${k}`);
    });
  }
}

// Known-answer test from a real BPC recording (Wikipedia, BPC_(time_signal)):
// 2014-12-27 23:34:00 UTC = Sunday 07:34 CST; seconds 1-10 read
// "00 00 01 11 10 00 10 01 11 00".
{
  const f = buildMinute('bpc', Date.UTC(2014, 11, 27, 23, 34));
  const got = f.seconds.slice(1, 11).map((s) => s.sym).join(' ');
  expect(got === '0 0 1 3 2 0 2 1 3 0', `BPC recorded sample: got ${got}`);
}

out(`${minutes.size} minutes, ${checks} checks, ${failures} failures`);
if (failures) {
  const System = (await import('system')).default;
  System.exit(1);
}
