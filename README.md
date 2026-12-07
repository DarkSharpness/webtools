# webtools

A collection of small static web tools. No build step, no dependencies:
plain HTML, CSS and native ES modules, served by GitHub Pages.

| Tool | Path | |
|---|---|---|
| Metronome | [`metronome/`](metronome/) | Per-beat subdivisions, tuplets across beats, per-note volume |

## Layout

```
index.html        home page, one card per tool
shared/
  theme.css       dark theme, panels, buttons, inputs
  audio.js        AudioContext, master bus with soft clipper, Worker ticker, synth helpers
  clicks.js       synthesized metronome click sounds
  storage.js      localStorage helpers (keys: webtools.<tool>.<version>)
  dom.js          small DOM helpers
metronome/        one directory per tool: index.html, app.js, style.css, README.md
```

## Adding a tool

1. Create `<tool>/index.html`, linking `../shared/theme.css` and loading its
   script with `<script type="module">`.
2. Import what it needs from `../shared/`. Move code into `shared/` only once a
   second tool needs it.
3. Store settings under `webtools.<tool>.v1`: every tool shares one origin.
4. Add a card for it to the home page `index.html` and a row to the table above.

UI text is Chinese; code, comments and docs are English.

## Run locally

ES modules do not load from `file://`, so serve the folder:

```sh
python3 -m http.server 8000
# open http://localhost:8000/
```

## Deploy

GitHub Actions (`.github/workflows/pages.yml`) publishes the repository to
GitHub Pages. Pushing `main` does not deploy; a `v*` tag does:

```sh
git tag v2 && git push origin v2
```

To deploy the current `main` without a tag, run `gh workflow run pages.yml`
or use "Run workflow" on the Actions page. To roll back, run the workflow on
an older tag: `gh workflow run pages.yml --ref v1`.

The site is served at `/webtools/` under the account's Pages domain.
