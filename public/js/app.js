import { STATIONS, buildMinute, isEuSummerTime } from './timecode.js';
import { ReferenceClock } from './clock.js';
import { Transmitter, autoDivisor } from './transmitter.js';

const $ = (id) => document.getElementById(id);
const pad = (n, w = 2) => String(n).padStart(w, '0');

// ---------------------------------------------------------------------------
// Settings (per-device convenience only)

const DEFAULTS = { station: 'jjy40', divisor: '5', depth: 'station', quantize: true, audible: false, ack: false };
const settings = { ...DEFAULTS };
try {
  const saved = JSON.parse(localStorage.getItem('radio-sync') || '{}');
  // Before v2 the default divisor was 'auto' and was saved even if never chosen; adopt the new default.
  if (!saved.v && saved.divisor === 'auto') delete saved.divisor;
  Object.assign(settings, saved);
} catch { /* storage blocked */ }
settings.v = 2;
if (!STATIONS[settings.station]) settings.station = DEFAULTS.station;
const save = () => { try { localStorage.setItem('radio-sync', JSON.stringify(settings)); } catch { /* ignore */ } };

const HINTS = {
  jjy40: 'Home City TYO or another Japan time city. Multiband 6 tries 40 and 60 kHz on its own; if 40 doesn\'t work, try 60.',
  jjy60: 'Home City TYO or another Japan time city. The watch tries both JJY frequencies.',
  wwvb: 'Home City in the US or Canada (for example NYC, CHI, DEN, LAX, ANC). WWVB sends UTC; the watch applies your zone and DST.',
  msf: 'Home City LON or LIS. European cities try both MSF and DCF77.',
  dcf77: 'Home City in central Europe (for example PAR, BER, ROM, MAD). European cities try both DCF77 and MSF.',
  bpc: 'Home City HKG or BJS.',
};

// Station-local time, using the same rules as the encoders.
function stationTime(stationId, utcMs) {
  switch (stationId) {
    case 'jjy40': case 'jjy60': return { ms: utcMs + 9 * 3.6e6, zone: 'JST' };
    case 'bpc': return { ms: utcMs + 8 * 3.6e6, zone: 'CST' };
    case 'dcf77': { const s = isEuSummerTime(utcMs); return { ms: utcMs + (s ? 2 : 1) * 3.6e6, zone: s ? 'CEST' : 'CET' }; }
    case 'msf': { const s = isEuSummerTime(utcMs); return { ms: utcMs + (s ? 3.6e6 : 0), zone: s ? 'BST' : 'GMT' }; }
    default: return { ms: utcMs, zone: 'UTC' };
  }
}

// ---------------------------------------------------------------------------
// State

const clock = new ReferenceClock();
const tx = new Transmitter(clock);
let starting = false;
let wakeLock = null;
let txError = '';

// ---------------------------------------------------------------------------
// Station picker and settings controls

function renderStations() {
  const box = $('stations');
  box.replaceChildren(...Object.values(STATIONS).map((s) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'station';
    b.setAttribute('role', 'radio');
    b.setAttribute('aria-checked', String(s.id === settings.station));
    b.dataset.id = s.id;
    b.innerHTML = `<b>${s.label}</b><small>${s.region}</small>`;
    return b;
  }));
  $('station-hint').textContent = HINTS[settings.station];
  updateDivisorHelp();
}

function updateDivisorHelp() {
  const st = STATIONS[settings.station];
  const d = settings.divisor === 'auto' ? autoDivisor(st.carrierHz) : Number(settings.divisor);
  const nth = { 1: 'fundamental', 3: '3rd', 5: '5th', 7: '7th' }[d];
  $('divisor-help').textContent =
    `${(st.carrierHz / d / 1000).toFixed(3)} kHz tone; its ${nth} harmonic is the ${st.carrierHz / 1000} kHz carrier.` +
    (d === 5 ? ' If reception fails, try ÷3: a higher tone whose stronger 3rd harmonic works better on some phones.' : '') +
    (d === 3 ? ' If reception fails, try ÷5: a lower tone that more phone speakers reproduce.' : '');
}

