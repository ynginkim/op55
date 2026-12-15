// Behaviour of the sound library through the commands a user runs: sounds.mjs, verify.py --sound and render.mjs.
// tools/fixtures/sounds/ holds fixture-sine with a committed approving verdict. Tests that change a sound work on a copy.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { appendFileSync, cpSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const scripts = join(root, 'skills/resolve-op55-tools/scripts');
const FIXTURES = join(root, 'tools/fixtures/sounds');
const committed = JSON.parse(readFileSync(join(FIXTURES, 'fixture-sine/verdicts.jsonl'), 'utf8').trim());
const PIN = committed.recipe.digest.slice(0, 8);

const temps = [];
process.on('exit', () => { for (const d of temps) rmSync(d, { recursive: true, force: true }); });
const tempDir = prefix => { const d = mkdtempSync(join(tmpdir(), prefix)); temps.push(d); return d; };
function library() { const lib = tempDir('op55-sounds-'); cpSync(FIXTURES, lib, { recursive: true }); return lib; }

function run(cmd, args, lib) {
  const p = spawnSync(cmd, args, { encoding: 'utf8', env: { ...process.env, OP55_SOUNDS: lib }, timeout: 120000 });
  return { status: p.status, out: `${p.stdout || ''}${p.stderr || ''}` };
}
const sounds = (lib, ...args) => run(process.execPath, [join(scripts, 'sounds.mjs'), ...args], lib);
const measure = (lib, dir) => run('python3', [join(scripts, 'verify.py'), '--sound', dir], lib);
const listing = (lib, ...flags) => { const r = sounds(lib, ...flags, '--json'); assert.equal(r.status, 0, r.out); return JSON.parse(r.out); };
const statusOf = (lib, key) => listing(lib, '--all').find(r => `${r.sound}/${r.preset}` === key);
function audition(lib, id = 'fixture-sine') {
  const r = sounds(lib, 'audition', id);
  assert.equal(r.status, 0, r.out);
  const digest = r.out.match(/^audition ([0-9a-f]{16})$/m)[1];
  return { digest, dir: join(lib, id, 'auditions', digest), out: r.out };
}
const edit = (file, fn) => writeFileSync(file, fn(readFileSync(file, 'utf8')));
const editSpec = (lib, id, fn) => edit(join(lib, id, 'sound.json'), s => JSON.stringify(fn(JSON.parse(s)), null, 2));
const manifestOf = dir => JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8'));
function measured(lib, id) {
  const a = audition(lib, id), r = measure(lib, a.dir);
  assert.equal(r.status, 0, r.out);
  return { ...JSON.parse(readFileSync(join(a.dir, 'checks.json'), 'utf8')), out: r.out, digest: a.digest };
}

// fixture-sine's voice with the sample expression, the right channel or the output buffers swapped out.
const voice = ({ sample = 'params.level * vel * env * Math.sin(TAU * (f * t + ph))', right = 'L[i]', reuse = false } = {}) => `export const api = 1;
export default function voice({ dsp, constants, params }) {
  const { SR, TAU, clamp, smooth } = dsp, bufL = new Float32Array(${reuse ? '10 * SR' : 0}), bufR = new Float32Array(${reuse ? '10 * SR' : 0});
  return ({ midi, dur, vel }, rng) => {
    const f = constants.a4 * Math.pow(2, (midi - 69) / 12), n = Math.round((dur + constants.release) * SR), ph = rng();
    const L = ${reuse ? 'bufL.subarray(0, n)' : 'new Float32Array(n)'}, R = ${reuse ? 'bufR.subarray(0, n)' : 'new Float32Array(n)'};
    for (let i = 0; i < n; i++) {
      const t = i / SR, env = smooth(clamp(t / constants.attack, 0, 1)) * (t < dur ? 1 : 1 - smooth((t - dur) / constants.release));
      L[i] = ${sample};
      R[i] = ${right};
    }
    return [L, R];
  };
}
`;
function makeSound(lib, id, src, spec = s => s) {
  const r = sounds(lib, 'new', id, '--from', 'fixture-sine');
  assert.equal(r.status, 0, r.out);
  writeFileSync(join(lib, id, 'voice.mjs'), src);
  editSpec(lib, id, spec);
}

