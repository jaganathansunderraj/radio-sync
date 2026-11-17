// Time-code encoders for the six stations a Casio Multiband 6 watch can receive.
//
// Pure functions, no DOM or audio: given the UTC start of a minute, return what
// the station transmits during that minute as 60 one-second symbols, each with
// the windows (in ms from the start of that second) during which the carrier is
// at its reduced level.
//
// Every station's minute boundaries coincide with UTC minute boundaries (all
// zone offsets are whole hours), so everything is keyed on the UTC minute.
//
// Sources: NIST SP 250-67 (WWVB), NPL "MSF 60 kHz time and date code",
// PTB DCF77 time code description, NICT JJY time code format, and the BPC
// table on Wikipedia (BPC_(time_signal), 2026 revision).

const MIN = 60_000;
const HOUR = 3_600_000;
const DAY = 86_400_000;

export const STATIONS = {
  jjy40: {
    id: 'jjy40', label: 'JJY 40', name: 'JJY 40 kHz', region: 'Japan (east)',
    carrierHz: 40_000, lowLevel: 0.3162, // -10 dB
  },
  jjy60: {
    id: 'jjy60', label: 'JJY 60', name: 'JJY 60 kHz', region: 'Japan (west)',
    carrierHz: 60_000, lowLevel: 0.3162, // -10 dB
  },
  wwvb: {
    id: 'wwvb', label: 'WWVB', name: 'WWVB 60 kHz', region: 'USA / Canada',
    carrierHz: 60_000, lowLevel: 0.1413, // -17 dB
  },
  msf: {
    id: 'msf', label: 'MSF', name: 'MSF 60 kHz', region: 'United Kingdom',
    carrierHz: 60_000, lowLevel: 0, // on-off keying
  },
  dcf77: {
    id: 'dcf77', label: 'DCF77', name: 'DCF77 77.5 kHz', region: 'Germany / Europe',
    carrierHz: 77_500, lowLevel: 0.1496, // -16.5 dB
  },
  bpc: {
    id: 'bpc', label: 'BPC', name: 'BPC 68.5 kHz', region: 'China',
    carrierHz: 68_500, lowLevel: 0.3162, // -10 dB
  },
};

// ---------------------------------------------------------------------------
// Calendar helpers (all arithmetic on UTC milliseconds)

export function civil(ms) {
  const d = new Date(ms);
  const year = d.getUTCFullYear();
  return {
    year,
    month: d.getUTCMonth() + 1,
    day: d.getUTCDate(),
    doy: Math.floor((Date.UTC(year, d.getUTCMonth(), d.getUTCDate()) - Date.UTC(year, 0, 1)) / DAY) + 1,
    dow: d.getUTCDay(), // 0 = Sunday
    hour: d.getUTCHours(),
    minute: d.getUTCMinutes(),
  };
}

