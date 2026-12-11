# Metronome

Part of [webtools](../README.md). Uses `shared/audio.js` and `shared/clicks.js` for sound.

- Each beat can be split evenly into 1–16 notes, and every note has its own volume (drag the bars).
- Adjacent beats can be merged and split together, e.g. 3 notes over 2 beats gives quarter-note triplets.
- Tempo from 10 to 400 BPM, with 0.1 precision.
- Tap tempo ("敲击测速" or the T key): the tempo is the least-squares slope of the last taps' times (the latest 20 by default, set in "取最近 n 次" beside the button, 4–64; more evens out a shaky hand, fewer follows tempo changes sooner), so every tap counts alike; a pause of 2 s starts over. Once a run of taps has started, Space taps too (instead of starting/stopping) until that pause.
- Presets for common patterns (4/4, 3/4, 2/4, 5/4, 6/8, 7/8 as 2+2+3, eighths, sixteenths, triplets, shuffle = triplets playing the 1st and 3rd, quarter-note triplets); they replace the bar and keep the tempo. "存为…" saves the current bar with its tempo and sound as one of my presets (same name replaces), listed under "我的预设"; choosing one restores all three, and "删除" removes the one shown.
- Practice ("练习"): a count-in bar (one click per beat, the first high), silent bars (play N bars, then M silent ones, repeating; the sounding bar dims while silent), and a speed ramp (every N bars, X BPM toward a target; stopping returns to the starting tempo). All three are scheduled with the clicks, so they stay on the beat.
- Six synthesized sounds (woodblock, mechanical click, beep, cowbell, hi-hat, sine); master volume goes up to 200% (+6 dB); the output clip (last stage, settable ceiling, soft from a settable start) keeps it from hard-clipping.
- Typing a note's volume (double-click a bar): a percentage, or dB when the number is negative or ends in "dB" (`-6`, `-4.5 dB`, `-inf` = silence), on the labels' 30·log10 scale.
- Sounds are scheduled ahead on the Web Audio clock, driven by a Worker timer, so timing holds in background tabs.
- Settings are saved in the browser's localStorage.

Shortcuts: Space starts/stops, T taps the tempo, ←/→ or ↓/↑ change tempo by 1, with Shift by 10.
