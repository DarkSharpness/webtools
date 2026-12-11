# webtools

A collection of small static web tools, served by GitHub Pages.

For now the source is published as-is: plain HTML, CSS and native ES modules,
with no build step and no dependencies. A build step (e.g. Vite, npm packages,
TypeScript) may be added later when a tool needs it; see
[Keeping a build step possible](#keeping-a-build-step-possible).

| Tool | Path | |
|---|---|---|
| Metronome | [`metronome/`](metronome/) | Per-beat subdivisions, tuplets across beats, per-note volume |
| Effects rack | [`rack/`](rack/) | Effects in series: parametric EQ with curve and spectrum, compressor with transfer curve and level history |

Look and interaction conventions (theme, gestures, text) are in
[DESIGN.md](DESIGN.md).

## Acknowledgements

The audio plugins borrow heavily from the design of
[FabFilter](https://www.fabfilter.com/)'s plugins, Pro-Q and Pro-C in
particular: their controls, conventions and ways of showing what a
processor does. Our thanks to FabFilter for their excellent work in audio
DSP and for the clear thinking behind their interfaces. This project is not
affiliated with or endorsed by FabFilter; all code here is our own.

## Layout

```
index.html        home page, one card per tool
coi-sw.js         service worker that makes pages cross-origin isolated (see below)
shared/
  theme.css       Nord dark/light themes (CSS variables), panels, buttons, inputs
  theme-switch.js corner widget: dark/light switch (defaults to the system
                  preference) and the site settings (output gain, clip
                  ceiling and start, oversampling)
  audio.js        AudioContext (optionally oversampled: device rate x 2/4),
                  bus -> insert -> master volume -> output gain -> output clip
                  (soft from a settable start up to a settable ceiling),
                  Worker ticker, synth helpers
  clicks.js       synthesized metronome click sounds
  sos.js          cascade of biquads as one unit (AudioWorklet, IIRFilterNode fallback)
  sos-worklet.js  its AudioWorklet processor
  storage.js      localStorage helpers (keys: webtools.<tool>.<version>)
  dom.js          small DOM helpers
  controls.js     shared gestures (DESIGN.md) and controls: number popup,
                  gain slider with dB readout
  coi.js          opt a page into cross-origin isolation
  rack/           effects rack: plugin base, rack, rack UI, plugins/
metronome/        one directory per tool: index.html, app.js, style.css, README.md
rack/
```

## Adding a tool

1. Create `<tool>/index.html`, linking `../shared/theme.css` and loading its
   script with `<script type="module">`.
2. Import what it needs from `../shared/`. Move code into `shared/` only once a
   second tool needs it.
3. Store settings under `webtools.<tool>.v1`: every tool shares one origin.
4. Add a card for it to the home page `index.html` and a row to the table above.

Follow DESIGN.md. UI text is Chinese; code, comments and docs are English.

## Keeping a build step possible

A bundler can later take each `<tool>/index.html` as an entry and output
the site to a folder that the deploy workflow uploads instead of the
repository root. For that to need no rewrite, source files follow these rules:

- Use relative URLs only (`../shared/x.js`, `metronome/`), never root-absolute
  ones (`/shared/x.js`, `/webtools/...`): the site lives under `/webtools/`.
- Share code through ES module `import` with relative paths and explicit
  `.js` extensions; no globals shared between files.
- Keep every page's entry as `<tool>/index.html`.
- Do not commit generated files; the workflow builds and publishes them.

`.github/workflows/pages.yml` is the only place that decides what gets
published; adding a build means adding install/build steps there and pointing
the upload at the output folder.

## Cross-origin isolation

`SharedArrayBuffer` needs a cross-origin isolated page, which needs COOP and
COEP response headers; GitHub Pages cannot send custom headers. `coi-sw.js`
(a service worker at the site root, so its scope covers every tool) re-serves
same-origin responses with those headers. A page opts in by loading
`shared/coi.js` first in `<head>`; the first visit reloads once. Needs HTTPS
(or localhost). All resources must be same-origin, which they are.

## Run locally

ES modules do not load from `file://`, so serve the folder (this changes to a
dev-server command if a build step is added):

```sh
python3 -m http.server 8000
# open http://localhost:8000/
```

## Deploy

GitHub Actions (`.github/workflows/pages.yml`) publishes the site to GitHub
Pages; today it uploads the repository as-is. Pushing `main` does not deploy;
a version tag does:

```sh
git tag -a v0.1.0 -m "Add piano roll" && git push origin v0.1.0
```

To deploy the current `main` without a tag, run `gh workflow run pages.yml`
or use "Run workflow" on the Actions page. To roll back, run the workflow on
an older tag: `gh workflow run pages.yml --ref v0.0.1`.

The site is served at `/webtools/` under the account's Pages domain.

### Versions

One `vX.Y.Z` version for the whole site, starting at `v0.0.1`:

- `Y`: a new tool (sub-page) or an especially large change.
- `Z`: fixes and smaller changes.
- `X`: rarely changed.
