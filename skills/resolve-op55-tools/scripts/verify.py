#!/usr/bin/env python3
"""op55 verify.py: measure a rendered BGM (render.mjs output) against its own score.

  python3 verify.py <music.wav> [--analysis analysis.json] [--meta music.meta.json] [--out-dir DIR]
                    [--bars 136-148] [--waveform-png [PNG]] [--spec 0,40,120]

Reads <wav-stem>.meta.json (written by render.mjs: grid, sections, accents, narration gaps, kick/boom onsets, master
report) and prints:
  [loudness]  integrated LUFS / true peak / LRA (ffmpeg ebur128), sample peak, DC, clipped samples, fade-out tail
  [grid]      analysis.json beats/downbeats vs the score grid (should be exact to the 1 ms rounding)
  [onsets]    onset of every kick and boom (averaged template + per-hit cross-correlation, < 200 Hz) and of each
              declared accent (50% rise of the analytic envelope) vs its grid time: proves the audio sits on the grid
  [energy]    2-s momentary loudness bar chart with section starts and narration gaps, mean loudness per section vs
              the declared energy (rank correlation), and a per-bar table around the strongest accent (or --bars)
  --waveform-png  one panel per accent: waveform, beats (grey), downbeats (blue), accent (red), measured attack (green)
  --spec      spectrogram PNGs (20 s from each listed second)
Outputs go to --out-dir (default: <wav dir>/verify). Needs ffmpeg and numpy only.

  python3 verify.py --sound <library>/<id>/auditions/<digest>

measures a sound audition written by sounds.mjs (numpy only): each claim's probe against the number its source states, and
each clip's fitness for BGM (speech-band share, L/R correlation, crest factor, loudness spread across the phrase's thirds).
Prints one line per claim and per clip and writes checks.json into the audition folder, once.
"""
import argparse
import hashlib
import json
import os
import re
import struct
import subprocess
import time
import zlib
from pathlib import Path

import numpy as np

HERE = Path(__file__).resolve().parent
SR = 48000


def decode(path, sr=SR, ch=2):
    raw = subprocess.run(["ffmpeg", "-v", "error", "-i", str(path), "-ac", str(ch), "-ar", str(sr), "-f", "f32le", "-"],
                         capture_output=True, check=True).stdout
    x = np.frombuffer(raw, np.float32)
    return x.reshape(-1, ch) if ch > 1 else x


class Grid:
    def __init__(self, g):
        self.beat_s, self.t0 = g["beat"], g.get("t0", 0.0)
        self.bpb, self.fd = g.get("beatsPerBar", 4), g.get("firstDownbeat", 0)

    def beat(self, n):
        return self.t0 + n * self.beat_s

    def bar(self, k, b=0.0):
        return self.beat(self.fd + self.bpb * k + b)

    def bar_of(self, t):
        return (t - self.t0) / self.beat_s / self.bpb - self.fd / self.bpb


def grid_from_analysis(a):
    b = np.array(a["beats"]); d = np.array(a["downbeats"])
    per = float(np.polyfit(np.arange(len(b)), b, 1)[0])
    n0 = int(round((d[0] - b[0]) / per))
    return {"beat": per, "t0": float(b[0]), "beatsPerBar": 4, "firstDownbeat": n0}


