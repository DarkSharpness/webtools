# Effects rack

Part of [webtools](../README.md). Plays a test source through a chain of
effects. The rack, plugins and their UI live in `shared/rack/`, so other tools
can host the same rack.

- Sources: pink noise, white noise, metronome clicks, or a local audio file.
  With a file loaded, "换文件…" (or clicking its name) picks another one;
  dropping an audio file anywhere on the page plays it.
- Play/pause: pausing a file keeps its position. A seek bar under the
  source row shows the position and length; click or drag it to jump.
  Files loop at the end; a new file starts from the beginning.
- Effects run in series; each can be moved, bypassed or removed.
  Each shows its output level on a stereo meter (`shared/rack/meter.js`, fed
  by the rack's per-slot tap). The chain is
  saved in localStorage (`webtools.rack.v1`).
- Signal: source -> level -> shared bus -> rack (as the bus insert, see
  `setInsert` in `shared/audio.js`) -> master volume -> soft clipper.

## Plugins

A plugin extends `Plugin` (`shared/rack/plugin.js`): it owns an audio
subgraph from `input` to `output`, plain JSON state, and a UI it mounts into
an element. The rack makes every connection into `input` and out of `output`.
Plugins that are a fixed list of knobs extend `ParamPlugin`, which provides
the slider UI. Register new plugins in `shared/rack/plugins/index.js`.

| Plugin | Built on |
|---|---|
| Parametric EQ (`eq`) | `BiquadFilterNode` bands (bell, shelves, cuts, notch), response from `getFrequencyResponse`, spectrum from `AnalyserNode` with a 4.5 dB/octave tilt |
| Compressor (`compressor`) | `DynamicsCompressorNode` plus makeup gain and a gain-reduction meter |
| Gain (`gain`) | `GainNode` |

EQ graph: double-click to add a band (cut filters near the edges), drag a node
for frequency and gain (Shift for fine moves), mouse wheel for Q,
double-click a node to reset its gain, right-click or Delete to remove it.
Hovering a node (or selecting it) shows an info box next to it with
on/off, listen and delete buttons. The panel below edits the selected band: type, on/off, knobs for frequency,
gain and Q, and listen (headphones) to hear only the region the band acts on
(band-pass for bells and notches, low-/high-pass for shelves and cuts). The
piano keyboard under the graph shares its frequency axis; clicking a key
moves the selected band to that note (A4 = 440 Hz).
Listen works while the headphones button is held; dragging sideways while
holding it sweeps the band's frequency (same scale as the graph, Shift for
fine), and releasing stops listening.
