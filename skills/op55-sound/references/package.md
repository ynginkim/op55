# Sound package format

The reference for one sound in the library. `lib/sounds.mjs` enforces every rule here and names the exact field when a package breaks one, so read its message rather than guessing.

## Contents

- Where sounds live
- Files
- sound.json
- voice.mjs
- Claims
- Commands
- Status and the gate
- In a score

## Where sounds live

`$OP55_SOUNDS`, else the .op55/sounds folder in the home directory. One folder per sound. The folder name is the id (`^[a-z0-9][a-z0-9-]*$`). The library is the user's own: their verdicts never go into the public repo. A worked example ships with resolve-op55-tools, in its scripts folder under examples/sounds/supersaw (authored files only, no verdicts).

## Files

| File | Written by | Holds |
| --- | --- | --- |
| `sound.json` | you | what the sound is, where every number comes from, presets, claims |
| `voice.mjs` | you | the synthesis code |
| `auditions/<digest>/` | `sounds.mjs audition` creates it, `verify.py --sound` adds `checks.json`; never rewritten | `manifest.json`, `clip-<n>.wav`, `probe-<claim>.f32`, `index.html`, `checks.json` |
| `verdicts.jsonl` | `sounds.mjs verdict` only, append-only | every verdict the user gave, verbatim |
| `state.md` | mz-mode, when waiting for a verdict | request, playbook, steps, audition digest, next action |

There is no stored status. Status is worked out from `verdicts.jsonl` and a fresh render every time.

## sound.json

```json
{
	"schema": 1,
	"title": "JP-8000 Super Saw (Szabo 2010)",
	"summary": "one or two sentences for the listing",
	"role": "lead",
	"register": [48, 84],
	"tags": ["bright", "detuned", "saw"],
	"sources": { "szabo2010": { "cite": "full citation", "url": "https://...", "note": "optional" } },
	"constants": {
		"offsets": { "value": [-0.11002313, -0.06288439, -0.01952356, 0, 0.01991221, 0.06216538, 0.10745242], "source": "szabo2010: Table 1 (p. 9)" },
		"release": { "value": 0.2, "guess": "no source gives it; long enough not to click, short enough for eighth notes at 120 BPM" }
	},
	"presets": { "os1-hphalf-w0": { "detune": 0.5, "mix": 0.6, "oversample": 1, "hpRatio": 0.5, "width": 0 } },
	"axes": ["oversample", "hpRatio", "width"],
	"defaults": { "pan": 0, "sends": { "plate": 0.1, "hall": 0.22, "delay": 0.1 } },
	"claims": [],
	"license": "code MIT (op55); numbers from the cited sources",
	"credit": null
}
```

- `role` is `lead`, `pad` or `bass`. It picks the proof phrase, so it is part of the approval. The phrases, each spread over the low, middle and high thirds of `register`:
  - `lead`: in each third, four notes 0.4 s apart rising in velocity (0.5 to 1), one short loud note and one long soft note. About 10 s.
  - `pad`: in each third, a held minor-seventh chord (3.5 s) at soft, middle and loud velocity, then one short loud and one short soft note. About 10.4 s.
  - `bass`: in each third, six short notes alternating the third's bottom and top, then one long soft note. About 9.6 s.
  - There is no one-shot role yet. A bell, hit or stinger is auditioned as a phrase: pick the nearest role and tell the user the clips are phrases, not single strikes. A one-shot role is an op55 change.
- `register` is the MIDI range the proof phrase covers. A cue may play only inside it.
- Every constant has `value` and exactly one of `source` (`"<sources key>: <table, section, page>"`) or `guess` (the reason). A number without one of them is not allowed.
- `presets`: 1 to 9 named, frozen value sets. A cue cannot change a value; another setting is another preset, heard separately.
- `axes`: at most 3 preset params that are listening choices (values the source leaves open).
- `credit` is a string when a source's license requires attribution in the delivered video, else `null`.

## voice.mjs

```js
export const api = 1;
export default function voice({ dsp, constants, params }) {
	return (note, rng) => {
		const n = Math.ceil((note.dur + 0.3) * dsp.SR), L = new Float32Array(n), R = new Float32Array(n);
		return [L, R];
	};
}
```

