# Metronome

A static web metronome. No build step, no dependencies.

- Each beat can be split evenly into 1–16 notes, and every note has its own volume (drag the bars).
- Adjacent beats can be merged and split together, e.g. 3 notes over 2 beats gives quarter-note triplets.
- Tempo from 10 to 400 BPM, with 0.1 precision.
- Six synthesized sounds (woodblock, mechanical click, beep, cowbell, hi-hat, sine); master volume goes up to 200% through a soft clipper.
- Sounds are scheduled ahead on the Web Audio clock, driven by a Worker timer, so timing holds in background tabs.
- Settings are saved in the browser's localStorage.

Shortcuts: Space starts/stops, ↑/↓ changes tempo by 1, Shift+↑/↓ by 10.

## Run locally

Open `index.html` in a browser, or:

```sh
python3 -m http.server 8000
```

## Deploy to GitHub Pages

After pushing to GitHub, go to Settings → Pages, set Source to "Deploy from a branch", and pick the `main` branch with the `/ (root)` folder.
