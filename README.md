# Radio Sync

A browser-based time-signal emulator for radio-controlled ("atomic") watches such as
Casio Multiband 6 models. It turns a phone or computer speaker into a very short-range
transmitter for **JJY 40/60 kHz, WWVB, MSF, DCF77 and BPC**.

<p align="center">
  <img src="docs/screenshots/phone-transmitting.png" width="280" alt="Radio Sync on a phone in dark mode, transmitting as WWVB, with the output meter and the current minute's time-code pattern">
  &nbsp;&nbsp;
  <img src="docs/screenshots/phone-light.png" width="280" alt="Radio Sync on a phone in light mode with DCF77 selected and the hearing-safety warning shown">
</p>

## Quick start

```bash
python3 server.py
```

It prints two addresses:

- `http://localhost:8000/`: use this on this computer (laptop speaker or wired earbuds).
- `http://<this-computer's-IP>:8000/`: open this on your phone. It must be on the same Wi-Fi.

Then:

1. Pick the station that matches your watch's **Home City**: TYO → JJY, US cities → WWVB,
   LON → MSF, PAR/BER → DCF77, HKG/BJS → BPC. If your city has no station, temporarily set
   Home City to one that does, sync, then switch back.
2. Start a **manual receive** on the watch.
3. Press **Start transmitting** and lay the watch on the speaker. Raise the volume gradually
   to near maximum, keep the screen on, and wait 2–10 minutes.

Python 3 standard library only. Nothing to install.

> **Hearing safety:** the signal is a loud 8–15.5 kHz tone, or up to 20 kHz with ÷3, which some
> people can't hear at all. Never hold the device to your ear.

## How it works

The phone can't output 40–77.5 kHz audio. By default it plays one fifth of the carrier frequency
instead: 8 kHz → 40 kHz, 12 kHz → 60 kHz, 13.7 kHz → 68.5 kHz, 15.5 kHz → 77.5 kHz (the 5th
harmonic). ÷3, ÷7 and Auto can be chosen under Advanced.
The speaker's circuitry distorts that tone and leaks a weak magnetic field at the harmonic,
which the watch's antenna picks up from a few millimetres away. The tone's amplitude is keyed
with each station's real time code.

## Why it is accurate

Every link in the timing chain is measured instead of assumed:

| Link | How | Typical error |
|---|---|---|
| This computer → UTC | `server.py` applies chrony's measured clock offset. Without chrony it queries NTP servers itself. | ~1 ms (the bound shown is chrony's worst case) |
| Phone → computer | NTP-style exchange (`/api/time`, keep-alive, best of 14) on the monotonic `performance.now()` clock | < 1 ms on Wi-Fi |
| JavaScript time → audio heard | `AudioContext.getOutputTimestamp()`, re-measured every 100 ms, so output latency and audio-clock drift are compensated | a few ms (hardware-reported) |
| Pulse edges | Sample-accurate `AudioParam` automation, 1 ms ramps centred on each edge | ±1 sample (0.02 ms) |

Without `server.py` (for example when hosted as static files), the page falls back to Cloudflare's
edge clock. That clock reports whole seconds, so requests are timed to land on second boundaries
and the offset is narrowed by bisection, to about ±20 ms. The last resort is the device clock,
flagged as unverified.

For comparison, the watch itself only resolves whole seconds.

## Advanced options

<p align="center">
  <img src="docs/screenshots/phone-light-advanced.png" width="320" alt="The Advanced panel: carrier divisor, modulation depth, integer waveform quantisation and audible test mode">
</p>

- **Carrier divisor:** ÷5 by default, because the lower tone is reproduced well by phone speakers
  and it set a Casio WV-58R via WWVB where ÷3 (20 kHz) failed. ÷3 gives a higher tone with a
  stronger harmonic, which works better on some phones. Auto picks ÷3 when the tone stays at or
  below 20 kHz, otherwise ÷5.
