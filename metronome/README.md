# Metronome

Part of [webtools](../README.md). Uses `shared/audio.js` and `shared/clicks.js` for sound.

- Each beat can be split evenly into 1–16 notes, and every note has its own volume (drag the bars).
- Adjacent beats can be merged and split together, e.g. 3 notes over 2 beats gives quarter-note triplets.
- Tempo from 10 to 400 BPM, with 0.1 precision.
- Six synthesized sounds (woodblock, mechanical click, beep, cowbell, hi-hat, sine); master volume goes up to 200% (+6 dB); the output is hard-clipped at 0 dBFS as the very last stage.
- Sounds are scheduled ahead on the Web Audio clock, driven by a Worker timer, so timing holds in background tabs.
- Settings are saved in the browser's localStorage.

Shortcuts: Space starts/stops, ←/→ or ↓/↑ change tempo by 1, with Shift by 10.