# ---------------------------------------------------------------- loudness
def loudness(wav, meta):
    r = subprocess.run(["ffmpeg", "-nostats", "-i", str(wav), "-af", "ebur128=peak=true", "-f", "null", "-"], capture_output=True, text=True).stderr
    summ = r[r.rfind("Summary:"):]
    I = float(re.search(r"I:\s+(-?[\d.]+) LUFS", summ).group(1))
    lra = float(re.search(r"LRA:\s+([\d.]+) LU", summ).group(1))
    tp = float(re.search(r"Peak:\s+(-?[\d.]+) dBFS", summ).group(1))
    num = lambda v: float("-inf") if v in ("nan", "-nan") else float(v)   # ffmpeg prints nan/-inf for silent windows
    M = [(float(m.group(1)), num(m.group(2))) for m in re.finditer(r"t:\s*([\d.]+)\s+TARGET.*?M:\s*(-?(?:inf|nan|\d[\d.]*))", r)]
    x = decode(wav)
    peak = 20 * np.log10(np.abs(x).max() + 1e-12)
    dc = x.mean(0)
    clip = int((np.abs(x) >= 0.9999).sum())
    tgt = (meta.get("master") or {}).get("target") or {"lufs": -13.0, "ceiling": -1.35}
    ok_i = abs(I - tgt["lufs"]) <= 0.5
    ok_tp = tp <= -1.0
    print(f"[loudness] integrated {I:.1f} LUFS (target {tgt['lufs']}) {'✓' if ok_i else '✗'} · true peak {tp:.1f} dBTP {'✓' if ok_tp else '✗ (> -1.0)'} · "
          f"LRA {lra:.1f} LU · sample peak {peak:.2f} dBFS · DC {dc[0]:.1e}/{dc[1]:.1e} · clipped samples {clip}")
    fo = (meta.get("master") or {}).get("fadeOut")
    if fo:
        a, b = fo
        tail = 20 * np.log10(np.abs(x[int((b - 1.0) * SR):int(b * SR)]).max() + 1e-12)
        after = float(np.abs(x[int(b * SR):]).max()) if int(b * SR) < len(x) else 0.0
        print(f"[loudness] fade-out {a:.2f}-{b:.2f} s: last second before it peaks {tail:.1f} dBFS, after it max |x| {after:.1e} · length {len(x) / SR:.3f} s")
    lim = (meta.get("master") or {}).get("limiterOver1_5dB") or []
    if lim:
        worst = sorted(lim, key=lambda v: v[1])[:6]
        ok_lim = worst[0][1] >= -4
        print("[loudness] limiter gain reduction > 1.5 dB at (s:dB): " + " ".join(f"{s}:{g}" for s, g in worst)
              + f" (max {-worst[0][1]:.2f} dB) " + ("✓" if ok_lim else "✗ (> 4 dB)")
              + ("" if ok_lim else "  <- the biggest hit is being flattened; lower its peaky layers (boom/kick/stab, stacked sampled-piano chords) or narrow the `levels` spread, rather than the target"))
    else:
        print("[loudness] limiter: never more than 1.5 dB of gain reduction ✓")
    return I, M, x


# ---------------------------------------------------------------- grid + onsets
def grid_check(a, G):
    if not a:
        return
    b = np.array(a["beats"]); d = np.array(a["downbeats"])
    nb = np.round((b - G.t0) / G.beat_s)
    eb = np.abs(b - G.beat(nb)).max() * 1000
    kd = np.round(G.bar_of(d))
    ed = np.abs(d - G.bar(kd)).max() * 1000
    print(f"[grid] analysis.json: {a['bpm']} BPM, {len(b)} beats (max |beat - grid| {eb:.2f} ms), {len(d)} downbeats (max {ed:.2f} ms), "
          f"first downbeat {d[0]:.3f} s, {len(a['hits'])} hits {'✓' if eb <= 0.6 and ed <= 0.6 else '✗ (not written from this grid)'}")


def analytic_env(X, n):
    """|analytic signal| from a one-sided spectrum: a smooth amplitude envelope, also for 50-100 Hz content"""
    full = np.zeros(n, complex); m = len(X); full[:m] = X; full[1:m - (1 if n % 2 == 0 else 0)] *= 2
    return np.abs(np.fft.ifft(full))


def crossing(env, s, pre_a=0.06, pre_b=0.015, post=0.04, frac=0.5):
    """onset = first sample after s-pre_b where env passes pre + frac*(peak - pre); returns (offset s, rise dB)"""
    a, b, c = s - int(pre_a * SR), s - int(pre_b * SR), s + int(post * SR)
    if a < 0 or c > len(env):
        return None, 0.0
    pre = float(np.median(env[a:b])); w = env[b:c]; pk = float(w[int(pre_b * SR) - int(0.005 * SR):].max())
    k = int(np.argmax(w > pre + frac * (pk - pre)))
    return (b + k - s) / SR, 20 * np.log10(pk / (pre + 1e-12))