$('stations').addEventListener('click', (e) => {
  const b = e.target.closest('.station');
  if (!b || b.dataset.id === settings.station) return;
  settings.station = b.dataset.id;
  save();
  renderStations();
  restartIfRunning();
});

$('divisor').value = settings.divisor;
$('depth').value = settings.depth;
$('quantize').checked = settings.quantize;
$('audible').checked = settings.audible;
for (const [id, key, prop] of [['divisor', 'divisor', 'value'], ['depth', 'depth', 'value'], ['quantize', 'quantize', 'checked'], ['audible', 'audible', 'checked']]) {
  $(id).addEventListener('change', () => {
    settings[key] = $(id)[prop];
    save();
    updateDivisorHelp();
    restartIfRunning();
  });
}

// ---------------------------------------------------------------------------
// Start / stop

const warning = $('warning');
warning.hidden = settings.ack;
$('ack').addEventListener('change', () => { settings.ack = $('ack').checked; save(); updateButton(); });

function updateButton() {
  const btn = $('start');
  btn.classList.toggle('on', tx.running);
  btn.disabled = starting || (!tx.running && !settings.ack);
  $('start-label').textContent = starting ? 'Starting…' : tx.running ? 'Stop transmitting' : 'Start transmitting';
}

async function start() {
  starting = true;
  txError = '';
  updateButton();
  try {
    await tx.start({
      stationId: settings.station,
      divisor: settings.divisor,
      onOff: settings.depth === 'onoff',
      quantize: settings.quantize,
      audible: settings.audible,
    });
    warning.hidden = true;
    await keepAwake();
  } catch (err) {
    txError = err.message || String(err);
  } finally {
    starting = false;
    updateButton();
  }
}

async function stop() {
  await tx.stop();
  if (wakeLock) { wakeLock.release().catch(() => {}); wakeLock = null; }
  updateButton();
}

async function restartIfRunning() {
  if (tx.running) { await tx.stop(); await start(); }
}

$('start').addEventListener('click', () => (tx.running ? stop() : start()));

async function keepAwake() {
  if (!('wakeLock' in navigator)) return;
  try { wakeLock = await navigator.wakeLock.request('screen'); } catch { wakeLock = null; }
}

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState !== 'visible') return;
  if (tx.running && !wakeLock) keepAwake();
  if (tx.running) resync(true);
});

// ---------------------------------------------------------------------------
// Time reference

async function resync(quick) {
  const before = clock.offsetMs;
  await clock.sync({ quick });
  if (tx.running && Math.abs(clock.offsetMs - before) > 50) tx.realign();
  renderReference();
}

setInterval(() => {
  if (tx.running || performance.timeOrigin + performance.now() - clock.lastSyncAt > 5 * 60_000) resync(tx.running);
}, 30_000);

const fmtMs = (ms) => (ms == null ? '—' : ms < 10 ? `${ms.toFixed(1)} ms` : `${Math.round(ms)} ms`);

function renderReference() {
  const chip = $('ref-chip');
  const u = clock.uncertaintyMs;
  if (clock.source === 'device') {
    chip.className = 'chip chip-warn';
    chip.textContent = 'unverified';
  } else {
    chip.className = `chip ${u != null && u <= 50 ? 'chip-good' : 'chip-warn'}`;
    chip.textContent = u == null ? 'synced' : `±${fmtMs(u)}`;
  }
  const off = clock.offsetMs;
  const dir = off >= 0 ? 'slow' : 'fast';
  $('ref-line').textContent = clock.source === 'device'
    ? clock.detail
    : `This device's clock is ${fmtMs(Math.abs(off))} ${dir}; corrected. ${clock.detail}.`;
}

// ---------------------------------------------------------------------------
// Accuracy panel

