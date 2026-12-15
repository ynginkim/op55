#!/usr/bin/env node
// op55 sounds: the personal sound library ($OP55_SOUNDS, else ~/.op55/sounds). mz-mode builds, auditions and records the
// user's verdicts here; a score plays an approved preset as an ensemble part { sound, preset, recipe }.
//
//   node <skill>/scripts/sounds.mjs [--json]                approved presets: sound/preset, recipe pin, role, register, tags, fitness, credit
//   node <skill>/scripts/sounds.mjs --all [--json]          every preset with its status and the next command
//   node <skill>/scripts/sounds.mjs new <id> [--from <id>]  start a sound (copies only sound.json and voice.mjs)
//   node <skill>/scripts/sounds.mjs audition <id>           proof clips and claim probes in <id>/auditions/<digest>/; prints the digest
//   node <skill>/scripts/sounds.mjs verdict <id> --audition <digest> --clip <n> (--approve | --change | --reject) --words "<the user's words>"
//
// Exit codes: 0 done, 1 refused, 2 usage.
import { listSounds, newSound, auditionSound, recordVerdict, soundsRoot, LEVEL_LUFS, CLIP_CEILING_DB } from './lib/sounds.mjs';

const USAGE = 'usage: node sounds.mjs [--all] [--json] | new <id> [--from <id>] | audition <id> | verdict <id> --audition <digest> --clip <n> (--approve|--change|--reject) --words "<text>"';
const VALUED = ['from', 'audition', 'clip', 'words'], FLAGS = ['all', 'json', 'approve', 'change', 'reject', 'help'];
const usage = msg => { console.error(msg ? `${msg}\n${USAGE}` : USAGE); process.exit(2); };

const args = process.argv.slice(2), opt = {}, pos = [];
for (let i = 0; i < args.length; i++) {
  const a = args[i], k = a.slice(2);
  if (!a.startsWith('--')) pos.push(a);
  else if (VALUED.includes(k)) { if (i + 1 >= args.length) usage(`--${k} needs a value`); opt[k] = args[++i]; }
  else if (FLAGS.includes(k)) opt[k] = true;
  else usage(`unknown option ${a}`);
}
if (opt.help) { console.log(USAGE); process.exit(0); }

const pct = x => `${Math.round(x * 100)}%`;
const fitnessText = f => f ? `speech ${pct(f.speech)} · corr ${f.corr.toFixed(2)} · crest ${f.crestDb.toFixed(1)} dB · spread ${f.spreadLu.toFixed(1)} LU` : 'fitness not measured';

const COMMANDS = {
  async list() {
    const rows = await listSounds({ all: !!opt.all });
    if (opt.json) return console.log(JSON.stringify(rows, null, 1));
    if (!rows.length) return console.log(opt.all ? `no sounds in ${soundsRoot()}` : `no approved sounds in ${soundsRoot()} (all presets: node "$S/sounds.mjs" --all)`);
    for (const r of rows) {
      if (r.status === 'broken') { console.log(`${r.sound}\n  ${r.why}\n  next: ${r.next}`); continue; }
      const head = `${r.sound}/${r.preset}  recipe ${r.pin}  ${r.role} ${r.register.join('-')}`;
      if (opt.all) console.log(`${head}\n  ${r.why}\n  next: ${r.next}`);
      else console.log(`${head}  tags ${r.tags.join(', ') || '-'}  credit ${r.credit ?? 'none'}\n  ${r.why} · ${fitnessText(r.fitness)}`);
    }
  },
  new() {
    const [id] = pos;
    if (!id || pos.length > 1) usage();
    const r = newSound(id, { from: opt.from });
    console.log(`created ${r.dir}: ${r.files.join(', ')}${opt.from ? ` (copied from ${opt.from}; verdicts and auditions are not copied)` : ''}\nnext: write sound.json and voice.mjs, then node "$S/sounds.mjs" audition ${id}`);
  },
  async audition() {
    const [id] = pos;
    if (!id || pos.length > 1) usage();
    const { dir, digest, manifest, reused } = await auditionSound(id);
    const total = manifest.clips.reduce((s, c) => s + c.seconds, 0);
    const lowered = manifest.levelLufs < LEVEL_LUFS ? ` (lowered from ${LEVEL_LUFS} so that no clip peaks above ${CLIP_CEILING_DB} dBFS; a cue part at gain 1 still plays at ${LEVEL_LUFS})` : '';
    console.log(`${id}: ${manifest.clips.length} clips, ${total.toFixed(1)} s, matched to ${manifest.levelLufs} LUFS${lowered}${reused ? ' (same inputs as before: existing audition reused)' : ''}`);
    for (const c of manifest.clips) console.log(`  ${c.n}  ${c.preset}  ${Object.entries(c.axes).map(([k, v]) => `${k} ${v}`).join(' · ')}${c.peakDb === undefined ? '' : `  peak ${c.peakDb.toFixed(1)} dBFS`}`);
    console.log(`page: ${dir}/index.html (or play the clip WAVs)\nmeasure: python3 "$S/verify.py" --sound ${dir}\naudition ${digest}`);
  },
  async verdict() {
    const [id] = pos, picked = ['approve', 'change', 'reject'].filter(v => opt[v]);
    if (!id || pos.length > 1 || picked.length !== 1 || !opt.audition || !opt.clip) usage();
    const clip = Number(opt.clip);
    if (!Number.isInteger(clip) || clip < 1) usage(`--clip must be a clip number`);
    const { line, status } = await recordVerdict(id, { audition: opt.audition, clip, verdict: picked[0], words: opt.words });
    console.log(`${id}/${line.preset} (clip ${clip}, recipe ${line.recipe.digest.slice(0, 8)}): ${line.verdict} recorded. Status now ${status.state}.`);
  },
};

const cmd = pos.length && Object.hasOwn(COMMANDS, pos[0]) && pos[0] !== 'list' ? pos.shift() : 'list';
if (cmd === 'list' && pos.length) usage(`unknown command ${pos[0]}`);
try { await COMMANDS[cmd](); } catch (e) { console.error(e.message); process.exit(1); }