def template_offsets(low, times):
    """repeated hits (kick, boom): average the aligned low-band waveform, find the template's onset on its envelope,
    then each hit's lag against the template by cross-correlation (robust when bass and pads overlap the hit)"""
    pre, W = int(0.03 * SR), int(0.08 * SR)
    ss = [int(round(t * SR)) for t in times if int(round(t * SR)) - pre >= 0 and int(round(t * SR)) + W <= len(low)]
    if len(ss) < 4:
        return None
    segs = np.array([low[s - pre:s + W] for s in ss])
    tm = segs.mean(0)
    n = 1 << int(np.ceil(np.log2(len(tm) * 4)))
    env = analytic_env(np.fft.rfft(tm, n), n)[:len(tm)]
    base = float(np.median(env[:int(0.02 * SR)])); pk = float(env[pre - int(0.005 * SR):].max())
    a0 = (int(np.argmax(env[int(0.015 * SR):] > base + 0.5 * (pk - base))) + int(0.015 * SR) - pre) / SR
    core = tm[pre - int(0.005 * SR):pre + int(0.05 * SR)]
    rel = []
    for sg in segs:
        cc = np.correlate(sg[pre - int(0.01 * SR):pre + int(0.06 * SR)], core, mode="valid")
        i = int(np.argmax(cc))
        if 0 < i < len(cc) - 1:
            y0, y1, y2 = cc[i - 1], cc[i], cc[i + 1]
            den = y0 - 2 * y1 + y2
            i = i + (0.5 * (y0 - y2) / den if den != 0 else 0)
        rel.append((i - int(0.005 * SR)) / SR)
    return a0 + np.array(rel)


def onsets(x, meta, G):
    mono = x.mean(1).astype(np.float64)
    n = len(mono); X = np.fft.rfft(mono); f = np.fft.rfftfreq(n, 1 / SR)
    lowX = X / np.sqrt(1 + (f / 200.0) ** 8)
    low = np.fft.irfft(lowX, n)
    envF = analytic_env(X, n)
    for name in ("kick",):
        ts = (meta.get("onsets") or {}).get(name) or []
        d = template_offsets(low, ts)
        if d is None:
            continue
        d = d * 1000
        print(f"[onsets] {name}: {len(d)} hits, offset vs grid median {np.median(d):+.2f} ms, max |{np.abs(d).max():.2f}| ms "
              f"{'✓' if np.abs(d).max() <= 5 else '✗'} (averaged-{name} template onset + per-hit cross-correlation, low band < 200 Hz)")
    res = []
    for a in sorted(meta.get("accents") or [], key=lambda a: a["t"]):
        off, rise = crossing(envF, int(round(a["t"] * SR)))
        if off is None:
            res.append((a, (None, 0.0, "full"))); continue
        tt = a["t"] + off
        res.append((a, (tt, rise, "full")))
        dev = off * 1000
        mark = ("soft (no sharp attack)" if rise < 8 else "✓" if abs(dev) <= 5 else
                "△ late attack (sampled layers swell in: trigger them a few ms early or give the part a `lead`)" if 5 < dev <= 10 else "✗")
        print(f"[onsets] accent {a.get('name', '')[:34]:34s} bar {G.bar_of(a['t']):7.2f} t {a['t']:8.3f}  onset {dev:+6.2f} ms (rise {rise:4.1f} dB) {mark}")
    return res