function renderAccuracy() {
  const rows = [];
  const src = { server: 'Local time server', cloudflare: 'Cloudflare edge clock', device: 'Device clock (unverified)' }[clock.source];
  rows.push(['Time source', src]);
  if (clock.source !== 'device') {
    rows.push(['Device clock error', `${fmtMs(Math.abs(clock.offsetMs))} ${clock.offsetMs >= 0 ? 'slow' : 'fast'} (corrected)`]);
  }
  if (clock.upstream) {
    rows.push(['Device ↔ server link', `±${fmtMs(clock.upstream.linkBoundMs)}`]);
    rows.push([`Server ↔ UTC (${clock.upstream.source})`, clock.upstream.errorBoundMs == null ? 'unverified' : `±${fmtMs(clock.upstream.errorBoundMs)} worst case`]);
  }
  if (clock.uncertaintyMs != null) rows.push(['Time reference total', `±${fmtMs(clock.uncertaintyMs)}`, 'total']);
  const st = tx.status();
  if (st) {
    const methodText = {
      'output-timestamp': 'measured from audio output timestamps',
      'output-latency': 'browser-reported latency',
      'base-latency': 'base latency only (approximate)',
      uncompensated: 'not reported by this browser',
    }[st.method] || 'measuring…';
    rows.push(['Audio output', `${st.sampleRate / 1000} kHz`]);
    rows.push(['Tone', st.divisor ? `${(st.toneHz / 1000).toFixed(3)} kHz × ${st.divisor}` : `${st.toneHz} Hz (audible test)`]);
    rows.push(['Output latency', st.latencyMs == null ? '…' : `${fmtMs(st.latencyMs)}, compensated`]);
    rows.push(['Latency source', methodText]);
    rows.push(['Pulse edges', `on the audio sample (±${(500 / st.sampleRate).toFixed(3)} ms)`]);
    rows.push(['Seconds sent / skipped', `${st.scheduledSeconds} / ${st.skippedSeconds}`]);
  }
  $('acc').replaceChildren(...rows.flatMap(([k, v, cls]) => {
    const dt = document.createElement('dt'); dt.textContent = k;
    const dd = document.createElement('dd'); dd.textContent = v;
    if (cls) { dt.className = cls; dd.className = cls; }
    return [dt, dd];
  }));

  const line = $('tx-line');
  line.classList.toggle('err', !!txError);
  if (txError) line.textContent = txError;
  else if (tx.running) {
    const s = STATIONS[settings.station];
    const inaudible = st && st.divisor && st.toneHz >= 16000;
    line.textContent = settings.audible
      ? 'Audible test mode: the watch cannot receive this.'
      : `On air as ${s.name}.` +
        (inaudible ? ` The ${(st.toneHz / 1000).toFixed(0)} kHz tone is too high for most adults to hear; that's normal. The Output meter shows it is playing.` : '') +
        ` Keep the watch on the speaker${'wakeLock' in navigator ? '' : ' and keep the screen on'}.`;
  } else line.textContent = settings.ack ? 'Put the watch in receive mode first, then start.' : 'Read the warning above, then start.';
}

// ---------------------------------------------------------------------------
// Live clock and time-code strip

const canvas = $('frame');
const g = canvas.getContext('2d');
let colors = {};
function readColors() {
  const cs = getComputedStyle(document.documentElement);
  colors = Object.fromEntries(['--wave-hi', '--wave-lo', '--wave-past', '--ink', '--muted', '--accent'].map((k) => [k, cs.getPropertyValue(k).trim()]));
}
readColors();
matchMedia('(prefers-color-scheme: dark)').addEventListener('change', readColors);

let previewCache = { key: '', frame: null };
function frameFor(minuteUtc) {
  if (tx.running) return tx.frameFor(minuteUtc);
  const key = `${settings.station}:${minuteUtc}`;
  if (previewCache.key !== key) previewCache = { key, frame: buildMinute(settings.station, minuteUtc) };
  return previewCache.frame;
}

