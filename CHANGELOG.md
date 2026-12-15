# Changelog

Changes are grouped using [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and versioned using [Semantic Versioning](https://semver.org/).

## [Unreleased]

### Added
- `mz-mode` (beta), a second entry that builds instrument sounds from papers or documented techniques, measures what the source states, renders loudness-matched audition clips, and records the user's verdict in their own words. Playbooks `build-sound` and `revise-sound`, the work skill `op55-sound`, and the principle `principle-measure-what-the-source-states`.
- A personal sound library at `$OP55_SOUNDS` (default `.op55/sounds` in the home folder) and `scripts/sounds.mjs` (`list`, `--all`, `new`, `audition`, `verdict`).
- `verify.py --sound` measures an audition's claims and fitness and writes `checks.json`.
- A score can use an approved sound as an `ensemble` part: `{ sound, preset, recipe, pan?, gain?, sends? }`. Render refuses an unapproved, changed or unpinned sound before `compose()` runs, and records the sound's sources and constants in `music.meta.json` credits.
- The beta covers `mz-mode`, `op55-sound`, `sounds.mjs`, `verify.py --sound` and the sound library contract. They can change in any release until a release note says they left beta. No sound has an approved verdict yet.
- CI runs `tools/test_sounds.mjs` on Ubuntu with numpy and ffmpeg.
- The first instrument, the Roland JP-8000 Super Saw from Szabo (2010), ships as an example package in `scripts/examples/sounds/supersaw/` (no verdicts).

### Changed
- **Breaking:** the entry skill `op55-mode` is now `btv-mode`: `/btv-mode` in Claude Code and `$btv-mode` in Codex. Its playbooks, the work skills, the principles and the render engine are unchanged, and the three example renders keep their approved hashes. After running `add` again, remove the old copy with `npx skills@1.7.4 remove op55-mode` (add `-g` for a global install).
- `skillset.json` now forbids `op55-mode` in the files `scripts/check.py` lints (skills including `agents/*.yaml`, READMEs, tools, workflows). Only the README upgrade notes may name it. DESIGN.md and CHANGELOG.md are outside that scope and keep their records.
- `INSTRUMENTS` and `DEFAULT_MIX` are frozen. Scores without a sound part render byte-identical.
- README: the Heiligenstadt and Eroica sentences now match the sources (the letter was never sent; "first great work" had no source), and the metronome credits Winkel's mechanism.

## [0.2.0] - 2026-10-25

### Changed
- **Breaking:** the single `op55` skill is now a set of eight skills installed together: the entry `op55-mode` (playbooks `create-cue` and `revise-cue`), `op55-compose`, `op55-render`, `op55-verify`, `resolve-op55-tools` and three principles. The entry is `/op55-mode` in Claude Code and `$op55-mode` in Codex instead of `/op55`.
- **Breaking:** the scripts moved from `skills/op55/scripts/` to `skills/resolve-op55-tools/scripts/`, and the fonts from `skills/op55/assets/fonts/` to `skills/resolve-op55-tools/assets/fonts/`. The render engine, the score API and the approved hashes are unchanged.
- `skills/op55/references/showreel.md` is now `skills/resolve-op55-tools/references/output-contract.md`. It lists op55's public interface and the files op55 writes, and no longer describes any particular consumer. The skill docs and README no longer name a consumer either. The README credits say where op55 came from.

### Added
- `DESIGN.md`, `skillset.json` and the skillset checks (`scripts/check.py`, `scripts/selftest.py`, `scripts/install_smoke.py`), run in CI as the `skillset` job.
- `metadata.version` in `resolve-op55-tools/SKILL.md`, so an installed copy carries its version. `render.mjs --version` prints it, and `tools/test_version.mjs` checks it against `VERSION`.

### Removed
- `skills/op55/`.
- **Breaking:** `verify.py --mix` and `--mix-py`. They ran an external video mixer and summarised voice over bed per narration line. The video's own mix stage measures this.

### Fixed
- Rendering fails when a `levels.points` bar or `levels.end` is past `duration`, and the error names that field, the bar, its time, and `duration`.
- Rendering rejects zero-length or reversed `levels` spans with an error that names the bar and its start and end times.

To migrate, run `npx skills@1.7.4 add ynginkim/op55` again and remove the old copy with `npx skills@1.7.4 remove op55` (add `-g` for a global install). Callers that hard-code `.claude/skills/op55/scripts` should use `resolve-op55-tools/scripts` and pass it explicitly (as `OP55_SCRIPTS` when using an environment variable). Callers of `verify.py --mix` should read their mixer's own per-line check instead. The public interface is in `skills/resolve-op55-tools/references/output-contract.md`.

## [0.1.0] - 2026-10-24

### Added
- Contribution, conduct, security, support, and release-readiness documentation.
- A development version source and explicit release verification checklist.

### Changed
- README installation and third-party license guidance reviewed for reproducibility and scope.

This is the first versioned code release. Earlier development history remains available in Git. Cross-repository integration and model/media quality are not guaranteed by structural or installation checks.