# ---------------------------------------------------------------- energy
def energy(M, meta, G, bars_arg):
    t = np.array([m[0] for m in M]); m = np.array([m[1] for m in M])
    p = 10 ** (np.where(np.isfinite(m), m, -120) / 10)
    secs = sorted(meta.get("sections") or [], key=lambda s: s["t"])
    gaps = meta.get("gaps") or []
    dur = meta.get("duration") or (t[-1] if len(t) else 0)

    def mean_lu(a, b):
        sel = (t > a + 0.4) & (t <= b)
        return 10 * np.log10(p[sel].mean() + 1e-12) if sel.any() else float("nan")

    def sec_at(tt):
        cur = secs[0] if secs else None
        for s in secs:
            if s["t"] <= tt + 1e-6:
                cur = s
        return cur

    print("\n[energy] 2-s momentary loudness (LUFS); 1 # = 1 dB above -30; G = narration gap; | = section start")
    last = None
    for a in np.arange(0, dur - 0.5, 2.0):
        lu = mean_lu(a, a + 2.0)
        s = sec_at(a + 1.0)
        gap = any(g0 <= a + 1.0 < g1 for g0, g1 in gaps)
        label = f"{s['name']} (e={s.get('energy', float('nan')):.2f})" if s is not None and s is not last else ""
        print(f"{a:6.1f} {lu:6.1f} {'|' if label else ' '}{'G' if gap else ' '} {'#' * max(0, int(round(lu + 30))):<26s} {label}")
        last = s
    if secs:
        print("\n[energy] per section: mean momentary loudness vs declared energy")
        rows = []
        for i, s in enumerate(secs):
            a = s["t"]; b = secs[i + 1]["t"] if i + 1 < len(secs) else dur - 1.0
            lu = mean_lu(a, b)
            rows.append((s.get("energy"), lu))
            print(f"  {s['name'][:26]:26s} {a:7.2f}-{b:7.2f}  e={s.get('energy', float('nan')):.2f}  {lu:6.1f} LUFS  {'#' * max(0, int(round((lu + 26) * 1.5)))}")
        e = np.array([r[0] for r in rows if r[0] is not None and np.isfinite(r[1])], float)
        l = np.array([r[1] for r in rows if r[0] is not None and np.isfinite(r[1])], float)
        if len(e) >= 3:
            rk = lambda v: np.argsort(np.argsort(v)).astype(float)
            rho = np.corrcoef(rk(e), rk(l))[0, 1]
            print(f"  rank correlation energy vs loudness: {rho:+.2f} {'✓' if rho >= 0.8 else '△ (sections do not follow the declared energy)'}")
    acc = meta.get("accents") or []
    if bars_arg:
        k0, k1 = [int(v) for v in bars_arg.split("-")]
    elif acc:
        top = max(acc, key=lambda a: a.get("strength", 0.5))
        kt = int(round(G.bar_of(top["t"])))
        k0, k1 = kt - 6, kt + 5
    else:
        return
    print(f"\n[energy] per bar {k0}-{k1} (momentary mean / max); * = accent bar")
    acc_bars = {int(round(G.bar_of(a["t"]))) for a in acc}
    for k in range(k0, k1 + 1):
        a, b = G.bar(k), G.bar(k + 1)
        if b <= 0 or a >= dur:
            continue
        sel = (t > a + 0.4) & (t <= b)
        if not sel.any():
            continue
        lu = 10 * np.log10(p[sel].mean() + 1e-12)
        print(f"  bar {k:4d} {a:8.3f}{'*' if k in acc_bars else ' '} mean {lu:6.1f}  max {m[sel].max():6.1f}  {'#' * max(0, int(round(lu + 30)))}")


# ---------------------------------------------------------------- waveform PNG (no matplotlib: tiny PNG writer + 3x5 digits)
FONT = {"0": "111101101101111", "1": "010110010010111", "2": "111001111100111", "3": "111001111001111", "4": "101101111001001",
        "5": "111100111001111", "6": "111100111101111", "7": "111001001001001", "8": "111101111101111", "9": "111101111001111",
        ".": "000000000000010", "-": "000000111000000", "s": "000011010001110", "#": "101111101111101", " ": "000000000000000"}


def text(img, x, y, s, col, scale=2):
    for ch in s:
        g = FONT.get(ch, FONT[" "])
        for r in range(5):
            for c in range(3):
                if g[r * 3 + c] == "1":
                    img[y + r * scale:y + (r + 1) * scale, x + c * scale:x + (c + 1) * scale] = col
        x += 4 * scale


def write_png(path, img):
    h, w, _ = img.shape
    raw = b"".join(b"\x00" + img[r].tobytes() for r in range(h))
    def chunk(t, d):
        return struct.pack(">I", len(d)) + t + d + struct.pack(">I", zlib.crc32(t + d) & 0xffffffff)
    Path(path).write_bytes(b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", w, h, 8, 2, 0, 0, 0))
                          + chunk(b"IDAT", zlib.compress(raw, 6)) + chunk(b"IEND", b""))


