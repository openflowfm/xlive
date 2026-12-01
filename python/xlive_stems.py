#!/usr/bin/env python3
"""
X-Live Stems: browse Behringer WING / X32 X-Live sessions on an SD card and
export them as per-channel mono WAV stems for a DAW.

  * Reads the card strictly read-only (every input file is opened 'rb').
  * Stitches the ~4 GB split files of a session into one continuous stem
    per channel, sample-exact (the split points carry no gap or overlap).
  * Writes stems either into a new folder on the SD card or on the Desktop
    (or anywhere you type). It never overwrites: an existing folder name
    gets a numbered suffix.

Python 3.8+ standard library only. No numpy, no ffmpeg.

  python3 xlive_stems.py                 # open the browser UI
  python3 xlive_stems.py --list          # list sessions found
  python3 xlive_stems.py --export /Volumes/XLIVE/X_LIVE/5D7BA1DC --out ~/Desktop/stems
"""

import argparse
import datetime
import json
import os
import shutil
import struct
import subprocess
import sys
import threading
import time
import traceback
import webbrowser
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlparse

APP_NAME = "X-Live Stems"
DEFAULT_PORT = 8765
READ_CHUNK = 16 * 1024 * 1024  # bytes per read from the card (rounded to whole frames)
OUT_FOLDER_NAME = "X-Live Stems"  # parent folder created on the Desktop / card

# ----------------------------------------------------------------------------
# SE_LOG.BIN parsing
#
# Layout confirmed against real WING cards (little-endian uint32):
#   0x000 session id (= FAT date/time of the recording start)
#   0x004 channel count
#   0x008 sample rate
#   0x00C session id again
#   0x010 number of takes (WAV files)
#   0x014 number of markers
#   0x018 total length in frames
#   0x01C take sizes[256], in 32-bit words (= data bytes / 4)
#   0x41C marker positions[125]          (layout per community docs; unverified)
#   0x7EC session name, NUL-terminated   (unverified)
# ----------------------------------------------------------------------------

SE_LOG = "SE_LOG.BIN"


def fat_datetime(v):
    """Decode a FAT packed date/time (date in the high 16 bits)."""
    d, t = (v >> 16) & 0xFFFF, v & 0xFFFF
    try:
        return datetime.datetime(
            1980 + (d >> 9), (d >> 5) & 0xF, d & 0x1F,
            t >> 11, (t >> 5) & 0x3F, (t & 0x1F) * 2)
    except ValueError:
        return None


def parse_se_log(path):
    with open(path, "rb") as f:
        b = f.read(2048)
    if len(b) < 0x1C:
        raise ValueError("SE_LOG.BIN is too short")
    u = lambda off: struct.unpack_from("<I", b, off)[0]
    info = {
        "session_id": u(0),
        "channels": u(4),
        "sample_rate": u(8),
        "takes": u(0x10),
        "marker_count": u(0x14),
        "total_frames": u(0x18),
        "take_words": [],
        "markers": [],
        "name": "",
    }
    n = min(info["takes"], 256)
    if len(b) >= 0x1C + 4 * n:
        info["take_words"] = list(struct.unpack_from("<%dI" % n, b, 0x1C))
    m = min(info["marker_count"], 125)
    if m and len(b) >= 0x41C + 4 * m:
        marks = list(struct.unpack_from("<%dI" % m, b, 0x41C))
        # Only trust markers that look sane (inside the recording).
        if all(0 <= x <= max(info["total_frames"], 1) for x in marks):
            info["markers"] = marks
    if len(b) >= 0x800:
        raw = b[0x7EC:0x800].split(b"\0", 1)[0]
        try:
            name = raw.decode("ascii").strip()
            if name and name.isprintable():
                info["name"] = name
        except UnicodeDecodeError:
            pass
    return info


# ----------------------------------------------------------------------------
# WAV header parsing (input files)
# ----------------------------------------------------------------------------

def parse_wav_header(path):
    """Return dict(fmt fields, data_offset, data_size) for a RIFF/WAVE file."""
    size = os.path.getsize(path)
    with open(path, "rb") as f:
        head = f.read(12)
        if len(head) < 12 or head[:4] not in (b"RIFF", b"RF64") or head[8:12] != b"WAVE":
            raise ValueError("not a WAV file")
        fmt = None
        pos = 12
        while pos + 8 <= size:
            f.seek(pos)
            ck = f.read(8)
            cid, clen = ck[:4], struct.unpack("<I", ck[4:])[0]
            if cid == b"fmt ":
                fb = f.read(min(clen, 40))
                tag, ch, sr, _br, ba, bits = struct.unpack_from("<HHIIHH", fb)
                if tag == 0xFFFE and len(fb) >= 26:
                    tag = struct.unpack_from("<H", fb, 24)[0]
                fmt = dict(format=tag, channels=ch, sample_rate=sr, block_align=ba, bits=bits)
            elif cid == b"data":
                if fmt is None:
                    raise ValueError("data chunk before fmt chunk")
                data_off = pos + 8
                avail = size - data_off
                dsz = avail if clen in (0, 0xFFFFFFFF) else min(clen, avail)
                fmt.update(data_offset=data_off, data_size=dsz, header_data_size=clen)
                return fmt
            pos += 8 + clen + (clen & 1)
    raise ValueError("no data chunk")


