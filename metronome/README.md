# Metronome

Part of [webtools](../README.md). Uses `shared/audio.js` and `shared/clicks.js` for sound.

- Each beat can be split evenly into 1–16 notes, and every note has its own volume (drag the bars).
- Adjacent beats can be merged and split together, e.g. 3 notes over 2 beats gives quarter-note triplets.
- Tempo from 10 to 400 BPM, with 0.1 precision.
- Six synthesized sounds (woodblock, mechanical click, beep, cowbell, hi-hat, sine); master volume goes up to 200% (+6 dB); the output clip (last stage, settable ceiling, soft from a settable start) keeps it from hard-clipping.
- Typing a note's volume (double-click a bar): a percentage, or dB when the number is negative or ends in "dB" (`-6`, `-4.5 dB`, `-inf` = silence), on the labels' 30·log10 scale.
- Sounds are scheduled ahead on the Web Audio clock, driven by a Worker timer, so timing holds in background tabs.
- Settings are saved in the browser's localStorage.

Shortcuts: Space starts/stops, ←/→ or ↓/↑ change tempo by 1, with Shift by 10.
