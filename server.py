#!/usr/bin/env python3
"""Radio Sync local server.

Serves the web app in ./public and a millisecond-precision time endpoint that
phones on the same network can measure their clock offset against.

The served time is this computer's clock corrected to UTC:
  1. chrony (if running and synchronised): applies chrony's own measurement of
     how far the system clock currently is from NTP time.
  2. otherwise: queries public NTP servers directly (SNTP over UDP 123).
  3. otherwise: the system clock as-is, reported as unverified.

Standard library only.  Run:  python3 server.py   (then open the printed URL)
"""

import argparse
import json
import socket
import struct
import subprocess
import sys
import threading
import time
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlsplit

PUBLIC_DIR = Path(__file__).resolve().parent / "public"
NTP_EPOCH_OFFSET = 2_208_988_800  # seconds from 1900-01-01 to 1970-01-01
DEFAULT_NTP_SERVERS = ("time.cloudflare.com", "time.google.com", "pool.ntp.org")


class TimeReference:
    """Tracks the correction from this computer's clock to UTC."""

    def __init__(self, ntp_servers, use_chrony=True, use_ntp=True):
        self._lock = threading.Lock()
        self.ntp_servers = ntp_servers
        self.use_chrony = use_chrony
        self.use_ntp = use_ntp
        self.correction_s = 0.0  # add to time.time() to get UTC
        self.error_bound_s = None  # worst-case error of corrected time; None = unknown
        self.source = "system clock (unverified)"
        self.detail = ""
        self.updated_at = 0.0
        self._last_ntp_query = 0.0

    def now_ms(self):
        return (time.time() + self.correction_s) * 1000.0

    def snapshot(self):
        with self._lock:
            return {
                "source": self.source,
                "detail": self.detail,
                "correctionMs": round(self.correction_s * 1000, 3),
                "errorBoundMs": None if self.error_bound_s is None else round(self.error_bound_s * 1000, 3),
                "updatedAgoS": round(time.time() - self.updated_at, 1) if self.updated_at else None,
            }

    def _set(self, correction_s, error_bound_s, source, detail):
        with self._lock:
            self.correction_s = correction_s
            self.error_bound_s = error_bound_s
            self.source = source
            self.detail = detail
            self.updated_at = time.time()

    # -- chrony ---------------------------------------------------------------
    def _from_chrony(self):
        try:
            out = subprocess.run(["chronyc", "-c", "tracking"], capture_output=True,
                                 text=True, timeout=3, check=True).stdout.strip()
        except (OSError, subprocess.SubprocessError):
            return False
        f = out.split(",")
        if len(f) < 14 or f[13].strip() == "Not synchronised" or f[0] == "00000000":
            return False
        try:
            correction = float(f[4])  # negative = system clock is fast
            root_delay = float(f[10])
            root_disp = float(f[11])
            stratum = int(f[2])
        except ValueError:
            return False
        # chrony: |error| <= |offset| + root_dispersion + root_delay/2; we remove the offset.
        bound = root_disp + root_delay / 2
        self._set(correction, bound, "chrony",
                  f"via {f[1]} (stratum {stratum}), clock {abs(correction) * 1000:.3f} ms "
                  f"{'fast' if correction < 0 else 'slow'}")
        return True

    # -- SNTP fallback ----------------------------------------------------------
    @staticmethod
    def _sntp_sample(host, timeout=1.0):
        """One SNTP exchange. Returns (offset_s, delay_s, server_bound_s)."""
        packet = bytearray(48)
        packet[0] = 0x23  # LI=0, VN=4, Mode=3 (client)
        addr = socket.getaddrinfo(host, 123, type=socket.SOCK_DGRAM)[0]
        with socket.socket(addr[0], socket.SOCK_DGRAM) as s:
            s.settimeout(timeout)
            t0 = time.time()
            s.sendto(packet, addr[4])
            data, _ = s.recvfrom(512)
            t3 = time.time()
        if len(data) < 48 or (data[0] & 0x07) != 4 or data[1] == 0:
            raise ValueError("bad NTP reply")
        root_delay = struct.unpack("!i", data[4:8])[0] / 65536
        root_disp = struct.unpack("!I", data[8:12])[0] / 65536

        def ts(off):
            sec, frac = struct.unpack("!II", data[off:off + 8])
            return sec - NTP_EPOCH_OFFSET + frac / 2**32

        t1, t2 = ts(32), ts(40)
        offset = ((t1 - t0) + (t2 - t3)) / 2
        delay = (t3 - t0) - (t2 - t1)
        return offset, delay, root_disp + root_delay / 2

    def _from_ntp(self):
        best = None
        for host in self.ntp_servers:
            for _ in range(3):
                try:
                    off, delay, sbound = self._sntp_sample(host)
                except (OSError, ValueError):
                    continue
                if best is None or delay < best[1]:
                    best = (off, delay, sbound, host)
                time.sleep(0.05)
        if best is None:
            return False
        off, delay, sbound, host = best
        self._set(off, delay / 2 + sbound, "ntp",
                  f"direct SNTP via {host}, clock {abs(off) * 1000:.1f} ms {'fast' if off < 0 else 'slow'}")
        return True

    def refresh(self):
        if self.use_chrony and self._from_chrony():
            return
        if self.use_ntp and time.time() - self._last_ntp_query > 600:
            self._last_ntp_query = time.time()
            if self._from_ntp():
                return
        if self.source in ("chrony",):  # chrony stopped answering; fall back
            self._set(0.0, None, "system clock (unverified)", "chrony unavailable")

    def run_forever(self, interval_s=30):
        while True:
            try:
                self.refresh()
            except Exception as exc:  # never let the refresher thread die
                print(f"time reference refresh failed: {exc}")
            time.sleep(interval_s)