# ----------------------------------------------------------------------------
# Session model
# ----------------------------------------------------------------------------

def _wav_files(folder):
    names = [n for n in os.listdir(folder)
             if n.upper().endswith(".WAV") and not n.startswith("._")]

    def key(n):
        stem = os.path.splitext(n)[0]
        try:
            return (0, int(stem, 16), n)
        except ValueError:
            return (1, 0, n)
    return sorted(names, key=key)


def volume_root(path):
    """/Volumes/<card>/... -> /Volumes/<card>; else None."""
    p = os.path.abspath(path).split(os.sep)
    if len(p) >= 3 and p[1] == "Volumes":
        return os.sep.join(p[:3])
    return None


def load_session(folder):
    folder = os.path.abspath(folder)
    log = parse_se_log(os.path.join(folder, SE_LOG))
    warnings = []
    wavs = _wav_files(folder)
    n_takes = log["takes"] or len(wavs)
    if len(wavs) < n_takes:
        warnings.append("SE_LOG lists %d files but only %d WAVs are present; "
                        "export will stop at the last file found." % (n_takes, len(wavs)))
    used, extra = wavs[:n_takes], wavs[n_takes:]
    for e in extra:
        if os.path.getsize(os.path.join(folder, e)) == 0:
            continue  # recorder leaves an empty next file behind; harmless
        warnings.append("%s is not part of the session log and will be ignored." % e)

    files, fmt0 = [], None
    for i, name in enumerate(used):
        p = os.path.join(folder, name)
        try:
            h = parse_wav_header(p)
        except Exception as ex:  # noqa
            warnings.append("%s: unreadable (%s); export stops before it." % (name, ex))
            break
        if fmt0 is None:
            fmt0 = h
        elif (h["channels"], h["sample_rate"], h["bits"]) != (fmt0["channels"], fmt0["sample_rate"], fmt0["bits"]):
            warnings.append("%s has a different format; export stops before it." % name)
            break
        dsz = h["data_size"]
        if i < len(log["take_words"]):
            logged = log["take_words"][i] * 4
            if logged and logged != dsz:
                if logged < dsz:
                    dsz = logged
                warnings.append("%s: size differs from SE_LOG (file %d B, log %d B)." % (name, h["data_size"], logged))
        if dsz % h["block_align"]:
            warnings.append("%s ends on a partial frame; the partial frame is dropped." % name)
            dsz -= dsz % h["block_align"]
        files.append(dict(name=name, path=p, data_offset=h["data_offset"], data_size=dsz,
                          frames=dsz // h["block_align"]))
    if fmt0 is None:
        raise ValueError("no readable WAV files")
    if fmt0["format"] != 1:
        raise ValueError("unsupported WAV sample format %d (expected PCM)" % fmt0["format"])

    frames = sum(f["frames"] for f in files)
    if log["total_frames"] and log["total_frames"] != frames:
        warnings.append("SE_LOG says %d frames, files contain %d." % (log["total_frames"], frames))
    sr = fmt0["sample_rate"]
    started = fat_datetime(log["session_id"])
    return {
        "id": "%08X" % log["session_id"],
        "path": folder,
        "folder_name": os.path.basename(folder),
        "volume": volume_root(folder),
        "name": log["name"],
        "started": started.isoformat(sep=" ") if started else None,
        "channels": fmt0["channels"],
        "sample_rate": sr,
        "bits": fmt0["bits"],
        "block_align": fmt0["block_align"],
        "frames": frames,
        "duration": frames / float(sr) if sr else 0,
        "files": files,
        "input_bytes": sum(f["data_size"] for f in files),
        "markers": [{"frame": m, "seconds": m / float(sr)} for m in log["markers"]],
        "warnings": warnings,
    }


# ----------------------------------------------------------------------------
# Discovery
# ----------------------------------------------------------------------------

def find_sessions(roots, max_depth=3):
    found, seen = [], set()
    for root in roots:
        root = os.path.abspath(os.path.expanduser(root))
        if not os.path.isdir(root):
            continue
        base_depth = root.rstrip(os.sep).count(os.sep)
        for dirpath, dirnames, filenames in os.walk(root):
            depth = dirpath.count(os.sep) - base_depth
            dirnames[:] = [d for d in dirnames if not d.startswith(".")] if depth < max_depth else []
            if SE_LOG in filenames:
                real = os.path.realpath(dirpath)
                if real in seen:
                    continue
                seen.add(real)
                try:
                    found.append(load_session(dirpath))
                except Exception as ex:  # noqa
                    found.append({"path": dirpath, "error": str(ex),
                                  "folder_name": os.path.basename(dirpath)})
    found.sort(key=lambda s: (s.get("started") or "", s["path"]), reverse=True)
    return found


def default_roots():
    roots = []
    if os.path.isdir("/Volumes"):
        for v in sorted(os.listdir("/Volumes")):
            p = os.path.join("/Volumes", v)
            if os.path.isdir(os.path.join(p, "X_LIVE")):
                roots.append(os.path.join(p, "X_LIVE"))
    return roots


# ----------------------------------------------------------------------------
# Level preview: peak per channel from short excerpts across the session
# ----------------------------------------------------------------------------

def preview_levels(sess, points=24, seconds=0.5):
    ch, ba, sw = sess["channels"], sess["block_align"], sess["bits"] // 8
    want = max(1, int(sess["sample_rate"] * seconds))
    peaks = [0] * ch
    full = float(2 ** (sess["bits"] - 1))
    fmtc = {2: "h", 4: "i"}.get(sw)
    for k in range(points):
        target = int(sess["frames"] * (k + 0.5) / points)
        for f in sess["files"]:
            if target < f["frames"]:
                n = min(want, f["frames"] - target)
                with open(f["path"], "rb") as fh:
                    fh.seek(f["data_offset"] + target * ba)
                    b = fh.read(n * ba)
                b = b[:len(b) - len(b) % ba]
                if fmtc:
                    mv = memoryview(b).cast(fmtc)
                    for c in range(ch):
                        col = mv[c::ch]
                        if len(col):
                            peaks[c] = max(peaks[c], max(col), -min(col))
                else:  # 24-bit packed input
                    for c in range(ch):
                        for i in range(c * 3, len(b), ba):
                            v = int.from_bytes(b[i:i + 3], "little", signed=True)
                            peaks[c] = max(peaks[c], abs(v))
                break
            target -= f["frames"]
    import math
    return [round(20 * math.log10(p / full), 1) if p else None for p in peaks]


# ----------------------------------------------------------------------------
# Output WAV writer (RIFF, automatically promoted to RF64 above 4 GB)
# ----------------------------------------------------------------------------

class StemWriter(object):
    HEADER = 80

    def __init__(self, path, sample_rate, bits):
        self.path, self.sr, self.bits = path, sample_rate, bits
        self.f = open(path, "xb", buffering=4 * 1024 * 1024)  # 'x' = never overwrite
        self.data = 0
        self.f.write(self._header(0))

    def _header(self, data, rf64=False):
        ba = self.bits // 8
        riff = data + self.HEADER - 8
        h = bytearray()
        h += b"RF64" if rf64 else b"RIFF"
        h += struct.pack("<I", 0xFFFFFFFF if rf64 else min(riff, 0xFFFFFFFF))
        h += b"WAVE"
        if rf64:
            h += b"ds64" + struct.pack("<IQQQI", 28, riff, data, data // ba, 0)
        else:
            h += b"JUNK" + struct.pack("<I", 28) + b"\0" * 28
        h += b"fmt " + struct.pack("<IHHIIHH", 16, 1, 1, self.sr, self.sr * ba, ba, self.bits)
        h += b"data" + struct.pack("<I", 0xFFFFFFFF if rf64 else data)
        assert len(h) == self.HEADER
        return bytes(h)

    def write(self, b):
        self.f.write(b)
        self.data += len(b)

    def close(self):
        if self.data & 1:
            self.f.write(b"\0")
        self.f.seek(0)
        self.f.write(self._header(self.data, rf64=self.data + self.HEADER - 8 > 0xFFFFFFFF))
        self.f.close()


# ----------------------------------------------------------------------------
# Export
# ----------------------------------------------------------------------------

def safe_filename(s):
    bad = '/\\:*?"<>|\0'
    s = "".join("_" if c in bad or ord(c) < 32 else c for c in s).strip(" .")
    return s[:80] or "stem"


def unique_dir(path):
    cand, i = path, 2
    while os.path.exists(cand):
        cand = "%s (%d)" % (path, i)
        i += 1
    return cand


def session_label(sess):
    st = sess.get("started")
    when = st[:16].replace(":", "") if st else ""
    parts = [p for p in (when, sess.get("name"), sess["id"]) if p]
    return safe_filename(" ".join(parts))


def destination_base(sess, dest, custom=None):
    if dest == "desktop":
        return os.path.join(os.path.expanduser("~/Desktop"), OUT_FOLDER_NAME)
    if dest == "card":
        vol = sess.get("volume")
        if not vol:
            # Not on a mounted card (e.g. a copied folder): use the drive/folder holding it.
            parent = os.path.dirname(sess["path"])
            if os.path.basename(parent).upper() == "X_LIVE":
                parent = os.path.dirname(parent)
            return os.path.join(parent, OUT_FOLDER_NAME)
        return os.path.join(vol, OUT_FOLDER_NAME)
    if dest == "custom" and custom:
        return os.path.abspath(os.path.expanduser(custom))
    raise ValueError("choose a destination")


def output_bytes(sess, n_channels, bits):
    return n_channels * (sess["frames"] * (bits // 8) + StemWriter.HEADER)


class Job(object):
    def __init__(self):
        self.lock = threading.Lock()
        self.state = "idle"  # idle | running | done | cancelled | error
        self.cancel = False
        self.info = {}

    def snapshot(self):
        with self.lock:
            d = dict(self.info)
            d["state"] = self.state
            return d

    def update(self, **kw):
        with self.lock:
            self.info.update(kw)


def export_session(sess, channels, out_dir, bits=24, job=None, log=print):
    """
    channels: list of (index0, name). Writes one mono WAV per channel into a new
    folder `out_dir` (made unique if it exists). Returns the folder path.
    """
    src_bits, ch, ba = sess["bits"], sess["channels"], sess["block_align"]
    sw, dw = src_bits // 8, bits // 8
    if dw not in (2, 3, 4):
        raise ValueError("bit depth must be 16, 24 or 32")
    session_dir = os.path.realpath(sess["path"])
    real_out = os.path.realpath(out_dir)
    if real_out == session_dir or real_out.startswith(session_dir + os.sep):
        raise ValueError("refusing to write inside the session folder")
    if os.sep + "X_LIVE" + os.sep in real_out + os.sep:
        raise ValueError("refusing to write inside the card's X_LIVE folder")

    parent = os.path.dirname(real_out)
    os.makedirs(parent, exist_ok=True)
    need = output_bytes(sess, len(channels), bits)
    free = shutil.disk_usage(parent).free
    if need > free - 256 * 1024 * 1024:
        raise ValueError("not enough space: need %.1f GB, %.1f GB free" % (need / 1e9, free / 1e9))

    out_dir = unique_dir(out_dir)
    os.makedirs(out_dir)
    created = [out_dir]
    writers = []
    total = sess["input_bytes"]
    done = 0
    t0 = time.time()
    if job:
        job.update(out_dir=out_dir, total=total, done=0, need=need, started=t0)
    try:
        # byte map: output byte k of each sample <- input byte (sw - dw + k) (keep the MSBs);
        # if the output is wider than the input the low bytes stay zero.
        shift = sw - dw
        for idx, name in channels:
            fn = "%02d %s.wav" % (idx + 1, safe_filename(name)) if name else "%02d.wav" % (idx + 1)
            p = os.path.join(out_dir, fn)
            writers.append((idx, StemWriter(p, sess["sample_rate"], bits)))
            created.append(p)

        chunk = max(ba, READ_CHUNK - READ_CHUNK % ba)
        for fi, f in enumerate(sess["files"]):
            if job:
                job.update(file=f["name"], file_index=fi + 1, file_count=len(sess["files"]))
            with open(f["path"], "rb", buffering=0) as fh:
                fh.seek(f["data_offset"])
                left = f["data_size"]
                while left > 0:
                    if job and job.cancel:
                        raise KeyboardInterrupt
                    b = fh.read(min(chunk, left))
                    if not b:
                        raise IOError("%s ended early" % f["name"])
                    b = b[:len(b) - len(b) % ba]
                    left -= len(b)
                    n = len(b) // ba
                    for idx, w in writers:
                        out = bytearray(n * dw)
                        base = idx * sw
                        for k in range(dw):
                            s = shift + k
                            if 0 <= s < sw:
                                out[k::dw] = b[base + s::ba]
                        w.write(out)
                    done += len(b)
                    if job:
                        el = time.time() - t0
                        job.update(done=done, elapsed=el,
                                   rate=done / el if el > 0 else 0)
        for _, w in writers:
            w.close()
        writers = []
        write_info_file(sess, channels, out_dir, bits)
        return out_dir
    except BaseException:
        for _, w in writers:
            try:
                w.f.close()
            except Exception:  # noqa
                pass
        # Remove only what this export created.
        for p in reversed(created):
            try:
                if os.path.isdir(p):
                    for leftover in os.listdir(p):
                        if leftover.startswith("._") or leftover == ".DS_Store":
                            os.remove(os.path.join(p, leftover))
                    os.rmdir(p)
                elif os.path.exists(p):
                    os.remove(p)
            except OSError:
                pass
        raise


def fmt_time(sec):
    sec = int(round(sec))
    return "%d:%02d:%02d" % (sec // 3600, sec // 60 % 60, sec % 60)


def write_info_file(sess, channels, out_dir, bits):
    lines = [
        "X-Live session %s" % sess["id"],
        "Source: %s" % sess["path"],
        "Recorded: %s" % (sess.get("started") or "unknown"),
        "Length: %s (%d frames @ %d Hz)" % (fmt_time(sess["duration"]), sess["frames"], sess["sample_rate"]),
        "Stems: %d mono WAV, %d-bit" % (len(channels), bits),
        "Source files: %s" % ", ".join(f["name"] for f in sess["files"]),
        "",
    ]
    if sess["markers"]:
        lines.append("Markers:")
        for i, m in enumerate(sess["markers"]):
            lines.append("  %d  %s  (frame %d)" % (i + 1, fmt_time(m["seconds"]), m["frame"]))
    with open(os.path.join(out_dir, "session info.txt"), "x") as f:
        f.write("\n".join(lines) + "\n")
    if sess["markers"]:
        with open(os.path.join(out_dir, "markers.csv"), "x") as f:
            f.write("marker,seconds,frame\n")
            for i, m in enumerate(sess["markers"]):
                f.write("%d,%.6f,%d\n" % (i + 1, m["seconds"], m["frame"]))


# ----------------------------------------------------------------------------
# Web UI
# ----------------------------------------------------------------------------

class App(object):
    def __init__(self, extra_roots):
        self.extra_roots = list(extra_roots)
        self.sessions = {}
        self.levels = {}
        self.job = Job()
        self.lock = threading.Lock()

    def scan(self):
        roots = default_roots() + self.extra_roots
        found = find_sessions(roots)
        with self.lock:
            self.sessions = {s["path"]: s for s in found if "error" not in s}
        out = []
        for s in found:
            d = {k: v for k, v in s.items() if k != "files"}
            if "files" in s:
                d["file_count"] = len(s["files"])
            if d.get("volume"):
                try:
                    d["volume_free"] = shutil.disk_usage(d["volume"]).free
                except OSError:
                    pass
            out.append(d)
        return {"roots": roots, "sessions": out,
                "desktop_free": shutil.disk_usage(os.path.expanduser("~/Desktop")).free}

    def start_export(self, req):
        if self.job.state == "running":
            raise ValueError("an export is already running")
        sess = self.sessions.get(req.get("path"))
        if not sess:
            raise ValueError("unknown session; rescan")
        bits = int(req.get("bits", 24))
        chans = []
        for c in req.get("channels", []):
            i = int(c["index"])
            if 0 <= i < sess["channels"]:
                chans.append((i, str(c.get("name", "")).strip()))
        if not chans:
            raise ValueError("select at least one channel")
        base = destination_base(sess, req.get("dest"), req.get("custom"))
        out_dir = os.path.join(base, session_label(sess))
        job = Job()
        job.state = "running"
        job.update(session=sess["path"], channels=len(chans), bits=bits)
        self.job = job

        def run():
            try:
                final = export_session(sess, chans, out_dir, bits, job=job)
                job.update(out_dir=final, elapsed=time.time() - job.info.get("started", time.time()))
                job.state = "done"
            except KeyboardInterrupt:
                job.state = "cancelled"
            except Exception as ex:  # noqa
                traceback.print_exc()
                job.update(error=str(ex))
                job.state = "error"
        threading.Thread(target=run, daemon=True).start()
        return job.snapshot()


def make_handler(app):
    class H(BaseHTTPRequestHandler):
        def log_message(self, *a):
            pass

        def _send(self, code, body, ctype="application/json"):
            if not isinstance(body, bytes):
                body = json.dumps(body).encode()
            self.send_response(code)
            self.send_header("Content-Type", ctype)
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            self.wfile.write(body)

        def _local(self):
            host = (self.headers.get("Host") or "").split(":")[0]
            return host in ("127.0.0.1", "localhost")

        def do_GET(self):
            if not self._local():
                return self._send(403, {"error": "forbidden"})
            u = urlparse(self.path)
            q = parse_qs(u.query)
            try:
                if u.path == "/":
                    return self._send(200, PAGE.encode(), "text/html; charset=utf-8")
                if u.path == "/api/sessions":
                    return self._send(200, app.scan())
                if u.path == "/api/levels":
                    p = q.get("path", [""])[0]
                    s = app.sessions.get(p)
                    if not s:
                        return self._send(404, {"error": "unknown session"})
                    if p not in app.levels:
                        app.levels[p] = preview_levels(s)
                    return self._send(200, {"levels": app.levels[p]})
                if u.path == "/api/job":
                    return self._send(200, app.job.snapshot())
                return self._send(404, {"error": "not found"})
            except Exception as ex:  # noqa
                traceback.print_exc()
                return self._send(500, {"error": str(ex)})

        def do_POST(self):
            if not self._local() or "application/json" not in (self.headers.get("Content-Type") or ""):
                return self._send(403, {"error": "forbidden"})
            n = int(self.headers.get("Content-Length") or 0)
            try:
                req = json.loads(self.rfile.read(n) or b"{}")
                if self.path == "/api/add_root":
                    p = os.path.abspath(os.path.expanduser(req.get("path", "")))
                    if not os.path.isdir(p):
                        raise ValueError("folder not found: %s" % p)
                    if p not in app.extra_roots:
                        app.extra_roots.append(p)
                    return self._send(200, app.scan())
                if self.path == "/api/export":
                    return self._send(200, app.start_export(req))
                if self.path == "/api/cancel":
                    app.job.cancel = True
                    return self._send(200, {"ok": True})
                if self.path == "/api/reveal":
                    p = req.get("path", "")
                    if os.path.exists(p) and sys.platform == "darwin":
                        subprocess.Popen(["open", p])
                    return self._send(200, {"ok": True})
                return self._send(404, {"error": "not found"})
            except Exception as ex:  # noqa
                return self._send(400, {"error": str(ex)})
    return H


PAGE = r"""<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>X-Live Stems</title>
<style>
:root{--bg:#f6f6f4;--panel:#fff;--ink:#1d1d1f;--mute:#6e6e73;--line:#e2e2e0;--acc:#0a66d8;--acc2:#e8f0fc;--warn:#9a5b00;--warnbg:#fff6e5;--ok:#137333;--meter:#2f9e5b;--hot:#d93025}
@media (prefers-color-scheme:dark){:root{--bg:#161617;--panel:#1f1f21;--ink:#f2f2f2;--mute:#9a9aa0;--line:#333336;--acc:#4c9bff;--acc2:#1d2a3d;--warn:#f0b357;--warnbg:#2d2414;--ok:#5bd17f}}
*{box-sizing:border-box}body{margin:0;font:14px/1.4 -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;background:var(--bg);color:var(--ink)}
header{display:flex;align-items:center;gap:12px;padding:14px 20px;border-bottom:1px solid var(--line);background:var(--panel)}
header h1{font-size:16px;margin:0;font-weight:600}header .sp{flex:1}
button{font:inherit;border:1px solid var(--line);background:var(--panel);color:var(--ink);padding:6px 12px;border-radius:7px;cursor:pointer}
button.primary{background:var(--acc);border-color:var(--acc);color:#fff;font-weight:600}button:disabled{opacity:.5;cursor:default}
input[type=text]{font:inherit;padding:5px 8px;border:1px solid var(--line);border-radius:6px;background:var(--panel);color:var(--ink)}
main{display:grid;grid-template-columns:300px 1fr;min-height:calc(100vh - 57px)}
aside{border-right:1px solid var(--line);padding:12px;overflow:auto}
.sess{padding:10px 12px;border-radius:9px;cursor:pointer;margin-bottom:6px;border:1px solid transparent}
.sess:hover{background:var(--acc2)}.sess.sel{background:var(--acc2);border-color:var(--acc)}
.sess b{display:block}.sess small{color:var(--mute)}
.addroot{display:flex;gap:6px;margin-top:14px}.addroot input{flex:1;min-width:0}
section{padding:18px 24px;overflow:auto}
.facts{display:flex;flex-wrap:wrap;gap:8px 24px;margin:6px 0 14px;color:var(--mute)}.facts span b{color:var(--ink);font-weight:600}
.warn{background:var(--warnbg);color:var(--warn);padding:8px 12px;border-radius:8px;margin:6px 0}
table{border-collapse:collapse;width:100%;max-width:760px}td,th{padding:4px 8px;border-bottom:1px solid var(--line);text-align:left}th{color:var(--mute);font-weight:500;font-size:12px}
td.num{width:40px;color:var(--mute);font-variant-numeric:tabular-nums}td input[type=text]{width:100%}
.meter{width:180px;height:8px;background:var(--line);border-radius:4px;overflow:hidden;display:inline-block;vertical-align:middle}
.meter i{display:block;height:100%;background:var(--meter)}.db{font-variant-numeric:tabular-nums;color:var(--mute);font-size:12px;margin-left:8px;display:inline-block;width:58px}
.tools{display:flex;gap:8px;margin:8px 0;flex-wrap:wrap}
.opts{display:grid;grid-template-columns:120px 1fr;gap:10px 12px;align-items:center;max-width:760px;margin:18px 0}
.opts label{color:var(--mute)}.radios label{color:var(--ink);margin-right:16px;white-space:nowrap}
.bar{height:10px;background:var(--line);border-radius:5px;overflow:hidden;max-width:760px}.bar i{display:block;height:100%;background:var(--acc);width:0}
.status{margin:10px 0;color:var(--mute)}.status.ok{color:var(--ok)}.status.err{color:var(--hot)}
.empty{color:var(--mute);padding:40px 0}
@media (max-width:760px){main{grid-template-columns:1fr}aside{border-right:0;border-bottom:1px solid var(--line)}}
</style></head><body>
<header><h1>X-Live Stems</h1><span class="sp"></span><button id="rescan">Rescan cards</button></header>
<main>
<aside><div id="list" class="empty">Scanning…</div>
<div class="addroot"><input id="root" type="text" placeholder="Add a folder to scan…"><button id="addroot">Add</button></div>
<p style="color:var(--mute);font-size:12px">Cards with an X_LIVE folder under /Volumes are found automatically. Nothing on the card is ever changed.</p>
</aside>
<section id="detail"><div class="empty">Pick a session on the left.</div></section>
</main>
<script>
const $=s=>document.querySelector(s);let data=null,cur=null,levels=null,poll=null;
const gb=b=>(b/1e9).toFixed(1)+' GB';
const hms=s=>{s=Math.round(s);return Math.floor(s/3600)+':'+String(Math.floor(s/60)%60).padStart(2,'0')+':'+String(s%60).padStart(2,'0')};
const esc=s=>String(s??'').replace(/[&<>"]/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]));
async function api(p,body){const r=await fetch(p,body?{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)}:{});const j=await r.json();if(!r.ok)throw new Error(j.error||r.status);return j}
async function scan(){ $('#list').textContent='Scanning…';try{data=await api('/api/sessions');renderList()}catch(e){$('#list').textContent=e.message}}
function renderList(){const L=$('#list');L.className='';if(!data.sessions.length){L.className='empty';L.innerHTML='No X-Live sessions found. Insert the SD card and press Rescan, or add a folder below.';return}
L.innerHTML=data.sessions.map((s,i)=>s.error?`<div class="sess"><b>${esc(s.folder_name)}</b><small>${esc(s.error)}</small></div>`:
`<div class="sess${cur&&cur.path===s.path?' sel':''}" data-i="${i}"><b>${esc(s.name||s.started||s.id)}</b><small>${esc(s.id)} · ${hms(s.duration)} · ${s.channels} ch · ${esc(s.volume?s.volume.replace('/Volumes/',''):'folder')}</small></div>`).join('');
L.querySelectorAll('.sess[data-i]').forEach(el=>el.onclick=()=>select(data.sessions[+el.dataset.i]))}
async function select(s){cur=s;levels=null;renderList();renderDetail();try{levels=(await api('/api/levels?path='+encodeURIComponent(s.path))).levels;renderMeters()}catch(e){}}
function renderDetail(){const s=cur,D=$('#detail');
const chans=[...Array(s.channels).keys()].map(i=>`<tr><td><input type="checkbox" class="ck" data-i="${i}" checked></td><td class="num">${i+1}</td><td><input type="text" class="nm" data-i="${i}" placeholder="Ch ${i+1}"></td><td><span class="meter"><i id="m${i}" style="width:0"></i></span><span class="db" id="d${i}">…</span></td></tr>`).join('');
D.innerHTML=`<h2 style="margin:0 0 4px;font-size:20px">${esc(s.name||('Session '+s.id))}</h2>
<div class="facts"><span>Recorded <b>${esc(s.started||'unknown')}</b></span><span>Length <b>${hms(s.duration)}</b></span><span><b>${s.channels}</b> channels</span><span><b>${s.sample_rate/1000} kHz</b> / ${s.bits}-bit</span><span><b>${s.file_count}</b> files, ${gb(s.input_bytes)}</span><span>Markers <b>${s.markers.length}</b></span></div>
<div style="color:var(--mute);font-size:12px;margin-bottom:8px">${esc(s.path)}</div>
${s.warnings.map(w=>`<div class="warn">${esc(w)}</div>`).join('')}
<div class="tools"><button id="all">All</button><button id="none">None</button><button id="active">Only channels with signal</button></div>
<table><thead><tr><th></th><th>#</th><th>Stem name</th><th>Peak (sampled across the session)</th></tr></thead><tbody>${chans}</tbody></table>
<div class="opts">
<label>Format</label><div class="radios"><label><input type="radio" name="bits" value="24" checked> 24-bit</label><label><input type="radio" name="bits" value="32"> 32-bit</label></div>
<label>Save to</label><div class="radios">
<label><input type="radio" name="dest" value="desktop" checked> Desktop</label>
<label><input type="radio" name="dest" value="card"> New folder on ${s.volume?'the SD card':'the source drive'}</label>
<label><input type="radio" name="dest" value="custom"> Other: <input type="text" id="custom" placeholder="/path/to/folder" style="width:220px"></label></div>
<label></label><div id="space" style="color:var(--mute)"></div>
</div>
<button class="primary" id="go">Export stems</button> <button id="cancel" style="display:none">Cancel</button>
<div class="status" id="st"></div><div class="bar" id="bar" style="display:none"><i></i></div>`;
D.querySelectorAll('input').forEach(el=>el.addEventListener('input',space));
$('#all').onclick=()=>{D.querySelectorAll('.ck').forEach(c=>c.checked=true);space()};
$('#none').onclick=()=>{D.querySelectorAll('.ck').forEach(c=>c.checked=false);space()};
$('#active').onclick=()=>{if(!levels)return;D.querySelectorAll('.ck').forEach(c=>{const v=levels[+c.dataset.i];c.checked=v!==null&&v>-90});space()};
$('#go').onclick=go;$('#cancel').onclick=()=>api('/api/cancel',{});
space();renderMeters();watch()}
function renderMeters(){if(!levels||!cur)return;levels.forEach((v,i)=>{const m=$('#m'+i),d=$('#d'+i);if(!m)return;
const w=v===null?0:Math.max(0,Math.min(100,(v+80)/80*100));m.style.width=w+'%';m.style.background=v!==null&&v>-1?'var(--hot)':'var(--meter)';d.textContent=v===null?'silent':v.toFixed(1)+' dB'})}
function opts(){const ch=[...document.querySelectorAll('.ck')].filter(c=>c.checked).map(c=>({index:+c.dataset.i,name:document.querySelector('.nm[data-i="'+c.dataset.i+'"]').value}));
return{path:cur.path,channels:ch,bits:+document.querySelector('input[name=bits]:checked').value,dest:document.querySelector('input[name=dest]:checked').value,custom:$('#custom').value}}
function space(){if(!cur)return;const o=opts();const need=o.channels.length*cur.frames*(o.bits/8);
let free=o.dest==='desktop'?data.desktop_free:o.dest==='card'?cur.volume_free:null;
$('#space').innerHTML=`${o.channels.length} stems, about <b>${gb(need)}</b>`+(free!=null?` · ${gb(free)} free`+(need>free?' · <span style="color:var(--hot)">not enough space</span>':''):'')}
async function go(){try{await api('/api/export',opts());watch()}catch(e){const st=$('#st');st.className='status err';st.textContent=e.message}}
async function watch(){clearTimeout(poll);const j=await api('/api/job');const st=$('#st'),bar=$('#bar');if(!st)return;
const running=j.state==='running';$('#go').disabled=running;$('#cancel').style.display=running?'':'none';
if(j.state==='idle'){return}
if(cur&&j.session&&j.session!==cur.path&&!running){st.textContent='';bar.style.display='none';return}
bar.style.display='';const pct=j.total?j.done/j.total*100:0;bar.firstChild.style.width=pct+'%';
if(running){const eta=j.rate?(j.total-j.done)/j.rate:0;st.className='status';st.textContent=`Exporting ${j.channels} stems… ${pct.toFixed(1)}% · file ${j.file_index||1} of ${j.file_count||'?'} · ${(j.rate/1e6||0).toFixed(0)} MB/s · ${hms(eta)} left`;poll=setTimeout(watch,700)}
else if(j.state==='done'){st.className='status ok';st.innerHTML=`Done in ${hms(j.elapsed||0)}. Saved to <a href="#" id="reveal">${esc(j.out_dir)}</a>`;$('#reveal').onclick=e=>{e.preventDefault();api('/api/reveal',{path:j.out_dir})};scanQuiet()}
else if(j.state==='cancelled'){st.className='status';st.textContent='Cancelled. Partial files were removed.';bar.style.display='none'}
else if(j.state==='error'){st.className='status err';st.textContent='Export failed: '+j.error;bar.style.display='none'}}
async function scanQuiet(){try{const d=await api('/api/sessions');data=d;if(cur){const n=d.sessions.find(s=>s.path===cur.path);if(n){cur.volume_free=n.volume_free}}space()}catch(e){}}
$('#rescan').onclick=scan;$('#addroot').onclick=async()=>{try{data=await api('/api/add_root',{path:$('#root').value});$('#root').value='';renderList()}catch(e){alert(e.message)}};
scan();
</script></body></html>"""


# ----------------------------------------------------------------------------
# CLI
# ----------------------------------------------------------------------------

def parse_channels(spec, n):
    if not spec:
        return list(range(n))
    out = []
    for part in spec.split(","):
        if "-" in part:
            a, b = part.split("-")
            out += range(int(a) - 1, int(b))
        else:
            out.append(int(part) - 1)
    return [c for c in out if 0 <= c < n]


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("roots", nargs="*", help="extra folders to scan for sessions")
    ap.add_argument("--list", action="store_true", help="list sessions and exit")
    ap.add_argument("--export", metavar="SESSION_DIR", help="export one session without the UI")
    ap.add_argument("--out", help="output folder for --export")
    ap.add_argument("--channels", help="e.g. 1-24,31 (default: all)")
    ap.add_argument("--bits", type=int, default=24, choices=(16, 24, 32))
    ap.add_argument("--port", type=int, default=DEFAULT_PORT)
    ap.add_argument("--no-browser", action="store_true")
    a = ap.parse_args()

    if a.list:
        for s in find_sessions(default_roots() + a.roots):
            if "error" in s:
                print("%s  ERROR %s" % (s["path"], s["error"]))
                continue
            print("%s  %s  %s  %dch %dHz/%dbit  %d files  %d markers  %s" % (
                s["id"], s["started"], fmt_time(s["duration"]), s["channels"], s["sample_rate"],
                s["bits"], len(s["files"]), len(s["markers"]), s["path"]))
            for w in s["warnings"]:
                print("    ! " + w)
        return

    if a.export:
        s = load_session(a.export)
        if not a.out:
            ap.error("--out is required with --export")
        chans = [(c, "") for c in parse_channels(a.channels, s["channels"])]
        job = Job()
        result = {}

        def run():
            try:
                result["dir"] = export_session(s, chans, os.path.join(a.out, session_label(s)), a.bits, job=job)
            except BaseException as ex:  # noqa
                result["err"] = ex
        th = threading.Thread(target=run)
        th.start()
        try:
            while th.is_alive():
                th.join(2)
                j = job.snapshot()
                if j.get("total"):
                    sys.stderr.write("\r%5.1f%%  %s  %4.0f MB/s   " % (
                        100.0 * j["done"] / j["total"], j.get("file", ""), j.get("rate", 0) / 1e6))
        except KeyboardInterrupt:
            job.cancel = True
            th.join()
        sys.stderr.write("\n")
        if "err" in result:
            raise SystemExit("export failed: %s" % result["err"])
        print(result["dir"])
        return

    app = App(a.roots)
    srv = None
    for port in range(a.port, a.port + 20):
        try:
            srv = ThreadingHTTPServer(("127.0.0.1", port), make_handler(app))
            break
        except OSError:
            continue
    if srv is None:
        raise SystemExit("no free port")
    url = "http://127.0.0.1:%d/" % srv.server_address[1]
    print("%s running at %s  (Ctrl+C to quit)" % (APP_NAME, url))
    if not a.no_browser:
        threading.Timer(0.5, lambda: webbrowser.open(url)).start()
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