const LINE = [60, 64, 67, 72].map((midi, i) => ({ t: 0.5 + i * 0.4, dur: 0.35, midi, vel: 0.8 }));
function score({ part, events = LINE, composeThrows = false, compose = null, ensemble = { lead: part }, more = {} }) {
  return `export const grid = { bpm: 120, t0: 0.5, beatsPerBar: 4, firstDownbeat: 0 };
export const duration = 2.5;
export const seed = 'sounds-test';
export const space = {
  plate: { len: 0.03, rtLow: 0.03, rtMid: 0.03, rtHigh: 0.02, early: [], gain: 0.2 },
  hall: { len: 0.03, rtLow: 0.03, rtMid: 0.03, rtHigh: 0.02, early: [], gain: 0.2 },
  delay: { sixteenths: 1, fb: 0, lp: 2000, wet: 0 },
};
export const ensemble = ${JSON.stringify(ensemble)};
export async function compose() {
  ${composeThrows ? "throw new Error('compose ran');" : ''}
  ${compose ?? ''}
  return { events: ${JSON.stringify({ ...(ensemble.lead && { lead: events }), ...more })} };
}
`;
}
function render(lib, opts, args = []) {
  const dir = tempDir('op55-cue-'), file = join(dir, 'score.mjs'), wav = join(dir, 'music.wav'), meta = join(dir, 'music.meta.json');
  writeFileSync(file, score(opts));
  const r = run(process.execPath, [join(scripts, 'render.mjs'), '--score', file, '--out', wav, '--no-analysis', ...args], lib);
  return { ...r, dir, wav: existsSync(wav), meta: existsSync(meta) ? JSON.parse(readFileSync(meta, 'utf8')) : null };
}
const part = (over = {}) => ({ sound: 'fixture-sine', preset: 'pure', recipe: PIN, ...over });
function refused(r, ...expected) {
  assert.notEqual(r.status, 0, r.out);
  assert.equal(r.wav, false, 'no WAV is written');
  for (const e of expected) assert.ok(r.out.includes(e), `missing ${JSON.stringify(e)} in:\n${r.out}`);
}
function readWav24(file) {
  const b = readFileSync(file), n = (b.length - 44) / 6, L = new Float32Array(n), R = new Float32Array(n);
  for (let i = 0, o = 44; i < n; i++) for (const ch of [L, R]) { let v = b[o] | (b[o + 1] << 8) | (b[o + 2] << 16); if (v >= 1 << 23) v -= 1 << 24; ch[i] = v / 8388607; o += 3; }
  return [L, R];
}
const peak24 = file => Math.max(...readWav24(file).map(ch => ch.reduce((m, v) => Math.max(m, Math.abs(v)), 0)));

test('an approved preset renders in a cue, and music.meta.json describes and credits it', () => {
  const r = render(FIXTURES, { part: part({ pan: 0.1 }) }, ['--stems', 'lead']);
  assert.equal(r.status, 0, r.out);
  assert.match(r.out, /lead: 4 notes \(sound fixture-sine\/pure\)/);
  assert.ok(peak24(join(r.dir, 'stems/stem_lead.wav')) > 0.01, 'the lead stem carries the sound');
  assert.deepEqual(r.meta.ensemble.lead, { sound: 'fixture-sine', preset: 'pure', recipe: PIN });
  const c = r.meta.credits.find(x => x.part === 'lead');
  assert.equal(c.sound, 'fixture-sine');
  assert.equal(c.preset, 'pure');
  assert.equal(c.recipe, committed.recipe.digest);
  assert.equal(c.render, committed.render);
  assert.equal(c.approvedAt, committed.at);
  assert.equal(c.license, 'MIT, op55 test fixture.');
  assert.equal(c.sources.iso16.url, 'https://www.iso.org/standard/3601.html');
  assert.deepEqual(c.constants.a4, { value: 440, source: 'iso16: clause 1, A4 = 440 Hz' });
  assert.equal(typeof c.constants.release.guess, 'string');
});