export function isLeapYear(y) {
  return (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;
}

// EU summer time (Germany and the UK): 01:00 UTC, last Sunday of March/October.
function lastSunday0100Utc(year, monthIndex) {
  const last = new Date(Date.UTC(year, monthIndex + 1, 0));
  return Date.UTC(year, monthIndex, last.getUTCDate() - last.getUTCDay(), 1);
}

export function isEuSummerTime(ms) {
  const y = new Date(ms).getUTCFullYear();
  return ms >= lastSunday0100Utc(y, 2) && ms < lastSunday0100Utc(y, 9);
}

// Minutes from `ms` until the next EU changeover (Infinity if > 2 days away).
export function minutesToEuChange(ms) {
  const y = new Date(ms).getUTCFullYear();
  for (const t of [lastSunday0100Utc(y, 2), lastSunday0100Utc(y, 9), lastSunday0100Utc(y + 1, 2)]) {
    if (t > ms) return t - ms <= 2 * DAY ? (t - ms) / MIN : Infinity;
  }
  return Infinity;
}

// US DST as WWVB reports it: whole UTC days. Returns the DST state at 00:00 UTC
// (start) and at 24:00 UTC (end) of the UTC day containing `ms`.
// DST runs from the 2nd Sunday of March to the 1st Sunday of November; every
// US zone changes during the same UTC day.
export function usDstForUtcDay(ms) {
  const { year, month, day } = civil(ms);
  const firstSunday = (m) => { // day-of-month of the first Sunday of month m (1-12)
    const dow = new Date(Date.UTC(year, m - 1, 1)).getUTCDay();
    return 1 + ((7 - dow) % 7);
  };
  if (month > 3 && month < 11) return { start: true, end: true };
  if (month === 3) {
    const change = firstSunday(3) + 7;
    return { start: day > change, end: day >= change };
  }
  if (month === 11) {
    const change = firstSunday(11);
    return { start: day <= change, end: day < change };
  }
  return { start: false, end: false };
}

// ---------------------------------------------------------------------------
// Bit helpers

// Write `value` into `bits` at the given positions, weights most-significant first.
function putWeighted(bits, positions, weights, value) {
  let v = value;
  positions.forEach((pos, i) => {
    if (v >= weights[i]) { bits[pos] = 1; v -= weights[i]; } else bits[pos] = 0;
  });
  if (v !== 0) throw new Error(`value ${value} not representable`);
}

const parity = (bits, from, to) => { // XOR of bits[from..to] inclusive
  let p = 0;
  for (let i = from; i <= to; i++) p ^= bits[i] ? 1 : 0;
  return p;
};

const pad2 = (n) => String(n).padStart(2, '0');

function describe(c, zone) {
  return {
    text: `${c.year}-${pad2(c.month)}-${pad2(c.day)} ${pad2(c.hour)}:${pad2(c.minute)}`,
    zone,
  };
}

// ---------------------------------------------------------------------------
// Encoders. Each returns { seconds: [{ low: [[startMs, endMs], ...], sym }], encodes }

// JJY: full power at the start of each second, reduced for the remainder.
// Marker: 0.2 s full; 1: 0.5 s full; 0: 0.8 s full. Encodes JST of the current minute.
// (The real station replaces year/weekday with its Morse call sign at minutes 15
// and 45; we send the full frame every minute, which receivers decode the same way.)
function encodeJJY(minuteUtc) {
  const c = civil(minuteUtc + 9 * HOUR);
  const bits = new Array(60).fill(0);
  const markers = new Set([0, 9, 19, 29, 39, 49, 59]);

  putWeighted(bits, [1, 2, 3, 5, 6, 7, 8], [40, 20, 10, 8, 4, 2, 1], c.minute);
  putWeighted(bits, [12, 13, 15, 16, 17, 18], [20, 10, 8, 4, 2, 1], c.hour);
  putWeighted(bits, [22, 23, 25, 26, 27, 28, 30, 31, 32, 33],
    [200, 100, 80, 40, 20, 10, 8, 4, 2, 1], c.doy);
  bits[36] = parity(bits, 12, 18); // PA1: even parity over hour
  bits[37] = parity(bits, 1, 8); //   PA2: even parity over minute
  // 38 SU1, 40 SU2 (summer time, unused) = 0
  putWeighted(bits, [41, 42, 43, 44, 45, 46, 47, 48], [80, 40, 20, 10, 8, 4, 2, 1], c.year % 100);
  putWeighted(bits, [50, 51, 52], [4, 2, 1], c.dow);
  // 53 LS1, 54 LS2 (leap second) = 0

  const seconds = bits.map((b, s) => {
    if (markers.has(s)) return { low: [[200, 1000]], sym: 'M' };
    return b ? { low: [[500, 1000]], sym: '1' } : { low: [[800, 1000]], sym: '0' };
  });
  return { seconds, encodes: describe(c, 'JST') };
}

// WWVB (legacy AM code): reduced power at the start of each second.
// 0: 0.2 s; 1: 0.5 s; marker: 0.8 s. Encodes UTC of the current minute.
function encodeWWVB(minuteUtc, opts) {
  const c = civil(minuteUtc);
  const bits = new Array(60).fill(0);
  const markers = new Set([0, 9, 19, 29, 39, 49, 59]);
  const dut1 = Math.max(-9, Math.min(9, Math.round(opts.dut1Tenths || 0)));

  putWeighted(bits, [1, 2, 3, 5, 6, 7, 8], [40, 20, 10, 8, 4, 2, 1], c.minute);
  putWeighted(bits, [12, 13, 15, 16, 17, 18], [20, 10, 8, 4, 2, 1], c.hour);
  putWeighted(bits, [22, 23, 25, 26, 27, 28, 30, 31, 32, 33],
    [200, 100, 80, 40, 20, 10, 8, 4, 2, 1], c.doy);
  // DUT1 sign: 36,38 = 1 for positive; 37 = 1 for negative
  bits[36] = dut1 >= 0 ? 1 : 0;
  bits[37] = dut1 < 0 ? 1 : 0;
  bits[38] = dut1 >= 0 ? 1 : 0;
  putWeighted(bits, [40, 41, 42, 43], [8, 4, 2, 1], Math.abs(dut1));
  putWeighted(bits, [45, 46, 47, 48, 50, 51, 52, 53], [80, 40, 20, 10, 8, 4, 2, 1], c.year % 100);
  bits[55] = isLeapYear(c.year) ? 1 : 0;
  bits[56] = 0; // leap second warning
  const dst = usDstForUtcDay(minuteUtc);
  bits[57] = dst.end ? 1 : 0; //   DST status at 24:00 UTC
  bits[58] = dst.start ? 1 : 0; // DST status at 00:00 UTC

  const seconds = bits.map((b, s) => {
    if (markers.has(s)) return { low: [[0, 800]], sym: 'M' };
    return b ? { low: [[0, 500]], sym: '1' } : { low: [[0, 200]], sym: '0' };
  });
  const dstNote = dst.start && dst.end ? 'DST' : !dst.start && dst.end ? 'DST starts today'
    : dst.start && !dst.end ? 'DST ends today' : 'standard time';
  return { seconds, encodes: { ...describe(c, 'UTC'), note: `US ${dstNote}` } };
}

// MSF: carrier off for 0.5 s at second 0; every other second off for 0.1 s,
// then bit A (0.1-0.2 s) and bit B (0.2-0.3 s), off when the bit is 1.
// Encodes UK civil time (GMT/BST) of the NEXT minute.
function encodeMSF(minuteUtc, opts) {
  const next = minuteUtc + MIN;
  const bst = isEuSummerTime(next);
  const c = civil(next + (bst ? HOUR : 0));
  const A = new Array(60).fill(0);
  const B = new Array(60).fill(0);
  const dut1 = Math.max(-8, Math.min(8, Math.round(opts.dut1Tenths || 0)));

  for (let i = 0; i < Math.abs(dut1); i++) B[(dut1 > 0 ? 1 : 9) + i] = 1;
  putWeighted(A, [17, 18, 19, 20, 21, 22, 23, 24], [80, 40, 20, 10, 8, 4, 2, 1], c.year % 100);
  putWeighted(A, [25, 26, 27, 28, 29], [10, 8, 4, 2, 1], c.month);
  putWeighted(A, [30, 31, 32, 33, 34, 35], [20, 10, 8, 4, 2, 1], c.day);
  putWeighted(A, [36, 37, 38], [4, 2, 1], c.dow);
  putWeighted(A, [39, 40, 41, 42, 43, 44], [20, 10, 8, 4, 2, 1], c.hour);
  putWeighted(A, [45, 46, 47, 48, 49, 50, 51], [40, 20, 10, 8, 4, 2, 1], c.minute);
  [0, 1, 1, 1, 1, 1, 1, 0].forEach((v, i) => { A[52 + i] = v; }); // minute identifier
  B[53] = minutesToEuChange(minuteUtc) <= 61 ? 1 : 0; // summer time change imminent
  B[54] = 1 - parity(A, 17, 24); // odd parity: year
  B[55] = 1 - parity(A, 25, 35); // odd parity: month + day
  B[56] = 1 - parity(A, 36, 38); // odd parity: weekday
  B[57] = 1 - parity(A, 39, 51); // odd parity: hour + minute
  B[58] = bst ? 1 : 0;

  const seconds = A.map((a, s) => {
    if (s === 0) return { low: [[0, 500]], sym: 'M' };
    const low = [];
    const end = a ? 200 : 100; // first 100 ms always off, extended by A
    low.push([0, end]);
    if (B[s]) {
      if (end === 200) low[0][1] = 300; else low.push([200, 300]);
    }
    return { low, sym: `${a}${B[s]}` };
  });
  return { seconds, encodes: describe(c, bst ? 'BST' : 'GMT') };
}

// DCF77: reduced power at the start of each second for 0.1 s (0) or 0.2 s (1);
// second 59 unmodulated. Encodes German civil time (CET/CEST) of the NEXT minute.
function encodeDCF77(minuteUtc) {
  const next = minuteUtc + MIN;
  const cest = isEuSummerTime(next);
  const c = civil(next + (cest ? 2 : 1) * HOUR);
  const bits = new Array(60).fill(0);

  // 0: start of minute (0); 1-14: civil warning/weather (0); 15: call bit (0)
  bits[16] = minutesToEuChange(minuteUtc) <= 60 ? 1 : 0; // A1: change announced
  bits[17] = cest ? 1 : 0; // Z1
  bits[18] = cest ? 0 : 1; // Z2
  bits[19] = 0; //            A2: leap second announced
  bits[20] = 1; //            S: start of time
  const units = (n) => n % 10;
  const tens = (n) => Math.floor(n / 10);
  // DCF77 sends BCD least-significant bit first.
  putWeighted(bits, [24, 23, 22, 21], [8, 4, 2, 1], units(c.minute));
  putWeighted(bits, [27, 26, 25], [4, 2, 1], tens(c.minute));
  bits[28] = parity(bits, 21, 27);
  putWeighted(bits, [32, 31, 30, 29], [8, 4, 2, 1], units(c.hour));
  putWeighted(bits, [34, 33], [2, 1], tens(c.hour));
  bits[35] = parity(bits, 29, 34);
  putWeighted(bits, [39, 38, 37, 36], [8, 4, 2, 1], units(c.day));
  putWeighted(bits, [41, 40], [2, 1], tens(c.day));
  putWeighted(bits, [44, 43, 42], [4, 2, 1], c.dow === 0 ? 7 : c.dow); // Monday = 1
  putWeighted(bits, [48, 47, 46, 45], [8, 4, 2, 1], units(c.month));
  bits[49] = tens(c.month);
  putWeighted(bits, [53, 52, 51, 50], [8, 4, 2, 1], units(c.year % 100));
  putWeighted(bits, [57, 56, 55, 54], [8, 4, 2, 1], tens(c.year % 100));
  bits[58] = parity(bits, 36, 57);

  const seconds = bits.map((b, s) => {
    if (s === 59) return { low: [], sym: 'M' };
    return b ? { low: [[0, 200]], sym: '1' } : { low: [[0, 100]], sym: '0' };
  });
  return { seconds, encodes: describe(c, cest ? 'CEST' : 'CET') };
}

// BPC: three 20-second frames per minute. Second 0 of each frame is unmodulated;
// every other second is reduced at its start for 0.1/0.2/0.3/0.4 s to send two
// bits (00/01/10/11). Each frame encodes Beijing time at its own start.
function encodeBPC(minuteUtc) {
  const c = civil(minuteUtc + 8 * HOUR);
  const h12 = c.hour % 12;
  const pm = c.hour >= 12 ? 1 : 0;
  const dow = c.dow === 0 ? 7 : c.dow; // Monday = 1
  const yy = c.year % 100;
  const bitsOf = (sym) => (sym & 1) + ((sym >> 1) & 1);

  const seconds = [];
  for (let frame = 0; frame < 3; frame++) {
    const s = new Array(20).fill(0);
    s[1] = frame; // seconds field: 0, 20 or 40
    s[3] = (h12 >> 2) & 3; s[4] = h12 & 3;
    s[5] = (c.minute >> 4) & 3; s[6] = (c.minute >> 2) & 3; s[7] = c.minute & 3;
    s[8] = (dow >> 2) & 1; s[9] = dow & 3;
    let p1 = 0; for (let i = 1; i <= 9; i++) p1 += bitsOf(s[i]);
    s[10] = (pm << 1) | (p1 & 1);
    s[11] = (c.day >> 4) & 1; s[12] = (c.day >> 2) & 3; s[13] = c.day & 3;
    s[14] = (c.month >> 2) & 3; s[15] = c.month & 3;
    s[16] = (yy >> 4) & 3; s[17] = (yy >> 2) & 3; s[18] = yy & 3;
    let p2 = 0; for (let i = 11; i <= 18; i++) p2 += bitsOf(s[i]);
    s[19] = (((yy >> 6) & 1) << 1) | (p2 & 1);
    for (let i = 0; i < 20; i++) {
      seconds.push(i === 0 ? { low: [], sym: 'M' } : { low: [[0, 100 * (s[i] + 1)]], sym: String(s[i]) });
    }
  }
  return { seconds, encodes: describe(c, 'CST') };
}

const ENCODERS = { jjy40: encodeJJY, jjy60: encodeJJY, wwvb: encodeWWVB, msf: encodeMSF, dcf77: encodeDCF77, bpc: encodeBPC };

// Build the 60 seconds a station transmits during the UTC minute starting at
// `minuteUtc` (must be a multiple of 60 000).
export function buildMinute(stationId, minuteUtc, opts = {}) {
  if (minuteUtc % MIN !== 0) throw new Error('minuteUtc must be on a minute boundary');
  const enc = ENCODERS[stationId];
  if (!enc) throw new Error(`unknown station ${stationId}`);
  return enc(minuteUtc, opts);
}

// Level of the carrier (true = full power) at `msIntoSecond` for one symbol.
export function isHighAt(second, msIntoSecond) {
  return !second.low.some(([a, b]) => msIntoSecond >= a && msIntoSecond < b);
}