function drawFrame(frame, secIdx, msInSec) {
  const dpr = window.devicePixelRatio || 1;
  const w = canvas.clientWidth;
  const h = canvas.clientHeight;
  if (canvas.width !== Math.round(w * dpr)) { canvas.width = Math.round(w * dpr); canvas.height = Math.round(h * dpr); }
  g.setTransform(dpr, 0, 0, dpr, 0, 0);
  g.clearRect(0, 0, w, h);
  const rows = 3;
  const cols = 20;
  const labelW = 22;
  const gap = 2;
  const rowH = h / rows;
  const cellW = (w - labelW) / cols;
  const low = tx.running ? tx.lowLevel : STATIONS[settings.station].lowLevel;
  g.font = '11px ui-monospace, Menlo, monospace';
  g.textBaseline = 'middle';
  for (let r = 0; r < rows; r++) {
    g.fillStyle = colors['--muted'];
    g.fillText(pad(r * 20), 0, r * rowH + rowH / 2);
    for (let c = 0; c < cols; c++) {
      const i = r * cols + c;
      const sec = frame.seconds[i];
      const x0 = labelW + c * cellW;
      const yBase = r * rowH + rowH - 6;
      const full = rowH - 12;
      const state = i < secIdx ? 'past' : i === secIdx ? 'now' : 'next';
      // carrier envelope across this second, 20 ms resolution
      const steps = 50;
      const sw = (cellW - gap) / steps;
      for (let k = 0; k < steps; k++) {
        const ms = (k + 0.5) * (1000 / steps);
        const hi = !sec.low.some(([a, b]) => ms >= a && ms < b);
        const amp = hi ? 1 : Math.max(low, 0.08);
        const elapsed = state === 'past' || (state === 'now' && ms <= msInSec);
        g.fillStyle = elapsed ? colors['--accent'] : colors['--wave-lo'];
        g.globalAlpha = state === 'past' ? 0.4 : 1;
        g.fillRect(x0 + k * sw, yBase - full * amp, sw + 0.5, full * amp);
      }
      g.globalAlpha = 1;
    }
  }
}

let lastDraw = 0;
function tick(ts) {
  requestAnimationFrame(tick);
  if (ts - lastDraw < 50) return; // 20 fps is plenty; saves battery during a long sync
  lastDraw = ts;
  const utc = clock.now();
  const st = stationTime(settings.station, utc);
  const d = new Date(st.ms);
  $('clock-time').textContent = `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`;
  $('clock-zone').textContent = st.zone;
  $('clock-date').textContent = d.toLocaleDateString(undefined, { timeZone: 'UTC', weekday: 'short', year: 'numeric', month: 'short', day: 'numeric' });
  const u = new Date(utc);
  $('clock-utc').textContent = `UTC ${pad(u.getUTCHours())}:${pad(u.getUTCMinutes())}:${pad(u.getUTCSeconds())}.${pad(u.getUTCMilliseconds(), 3)}`;

  const minuteUtc = Math.floor(utc / 60_000) * 60_000;
  const frame = frameFor(minuteUtc);
  const secIdx = Math.floor((utc - minuteUtc) / 1000);
  drawFrame(frame, secIdx, utc % 1000);
  $('encodes').textContent = `${frame.encodes.text} ${frame.encodes.zone}`;
  $('sec-num').textContent = pad(secIdx);
  $('sec-sym').textContent = frame.seconds[secIdx].sym;

  $('meter').hidden = !tx.running;
  if (tx.running) {
    const peak = tx.outputPeak();
    $('meter-fill').style.width = `${Math.min(100, peak * 100)}%`;
    $('meter-text').textContent = peak > 0.001 ? `${(20 * Math.log10(peak)).toFixed(0)} dBFS` : 'silent';
  }
}

// ---------------------------------------------------------------------------

renderStations();
updateButton();
renderReference();
renderAccuracy();
setInterval(renderAccuracy, 500);
requestAnimationFrame(tick);
resync(false);