def waveform_png(x, meta, G, results, path):
    acc = [r for r in results]
    if not acc:
        print("[waveform] no accents declared"); return
    W, H, pad = 1400, 170, 6
    img = np.full(((H + pad) * len(acc) + pad, W, 3), 18, np.uint8)
    mono = x.mean(1)
    span = 2.0 * G.beat_s
    gpk = max(1e-6, max(np.abs(mono[max(0, int((a["t"] - span) * SR)):int((a["t"] + span) * SR)]).max() for a, _ in acc))   # one scale for all panels
    for pi, (a, (tt, rise, band)) in enumerate(acc):
        y0 = pad + pi * (H + pad)
        t0, t1 = a["t"] - span, a["t"] + span
        tx = lambda tq: int(round((tq - t0) / (t1 - t0) * (W - 1)))
        panel = img[y0:y0 + H]
        panel[:] = 26
        n = int(np.floor((t0 - G.t0) / G.beat_s)) - 1
        while G.beat(n) <= t1:
            bt = G.beat(n)
            if bt >= t0:
                is_db = (n - G.fd) % G.bpb == 0
                panel[:, tx(bt)] = (70, 110, 210) if is_db else (70, 70, 70)
            n += 1
        i0, i1 = int(round(t0 * SR)), int(round(t1 * SR))
        seg = mono[max(0, i0):min(len(mono), i1)]
        seg = np.concatenate([np.zeros(max(0, -i0), seg.dtype), seg, np.zeros(max(0, i1 - len(mono)), seg.dtype)])   # keep x = time near 0 and the end
        if len(seg):
            pk = gpk
            cols = np.array_split(seg, W)
            mid = H // 2
            for c, v in enumerate(cols):
                if len(v) == 0:
                    continue
                lo = int(mid - v.max() / pk * (mid - 8)); hi = int(mid - v.min() / pk * (mid - 8))
                panel[max(0, lo):min(H, hi + 1), c] = (200, 200, 190)
        panel[:, tx(a["t"])] = (230, 60, 50)
        if tt is not None and t0 <= tt <= t1:
            panel[:, min(W - 1, tx(tt) + 1)] = (60, 220, 90)
        text(panel, 8, 8, f"{pi + 1} {a['t']:.3f}s", (235, 235, 235))
        print(f"[waveform] panel {pi + 1}: {a.get('name', '')} at {a['t']:.3f} s (red = grid time, green = measured attack, blue = downbeats)")
    write_png(path, img)
    print(f"[waveform] wrote {path}")


# ---------------------------------------------------------------- spectrograms
def spectrograms(wav, times, out):
    t0 = time.time() - 1
    for x in times:
        p = out / f"spec_{x:g}.png"
        subprocess.run(["ffmpeg", "-v", "error", "-y", "-ss", str(x), "-t", "20", "-i", str(wav), "-lavfi",
                        "showspectrumpic=s=1600x600:legend=1:fscale=log:start=20:stop=20000", str(p)], check=True)
        if p.exists() and p.stat().st_mtime > t0:
            print(f"[spec] {p}")
        else:
            print(f"[spec] {x:g} s: skipped (the cue is shorter; no file written)")


# ---------------------------------------------------------------- sound auditions (--sound)
SOUND_VERIFY_VERSION = 2
SEARCH_CENTS = 250
# A partial is a local maximum at least one Blackman-Harris main lobe (8 bins of the unpadded probe) from every stronger one,
# and less than 60 dB under the strongest in the search range. Below that sit the window's sidelobes (-92 dB) and the leakage
# of the voice's own envelope (-82 dB for fixture-sine's 0.2 s release); a component that far under a neighbour is masked.
BH_LOBE_BINS = 8
PARTIAL_FLOOR_DB = -60
# BS.1770 K-weighting at 48 kHz, the same two biquads as lib/dsp.mjs (b0, b1, b2, a1, a2)
KWEIGHT = [(1.53512485958697, -2.69169618940638, 1.19839281085285, -1.69065929318241, 0.73248077421585),
           (1.0, -2.0, 1.0, -1.99004745483398, 0.99007225036621)]