class Handler(SimpleHTTPRequestHandler):
    protocol_version = "HTTP/1.1"  # keep-alive: later samples skip TCP setup
    disable_nagle_algorithm = True  # no Nagle/delayed-ACK stalls on tiny replies
    timeref: TimeReference = None

    def do_GET(self):
        recv_ms = self.timeref.now_ms()  # as early as possible after the request line
        path = urlsplit(self.path).path
        if path == "/api/time":
            return self._time_reply(recv_ms)
        if path == "/api/status":
            return self._json({"reference": self.timeref.snapshot()})
        return super().do_GET()

    def _time_reply(self, recv_ms):
        ref = self.timeref.snapshot()
        head = ('{"source":%s,"errorBoundMs":%s,"recv":%.3f,"send":'
                % (json.dumps(ref["source"]), json.dumps(ref["errorBoundMs"]), recv_ms))
        send_ms = self.timeref.now_ms()
        body = (head + "%.3f}" % send_ms).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def _json(self, obj):
        body = json.dumps(obj).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def end_headers(self):
        if not urlsplit(self.path).path.startswith("/api/"):
            self.send_header("Cache-Control", "no-cache")
        super().end_headers()

    def log_message(self, fmt, *args):
        if not (args and "/api/time" in str(args[0])):
            super().log_message(fmt, *args)


class Server(ThreadingHTTPServer):
    def handle_error(self, request, client_address):
        # Phones drop keep-alive connections when the tab reloads or sleeps; not an error.
        if isinstance(sys.exc_info()[1], (ConnectionResetError, BrokenPipeError, TimeoutError)):
            return
        super().handle_error(request, client_address)


def lan_addresses():
    addrs = set()
    try:
        with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as s:
            s.connect(("10.255.255.255", 1))  # no packet is sent for UDP connect
            addrs.add(s.getsockname()[0])
    except OSError:
        pass
    return sorted(a for a in addrs if not a.startswith("127."))


def main():
    ap = argparse.ArgumentParser(description="Serve Radio Sync and a precise time endpoint.")
    ap.add_argument("--host", default="0.0.0.0", help="bind address (default: all interfaces)")
    ap.add_argument("--port", type=int, default=8000)
    ap.add_argument("--no-chrony", action="store_true", help="ignore chrony even if available")
    ap.add_argument("--no-ntp", action="store_true", help="never query public NTP servers")
    ap.add_argument("--ntp-server", action="append", help="NTP server for the fallback (repeatable)")
    args = ap.parse_args()

    timeref = TimeReference(tuple(args.ntp_server or DEFAULT_NTP_SERVERS),
                            use_chrony=not args.no_chrony, use_ntp=not args.no_ntp)
    timeref.refresh()
    threading.Thread(target=timeref.run_forever, daemon=True).start()

    Handler.timeref = timeref
    server = Server((args.host, args.port), partial(Handler, directory=str(PUBLIC_DIR)))

    ref = timeref.snapshot()
    bound = f"worst-case error ≤ {ref['errorBoundMs']:.1f} ms" if ref["errorBoundMs"] is not None else "accuracy unknown"
    print(f"Time reference: {ref['source']} — {ref['detail'] or 'no correction'} ({bound})", flush=True)
    print(f"On this computer:  http://localhost:{args.port}/", flush=True)
    if args.host in ("0.0.0.0", "::"):
        for a in lan_addresses():
            print(f"On your phone:     http://{a}:{args.port}/   (same Wi-Fi network)", flush=True)
    print("Ctrl+C to stop.", flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
