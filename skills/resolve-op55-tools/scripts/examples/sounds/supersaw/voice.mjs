// Roland JP-8000 Super Saw after Szabo (2010). Own code written from the thesis text.
// Seven naive saws -> weighted sum -> high-pass after the sum -> envelope. Level and detune laws come from sound.json.

export const api = 1;

// Monotone cubic Hermite (Fritsch-Carlson) through measured points. Passes through every point, never overshoots.
function monotoneCurve(xs, ys) {
  const n = xs.length;
  const h = [], d = [];
  for (let i = 0; i < n - 1; i++) { h.push(xs[i + 1] - xs[i]); d.push((ys[i + 1] - ys[i]) / h[i]); }
  const m = new Array(n);
  for (let i = 1; i < n - 1; i++) {
    if (d[i - 1] * d[i] <= 0) m[i] = 0;
    else {
      const w1 = 2 * h[i] + h[i - 1], w2 = h[i] + 2 * h[i - 1];
      m[i] = (w1 + w2) / (w1 / d[i - 1] + w2 / d[i]);
    }
  }
  const end = (h0, h1, d0, d1) => {
    let s = ((2 * h0 + h1) * d0 - h0 * d1) / (h0 + h1);
    if (Math.sign(s) !== Math.sign(d0)) s = 0;
    else if (Math.sign(d0) !== Math.sign(d1) && Math.abs(s) > 3 * Math.abs(d0)) s = 3 * d0;
    return s;
  };
  m[0] = end(h[0], h[1], d[0], d[1]);
  m[n - 1] = end(h[n - 2], h[n - 3], d[n - 2], d[n - 3]);
  return x => {
    if (x <= xs[0]) return ys[0];
    if (x >= xs[n - 1]) return ys[n - 1];
    let i = 0;
    while (x > xs[i + 1]) i++;
    const t = (x - xs[i]) / h[i], t2 = t * t, t3 = t2 * t;
    return (2 * t3 - 3 * t2 + 1) * ys[i] + (t3 - 2 * t2 + t) * h[i] * m[i]
      + (-2 * t3 + 3 * t2) * ys[i + 1] + (t3 - t2) * h[i] * m[i + 1];
  };
}

const horner = (coef, x) => coef.reduce((acc, c) => acc * x + c, 0);

const besselI0 = x => {
  let sum = 1, term = 1;
  for (let k = 1; k < 60; k++) { term *= (x / (2 * k)) * (x / (2 * k)); sum += term; if (term < 1e-14 * sum) break; }
  return sum;
};

// Linear-phase Kaiser low-pass for decimating by M. Length 2*K*M + 1, so the delay is a whole number of output samples.
function decimatorTaps(M, { cutoffHz, halfLength, kaiserBeta }, sr) {
  const c = halfLength * M, wc = 2 * Math.PI * cutoffHz / (sr * M), taps = new Float64Array(2 * c + 1);
  const b0 = besselI0(kaiserBeta);
  let sum = 0;
  for (let j = 0; j <= 2 * c; j++) {
    const m = j - c, r = m / c;
    const ideal = m === 0 ? wc / Math.PI : Math.sin(wc * m) / (Math.PI * m);
    taps[j] = ideal * besselI0(kaiserBeta * Math.sqrt(Math.max(0, 1 - r * r))) / b0;
    sum += taps[j];
  }
  for (let j = 0; j < taps.length; j++) taps[j] /= sum;
  return taps;
}

function decimate(x, M, n, taps) {
  const out = new Float32Array(n);
  if (M === 1) { for (let i = 0; i < n; i++) out[i] = x[i]; return out; }
  const c = (taps.length - 1) >> 1, N = x.length;
  for (let i = 0; i < n; i++) {
    const centre = i * M;
    const lo = Math.max(-c, -centre), hi = Math.min(c, N - 1 - centre);
    let s = 0;
    for (let m = lo; m <= hi; m++) s += taps[c + m] * x[centre + m];
    out[i] = s;
  }
  return out;
}

export default function voice({ dsp, constants, params }) {
  const { SR, mtof, butterHP } = dsp;
  const { offsets, detuneKnob, centreGain, sideGain, attack, release, outGain, hpOrder, decimator } = constants;
  const { detune, mix, hpRatio, oversample: M, width } = params;

  if (hpOrder !== 2) throw new Error('supersaw: dsp.butterHP is second order, hpOrder must be 2');
  if (!Number.isInteger(M) || M < 1 || M > 16) throw new Error('supersaw: oversample must be an integer in 1..16');
  if (width !== 0 && width !== 1) throw new Error('supersaw: width must be 0 or 1');
  if (!(detune >= 0 && detune <= 1 && mix >= 0 && mix <= 1 && hpRatio > 0)) throw new Error('supersaw: detune and mix must be in 0..1, hpRatio above 0');

  const knob = monotoneCurve(detuneKnob.midi.map(m => m / 127), detuneKnob.amount);
  const amount = knob(detune);
  const ratios = offsets.map(o => 1 + o * amount);
  const centre = offsets.indexOf(0);
  const gains = offsets.map((_, k) => (k === centre ? horner(centreGain, mix) : horner(sideGain, mix)));
  const taps = M > 1 ? decimatorTaps(M, decimator, SR) : null;
  const fs = SR * M;
  const nOsc = offsets.length;

  // One mono instance: seven free-running naive saws with random start phases, decimated to SR.
  function oscillators(f0, n, rng) {
    const ph = new Float64Array(nOsc), inc = new Float64Array(nOsc);
    for (let k = 0; k < nOsc; k++) { ph[k] = rng(); inc[k] = f0 * ratios[k] / fs; }
    const N = n * M, sum = new Float64Array(N);
    for (let i = 0; i < N; i++) {
      let s = 0;
      for (let k = 0; k < nOsc; k++) {
        s += gains[k] * (2 * ph[k] - 1);
        ph[k] += inc[k];
        if (ph[k] >= 1) ph[k] -= 1;
      }
      sum[i] = s;
    }
    return decimate(sum, M, n, taps);
  }

  return (note, rng) => {
    const f0 = mtof(note.midi), vel = note.vel ?? 1;
    const nHold = Math.round(note.dur * SR), n = nHold + Math.round(release * SR), nAtt = Math.max(1, Math.round(attack * SR));
    const nRel = n - nHold;

    const instance = () => {
      const x = oscillators(f0, n, rng);
      butterHP(x, hpRatio * f0);
      const g = outGain * vel;
      for (let i = 0; i < n; i++) {
        let e = i < nAtt ? i / nAtt : 1;
        if (i >= nHold) { const u = 1 - (i - nHold) / nRel; e *= u * u; }
        x[i] *= g * e;
      }
      return x;
    };

    const L = instance();
    const R = width === 1 ? instance() : L.slice();
    return [L, R];
  };
}