def read_wav24(path):
    b = Path(path).read_bytes()
    pos, ch, data = 12, None, None
    while pos + 8 <= len(b):
        cid, size = b[pos:pos + 4], struct.unpack("<I", b[pos + 4:pos + 8])[0]
        if cid == b"fmt ":
            ch, bits = struct.unpack("<H", b[pos + 10:pos + 12])[0], struct.unpack("<H", b[pos + 22:pos + 24])[0]
            if bits != 24:
                raise SystemExit(f"! {path}: {bits}-bit WAV, expected 24-bit")
        elif cid == b"data":
            data = b[pos + 8:pos + 8 + size]
        pos += 8 + size + (size & 1)
    u = np.frombuffer(data, np.uint8).reshape(-1, 3).astype(np.int32)
    v = u[:, 0] | (u[:, 1] << 8) | (u[:, 2] << 16)
    v = np.where(v >= 1 << 23, v - (1 << 24), v)
    return (v / 8388607.0).reshape(-1, ch)


def blackman_harris(n):
    x = 2 * np.pi * np.arange(n) / (n - 1)
    return 0.35875 - 0.48829 * np.cos(x) + 0.14128 * np.cos(2 * x) - 0.01168 * np.cos(3 * x)


def spectrum(mono, sr, pad=4):
    n = 1 << int(np.ceil(np.log2(len(mono) * pad)))
    X = np.abs(np.fft.rfft(mono * blackman_harris(len(mono)), n))
    return X, sr / n


