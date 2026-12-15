# Sound sources

Candidates for the sound library, each with a source that states measurable properties. Check a row against its source before you build from it. Add a row when you use a new source.

## Contents

- Licenses of nearby code
- Built
- Next candidates
- How the Super Saw sources were weighed

## Licenses of nearby code

op55 is MIT. Read code from these places for facts only. Copy numbers with their source, never code.

| Code | License | Use |
| --- | --- | --- |
| Hongchan Choi's Music 220A Super Saw demo (ccrma.stanford.edu/~hongchan/220a-supersaw/) | none stated | facts only |
| `github.com/ccrma/music220a` examples | MIT root LICENSE, but every example file carries a GPL-3.0-or-later header | facts only |
| Music 220A web apps (ccrma.stanford.edu/courses/220a/apps/) | none stated | facts only |
| gearmulator / JE-8086 | GPL-3.0; runs Roland's ROM, contains no Super Saw source | facts only |
| Surge XT, Vital, Strudel | GPL-3.0, GPL-3.0, AGPL-3.0 | facts only |
| Tone.js, Elementary | MIT | may adapt with notice |

## Built

| id | Source | What the claims check |
| --- | --- | --- |
| `supersaw` | Szabo, "How to Emulate the Super Saw", KTH 2010: https://web.archive.org/web/20160429002754/http://www.nada.kth.se/utbildning/grukth/exjobb/rapportlistor/2010/rapporter10/szabo_adam_10131.pdf. Cross-checked against the 39C3 talk that ran the JP-8000 firmware (https://media.ccc.de/v/39c3-from-silicon-to-darude-sand-storm-breaking-famous-synthesizer-dsps) and atosynth's firmware notes (https://atosynth.blogspot.com/2026/02/the-super-saw-code.html) | seven partials at the Table 1 ratios; outer detune at Table 2 points; side vs centre level at Table 3 points; little energy below the fundamental |

## Next candidates

| Sound | Source | Gap in op55's built-in voices | What to measure |
| --- | --- | --- | --- |
| FM brass, bell, drum, wood drum | Chowning, "The Synthesis of Complex Audio Spectra by Means of Frequency Modulation", JAES 21(7), 1973: https://ccrma.stanford.edu/courses/220a/static/jcFM73.pdf (bell example on printed p. 533; a two-column scan, read the page as an image) | `glass` is 2-op FM with a fixed ratio of 2 and a decaying index | peaks at fc ± k·fm (as cents from the nearest harmonic); bandwidth from the index. Centroid rising with amplitude and the 15 s decay need claim kinds op55 does not have yet. A docs test on 2026-11-12 built this bell with 6 claims |
| Modal bell or plate | Cook, *Real Sound Synthesis for Interactive Applications*, 2002, ch. 4 (mode frequency ratios and decays) | `bell` has six fixed partials | per-mode frequency ratio; 1/e decay needs a new claim kind |
| Plucked string | Karplus and Strong 1983; Jaffe and Smith 1983 extensions: http://musicweb.ucsd.edu/~trsmyth/papers/KSExtensions.pdf | none | f0 against loop length; decay rate rising with partial frequency needs a new claim kind |
| TR-808 bass drum | Werner, Abel, Smith, DAFx-14: https://dafx14.fau.de/papers/dafx14_kurt_james_werner_a_physically_informed,_ci.pdf | `kick` is a soft sine thump | f0 near 56 Hz; pitch jump in the first milliseconds, then a slow downward sigh; decay against the decay control |
| Moog ladder bass | Huovilainen, DAFx-04: https://dafx.de/paper-archive/2004/P_061.PDF | `bass` uses a state-variable filter | resonant peak against cutoff; about 24 dB per octave; distortion rising with level |
| Formant vowel voice | a published formant table (confirm before use; the course app's 'a' values 730, 1090, 2440, 3400 Hz are not a citable source) | none | formant peaks stay fixed while the pitch moves |

## How the Super Saw sources were weighed

- Offsets: Szabo's Table 1 and the firmware agree within 0.54 cents. Use Table 1.
- Detune knob: Szabo's 11th-order polynomial is up to 23 cents off the firmware's table between steps 120 and 126 of 127. Interpolate through his 17 measured points instead.
- Mix: the side-to-centre ratio matches the firmware within 0.22 dB from step 15 up. The absolute centre level is not settled.
- High-pass: after the summed oscillators, removing energy below the fundamental and reducing the fundamental "by a small amount". No source gives the order or cutoff, so they are listening choices. A forum estimate of 2.5×f0 cuts the fundamental by about 15 dB, which contradicts Szabo, so it is not offered.
- Internal rate: the firmware runs at 88.2 kHz. Naive saws at 2×48 kHz, decimated, land near its alias floor. op55's PolyBLEP is about 18 to 20 dB cleaner. Both are listening choices.
- Note-on phase: Szabo infers random phase per note; the firmware behaviour is not documented.