- `dsp` is frozen: `SR TAU mtof db clamp smooth blep SVF biquad butterHP noise` from op55's `lib/dsp.mjs`. `butterHP(x, fc)` and `biquad(x, b0, b1, b2, a1, a2)` filter a Float32Array in place, and `butterHP` assumes 48 kHz.
- `constants` are the `sound.json` values without provenance. `params` is the preset (plus a probe's `set` overrides in an audition).
- `note` is `{ midi, dur, vel }`. Return a Float32Array pair of equal length, at most `dur + 8` seconds. The engine places it, applies gain, pan and sends. A sound whose source states a longer decay (Chowning's 15 s bell) is cut at that length: tell the user, and do not claim the decay.
- `rng` is a seeded op55 stream (`r()`, `r.range`, `r.int`, `r.pick`, `r.chance`, `r.gauss`). Same note and stream, same samples.
- No `import`, `require`, `process`, `globalThis`, `Date`, `performance` or `Math.random` outside comments. The loader imports the exact bytes it hashed, so the voice cannot load other files.

## Claims

A claim states a property the source states, with the source's own numbers, and the probe that shows it. `verify.py --sound` is the only measuring code. A new kind is an op55 change.

```json
{ "id": "seven-partials-at-max", "kind": "partials", "source": "szabo2010: Table 1 (p. 9)",
  "probe": { "preset": "os1-hphalf-w0", "set": { "detune": 1 }, "midi": 72, "dur": 8 },
  "harmonic": 1, "count": 7, "expect": { "cents": [-201.79, -112.44, -34.13, 0, 34.13, 104.41, 176.69] }, "tol": { "cents": 1 } }
```

| Kind | Fields | Measures |
| --- | --- | --- |
| `partials` | `harmonic`, `count`, `expect: { cents: [...] }` or `{ outerCents: [lo, hi] }`, optional `levelsDb: { sideVsCentre }`, `tol: { cents, db? }` | the `count` strongest peaks within ±250 cents of `harmonic × f0` (long Blackman-Harris FFT, parabolic interpolation), in cents from `harmonic × f0`; with `levelsDb`, each side peak's level against the centre. A peak counts only if it is at least one main lobe (8 ÷ the probe's length in seconds, in Hz) from every stronger peak and less than 60 dB under the strongest; window sidelobes and envelope leakage sit below that. Stated peaks closer than one main lobe fail as unresolvable: lengthen `probe.dur` |
| `band` | `lo`, `hi` (multiples of f0), exactly one of `maxDb`, `minDb` | power in `[lo·f0, hi·f0]` relative to total, in dB |

Claims measure the probe's mono sum (left plus right). A probe whose channels cancel there fails, with that reason, and is not measured.

`probe`: `{ preset, set?, midi, dur (≤ 30 s), vel? }`. `set` may only override that preset's params, so a value a claim must hold fixed (a decay constant, a modulation index) has to be a preset param. Claim ids follow the id pattern (no dots).

- Non-integer spectra: for each component, name the integer harmonic nearest to it and state the offset in cents. Chowning's FM sidebands at a 1:1.4 ratio are measured this way.
- `levelsDb` holds one side-against-centre value. There is no kind yet for decay time, spectral centroid, or a general amplitude ratio. A source property that needs one stays unmeasured: say so in the report instead of inventing a proxy claim.

Measured for every clip as well (numbers, not taste): share of power in 300 to 4000 Hz over both channels, L/R correlation, crest factor, loudness of the low, middle and high thirds of the proof phrase.

## Commands

```sh
node "$S/sounds.mjs"                         # approved presets with their recipe pin
node "$S/sounds.mjs" --all [--json]          # every preset: status, why, next command
node "$S/sounds.mjs" new <id> [--from <id>]  # copies sound.json and voice.mjs only
node "$S/sounds.mjs" audition <id>           # proof clips and probes into auditions/<digest>/
python3 "$S/verify.py" --sound <library>/<id>/auditions/<digest>
node "$S/sounds.mjs" verdict <id> --audition <digest> --clip <n> --approve|--change|--reject --words "<the user's words>"
```

Exit codes: 0 done, 1 refused (the message says why and what to do), 2 usage.

- `audition` renders each preset's proof phrase twice and refuses if the two differ. Clips are loudness-matched to -20 LUFS. When a clip would then peak above -1 dBFS, every clip of that audition moves down to one lower target, so they stay matched and none clips; the output and the manifest's `levelLufs` give the target used, and each clip's peak. The digest covers every input and every render, so a changed sound gets a new folder. If an existing folder's files no longer match its manifest, it refuses; move that folder aside.
- `verify.py --sound` measures the claims recorded in the manifest and refuses if `sound.json` claims changed since the audition.
- `verdict --approve` refuses unless every claim passed in that audition's `checks.json`, the clip file is unchanged, and a fresh render of that preset in the current package rebuilds the clip file byte for byte, so the approval names exactly the samples the user heard. `--change` and `--reject` are always accepted. `--words` is required.

## Status and the gate

| Status | Means | Next |
| --- | --- | --- |
| approved | the latest verdict for this recipe and render is approve | use the pin in a score |
| change | the user asked for a change | revise per their words, audition again |
| rejected | the user rejected it | revise or drop it |
| stale | voice.mjs changed, values changed, or op55 or Node now renders it differently | audition again and ask again, or restore the approved files |
| unheard | no verdict for this recipe | audition |
| broken | the package does not parse, lint or import | fix it |

The recipe covers voice.mjs bytes, the id, role, register, constant values and preset values. Preset names, tags, prose, sources text, license and defaults are outside it: renaming or retagging keeps the approval. Verdict lines count only for the sound id they carry, so a copied folder starts unheard.

At render time the gate checks the pin, then the verdict log, then renders the proof (about 30 ms for a simple voice) and compares. Any failure stops the render before `compose()` with the reason and the next command. The gate keeps the workflow honest. It is not a sandbox: a score is local JavaScript.

## In a score

```js
export const ensemble = {
	lead: { sound: 'supersaw', preset: 'os2-hphalf-w0', recipe: '1a2b3c4d', pan: 0.05, sends: { hall: 0.25 } },
};
// events.lead = [{ t: bar(8), dur: BEAT * 0.45, midi: 69, vel: 0.9 }, ...]
```

- Copy `sound`, `preset` and `recipe` from `node "$S/sounds.mjs"`. A sound part takes only `sound`, `preset`, `recipe`, `pan`, `gain`, `sends`.
- Events are `{ t, dur, midi, vel? }` (vel defaults to 0.8) with `midi` inside the register.
- At part gain 1 the sound plays its proof phrase at -20 LUFS, the level the clips are matched to. An audition that lowered its target played the clips quieter, not differently. `mix`, `--stems`, `--mute` work as for any part.
- `music.meta.json` credits gain `{ part, sound, preset, recipe, render, approvedAt, title, license, credit, sources, constants }`.