test('compose() may still add sampled parts to ensemble, with or without a library sound part', () => {
  const add = "ensemble.strings = { bank: 'gm', preset: 'Slow Strings' };", more = { strings: [{ t: 0.5, dur: 1, midi: 60, vel: 0.7 }] };
  for (const [ensemble, credited] of [[{}, ['gm']], [{ lead: part() }, ['gm', 'fixture-sine']]]) {
    const r = render(FIXTURES, { ensemble, compose: add, more }, ['--mute', 'strings']);
    assert.equal(r.status, 0, r.out);
    assert.deepEqual(r.meta.credits.map(c => c.bank ?? c.sound), credited);
  }
});

test('a non-null credit is printed as credit required, and changing it keeps the approval', () => {
  const lib = library();
  editSpec(lib, 'fixture-sine', s => ({ ...s, credit: 'Sine by the op55 tests' }));
  const r = render(lib, { part: part() });
  assert.equal(r.status, 0, r.out);
  assert.match(r.out, /credit required: Sine by the op55 tests/);
});

test('the listing shows only approved presets; --all shows every preset with its status and next command', () => {
  const approved = listing(FIXTURES);
  assert.deepEqual(approved.map(r => [`${r.sound}/${r.preset}`, r.status, r.pin]), [['fixture-sine/pure', 'approved', PIN]]);
  assert.equal(approved[0].words, committed.words);
  const all = listing(FIXTURES, '--all');
  assert.deepEqual(all.map(r => [`${r.sound}/${r.preset}`, r.status]), [['fixture-sine/pure', 'approved'], ['fixture-sine/bright', 'unheard']]);
  assert.match(all[1].next, /sounds\.mjs" audition fixture-sine/);
});

test('render refuses a missing, short or wrong recipe pin before compose runs', () => {
  const { recipe, ...noPin } = part();
  refused(render(FIXTURES, { part: noPin, composeThrows: true }), 'needs sound, preset and recipe');
  refused(render(FIXTURES, { part: part({ recipe: PIN.slice(0, 6) }), composeThrows: true }), 'at least 8 lowercase hex');
  refused(render(FIXTURES, { part: part({ recipe: 'deadbeef' }), composeThrows: true }), 'recipe pin deadbeef no longer matches', `now ${PIN}`, 'sounds.mjs');
});

test('render refuses an unheard preset before compose runs', () => {
  const pin = statusOf(FIXTURES, 'fixture-sine/bright').pin;
  refused(render(FIXTURES, { part: part({ preset: 'bright', recipe: pin }), composeThrows: true }), 'preset "bright" is not approved for use', 'unheard: no verdict yet', 'audition fixture-sine');
});

test('a voice.mjs edit takes the preset out of cues, and restoring the bytes brings it back with no new verdict', () => {
  const lib = library(), file = join(lib, 'fixture-sine/voice.mjs'), original = readFileSync(file);
  appendFileSync(file, '\n// edited\n');
  refused(render(lib, { part: part() }), 'no longer matches', 'stale', 'voice.mjs changed');
  writeFileSync(file, original);
  assert.equal(render(lib, { part: part() }).status, 0);
});

test('a preset value edit takes it out of cues; renaming the preset does not', () => {
  const lib = library();
  editSpec(lib, 'fixture-sine', s => ({ ...s, presets: { ...s.presets, pure: { ...s.presets.pure, level: 0.4 } } }));
  refused(render(lib, { part: part() }), 'stale', 'its values changed');
  const renamed = library();
  editSpec(renamed, 'fixture-sine', s => ({ ...s, presets: { clean: s.presets.pure, bright: s.presets.bright }, claims: s.claims.map(c => ({ ...c, probe: { ...c.probe, preset: 'clean' } })) }));
  const r = render(renamed, { part: part({ preset: 'clean' }) });
  assert.equal(r.status, 0, r.out);
});

test('render refuses a preset whose proof render no longer matches the approved samples', () => {
  const lib = library();
  edit(join(lib, 'fixture-sine/verdicts.jsonl'), s => s.replace(committed.render, '0'.repeat(64)));
  refused(render(lib, { part: part() }), 'stale', 'renders it differently now');
});

test('render refuses notes outside the register and events that are not notes', () => {
  refused(render(FIXTURES, { part: part(), events: [{ t: 0.5, dur: 0.3, midi: 90, vel: 0.8 }] }), 'midi 90 is outside the approved register 48-84');
  refused(render(FIXTURES, { part: part(), events: [{ t: 0.5, cc: 'expression', value: 0.5 }] }), 'note events { t, dur, midi, vel } only');
});

test('render refuses sampled-only fields on a library part', () => {
  refused(render(FIXTURES, { part: part({ transpose: 2 }), composeThrows: true }), 'transpose is not a field of a library sound part');
  refused(render(FIXTURES, { part: part({ bank: 'gm' }), composeThrows: true }), 'bank is not a field of a library sound part');
});

test('the synth registry and default mix are frozen, so a score cannot register a renderer', async () => {
  const instruments = pathToFileURL(join(scripts, 'lib/instruments.mjs')).href;
  const { INSTRUMENTS, DEFAULT_MIX } = await import(instruments);
  assert.throws(() => { INSTRUMENTS.lead = () => {}; }, TypeError);
  assert.throws(() => { DEFAULT_MIX.lead = 1; }, TypeError);
  const r = render(FIXTURES, { part: part(), compose: `const { INSTRUMENTS } = await import(${JSON.stringify(instruments)}); INSTRUMENTS.evil = () => {};` });
  refused(r, 'TypeError');
});

test('a copied folder does not carry approval: cp -R and new --from both start unheard', () => {
  const lib = library();
  cpSync(join(lib, 'fixture-sine'), join(lib, 'copy-sine'), { recursive: true });
  assert.deepEqual(listing(lib, '--all').filter(r => r.sound === 'copy-sine').map(r => r.status), ['unheard', 'unheard']);
  refused(render(lib, { part: part({ sound: 'copy-sine' }) }), 'no longer matches');
  refused(render(lib, { part: part({ sound: 'copy-sine', recipe: statusOf(lib, 'copy-sine/pure').pin }) }), 'unheard');

  audition(lib);
  const r = sounds(lib, 'new', 'fork-sine', '--from', 'fixture-sine');
  assert.equal(r.status, 0, r.out);
  assert.deepEqual(readdirSync(join(lib, 'fork-sine')).sort(), ['sound.json', 'voice.mjs']);
  for (const f of ['sound.json', 'voice.mjs']) assert.deepEqual(readFileSync(join(lib, 'fork-sine', f)), readFileSync(join(lib, 'fixture-sine', f)));
  assert.equal(statusOf(lib, 'fork-sine/pure').status, 'unheard');
  assert.notEqual(sounds(lib, 'new', 'fixture-sine').status, 0, 'new never overwrites a sound');
  assert.equal(sounds(lib, 'new', 'blank').status, 0);
  assert.equal(statusOf(lib, 'blank/default').status, 'unheard', 'the template parses, lints and loads');
});

test('the voice lint ignores import in a comment and refuses imports, clocks and Math.random in code', () => {
  const lib = library(), file = join(lib, 'fixture-sine/voice.mjs'), original = readFileSync(file, 'utf8');
  assert.match(original, /\/\/.*\bimport\b/, 'the fixture voice mentions import in a comment');
  assert.equal(statusOf(lib, 'fixture-sine/pure').status, 'approved');
  for (const [code, token] of [["import { readFileSync } from 'node:fs';", 'import'], ['const t0 = Date.now();', 'Date'], ['const r0 = Math.random();', 'Math.random']]) {
    writeFileSync(file, `${code}\n${original}`);
    const broken = listing(lib, '--all').find(r => r.sound === 'fixture-sine');
    assert.equal(broken.status, 'broken');
    assert.match(broken.why, new RegExp(`line 1 uses \`${token.replace('.', '\\.')}\``));
  }
});

test('a voice for another voice API is refused before it runs', () => {
  const lib = library();
  edit(join(lib, 'fixture-sine/voice.mjs'), s => s.replace('export const api = 1;', 'export const api = 2;'));
  const r = sounds(lib, 'audition', 'fixture-sine');
  assert.equal(r.status, 1);
  assert.match(r.out, /targets voice API 2; this op55 speaks voice API 1/);
});

test('audition refuses a nondeterministic voice, more than nine presets and more than three axes', () => {
  const lib = library();
  edit(join(lib, 'fixture-sine/voice.mjs'), s => s.replace('export const api = 1;', 'export const api = 1;\nlet calls = 0;').replace('return [L, Float32Array.from(L)];', 'L[n - 1] += ++calls * 1e-3;\n    return [L, Float32Array.from(L)];'));
  let r = sounds(lib, 'audition', 'fixture-sine');
  assert.equal(r.status, 1);
  assert.match(r.out, /not deterministic/);

  const many = library();
  editSpec(many, 'fixture-sine', s => ({ ...s, presets: Object.fromEntries(Array.from({ length: 10 }, (_, i) => [`p${i}`, { level: 0.5, h2: i / 10 }])), claims: [] }));
  r = sounds(many, 'audition', 'fixture-sine');
  assert.equal(r.status, 1);
  assert.match(r.out, /presets: 1 to 9 named parameter sets \(has 10\)/);

  const axes = library();
  editSpec(axes, 'fixture-sine', s => ({ ...s, presets: { pure: { level: 0.5, h2: 0, a: 1, b: 1, c: 1 } }, axes: ['h2', 'a', 'b', 'c'] }));
  r = sounds(axes, 'audition', 'fixture-sine');
  assert.equal(r.status, 1);
  assert.match(r.out, /axes: at most 3/);
});

test('a voice that reuses its output buffer auditions the same samples as one that does not', () => {
  const lib = library();
  makeSound(lib, 'fresh-sine', voice());
  makeSound(lib, 'reuse-sine', voice({ reuse: true }));
  const clips = id => manifestOf(audition(lib, id).dir).clips.map(c => [c.render, c.sha256]);
  assert.deepEqual(clips('reuse-sine'), clips('fresh-sine'));
});

test('audition lowers one shared loudness target so that no clip peaks above -1 dBFS', async () => {
  const lib = library();
  makeSound(lib, 'click', voice({ sample: 'params.click ? (t < 0.001 ? params.level * vel : 0) : params.level * vel * env * Math.sin(TAU * (f * t + ph))' }),
    s => ({ ...s, presets: { sine: { level: 0.5, click: 0 }, click: { level: 0.5, click: 1 } }, axes: ['click'], claims: [] }));
  const a = audition(lib, 'click'), m = manifestOf(a.dir);
  assert.ok(m.levelLufs < -20, `a 1 ms click cannot reach -20 LUFS below -1 dBFS, yet the target is ${m.levelLufs}`);
  assert.match(a.out, new RegExp(`matched to ${m.levelLufs} LUFS`));
  const { blockPower, integrated } = await import(pathToFileURL(join(scripts, 'lib/dsp.mjs')).href);
  for (const c of m.clips) {
    const lufs = integrated(blockPower(...readWav24(join(a.dir, c.file))));
    assert.ok(Math.abs(lufs - m.levelLufs) < 0.05, `clip ${c.n} plays at ${lufs.toFixed(2)} LUFS, not the shared ${m.levelLufs}`);
  }
  const peaks = m.clips.map(c => 20 * Math.log10(peak24(join(a.dir, c.file))));
  assert.ok(Math.max(...peaks) <= -1 + 1e-3 && Math.max(...peaks) > -1.1, `the loudest clip peaks just under -1 dBFS: ${peaks}`);
});

test('audition, measure and approve: verify.py --sound writes the claims, and verdict binds to the clip the user heard', () => {
  const lib = library(), a = audition(lib);
  const again = audition(lib);
  assert.equal(again.digest, a.digest, 'the same inputs give the same audition folder');
  assert.match(again.out, /existing audition reused/);
  const html = readFileSync(join(a.dir, 'index.html'), 'utf8');
  assert.equal((html.match(/<audio /g) || []).length, 2);
  assert.match(html, /판정은 대화창에 적어 주세요/);

  const words = '2번이 더 밝아서 좋아요.';
  let r = sounds(lib, 'verdict', 'fixture-sine', '--audition', a.digest, '--clip', '2', '--approve', '--words', words);
  assert.equal(r.status, 1);
  assert.match(r.out, /no checks\.json/);

  r = measure(lib, a.dir);
  assert.equal(r.status, 0, r.out);
  const checks = JSON.parse(readFileSync(join(a.dir, 'checks.json'), 'utf8'));
  assert.deepEqual(checks.claims.map(c => [c.id, c.pass]), [['a4-in-tune', true], ['nothing-below-f0', true]]);
  assert.ok(Math.abs(checks.claims[0].measured.cents[0]) < 0.05, `a 440 Hz sine measures 0 cents: ${checks.claims[0].measured.cents}`);
  assert.ok(checks.claims[1].measured.db < -40);
  assert.deepEqual(Object.keys(checks.fitness), ['1', '2']);
  assert.equal(measure(lib, a.dir).status, 0, 'measuring again leaves checks.json as it is');

  r = sounds(lib, 'verdict', 'fixture-sine', '--audition', a.digest, '--clip', '2', '--approve');
  assert.equal(r.status, 1);
  assert.match(r.out, /--words is required/);

  const clip2 = join(a.dir, 'clip-2.wav'), heard = readFileSync(clip2);
  writeFileSync(clip2, readFileSync(join(a.dir, 'clip-1.wav')));
  r = sounds(lib, 'verdict', 'fixture-sine', '--audition', a.digest, '--clip', '2', '--approve', '--words', words);
  assert.equal(r.status, 1);
  assert.match(r.out, /clip-2\.wav is not the file the user heard/);
  writeFileSync(clip2, heard);

  const voice = join(lib, 'fixture-sine/voice.mjs'), original = readFileSync(voice);
  appendFileSync(voice, '\n// edited after the audition\n');
  r = sounds(lib, 'verdict', 'fixture-sine', '--audition', a.digest, '--clip', '2', '--approve', '--words', words);
  assert.equal(r.status, 1);
  assert.match(r.out, /no longer has/);
  writeFileSync(voice, original);

  r = sounds(lib, 'verdict', 'fixture-sine', '--audition', a.digest, '--clip', '2', '--approve', '--words', words);
  assert.equal(r.status, 0, r.out);
  r = sounds(lib, 'verdict', 'fixture-sine', '--audition', a.digest, '--clip', '2', '--approve', '--words', words);
  assert.equal(r.status, 0, 'recording the same verdict again is accepted');
  const lines = readFileSync(join(lib, 'fixture-sine/verdicts.jsonl'), 'utf8').trim().split('\n').map(l => JSON.parse(l));
  assert.equal(lines.at(-1).words, words, 'the words are stored verbatim');
  assert.deepEqual(lines.at(-1).checks, { passed: 2, total: 2 });
  assert.deepEqual(listing(lib).map(x => `${x.sound}/${x.preset}`), ['fixture-sine/pure', 'fixture-sine/bright']);
  assert.equal(render(lib, { part: part({ preset: 'bright', recipe: statusOf(lib, 'fixture-sine/bright').pin }) }).status, 0);
});

test('verdict binds to the clip file itself: a manifest pointed at an unheard render cannot approve it', () => {
  const lib = library(), heard = audition(lib);
  assert.equal(measure(lib, heard.dir).status, 0);
  edit(join(lib, 'fixture-sine/voice.mjs'), s => s.replace('params.h2 * Math.sin(2 * TAU', 'params.h2 * Math.sin(3 * TAU'));
  const unheard = manifestOf(audition(lib).dir).clips[1], m = manifestOf(heard.dir);
  Object.assign(m.clips[1], { recipe: unheard.recipe, render: unheard.render });
  writeFileSync(join(heard.dir, 'manifest.json'), JSON.stringify(m));
  const r = sounds(lib, 'verdict', 'fixture-sine', '--audition', heard.digest, '--clip', '2', '--approve', '--words', '2번 좋아요.');
  assert.equal(r.status, 1, r.out);
  assert.match(r.out, /clip-2\.wav is not what preset "bright" renders now/);
  assert.equal(statusOf(lib, 'fixture-sine/bright').status, 'unheard');
});

test('verdict refuses a clip whose proof no longer renders the samples in the manifest', () => {
  const lib = library(), a = audition(lib);
  assert.equal(measure(lib, a.dir).status, 0);
  const file = join(a.dir, 'manifest.json'), m = JSON.parse(readFileSync(file, 'utf8'));
  m.clips[1].render = '0'.repeat(64);
  writeFileSync(file, JSON.stringify(m));
  const r = sounds(lib, 'verdict', 'fixture-sine', '--audition', a.digest, '--clip', '2', '--change', '--words', '조금 더 부드럽게요.');
  assert.equal(r.status, 1);
  assert.match(r.out, /no longer renders the same samples/);
});

test('a failing claim blocks an approval but not a reject, and the reject withdraws the earlier approval', () => {
  const lib = library();
  editSpec(lib, 'fixture-sine', s => ({ ...s, claims: s.claims.map(c => (c.id === 'a4-in-tune' ? { ...c, expect: { cents: [10] } } : c)) }));
  const a = audition(lib);
  const r0 = measure(lib, a.dir);
  assert.equal(r0.status, 0, r0.out);
  assert.match(r0.out, /✗ a4-in-tune/);
  let r = sounds(lib, 'verdict', 'fixture-sine', '--audition', a.digest, '--clip', '1', '--approve', '--words', '좋아요.');
  assert.equal(r.status, 1);
  assert.match(r.out, /a4-in-tune fails/);
  assert.equal(statusOf(lib, 'fixture-sine/pure').status, 'approved', 'the committed approval still stands');
  r = sounds(lib, 'verdict', 'fixture-sine', '--audition', a.digest, '--clip', '1', '--reject', '--words', '소리가 너무 밋밋해요.');
  assert.equal(r.status, 0, r.out);
  assert.equal(statusOf(lib, 'fixture-sine/pure').status, 'rejected');
  refused(render(lib, { part: part() }), 'rejected', '소리가 너무 밋밋해요.');
});

test('band power counts DC once and other bins for both sides: 1 + sin puts -1.76 dB below f0', () => {
  const lib = library();
  makeSound(lib, 'dc-sine', voice({ sample: '0.3 * (1 + Math.sin(TAU * f * t))' }), s => ({ ...s, claims: [{ ...s.claims[1], id: 'dc-share', maxDb: -1.7 }] }));
  const { claims: [c], out } = measured(lib, 'dc-sine');
  assert.ok(Math.abs(c.measured.db - 10 * Math.log10(2 / 3)) < 0.005, `DC holds 2/3 of the power, measured ${c.measured.db} dB`);
  assert.equal(c.pass, true, out);
});

test('fitness measures each channel: an inverted right channel writes valid JSON with the same speech share', () => {
  const lib = library();
  makeSound(lib, 'mono-sine', voice());
  makeSound(lib, 'wide-sine', voice({ right: '-L[i]' }));
  const mono = measured(lib, 'mono-sine'), wide = measured(lib, 'wide-sine');
  assert.equal(wide.fitness['1'].speech, mono.fitness['1'].speech);
  assert.equal(wide.fitness['1'].corr, -1);
  assert.deepEqual(wide.claims.map(c => [c.pass, c.measured]), [[false, null], [false, null]]);
  assert.match(wide.out, /channels cancel in the mono sum that claims measure/);
  const r = sounds(lib, 'verdict', 'wide-sine', '--audition', wide.digest, '--clip', '1', '--change', '--words', '조금 더 좁게요.');
  assert.equal(r.status, 0, r.out);
});

test('claims compare the measured value before rounding: +0.004 cents fails a 0.001-cent tolerance', () => {
  const lib = library();
  editSpec(lib, 'fixture-sine', s => ({ ...s, constants: { ...s.constants, a4: { ...s.constants.a4, value: 440 * 2 ** (0.004 / 1200) } }, claims: [{ ...s.claims[0], tol: { cents: 0.001 } }] }));
  const { claims: [c] } = measured(lib, 'fixture-sine');
  assert.ok(Math.abs(c.measured.cents[0] - 0.004) < 0.0005, `measured ${c.measured.cents[0]} cents`);
  assert.equal(c.pass, false);
});

test('partials counts no window sidelobes: a pure sine fails a three-peak claim, and peaks too close to resolve fail as such', () => {
  const lib = library();
  editSpec(lib, 'fixture-sine', s => ({ ...s, claims: [
    { ...s.claims[0], id: 'three-close', count: 3, expect: { cents: [-10, 0, 10] }, tol: { cents: 3 } },
    { ...s.claims[0], id: 'three-apart', count: 3, expect: { cents: [-40, 0, 40] }, tol: { cents: 3 } },
  ] }));
  const { claims: [close, apart], out } = measured(lib, 'fixture-sine');
  assert.equal(close.pass, false, out);
  assert.match(out, /three-close: .*unresolvable/);
  assert.equal(apart.pass, false, out);
  assert.equal(apart.measured.cents.length, 1, `a pure sine has one partial, found ${apart.measured.cents}`);
});

test('verify.py --sound refuses claims edited after the audition', () => {
  const lib = library(), a = audition(lib);
  editSpec(lib, 'fixture-sine', s => ({ ...s, claims: s.claims.slice(0, 1) }));
  const r = measure(lib, a.dir);
  assert.notEqual(r.status, 0);
  assert.match(r.out, /claims changed since audition/);
  assert.equal(existsSync(join(a.dir, 'checks.json')), false);
});

test('verdicts.jsonl: a truncated last line is skipped; a corrupt middle line stops with its line number', () => {
  const lib = library(), file = join(lib, 'fixture-sine/verdicts.jsonl');
  appendFileSync(file, '{"v":1,"at":"2026-');
  assert.equal(statusOf(lib, 'fixture-sine/pure').status, 'approved');
  writeFileSync(file, `not json\n${readFileSync(file, 'utf8')}`);
  refused(render(lib, { part: part() }), 'verdicts.jsonl line 1 is not JSON');
});

test('a verdict recorded after a crash mid-append drops the torn line, so the log stays readable', () => {
  const lib = library(), file = join(lib, 'fixture-sine/verdicts.jsonl'), a = audition(lib);
  appendFileSync(file, '{"v":1,"at":"2026-');
  const r = sounds(lib, 'verdict', 'fixture-sine', '--audition', a.digest, '--clip', '1', '--reject', '--words', '다시 만들어 주세요.');
  assert.equal(r.status, 0, r.out);
  assert.equal(statusOf(lib, 'fixture-sine/pure').status, 'rejected');
  const rows = readFileSync(file, 'utf8').split('\n');
  assert.equal(rows.pop(), '', 'the log ends with a newline');
  assert.deepEqual(rows.map(row => JSON.parse(row).verdict), ['approve', 'reject']);
});
