// Test fixture: a sine per note with an optional second harmonic. Nothing to import; everything arrives as arguments.
export const api = 1;

export default function voice({ dsp, constants, params }) {
  const { SR, TAU, clamp, smooth } = dsp;
  return ({ midi, dur, vel }, rng) => {
    const f = constants.a4 * Math.pow(2, (midi - 69) / 12), n = Math.round((dur + constants.release) * SR), ph = rng();
    const L = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      const t = i / SR, env = smooth(clamp(t / constants.attack, 0, 1)) * (t < dur ? 1 : 1 - smooth((t - dur) / constants.release));
      L[i] = params.level * vel * env * (Math.sin(TAU * (f * t + ph)) + params.h2 * Math.sin(2 * TAU * (f * t + ph)));
    }
    return [L, Float32Array.from(L)];
  };
}