- **Modulation depth:** the real station's depth (default), or full on/off keying.
- **Integer waveform quantisation:** the trick used by earlier JJY/DCF77 web emulators. Some
  devices radiate the harmonic better with it.
- **Audible test mode:** a quiet 1 kHz beep with the same timing, so you can hear the pattern.

## Notes and limits

- **Screen lock:** on a plain `http://` LAN address, browsers don't allow Wake Lock, so keep the
  screen on manually. On Android you can use `adb reverse tcp:8000 tcp:8000` and open
  `http://localhost:8000`, which also enables Wake Lock.
- **Firewall:** Fedora Workstation allows port 8000 by default. Otherwise run
  `sudo firewall-cmd --add-port=8000/tcp`.
- **Bluetooth:** Bluetooth speakers and headphones won't work, because they filter out the
  harmonic. Use the built-in speaker or wired earbuds.
- **JJY call sign:** at minutes 15 and 45 the real JJY sends its Morse call sign instead of the
  year and weekday. This emulator sends the full time code every minute.
- **DUT1 and leap seconds:** DUT1 is sent as 0, and leap-second warnings are off. None are
  scheduled, and watches ignore both.
- **Daylight-saving rules:** DST is computed from current law: EU last Sunday of March/October
  at 01:00 UTC, US second Sunday of March/first Sunday of November. Update
  `public/js/timecode.js` if those laws change.

## Tests

```bash
gjs -m tests/timecode.test.js     # ~41k minutes, 20M checks against the system tz database
python3 -m http.server            # then open http://localhost:8000/tests/audio-check.html
```

- `timecode.test.js` decodes every station's waveform from pulse durations alone and compares
  the result with the system time-zone database (Intl). This covers random minutes from
  2000–2099, every EU/US changeover from 2020–2040, and day/year boundaries. It also checks a
  real recorded BPC sample. Any ES-module JavaScript runtime with full Intl works.
- `audio-check.html` renders the transmitter's output offline (nothing plays) and checks that
  each pulse edge lands on the expected sample, and that the carrier loop is seamless at the
  exact frequency.

## Credits

All code here is original. These projects and sources informed the design:

- **Time-code formats:** the published specifications from NIST (WWVB, SP 250-67), NPL (MSF),
  PTB (DCF77), NICT (JJY) and NTSC (BPC). The BPC table and the recorded BPC sample used in the
  tests come from Wikipedia's "BPC (time signal)" article.
- **[Time Station Emulator](https://github.com/kangtastic/timestation)** by kangtastic (MIT):
  the rule behind the Auto divisor (÷3 when ≤ 20 kHz, otherwise ÷5) and the per-station
  modulation depths. It was also used as a reference when reviewing the encoders.
- **[JJY.js / jjy.luxferre.top](https://jjy.luxferre.top)** by Luxferre: the integer
  waveform-quantisation trick.
- **[DCF77.js](https://github.com/einoko/DCF77.js)** by einoko (MIT): early proof that a
  15.5 kHz tone's 5th harmonic can set DCF77 watches.
- **[Web Multiband Simulator](https://chuanjin-su.github.io/web-multiband)**: reviewed for
  comparison.

Station names (JJY, WWVB, MSF, DCF77, BPC) and watch brands are mentioned only to describe
compatibility.

## Contributing

Contributions are welcome, especially reports of which phones and watches work with which
settings. Open an issue with your phone model, browser, watch model and station, the settings you
used (carrier divisor, modulation depth), and whether it synced.

For code changes, run both test suites (see [Tests](#tests)) before opening a pull request.

## License

[MIT](LICENSE). You're free to use, modify and share this code, including in your own projects.

## Files

```
server.py              local server: static files + /api/time + /api/status
public/index.html      the app
public/style.css
public/js/timecode.js     station encoders (pure functions)
public/js/clock.js        reference clock (server / Cloudflare / device)
public/js/transmitter.js  audio engine and edge scheduler
public/js/app.js          UI
tests/                    see above
```
