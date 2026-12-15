// lib/sounds.mjs: the personal sound library ($OP55_SOUNDS, else ~/.op55/sounds) that mz-mode builds and cues play.
// A sound is one folder: sound.json and voice.mjs (authored), auditions/<digest>/ (evidence, never rewritten) and
// verdicts.jsonl (the user's verdicts, append-only). Approval is never stored. A preset is approved while the latest verdict
// on its current recipe and its current proof render is `approve`, so any change to the voice, its values, op55's DSP or
// Node that alters the samples takes it out of cues by itself. The engine reaches a voice only through loadApproved().
//
// Data shapes:
//   SoundSpec    parsed sound.json: { schema: 1, title, summary, role, register: [lo, hi], tags, sources, constants,
//                presets: { name: params } (1-9), axes (<= 3 param names), defaults: { pan, sends }, claims, license, credit }
//   Package      { id, dir, spec, voiceBytes }            the bytes hashed are the bytes imported
//   Recipe       { voice, spec, digest }                  sha256 hex; a score pins a prefix (>= 8 hex) of digest
//   Manifest     auditions/<digest>/manifest.json: { v, sound, digest, api, rate, levelLufs, proof, axes, clips, claims, probes }
//   VerdictLine  { v: 1, at, sound, preset, clip, audition, verdict, words, recipe, render, checks, fitness }
//   Status       { state: approved | change | rejected | stale | unheard | broken, changed?, line?, error? }
import { createHash } from 'node:crypto';
import { appendFileSync, copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, truncateSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { SR, TAU, mtof, db, clamp, smooth, blep, SVF, biquad, butterHP, noise, makeRng, getSeed, setSeed, blockPower, integrated, wav24 } from './dsp.mjs';
import { Mixer } from './instruments.mjs';

export const VOICE_API = 1;
export const VOICE_DSP = Object.freeze({ SR, TAU, mtof, db, clamp, smooth, blep, SVF, biquad, butterHP, noise });
// Audition clips are matched to this loudness and a cue part at gain 1 plays its preset at it, so the cue level is the heard level.
export const LEVEL_LUFS = -20;
// No audition clip peaks above this sample peak (dBFS); the margin covers peaks between samples on playback.
export const CLIP_CEILING_DB = -1;

const PROOF_SEED = 'maelzel-proof';
const MAX_TAIL_S = 8, MAX_PRESETS = 9, MAX_AXES = 3, MAX_AUDITION_S = 300;
const ID = /^[a-z0-9][a-z0-9-]*$/, PIN = /^[0-9a-f]{8,64}$/, DIGEST = /^[0-9a-f]{16}$/;
const FORBIDDEN = /\bimport\b|\brequire\b|\bprocess\b|\bglobalThis\b|\bDate\b|\bperformance\b|Math\.random/;
const LIST = 'node "$S/sounds.mjs"';
const S = t => Math.round(t * SR);
const r2 = x => Math.round(x * 100) / 100;
const isObj = v => v != null && typeof v === 'object' && !Array.isArray(v);

// The phrase every preset of a role is auditioned with and re-proven against at every cue render. Changing one re-opens every
// approval of that role (the render hash changes), so bump its id and say so in CHANGELOG.
const at = ([lo, hi], x) => Math.round(lo + x * (hi - lo));
const THIRDS = [[0, 1 / 3], [1 / 3, 2 / 3], [2 / 3, 1]];
const PROOF = {
  lead: {
    id: 'lead-1', span: 3.4,
    notes: reg => THIRDS.flatMap(([a, b], k) => {
      const t0 = k * 3.4, m = i => at(reg, a + (b - a) * i / 3);
      return [
        ...[0, 1, 2, 3].map(i => ({ t: t0 + i * 0.4, dur: 0.45, midi: m(i), vel: [0.5, 0.7, 0.85, 1][i] })),
        { t: t0 + 1.7, dur: 0.12, midi: m(2), vel: 1 },
        { t: t0 + 2.0, dur: 1.2, midi: m(1), vel: 0.35 },
      ];
    }),
  },
  pad: {
    id: 'pad-1', span: 3,
    notes: reg => [
      ...THIRDS.flatMap(([a], k) => [0, 3, 7, 10].map(i => at(reg, a) + i).filter(m => m <= reg[1])
        .map(midi => ({ t: k * 3, dur: 3.5, midi, vel: [0.4, 0.7, 1][k] }))),
      { t: 9.6, dur: 0.3, midi: at(reg, 0.5), vel: 1 },
      { t: 10.1, dur: 0.3, midi: at(reg, 0.1), vel: 0.4 },
    ],
  },
  bass: {
    id: 'bass-1', span: 3.2,
    notes: reg => THIRDS.flatMap(([a, b], k) => {
      const t0 = k * 3.2;
      return [
        ...Array.from({ length: 6 }, (_, i) => ({ t: t0 + i * 0.25, dur: 0.18, midi: at(reg, i % 2 ? b : a), vel: i % 2 ? 0.6 : 1 })),
        { t: t0 + 1.6, dur: 1.3, midi: at(reg, (a + b) / 2), vel: 0.4 },
      ];
    }),
  },
};
const proofOf = spec => {
  const p = PROOF[spec.role];
  return { id: p.id, notes: p.notes(spec.register), segments: { low: [0, p.span], mid: [p.span, 2 * p.span], high: [2 * p.span, 3 * p.span] } };
};

const STATUS = {
  approved: { why: s => `approved ${day(s.line)}: "${s.line.words}"`, next: (id, preset, pin) => `use it: { sound: '${id}', preset: '${preset}', recipe: '${pin}' }` },
  change: { why: s => `change requested ${day(s.line)}: "${s.line.words}"`, next: id => `revise it per the user's words, then ${LIST} audition ${id}` },
  rejected: { why: s => `rejected ${day(s.line)}: "${s.line.words}"`, next: id => `revise or drop it, then ${LIST} audition ${id}` },
  stale: {
    why: s => `stale: ${{ voice: 'voice.mjs changed', values: 'its values changed', render: 'op55 or Node renders it differently now (voice and values unchanged)' }[s.changed]} since the verdict of ${day(s.line)}: "${s.line.words}"`,
    next: id => `${LIST} audition ${id}, then ask the user again (or restore the approved voice.mjs and values)`,
  },
  unheard: { why: () => 'unheard: no verdict yet', next: id => `${LIST} audition ${id}` },
  broken: { why: s => `broken: ${s.error}`, next: id => `fix ${id}/sound.json or voice.mjs, then ${LIST} --all` },
};
const VERDICT_STATE = { approve: 'approved', change: 'change', reject: 'rejected' };
const day = line => String(line.at).slice(0, 10);

export const soundsRoot = () => resolve(process.env.OP55_SOUNDS || join(homedir(), '.op55', 'sounds'));
const sha256 = (...parts) => { const h = createHash('sha256'); for (const p of parts) h.update(p); return h.digest('hex'); };
const pcmHash = (L, R) => sha256(new Uint8Array(L.buffer, L.byteOffset, L.byteLength), new Uint8Array(R.buffer, R.byteOffset, R.byteLength));
const canonical = v => Array.isArray(v) ? `[${v.map(canonical).join(',')}]`
  : isObj(v) ? `{${Object.keys(v).sort().map(k => `${JSON.stringify(k)}:${canonical(v[k])}`).join(',')}}` : JSON.stringify(v);
const valuesOf = constants => Object.fromEntries(Object.entries(constants).map(([k, c]) => [k, c.value]));
const readJson = (file, what) => { try { return JSON.parse(readFileSync(file, 'utf8')); } catch (e) { throw new Error(`${what}: ${e.message}`); } };

// ---------------------------------------------------------------- package boundary

const SPEC_KEYS = ['schema', 'title', 'summary', 'role', 'register', 'tags', 'sources', 'constants', 'presets', 'axes', 'defaults', 'claims', 'license', 'credit'];
const SENDS = ['plate', 'hall', 'delay'];
const CLAIM_KINDS = {
  partials: (c, need) => {
    need(Number.isInteger(c.harmonic) && c.harmonic >= 1, 'harmonic: an integer >= 1');
    need(Number.isInteger(c.count) && c.count >= 1, 'count: an integer >= 1');
    const e = c.expect;
    need(isObj(e) && (Array.isArray(e.cents) ? !('outerCents' in e) && e.cents.length === c.count && e.cents.every(Number.isFinite)
      : Array.isArray(e.outerCents) && e.outerCents.length === 2 && e.outerCents.every(Number.isFinite)),
    'expect: { cents: [one per peak] } or { outerCents: [lo, hi] }');
    need(isObj(c.tol) && c.tol.cents > 0, 'tol.cents: a number > 0');
    if (c.levelsDb !== undefined) need(isObj(c.levelsDb) && Number.isFinite(c.levelsDb.sideVsCentre) && c.tol?.db > 0, 'levelsDb: { sideVsCentre } with tol.db > 0');
    return ['harmonic', 'count', 'expect', 'levelsDb', 'tol'];
  },
  band: (c, need) => {
    need(Number.isFinite(c.lo) && Number.isFinite(c.hi) && c.lo >= 0 && c.lo < c.hi, 'lo, hi: multiples of f0, 0 <= lo < hi');
    need(Number.isFinite(c.maxDb) !== Number.isFinite(c.minDb), 'exactly one of maxDb, minDb');
    return ['lo', 'hi', 'maxDb', 'minDb'];
  },
};

function parseSpec(raw, id) {
  const bad = [], need = (ok, msg) => { if (!ok) bad.push(msg); return ok; };
  if (!isObj(raw)) throw new Error(`${id}/sound.json: must be a JSON object`);
  const extra = Object.keys(raw).filter(k => !SPEC_KEYS.includes(k));
  need(!extra.length, `unknown fields ${extra.join(', ')} (fields: ${SPEC_KEYS.join(', ')})`);
  need(raw.schema === 1, 'schema: 1');
  need(typeof raw.title === 'string' && raw.title.trim(), 'title: a non-empty string');
  need(raw.summary === undefined || typeof raw.summary === 'string', 'summary: a string');
  need(Object.hasOwn(PROOF, raw.role), `role: one of ${Object.keys(PROOF).join(', ')}`);
  const reg = raw.register;
  need(Array.isArray(reg) && reg.length === 2 && reg.every(Number.isInteger) && reg[0] >= 0 && reg[0] < reg[1] && reg[1] <= 127, 'register: [lowMidi, highMidi], integers 0-127, low < high');
  need(raw.tags === undefined || (Array.isArray(raw.tags) && raw.tags.every(t => typeof t === 'string')), 'tags: an array of strings');
  const sources = isObj(raw.sources) ? raw.sources : (need(false, 'sources: { key: { cite, url, note? } }'), {});
  for (const [k, s] of Object.entries(sources)) need(ID.test(k) && isObj(s) && typeof s.cite === 'string' && s.cite.trim() && typeof s.url === 'string' && (s.note === undefined || typeof s.note === 'string'), `sources.${k}: { cite, url, note? }`);
  const cites = s => typeof s === 'string' && /^([a-z0-9][a-z0-9-]*): \S/.test(s) && Object.hasOwn(sources, s.split(':')[0]);
  const constants = isObj(raw.constants) ? raw.constants : (need(false, 'constants: { name: { value, source } | { value, guess } }'), {});
  for (const [k, c] of Object.entries(constants)) {
    need(isObj(c) && 'value' in c && ('source' in c) !== ('guess' in c), `constants.${k}: { value, source: "<key>: <locator>" } or { value, guess: "<reason>" }`);
    if (isObj(c) && 'source' in c) need(cites(c.source), `constants.${k}.source must start with a sources key and a locator ("<key>: <locator>")`);
    if (isObj(c) && 'guess' in c) need(typeof c.guess === 'string' && c.guess.trim(), `constants.${k}.guess: the reason, as a string`);
  }
  const presets = isObj(raw.presets) ? raw.presets : {};
  const names = Object.keys(presets);
  need(names.length >= 1 && names.length <= MAX_PRESETS, `presets: 1 to ${MAX_PRESETS} named parameter sets (has ${names.length})`);
  for (const [k, p] of Object.entries(presets)) {
    need(ID.test(k), `presets.${k}: name must match ${ID}`);
    need(isObj(p) && Object.values(p).every(v => Number.isFinite(v) || typeof v === 'string' || typeof v === 'boolean'), `presets.${k}: { param: number | string | boolean }`);
  }
  const params = new Set(Object.values(presets).flatMap(p => (isObj(p) ? Object.keys(p) : [])));
  need(raw.axes === undefined || (Array.isArray(raw.axes) && raw.axes.length <= MAX_AXES && raw.axes.every(a => params.has(a))), `axes: at most ${MAX_AXES} preset param names`);
  const d = raw.defaults;
  need(isObj(d) && Number.isFinite(d.pan) && d.pan >= -1 && d.pan <= 1 && isObj(d.sends) && Object.entries(d.sends).every(([k, v]) => SENDS.includes(k) && v >= 0),
    'defaults: { pan: -1..1, sends: { plate?, hall?, delay? } }');
  const claims = Array.isArray(raw.claims) ? raw.claims : (need(false, 'claims: an array'), []);
  const ids = new Set();
  claims.forEach((c, i) => {
    const at = `claims[${i}]${isObj(c) && typeof c.id === 'string' ? ` (${c.id})` : ''}`, sub = (ok, msg) => need(ok, `${at}.${msg}`);
    if (!need(isObj(c), `${at}: an object`)) return;
    sub(typeof c.id === 'string' && ID.test(c.id) && !ids.has(c.id), `id: unique, matching ${ID}`); ids.add(c.id);
    if (!sub(Object.hasOwn(CLAIM_KINDS, c.kind), `kind: one of ${Object.keys(CLAIM_KINDS).join(', ')}`)) return;
    sub(cites(c.source), 'source must start with a sources key and a locator ("<key>: <locator>")');
    const p = c.probe;
    if (sub(isObj(p) && Object.hasOwn(presets, p.preset), 'probe.preset: a preset name')) {
      sub(p.set === undefined || (isObj(p.set) && Object.keys(p.set).every(k => k in presets[p.preset])), 'probe.set: overrides of that preset\'s params only');
      sub(Number.isFinite(p.midi) && p.midi >= 0 && p.midi <= 127 && p.dur > 0 && p.dur <= 30 && (p.vel === undefined || (p.vel > 0 && p.vel <= 1)), 'probe: { preset, set?, midi 0-127, dur 0-30 s, vel? 0-1 }');
    }
    const fields = CLAIM_KINDS[c.kind](c, sub);
    const unknown = Object.keys(c).filter(k => !['id', 'kind', 'source', 'probe', 'note', ...fields].includes(k));
    sub(!unknown.length, `unknown fields ${unknown.join(', ')}`);
  });
  need(typeof raw.license === 'string' && raw.license.trim(), 'license: a non-empty string');
  need(raw.credit === null || (typeof raw.credit === 'string' && raw.credit.trim()), 'credit: a string or null');
  if (bad.length) throw new Error(`${id}/sound.json: ${bad.join('; ')}`);
  return { ...raw, summary: raw.summary ?? '', tags: raw.tags ?? [], axes: raw.axes ?? [] };
}

// Blanks comments so a comment may say "import" while code may not. Strings stay, so a forbidden word in a string still counts.
function stripComments(src) {
  let out = '', i = 0, q = null;
  while (i < src.length) {
    const c = src[i], d = src[i + 1];
    if (q) { out += c; i++; if (c === '\\' && i < src.length) out += src[i++]; else if (c === q) q = null; continue; }
    if (c === '"' || c === "'" || c === '`') { q = c; out += c; i++; continue; }
    if (c === '/' && d === '/') { while (i < src.length && src[i] !== '\n') i++; continue; }
    if (c === '/' && d === '*') { const j = src.indexOf('*/', i + 2), end = j < 0 ? src.length : j + 2; out += src.slice(i, end).replace(/[^\n]/g, ' '); i = end; continue; }
    out += c; i++;
  }
  return out;
}

function readPackage(id) {
  if (typeof id !== 'string' || !ID.test(id)) throw new Error(`sound id "${id}" must be a folder name matching ${ID}`);
  const dir = join(soundsRoot(), id);
  if (!existsSync(join(dir, 'sound.json'))) throw new Error(`sound "${id}" is not in the library (${soundsRoot()}); list it with ${LIST} --all`);
  if (!existsSync(join(dir, 'voice.mjs'))) throw new Error(`${id}/voice.mjs is missing`);
  const spec = parseSpec(readJson(join(dir, 'sound.json'), `${id}/sound.json`), id);
  const voiceBytes = readFileSync(join(dir, 'voice.mjs'));
  const code = stripComments(voiceBytes.toString('utf8')), hit = code.match(FORBIDDEN);
  if (hit) {
    const line = code.slice(0, hit.index).split('\n').length;
    throw new Error(`${id}/voice.mjs line ${line} uses \`${hit[0]}\`: a voice is one self-contained module with no imports, globals, clocks or Math.random; everything arrives as (dsp, constants, params) and the note's rng`);
  }
  return { id, dir, spec, voiceBytes };
}

// Imports the hashed bytes themselves, so an edit between hashing and importing cannot slip in, and a relative import cannot resolve.
async function loadVoice(pkg) {
  let mod;
  try { mod = await import('data:text/javascript;base64,' + pkg.voiceBytes.toString('base64')); } catch (e) { throw new Error(`${pkg.id}/voice.mjs does not load: ${e.message}`); }
  if (mod.api !== VOICE_API) throw new Error(`${pkg.id}/voice.mjs targets voice API ${mod.api}; this op55 speaks voice API ${VOICE_API}`);
  if (typeof mod.default !== 'function') throw new Error(`${pkg.id}/voice.mjs must export default function voice({ dsp, constants, params })`);
  return mod.default;
}

// Clones constants and params so a voice that mutates its inputs cannot change the recipe hashed after it ran.
function instantiate(pkg, factory, params) {
  const render = factory({ dsp: VOICE_DSP, constants: structuredClone(valuesOf(pkg.spec.constants)), params: structuredClone(params) });
  if (typeof render !== 'function') throw new Error(`${pkg.id}/voice.mjs: voice() must return (note, rng) => [L, R]`);
  return (note, rng) => {
    const out = render(note, rng), max = Math.ceil((note.dur + MAX_TAIL_S) * SR);
    if (!Array.isArray(out) || out.length !== 2 || !(out[0] instanceof Float32Array) || !(out[1] instanceof Float32Array) || out[0].length !== out[1].length)
      throw new Error(`${pkg.id}/voice.mjs: a note must return [L, R], two Float32Arrays of equal length`);
    if (out[0].length > max) throw new Error(`${pkg.id}/voice.mjs: a note of ${note.dur} s returned ${out[0].length} samples (at most dur + ${MAX_TAIL_S} s = ${max})`);
    for (const ch of out) for (let i = 0; i < ch.length; i++) if (!Number.isFinite(ch[i])) throw new Error(`${pkg.id}/voice.mjs: a note returned a non-finite sample`);
    return out;
  };
}

function recipeOf(pkg, params) {
  const s = pkg.spec, voice = sha256(pkg.voiceBytes);
  const spec = sha256(canonical({ api: VOICE_API, id: pkg.id, role: s.role, register: s.register, constants: valuesOf(s.constants), params }));
  return { voice, spec, digest: sha256(`${voice}:${spec}`) };
}

function withSeed(ns, fn) {
  const prev = getSeed();
  setSeed(ns);
  try { return fn(); } finally { setSeed(prev); }
}

// Mixes each note in as soon as it is rendered, for a proof and a cue alike, so a voice that reuses its output buffer sounds
// the same in both. Returns the sample after the note's end.
function placeNote(mx, stem, play, e, rng, gain, pan, sends) {
  const [L, R] = play({ midi: e.midi, dur: e.dur, vel: e.vel ?? 0.8 }, rng);
  mx.put(stem, S(e.t), L, R, gain, pan, sends);
  return S(e.t) + L.length;
}

function renderProof(pkg, factory, params) {
  const { notes } = proofOf(pkg.spec);
  return withSeed(PROOF_SEED, () => {
    const play = instantiate(pkg, factory, params);
    const mx = new Mixer(Math.max(...notes.map(e => S(e.t) + Math.ceil((e.dur + MAX_TAIL_S) * SR))));
    const end = Math.max(...notes.map((e, i) => placeNote(mx, 'proof', play, e, makeRng(`proof:${i}`), 1, 0, {})));
    const L = mx.L.slice(0, end), R = mx.R.slice(0, end);
    return { L, R, render: pcmHash(L, R), lufs: integrated(blockPower(L, R)) };
  });
}

function renderProbe(pkg, factory, claim) {
  const p = claim.probe, params = { ...pkg.spec.presets[p.preset], ...(p.set || {}) };
  const [L, R] = withSeed(PROOF_SEED, () => instantiate(pkg, factory, params)({ midi: p.midi, dur: p.dur, vel: p.vel ?? 0.8 }, makeRng(`probe:${claim.id}`)));
  const x = new Float32Array(L.length * 2);
  for (let i = 0; i < L.length; i++) { x[2 * i] = L[i]; x[2 * i + 1] = R[i]; }
  return { params, bytes: Buffer.from(x.buffer), frames: L.length };
}

const peakDb = pcm => { let m = 0; for (const ch of [pcm.L, pcm.R]) for (let i = 0; i < ch.length; i++) m = Math.max(m, Math.abs(ch[i])); return 20 * Math.log10(m); };
// The bytes of an audition clip: the proof phrase at `target` LUFS.
const clipWav = (pcm, target) => { const g = db(target - pcm.lufs); return wav24(pcm.L.map(v => v * g), pcm.R.map(v => v * g)); };

// ---------------------------------------------------------------- verdicts and status

function readVerdicts(pkg) {
  const file = join(pkg.dir, 'verdicts.jsonl');
  if (!existsSync(file)) return [];
  // Text after the last newline is a crash mid-append, never a verdict; recordVerdict drops it before it appends.
  const rows = readFileSync(file, 'utf8').split('\n').slice(0, -1), out = [];
  rows.forEach((row, i) => {
    if (!row.trim()) return;
    let line;
    try { line = JSON.parse(row); } catch { throw new Error(`${pkg.id}/verdicts.jsonl line ${i + 1} is not JSON; the log is append-only, so restore it rather than edit it`); }
    if (!(line?.v === 1 && VERDICT_STATE[line.verdict] && typeof line.preset === 'string' && typeof line.render === 'string' && typeof line.recipe?.digest === 'string' && typeof line.recipe.voice === 'string'))
      throw new Error(`${pkg.id}/verdicts.jsonl line ${i + 1} is not a verdict line`);
    if (line.sound === pkg.id) out.push(line);
  });
  return out;
}

// render === undefined: not rendered yet, so lines on this recipe are judged as if the render still matched.
function statusOf(lines, preset, recipe, render) {
  const same = lines.filter(l => l.recipe.digest === recipe.digest);
  const heard = render === undefined ? same : same.filter(l => l.render === render);
  if (heard.length) { const line = heard.at(-1); return { state: VERDICT_STATE[line.verdict], line }; }
  if (same.length) return { state: 'stale', changed: 'render', line: same.at(-1) };
  const prior = lines.findLast(l => l.verdict === 'approve' && l.preset === preset);
  if (prior) return { state: 'stale', changed: prior.recipe.voice !== recipe.voice ? 'voice' : 'values', line: prior };
  return { state: 'unheard' };
}

const hasApproval = (lines, recipe) => lines.some(l => l.recipe.digest === recipe.digest && l.verdict === 'approve');

// ---------------------------------------------------------------- the gate

const PART_FIELDS = ['sound', 'preset', 'recipe', 'pan', 'gain', 'sends'];

export async function loadApproved(name, part) {
  const where = `ensemble.${name}`;
  const sampledOnly = Object.keys(part).filter(k => !PART_FIELDS.includes(k));
  if (sampledOnly.length) throw new Error(`${where}: ${sampledOnly.join(', ')} ${sampledOnly.length > 1 ? 'are' : 'is'} not a field of a library sound part ({ sound, preset, recipe, pan?, gain?, sends? }); bank, drums, kit, transpose, bendRange and lead belong to sampled parts`);
  if (typeof part.sound !== 'string' || typeof part.preset !== 'string' || part.recipe === undefined)
    throw new Error(`${where}: a library sound part needs sound, preset and recipe, e.g. { sound: 'supersaw', preset: 'bright', recipe: '1a2b3c4d' }; approved pins: ${LIST}`);
  if (typeof part.recipe !== 'string' || !PIN.test(part.recipe)) throw new Error(`${where}: recipe "${part.recipe}" must be at least 8 lowercase hex characters of an approved recipe; approved pins: ${LIST}`);
  if (part.pan !== undefined && !(part.pan >= -1 && part.pan <= 1)) throw new Error(`${where}: pan must be -1..1`);
  if (part.gain !== undefined && !(part.gain >= 0)) throw new Error(`${where}: gain must be a number >= 0`);
  if (part.sends !== undefined && !(isObj(part.sends) && Object.entries(part.sends).every(([k, v]) => SENDS.includes(k) && v >= 0))) throw new Error(`${where}: sends must be { plate?, hall?, delay? }`);

  const pkg = readPackage(part.sound), params = pkg.spec.presets[part.preset];
  if (!params) throw new Error(`${where}: sound "${pkg.id}" has no preset "${part.preset}" (presets: ${Object.keys(pkg.spec.presets).join(', ')}); approved pins: ${LIST}`);
  const recipe = recipeOf(pkg, params), lines = readVerdicts(pkg);
  const refuse = (status, head) => new Error(`${where}: ${head ?? `sound "${pkg.id}" preset "${part.preset}" is not approved for use.`}\n  status: ${STATUS[status.state].why(status)}\n  next: ${STATUS[status.state].next(pkg.id, part.preset, recipe.digest.slice(0, 8))}; or pick an approved sound (${LIST})`);
  if (!recipe.digest.startsWith(part.recipe))
    throw refuse(statusOf(lines, part.preset, recipe), `recipe pin ${part.recipe} no longer matches sound "${pkg.id}" preset "${part.preset}" (now ${recipe.digest.slice(0, 8)}): the preset changed since the cue pinned it.`);
  if (!hasApproval(lines, recipe)) throw refuse(statusOf(lines, part.preset, recipe));
  const factory = await loadVoice(pkg), proof = renderProof(pkg, factory, params);
  const status = statusOf(lines, part.preset, recipe, proof.render);
  if (status.state !== 'approved') throw refuse(status);

  const note = instantiate(pkg, factory, params), [lo, hi] = pkg.spec.register, calib = db(LEVEL_LUFS - proof.lufs);
  const pan = part.pan ?? pkg.spec.defaults.pan, sends = part.sends ?? pkg.spec.defaults.sends;
  return {
    sound: pkg.id, preset: part.preset,
    credit: {
      part: name, sound: pkg.id, preset: part.preset, recipe: recipe.digest, render: proof.render, approvedAt: status.line.at,
      title: pkg.spec.title, license: pkg.spec.license, credit: pkg.spec.credit, sources: pkg.spec.sources, constants: pkg.spec.constants,
    },
    play(mx, events, gain) {
      events.forEach((e, i) => {
        const bad = !isObj(e) ? 'not an event'
          : Object.keys(e).some(k => !['t', 'dur', 'midi', 'vel'].includes(k)) ? `library sounds take note events { t, dur, midi, vel } only (got ${Object.keys(e).join(', ')})`
          : !(Number.isFinite(e.t) && e.t >= 0 && Number.isFinite(e.dur) && e.dur > 0 && Number.isFinite(e.midi)) ? 'a note needs t >= 0, dur > 0 and midi'
          : e.vel !== undefined && !(e.vel > 0 && e.vel <= 1) ? 'vel must be in (0, 1]'
          : e.midi < lo || e.midi > hi ? `midi ${e.midi} is outside the approved register ${lo}-${hi}; the user did not hear it there. Transpose the line, or widen the register and audition again` : null;
        if (bad) throw new Error(`${where}: event ${i} (t ${e?.t}): ${bad}`);
      });
      for (const e of events) placeNote(mx, name, note, e, makeRng(`${name}:${e.t.toFixed(6)}:${e.midi}`), gain * calib, pan, sends);
      return { notes: events.length };
    },
  };
}

// ---------------------------------------------------------------- listing

export async function listSounds({ all = false } = {}) {
  const root = soundsRoot();
  if (!existsSync(root)) return [];
  const ids = readdirSync(root, { withFileTypes: true }).filter(d => d.isDirectory() && ID.test(d.name) && existsSync(join(root, d.name, 'sound.json'))).map(d => d.name).sort();
  const rows = [];
  for (const id of ids) {
    const found = [];
    try {
      const pkg = readPackage(id), lines = readVerdicts(pkg);
      let factory = all ? await loadVoice(pkg) : null;
      for (const [preset, params] of Object.entries(pkg.spec.presets)) {
        const recipe = recipeOf(pkg, params);
        if (!all && !hasApproval(lines, recipe)) continue;
        let status = statusOf(lines, preset, recipe);
        if (lines.some(l => l.recipe.digest === recipe.digest)) {
          factory ??= await loadVoice(pkg);
          status = statusOf(lines, preset, recipe, renderProof(pkg, factory, params).render);
        }
        if (all || status.state === 'approved') found.push(entryOf(pkg, preset, recipe, status));
      }
    } catch (e) {
      if (all) rows.push({ sound: id, preset: null, status: 'broken', why: STATUS.broken.why({ error: e.message }), next: STATUS.broken.next(id) });
      continue;
    }
    rows.push(...found);
  }
  return rows;
}

function entryOf(pkg, preset, recipe, status) {
  const s = pkg.spec, pin = recipe.digest.slice(0, 8);
  return {
    sound: pkg.id, preset, status: status.state, ...(status.changed && { changed: status.changed }), why: STATUS[status.state].why(status),
    next: STATUS[status.state].next(pkg.id, preset, pin), recipe: recipe.digest, pin, title: s.title, summary: s.summary, role: s.role,
    register: s.register, tags: s.tags, license: s.license, credit: s.credit,
    ...(status.state === 'approved' && { approvedAt: status.line.at, words: status.line.words, fitness: status.line.fitness }),
  };
}

// ---------------------------------------------------------------- new, audition, verdict

const TEMPLATE_VOICE = `export const api = ${VOICE_API};

export default function voice({ dsp, constants, params }) {
  return ({ midi, dur, vel }, rng) => {
    const f = dsp.mtof(midi), n = Math.round((dur + constants.release) * dsp.SR), L = new Float32Array(n), ph = rng();
    for (let i = 0; i < n; i++) {
      const t = i / dsp.SR, env = Math.min(1, t / 0.005) * (t < dur ? 1 : Math.exp(-(t - dur) * 5 / constants.release));
      L[i] = params.level * vel * env * Math.sin(dsp.TAU * (f * t + ph));
    }
    return [L, L];
  };
}
`;

export function newSound(id, { from } = {}) {
  if (typeof id !== 'string' || !ID.test(id)) throw new Error(`sound id "${id}" must match ${ID}`);
  const dir = join(soundsRoot(), id);
  if (existsSync(dir)) throw new Error(`${dir} already exists; pick another id`);
  const src = from && join(soundsRoot(), from);
  if (from && !(ID.test(from) && existsSync(join(src, 'sound.json')) && existsSync(join(src, 'voice.mjs')))) throw new Error(`--from ${from}: no sound.json and voice.mjs in ${src}`);
  mkdirSync(dir, { recursive: true });
  if (src) for (const f of ['sound.json', 'voice.mjs']) copyFileSync(join(src, f), join(dir, f));
  else {
    writeFileSync(join(dir, 'sound.json'), JSON.stringify({
      schema: 1, title: id, summary: '', role: 'lead', register: [48, 84], tags: [], sources: {},
      constants: { release: { value: 0.2, guess: 'placeholder release time; replace with a sourced value or a stated reason' } },
      presets: { default: { level: 0.5 } }, axes: [], defaults: { pan: 0, sends: { hall: 0.2 } }, claims: [],
      license: 'state the license of this code and of each source it uses', credit: null,
    }, null, 2) + '\n');
    writeFileSync(join(dir, 'voice.mjs'), TEMPLATE_VOICE);
  }
  return { dir, files: ['sound.json', 'voice.mjs'] };
}

function folderMatches(adir, digest, id) {
  const file = join(adir, 'manifest.json');
  if (!existsSync(file)) return 'manifest.json is missing';
  const m = readJson(file, `${id} audition ${digest}`);
  if (m.digest !== digest || m.sound !== id) return 'manifest.json names another audition';
  for (const f of [...m.clips, ...m.probes]) if (!existsSync(join(adir, f.file)) || sha256(readFileSync(join(adir, f.file))) !== f.sha256) return `${f.file} differs from its manifest entry`;
  return null;
}

function indexHtml(id, clips) {
  const esc = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
  const axes = c => Object.entries(c.axes).map(([k, v]) => `${k} ${v}`).join(' · ');
  return `<!doctype html>
<html lang="ko"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${esc(id)}</title>
<style>body{font:16px/1.5 system-ui,sans-serif;max-width:40rem;margin:2rem auto;padding:0 1rem}li{margin:1.2rem 0}audio{display:block;width:100%;margin-top:.3rem}</style></head>
<body><h1>${esc(id)}</h1>
<ol>
${clips.map(c => `<li value="${c.n}"><b>${c.n}</b> ${esc(axes(c))}<audio controls preload="none" src="${c.file}"></audio></li>`).join('\n')}
</ol>
<p>판정은 대화창에 적어 주세요.</p>
</body></html>
`;
}

export async function auditionSound(id) {
  const pkg = readPackage(id), factory = await loadVoice(pkg), spec = pkg.spec, proof = proofOf(spec);
  const clips = Object.entries(spec.presets).map(([preset, params], i) => {
    const a = renderProof(pkg, factory, params), b = renderProof(pkg, factory, params);
    if (a.render !== b.render) throw new Error(`${id} preset "${preset}" is not deterministic: two renders of the proof phrase differ. A note must be a pure function of (note, rng), with no state kept between notes or renders`);
    if (!Number.isFinite(a.lufs)) throw new Error(`${id} preset "${preset}" renders the proof phrase as silence`);
    return { n: i + 1, preset, params, axes: Object.fromEntries(spec.axes.filter(k => k in params).map(k => [k, params[k]])), recipe: recipeOf(pkg, params),
      render: a.render, lufs: r2(a.lufs), seconds: r2(a.L.length / SR), file: `clip-${i + 1}.wav`, pcm: a, peak: peakDb(a) };
  });
  // One target for every clip keeps them loudness-matched: LEVEL_LUFS, lowered when a clip would otherwise peak above the ceiling.
  const target = Math.min(LEVEL_LUFS, ...clips.map(c => Math.floor((CLIP_CEILING_DB - c.peak + c.pcm.lufs) * 100) / 100));
  for (const c of clips) Object.assign(c, { gainDb: r2(target - c.pcm.lufs), peakDb: r2(c.peak + target - c.pcm.lufs) });
  const total = clips.reduce((s, c) => s + c.seconds, 0);
  if (total > MAX_AUDITION_S) throw new Error(`${id}: ${clips.length} clips last ${total.toFixed(0)} s; an audition is at most ${MAX_AUDITION_S} s of listening`);
  const probes = spec.claims.map(c => {
    const p = renderProbe(pkg, factory, c);
    return { claim: c.id, file: `probe-${c.id}.f32`, params: p.params, midi: c.probe.midi, dur: c.probe.dur, vel: c.probe.vel ?? 0.8, f0: mtof(c.probe.midi), frames: p.frames, sha256: sha256(p.bytes), bytes: p.bytes };
  });
  // Covers everything the folder holds, so identical inputs give the same folder and any change gives a new one.
  const digest = sha256(canonical({ api: VOICE_API, proof: proof.id, clips: clips.map(c => [c.recipe.digest, c.render]), claims: spec.claims, probes: probes.map(p => p.sha256) })).slice(0, 16);
  const adir = join(pkg.dir, 'auditions', digest);
  const reuse = () => {
    const why = folderMatches(adir, digest, id);
    if (why) throw new Error(`${adir} exists but ${why}; auditions are never rewritten, so move that folder aside and audition again`);
    return { dir: adir, digest, manifest: readJson(join(adir, 'manifest.json'), 'manifest.json'), reused: true };
  };
  if (existsSync(adir)) return reuse();

  const tmp = join(pkg.dir, 'auditions', `.tmp-${digest}-${process.pid}`);
  rmSync(tmp, { recursive: true, force: true });
  mkdirSync(tmp, { recursive: true });
  for (const c of clips) {
    const bytes = clipWav(c.pcm, target);
    writeFileSync(join(tmp, c.file), bytes);
    c.sha256 = sha256(bytes);
  }
  for (const p of probes) writeFileSync(join(tmp, p.file), p.bytes);
  const manifest = {
    v: 1, sound: id, digest, api: VOICE_API, rate: SR, levelLufs: target, proof, axes: spec.axes,
    clips: clips.map(({ pcm, peak, ...c }) => c), claims: spec.claims, probes: probes.map(({ bytes, ...p }) => p),
  };
  writeFileSync(join(tmp, 'manifest.json'), JSON.stringify(manifest, null, 1) + '\n');
  writeFileSync(join(tmp, 'index.html'), indexHtml(id, manifest.clips));
  try { renameSync(tmp, adir); } catch (e) {
    rmSync(tmp, { recursive: true, force: true });
    if (existsSync(adir)) return reuse();
    throw e;
  }
  return { dir: adir, digest, manifest, reused: false };
}

export async function recordVerdict(id, { audition, clip, verdict, words }) {
  if (!VERDICT_STATE[verdict]) throw new Error(`verdict must be one of ${Object.keys(VERDICT_STATE).join(', ')}`);
  if (typeof words !== 'string' || !words.trim()) throw new Error('--words is required: the user\'s own words, verbatim. Record only what the user wrote');
  if (typeof audition !== 'string' || !DIGEST.test(audition)) throw new Error(`--audition must be the 16-hex digest that audition printed`);
  const pkg = readPackage(id), adir = join(pkg.dir, 'auditions', audition);
  if (!existsSync(join(adir, 'manifest.json'))) throw new Error(`${id} has no audition ${audition} (${adir})`);
  const manifest = readJson(join(adir, 'manifest.json'), `${id} audition ${audition}`);
  if (manifest.sound !== id || manifest.digest !== audition) throw new Error(`${adir}/manifest.json belongs to another audition`);
  const c = manifest.clips.find(x => x.n === clip);
  if (!c) throw new Error(`audition ${audition} has clips 1-${manifest.clips.length}, not ${clip}`);
  const wav = join(adir, c.file), heard = existsSync(wav) ? readFileSync(wav) : null;
  if (!heard || sha256(heard) !== c.sha256) throw new Error(`${c.file} is not the file the user heard (its sha256 differs from the manifest); audition again and ask again`);

  let checks = null, fitness = null, report = null;
  if (existsSync(join(adir, 'checks.json'))) {
    report = readJson(join(adir, 'checks.json'), `${id} audition ${audition} checks.json`);
    checks = { passed: report.claims.filter(x => x.pass === true).length, total: report.claims.length };
    fitness = report.fitness?.[String(clip)] ?? null;
  }
  if (verdict === 'approve') {
    if (!report) throw new Error(`audition ${audition} has no checks.json; measure it first: python3 "$S/verify.py" --sound ${adir}`);
    const missing = manifest.claims.filter(k => !report.claims.some(x => x.id === k.id)).map(k => k.id);
    const failed = report.claims.filter(x => x.pass !== true).map(x => x.id);
    if (missing.length || failed.length) throw new Error(`an approval needs every claim measured and passing (${[...failed.map(f => `${f} fails`), ...missing.map(m => `${m} not measured`)].join(', ')}); fix the voice or the claim, audition again, and measure again`);
  }
  const preset = Object.entries(pkg.spec.presets).find(([, p]) => recipeOf(pkg, p).digest === c.recipe.digest);
  if (!preset) throw new Error(`clip ${clip} was rendered from a voice.mjs or values that ${id} no longer has (voice.mjs or sound.json changed since audition ${audition}); audition again and ask again`);
  const pcm = renderProof(pkg, await loadVoice(pkg), preset[1]), render = pcm.render;
  if (render !== c.render) throw new Error(`clip ${clip} no longer renders the same samples (op55 or Node changed since audition ${audition}); audition again and ask again`);
  // The binding: the file the user heard is, byte for byte, the clip this preset renders now. Manifest fields can only refuse.
  if (!(Number.isFinite(manifest.levelLufs) && clipWav(pcm, manifest.levelLufs).equals(heard)))
    throw new Error(`${c.file} is not what preset "${preset[0]}" renders now, so the user has not heard it; audition again and ask again`);

  const recipe = recipeOf(pkg, preset[1]);
  const line = { v: 1, at: new Date().toISOString(), sound: id, preset: preset[0], clip, audition, verdict, words, recipe, render, checks, fitness };
  const log = join(pkg.dir, 'verdicts.jsonl');
  if (existsSync(log)) { const b = readFileSync(log), keep = b.lastIndexOf(0x0a) + 1; if (keep < b.length) truncateSync(log, keep); }
  appendFileSync(log, JSON.stringify(line) + '\n');
  return { line, status: statusOf(readVerdicts(pkg), preset[0], recipe, render) };
}