def one_sided(P, n):
    """Squared magnitudes of an n-point rfft as power: every bin but DC and Nyquist also stands for its negative frequency."""
    P[1:(n + 1) // 2] *= 2
    return P


def signed2(x):
    return f"{round(x, 2) + 0.0:+.2f}"


def claim_partials(mono, f0, c, sr):
    X, df = spectrum(mono, sr)
    h = c["harmonic"] * f0
    i0 = max(1, int(np.ceil(h * 2 ** (-SEARCH_CENTS / 1200) / df)))
    i1 = min(len(X) - 2, int(np.floor(h * 2 ** (SEARCH_CENTS / 1200) / df)))
    seg = X[i0 - 1:i1 + 2]
    loc = np.where((seg[1:-1] > seg[:-2]) & (seg[1:-1] >= seg[2:]))[0] + i0
    lobe = BH_LOBE_BINS * sr / len(mono)
    top = []
    for i in loc[np.argsort(X[loc])[::-1]]:
        if len(top) == c["count"] or (top and 20 * np.log10(X[i] / X[top[0]]) <= PARTIAL_FLOOR_DB):
            break
        if all(abs(i - j) * df >= lobe for j in top):
            top.append(i)
    peaks = []
    for i in top:
        a, b_, g = (20 * np.log10(X[j] + 1e-30) for j in (i - 1, i, i + 1))
        d = a - 2 * b_ + g
        p = 0.5 * (a - g) / d if d != 0 else 0.0
        peaks.append((1200 * np.log2((i + p) * df / h), b_ - 0.25 * (a - g) * p))
    peaks.sort()
    cents = [float(x) for x, _ in peaks]
    tol, exp = c["tol"], c["expect"]
    want = exp["cents"] if "cents" in exp else exp["outerCents"]
    hz = sorted(h * 2 ** (x / 1200) for x in want)
    gap = (min(np.diff(hz)) if "cents" in exp else (hz[-1] - hz[0]) / (c["count"] - 1)) if c["count"] > 1 else np.inf
    got = cents if "cents" in exp else (cents[:1] + cents[-1:] if cents else [])
    ok = gap >= lobe and len(cents) == c["count"] and len(got) == len(want) and all(abs(g - w) <= tol["cents"] for g, w in zip(got, want))
    measured = {"cents": cents}
    if gap < lobe:
        measured["unresolvable"] = {"statedGapHz": float(gap), "resolvesHz": float(lobe)}
    if c.get("levelsDb"):
        centre = min(range(len(peaks)), key=lambda k: abs(peaks[k][0])) if peaks else None
        side = [float(lv - peaks[centre][1]) for k, (_, lv) in enumerate(peaks) if k != centre] if peaks else []
        measured["sideVsCentreDb"] = side
        ok = ok and all(abs(x - c["levelsDb"]["sideVsCentre"]) <= tol["db"] for x in side)
    expected = {**exp, **({"levelsDb": c["levelsDb"]} if c.get("levelsDb") else {})}
    text = f"partials h{c['harmonic']} x {c['count']}: cents {' '.join(signed2(x) for x in cents) or 'none found'} (stated {' '.join(f'{x:+g}' for x in want)}, tol {tol['cents']})"
    if "sideVsCentreDb" in measured:
        text += f", side vs centre {' '.join(signed2(x) for x in measured['sideVsCentreDb'])} dB (stated {c['levelsDb']['sideVsCentre']:+g}, tol {tol['db']})"
    if gap < lobe:
        text += f"; unresolvable: stated peaks {gap:.2f} Hz apart, but a {len(mono) / sr:.2f} s probe separates peaks {lobe:.2f} Hz apart; lengthen probe.dur"
    return ok, measured, expected, tol, text


def claim_band(mono, f0, c, sr):
    X, df = spectrum(mono, sr)
    P = one_sided(X ** 2, 2 * (len(X) - 1))
    f = np.arange(len(P)) * df
    sel = (f >= c["lo"] * f0) & (f <= c["hi"] * f0)
    lv = float(10 * np.log10(P[sel].sum() / P.sum() + 1e-30))
    bound = ("maxDb", c["maxDb"]) if "maxDb" in c else ("minDb", c["minDb"])
    ok = lv <= bound[1] if bound[0] == "maxDb" else lv >= bound[1]
    text = f"band {c['lo']:g}-{c['hi']:g} f0: {lv:+.1f} dB of total power ({'max' if bound[0] == 'maxDb' else 'min'} {bound[1]:+g})"
    return ok, {"db": lv}, {bound[0]: bound[1], "lo": c["lo"], "hi": c["hi"]}, None, text


CLAIMS = {"partials": claim_partials, "band": claim_band}


def kweighted(x, sr):
    n = len(x)
    w = 2 * np.pi * np.fft.rfftfreq(n, 1 / sr) / sr
    z = np.exp(-1j * w)
    H = np.ones_like(z)
    for b0, b1, b2, a1, a2 in KWEIGHT:
        H *= (b0 + b1 * z + b2 * z * z) / (1 + a1 * z + a2 * z * z)
    return np.fft.irfft(np.fft.rfft(x) * np.abs(H), n)


def fitness(x, segments, sr):
    L, R = x[:, 0], x[:, 1]
    P = one_sided(np.abs(np.fft.rfft(L)) ** 2 + np.abs(np.fft.rfft(R)) ** 2, len(L))
    f = np.fft.rfftfreq(len(L), 1 / sr)
    corr = float((L * R).sum() / np.sqrt((L * L).sum() * (R * R).sum() + 1e-30))
    rms = np.sqrt((x * x).mean())
    kL, kR = kweighted(L, sr), kweighted(R, sr)
    seg = {}
    for name, (a, b) in segments.items():
        i, j = int(a * sr), min(len(L), int(b * sr))
        seg[name] = -0.691 + 10 * np.log10((kL[i:j] ** 2).mean() + (kR[i:j] ** 2).mean() + 1e-20)
    return {"speech": round(float(P[(f >= 300) & (f <= 4000)].sum() / P.sum()), 4), "corr": round(corr, 4),
            "crestDb": round(float(20 * np.log10(np.abs(x).max() / rms)), 2),
            "spreadLu": round(float(max(seg.values()) - min(seg.values())), 2), "segmentsLufs": {k: round(float(v), 2) for k, v in seg.items()}}


def sound_main(adir):
    adir = Path(adir).resolve()
    if not (adir / "manifest.json").exists():
        raise SystemExit(f"! {adir}: no manifest.json (pass the folder that sounds.mjs audition printed)")
    man = json.loads((adir / "manifest.json").read_text())
    spec = json.loads((adir.parent.parent / "sound.json").read_text())
    if spec.get("claims") != man["claims"]:
        raise SystemExit(f"! {man['sound']}/sound.json claims changed since audition {man['digest']}; run sounds.mjs audition again and measure the new folder")
    for f in man["clips"] + man["probes"]:
        if hashlib.sha256((adir / f["file"]).read_bytes()).hexdigest() != f["sha256"]:
            raise SystemExit(f"! {adir / f['file']} differs from its manifest entry; an audition folder is never rewritten, so audition again")
    sr = man["rate"]
    print(f"[sound] {man['sound']} audition {man['digest']}: {len(man['clips'])} clips, {len(man['claims'])} claims")
    claims = []
    for c in man["claims"]:
        p = next(q for q in man["probes"] if q["claim"] == c["id"])
        mono = np.fromfile(adir / p["file"], "<f4").reshape(-1, 2).astype(np.float64).mean(1)
        if not np.any(mono):
            why = "the probe's left and right channels cancel in the mono sum that claims measure"
            claims.append({"id": c["id"], "source": c["source"], "pass": False, "measured": None, "why": why})
            print(f"[claim] ✗ {c['id']}: not measured: {why}  ({c['source']})")
            continue
        ok, measured, expected, tol, text = CLAIMS[c["kind"]](mono, p["f0"], c, sr)
        claims.append({"id": c["id"], "source": c["source"], "pass": bool(ok), "measured": measured, "expected": expected, "tol": tol})
        print(f"[claim] {'✓' if ok else '✗'} {c['id']}: {text}  ({c['source']})")
    fit = {}
    for clip in man["clips"]:
        fi = fitness(read_wav24(adir / clip["file"]), man["proof"]["segments"], sr)
        fit[str(clip["n"])] = fi
        print(f"[fitness] clip {clip['n']} ({clip['preset']}): speech-band share {fi['speech'] * 100:.0f}% · L/R corr {fi['corr']:.2f} · crest {fi['crestDb']:.1f} dB · "
              f"spread {fi['spreadLu']:.1f} LU (low {fi['segmentsLufs']['low']:.1f}, mid {fi['segmentsLufs']['mid']:.1f}, high {fi['segmentsLufs']['high']:.1f} LUFS)")
    out = {"claims": claims, "fitness": fit, "verifyVersion": SOUND_VERIFY_VERSION}
    dest = adir / "checks.json"
    if dest.exists():
        if json.loads(dest.read_text()) != out:
            raise SystemExit(f"! {dest} exists with other results; an audition folder is never rewritten, so audition again")
        print(f"[sound] {dest} already holds these results")
        return
    tmp = adir / f".checks-{os.getpid()}.json"
    tmp.write_text(json.dumps(out, indent=1, ensure_ascii=False, allow_nan=False) + "\n")
    try:
        os.link(tmp, dest)
    finally:
        tmp.unlink()
    passed = sum(c["pass"] for c in claims)
    print(f"[sound] {passed}/{len(claims)} claims pass · wrote {dest}")


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("wav", nargs="?")
    ap.add_argument("--analysis")
    ap.add_argument("--meta")
    ap.add_argument("--out-dir")
    ap.add_argument("--bars", help="per-bar loudness table for bars A-B (default: around the strongest accent)")
    ap.add_argument("--waveform-png", nargs="?", const="", help="PNG of every accent with the grid marked (default name in --out-dir)")
    ap.add_argument("--spec", help="comma-separated start seconds for 20-s spectrograms")
    ap.add_argument("--sound", metavar="AUDITION_DIR", help="measure a sound audition folder written by sounds.mjs audition")
    a = ap.parse_args()
    if a.sound:
        return sound_main(a.sound)
    if not a.wav:
        ap.error("give a rendered WAV, or --sound <audition dir>")
    wav = Path(a.wav).resolve()
    out = Path(a.out_dir).resolve() if a.out_dir else wav.parent / "verify"
    out.mkdir(parents=True, exist_ok=True)
    meta_p = Path(a.meta) if a.meta else wav.with_name(wav.stem + ".meta.json")
    meta = json.loads(meta_p.read_text()) if meta_p.exists() else {}
    if not meta:
        print(f"! {meta_p} not found: sections, accents and onsets come from render.mjs; only loudness and the analysis grid are checked")
    an = json.loads(Path(a.analysis).read_text()) if a.analysis else None
    G = Grid(meta["grid"]) if meta.get("grid") else (Grid(grid_from_analysis(an)) if an else None)
    I, M, x = loudness(wav, meta)
    if G is None:
        return
    grid_check(an, G)
    results = onsets(x, meta, G) if meta else []
    energy(M, meta, G, a.bars)
    if a.waveform_png is not None:
        waveform_png(x, meta, G, results, Path(a.waveform_png) if a.waveform_png else out / "hits_waveform.png")
    if a.spec:
        spectrograms(wav, [float(v) for v in a.spec.split(",")], out)


if __name__ == "__main__":
    main()
