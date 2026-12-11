# Effects rack

Part of [webtools](../README.md). Plays a test source through a chain of
effects. The rack, plugins and their UI live in `shared/rack/`, so other tools
can host the same rack.

- Sources: pink noise, white noise, metronome clicks, or a local audio file.
  The noises are made in the frequency domain (10 Hz up to the sound card's
  Nyquist frequency, -18 dBFS RMS, seamless loop), so they are the same with
  or without oversampling.
  With a file loaded, "换文件…" (or clicking its name) picks another one;
  dropping an audio file anywhere on the page plays it.
- After a reload the page offers the last file ("使用上次的文件" /
  "选择其他…"). Where the File System Access API exists (Chrome, Edge), the
  file's handle is kept in IndexedDB (`shared/idb.js`), so one click reopens
  it (the browser may ask for read permission). Elsewhere only its name is
  remembered and the file has to be picked again.
- Play/pause: pausing a file keeps its position. The position is also saved (on pause and
  seek, every 5 s while playing, and when the page is hidden or closed), so
  reopening the same file after a reload (same name and size) continues
  there; the reopen prompt shows where. A seek bar under the
  source row shows the position and length; click or drag it to jump.
  Files loop at the end; a new file starts from the beginning.
- Effects run in series; each can be moved, bypassed or removed.
  Each shows its output level on a stereo meter (`shared/rack/meter.js`, fed
  by the rack's per-slot tap). Right-click a meter for its settings, shared
  by all meters and saved (`webtools.meter.v1`): the mode (sample peak over
  RMS; true peak, 4× oversampled, over RMS; VU, 0 VU = −18 dBFS; loudness
  after ITU-R BS.1770: the peak and RMS bars stay, with the momentary
  loudness as a colored line across them and the short-term as a colored
  marker at their left, so the meter keeps its width, and the gated
  integrated loudness as the number), the range shown (60, 48 or 24 dB)
  and how long the peak line holds (1.5 s, until cleared, off). The number
  on top clears on a click (loudness: restarts the integration). The chain is
  saved in localStorage (`webtools.rack.v1`).
- Signal: source -> level -> shared bus -> rack (as the bus insert, see
  `setInsert` in `shared/audio.js`) -> master volume -> output gain (corner
  settings, −24..+24 dB, default 0) -> output clip (the very
  last stage, ceiling 0 dBFS; soft from a start set in the corner settings,
  default −3 dBFS; everything before it is floating point).

## Plugins

A plugin extends `Plugin` (`shared/rack/plugin.js`): it owns an audio
subgraph from `input` to `output`, plain JSON state, and a UI it mounts into
an element. The rack makes every connection into `input` and out of `output`.
Plugins that are a fixed list of knobs extend `ParamPlugin`, which provides
the slider UI. Register new plugins in `shared/rack/plugins/index.js`.

| Plugin | Built on |
|---|---|
| Parametric EQ (`eq`) | bands (bell, shelves, cuts, notch) as cascades of biquads on an AudioWorklet (`shared/sos-worklet.js`; designs in `plugins/eq-design.js`), response computed from the same coefficients, spectrum from `AnalyserNode` with a 4.5 dB/octave tilt |
| Compressor (`compressor`) | AudioWorklet (`plugins/compressor-worklet.js`; curve math shared with the UI in `plugins/comp-dsp.js`; side-chain EQ in `plugins/sc-eq.js`), controls after FabFilter Pro-C 2 |

EQ graph (15 Hz to 30 kHz; bands up to just below Nyquist, the part above
it shaded; with 2× or 4× oversampling in the site settings, the engine runs
at 96/192 kHz on a 48 kHz card and bands reach 30 kHz): double-click to add a band (Low Cut below 50 Hz, High Cut above
10 kHz, else Bell), drag a node
for frequency and gain (Shift for fine moves), mouse wheel for Q (Shift for fine; slope on cuts),
Alt+click a node to reset its gain, right-click or Delete to remove it.
Hovering a node (or selecting it) shows an info box next to it (a bar of
buttons on top: on, type, slope ("/ 12", a menu), dynamic | listen,
channel, delete; then the values in one line: frequency, note, gain, Q), where a band is edited: on/off, the
type (click its icon for a menu), frequency, note, gain, Q (drag a value
up or down, Shift for fine; double-click to type; Alt+click for the
default), the slope (click for a menu of the type's slopes), the channel,
listen (headphones) and delete; the mouse wheel works on it as on the
node. The console ("控制台", a fold row under the keyboard, folded by
default; open or folded is saved with the EQ, not in presets) edits the
selected band with knobs instead: prev/next, on/off, type, slope,
channel, frequency (with its note), gain, Q, listen and delete. The piano keyboard under the graph shares its frequency axis and shows a marker
per band; drag a marker sideways to move the band (Shift for fine), or
double-click a key to add a band at that note (A4 = 440 Hz). Frequencies can be typed in Hz
(`440`, `1.5k`) or as a note with cents (`G5+10`, `Bb3 −20`), in either the
frequency or the note line of the info box.

Near the 0 dB line a dot shows where a double-click adds a band at exactly
0 dB, and dragged gains snap to 0 dB there (not with Shift).

Each band acts on Left, Right, Stereo, Mid or Side (chosen from a menu in
the info box): non-stereo bands split the signal (L/R, or
M = (L+R)/2 and S = (L−R)/2), filter one part and recombine. The graph
draws one curve per channel: the white curve is the stereo bands, and each
channel with bands of its own gets a colored curve (stereo bands plus its
own) and colored nodes. The info box also has the filter type as an icon
(click for a menu of types). While listening, the graph dims what the listen filter does not pass.

The graph height (handle under the keyboard) is adjustable and saved with
the EQ.

Output ("输出", shared/rack/output.js; every plugin has one, as in
FabFilter's): a button at the right of the plugin's top row shows a
summary ("输出 0.0 dB", or both gains when they differ) and opens a
floating panel over the plugin (folded by default; the button again,
Escape or a click elsewhere closes it). Two gains, for L and R or (switch)
for M and S, as a 2x2 matrix after the plugin; −60 dB means silence. With the link button on
(default) both move by the same dB, keeping their difference, so it acts
as one output gain; off, each side is set alone. In the EQ the curve shifts by
the louder of the two, and the panel also has the gain scale: gain scale (−200% to 200%) multiplies the gain of bells
and shelves (cuts and notches have none); the nodes stay where they are and
the curve shows the scaled result. Settings from before (one gain plus a
balance) are converted on load.

Every band has a slope (in the info box). All designs use the bilinear transform pre-warped at the band
frequency; at 12 dB/octave they are exactly the RBJ cookbook filters
(Web Audio's `BiquadFilterNode`).

| Type | Slopes (dB/oct) | Q | Design |
| --- | --- | --- | --- |
| Low/High Cut | 6..96, Brickwall (192) | resonance | Butterworth; Q multiplies the highest-Q section's Q (1 = plain Butterworth) |
| Low/High Shelf | 6..96 | resonance | Butterworth shelf of order slope/6 (Holters & Zölzer 2006); half the gain at the frequency; Q above 1 overshoots (a bump on one side, a dip on the other) |
| Bell | 12..96 | width | shelf prototype of order slope/12, band-transformed: same width at half the gain, steeper skirts |
| Notch | 12..96 | width | Butterworth prototype of order slope/12, band-transformed |
| Band Pass | 6..96 (each side) | width | Butterworth low-pass prototype of order slope/6, band-transformed; −3 dB edges f/Q apart, exactly 0 dB at the frequency |
| Tilt Shelf | 6..96 | resonance | high shelf of twice the gain, lowered by the gain: −gain far below, +gain far above, 0 dB at the frequency |
| Flat Tilt (node on the curve at the pivot, as on the Tilt Shelf: 0 dB; dragging up or down changes the gain by as much) | — | — | a straight line through 0 dB at the frequency, gain/5 dB per octave (±gain five octaves away; the info box shows the dB/oct): first-order shelves half an octave apart from 2 Hz to near Nyquist (a "pinking filter"), the step centers pre-warped; within 0.2 dB of the line from 20 Hz to 20 kHz at 48 kHz |

Q does nothing at 6 dB/oct (cuts and shelves) or on a brickwall cut, and is
then greyed out. The mouse wheel on a cut changes its slope (on the other
types, Q); dragging a cut's node up or down changes its resonance. The
filters run on the `sos` AudioWorklet, which takes new coefficients without
resetting its state, so bands move smoothly while playing; without
AudioWorklet (a page not on https or localhost) they fall back to
`IIRFilterNode`s rebuilt on every change. Shelves saved before Q applied to
them load with Q 1 (EQ state `v: 2`).

Q defaults to 1 for every type, as in FabFilter Pro-Q: on cuts and shelves
it is scaled so that 1 means no resonance (the section's own Q is then
0.71, the Butterworth value). States before `v: 3` stored that section Q
and are multiplied by √2 on load.

Dragging a band's marker on the keyboard snaps it to the keys (Shift: free
and fine). The keys, note names and snapping follow a reference pitch,
"A4 =" in the EQ's top row (400–480 Hz, default 440; double-click to type,
Alt+click resets), a site-wide preference (`webtools.tuning`).

Each card's header has a preset menu: "默认设置" resets the plugin,
"存为…" saves its settings under a name (same name replaces), "删除"
removes the preset shown. Presets are per plugin type and shared by every
page (`webtools.rack.presets`); they leave out view settings (graph height,
display range, splits: a plugin's `static viewKeys`), so loading one keeps
the layout.

A plugin with `static manual` (an HTML string in Chinese, `eq-manual.js`,
`compressor-manual.js`) gets an "i" button after its name that opens the
manual in a dialog (`shared/rack/manual.js`; Escape, × or a click outside
closes it). Keep the manuals in step with the UI.

Dynamic EQ (`plugins/eq-dyn.js`, AudioWorklet `eq-dyn-worklet.js`): a
Bell, Low/High Shelf or Tilt Shelf band can be dynamic (`band.dyn`: on,
range −30..30 dB (default 0; negative compresses, positive expands, on top of the
static gain), thr (dB, default −40), auto (default on: thr is then a floor
and the threshold adapts above it), atk / rel (%, 50 = auto); saved
states with thr null load as auto with the default floor). Its filter
then runs on the 'eqdyn' worklet instead of 'sos': a detector (the band's
listen filter, peak per 32-sample block, the louder channel; a fast
envelope with the attack and release and a slow one for sustained level,
the higher wins), the gain range × a smooth step over a 12 dB soft knee
that starts 3 dB under the threshold, and the band's sections recomputed
every 32 samples when the gain moved 0.05 dB (state kept: no clicks). Auto
threshold: the band's typical level (its envelope averaged over 3 s while
above the set threshold, and −70 dB) + 3 dB, never below the set
threshold (our own; FabFilter does not publish theirs); for
its first second of signal, after a pause of 1 s, or when the detector
changes (frequency, Q, type) it averages over 0.2 s instead to settle
fast, and a band whose worklet is rebuilt starts from the level it had. Auto
times: attack about two periods of the band's frequency (1..30 ms),
release 60 ms + 20000/f (up to 400); the % scales them by 4^((p − 50)/50).
In the graph: a thin ring on the node, the range as a shaded area from the
static curve to static + range with a triangle handle (drag; Shift fine;
snaps to 0; Alt+click resets), and the curves as heard now (the worklet
reports the gain 30 times a second; the static total faint while it
moves). The info box has the on/off button (waveform icon); on, it grows a
section of its own underneath with range, threshold (with the Auto switch
beside it, showing the threshold auto works at), attack and release. The
console has the same: "动态" and "Auto" buttons and four knobs, greyed
while the band is not dynamic (the button too where the type cannot be).
Phase (beside A4): 零延迟 (the bands as IIR filters, no latency) or
linear phase at three resolutions (low / mid / high). In linear phase the
whole EQ is the 'eqlin' worklet (eq-lin-worklet.js), in two stages:

1. The static curve of every band that is on (a dynamic band's static gain
   too) as one 2x2 (L, R) FIR (eq-linear.js linKernels: per bin each band is
   a matrix on L and R, so Left / Right / Mid / Side bands combine exactly;
   the zero-phase kernel is the inverse FFT of the magnitude, centered and
   Blackman-windowed; 2048 / 8192 / 32768 taps at 48 kHz, scaled with the
   rate), run as a uniformly partitioned overlap-save convolution
   (shared/fft.js). Kernels are redesigned at most every 40 ms while bands
   move, and crossfaded over one partition.
2. The dynamic bands, as zero-phase gains per bin of an STFT on the FIR's
   output (frame N = 1024 / 2048 / 4096, hop N/8, Hann windows; the same
   2x2 matrices per bin). A band's gain moves its whole shape
   (eq-linear.js dynShape: the dB it adds per dB of dynamic gain), the
   detector (eq-dyn.js DynDetector, the same as at zero latency) at the
   frame's center. A **spectral** band (dyn.spectral) has a level per bin
   instead (the detector's input through the same frame, calibrated so a
   sine reads its peak level), each with its own attack / release and
   threshold; with Auto the threshold is the bin's neighbourhood plus 6 dB
   (its two flanks within SPEC_WIDTH = 0.58 octaves, the middle half left
   out, their dB averages averaged: a peak narrower than the middle stands
   out by its full height, a wider one lifts its flanks, and a tilt is not
   a peak), never below thr, so
   what sticks out (a resonance) is processed. Each peak of its gains becomes a bell as deep as the
   peak, of the fineness' width (dyn.fine, 0..100 %, default 50; the 精细
   knob, shown while spectral): cutWidth = 2 · 48^(−fine/100) octaves at
   half depth (2 / about 0.29 / 1/24 oct; symmetric in octaves), never
   under about a bin; where
   bells meet the deeper counts; faded out where the band's shape falls
   under half (the cuts stay in the band); then one 3-bin smoothing pass. Detectors hear the EQ's input, delayed
   as the FIR delays it.

Latency: L/2 + P − 128 (the FIR) + N − 128 (the frames), about 43 / 125 /
426 ms at 48 kHz (shown in the menu). The rack has no latency compensation:
the output is just later by that much; the listen path is delayed by the
same, so listening does not jump. Spectral mode needs linear phase: turning
it on at zero latency switches to linear · mid, and zero latency cannot be
picked while a band is spectral. The worklet posts each dynamic band's gain
(and a spectral band's dB per bin, drawn as the live curve) about 30 times
a second.

While a band is listened to, the chain keeps running muted, so dynamic
bands keep detecting. Without AudioWorklet the bands stay static.

Undo / redo (`shared/rack/history.js`): each card has two curved arrows
in its header; Ctrl/Cmd+Z undoes and Ctrl+Y or Ctrl+Shift+Z redoes in the
card used last (not while typing in a field). Every change a plugin reports
(`Plugin.changed()`: the end of a drag, a typed value, a click, a wheel
burst, a preset loaded) is a step; steps are its state without its
viewKeys, so layout changes are not steps and undo keeps the layout; at
most 100 per plugin, not saved across visits. Plugins whose setState updates
their UI (`static liveState`: the EQ and the compressor) are not rebuilt on
undo, and keep what is selected (`keepUi()` / `restoreUi()`), so the
console, the info box and open panels stay. The rack's own actions (move,
bypass, remove) are not in it.

Each rack card has a fold button left of its number: a folded card shows
only its header, and its plugin UI and meter are not built or drawn (no
graph, no FFTs). Saved in the rack state as `collapsed`.
Listen plays only the part of the signal the band works on, through a
Butterworth filter of 12 dB/oct (`LISTEN_ORDER` in eq-design.js): for
bells and notches a 4th-order band-pass with the band's own -3 dB edges
(f / Q wide; 12 dB/oct on each side), for shelves and cuts a 2nd-order low-
or high-pass at the band's frequency (a plain 2nd-order band-pass falls
only 6 dB/oct on each side and leaks audibly even at Q 30). The graph
shades what it removes on a dB scale down to −48 dB, so the lit region is
what you actually hear: a Left or Right band is
heard on its own side only, a Mid band on both sides, a Side band as it
sits in the stereo signal, L = S and R = −S (out of phase: hollow, and
silent on a mono speaker; as in FabFilter Pro-Q).
Listen works while the headphones button is held; dragging sideways while
holding it sweeps the band's frequency (same scale as the graph, Shift for
fine), and releasing stops listening.

## Compressor

Feed-forward compressor (the detector reads the input), with lookahead.

- Display: transfer curve on the left (input → output level, knee shaded,
  a dot at the current level), scrolling history on the right (5 s: input
  level filled, output level as a line, gain reduction in red from the top,
  threshold dashed; faint dotted time marks every 100 ms and dashed ones
  every second, scrolling with it, to read durations; with nothing
  playing, once the whole view is silent (the tail scrolled out), it
  stands still). Drag a dashed threshold line to move the threshold
  (sideways on the curve, up and down on the history; a press away from
  the lines does nothing, against accidental changes; Shift for fine),
  double-click to type it, Alt+click to reset it; no mouse wheel. The divider between the parts sets how much of
  the width the curve takes (20–70 %, Alt+click resets). Display range
  6–90 dB (the small ones for mastering), height adjustable. A plate shows the current gain reduction and the auto
  gain.
- Knobs: threshold (−60..0 dB), ratio (1:1..∞:1), knee (0..72 dB, soft
  knee width), range (most reduction, 0..60 dB, 60 = no limit), attack
  (0.005..250 ms), release (5..2500 ms), hold (0..500 ms, before the
  release starts), lookahead (bipolar, −20..20 ms: to the right a
  lookahead, the audio is delayed by as much so the reduction is in place
  before a transient; to the left a detector delay, "延迟 n ms": the
  detector hears the input n ms late, so the first n ms of a transient
  pass untouched while the audio is not delayed, and the release starts
  as much later),
  gain (−36..+36 dB on the compressed signal), dry (the unprocessed signal
  mixed in, off..+36 dB: parallel compression). Knob scales are not
  linear: each is bent so the usual settings get most of the travel (the
  `*_MAP` curves in compressor.js set what sits in the middle).
- Side chain (a section under the knobs, folded by default to its header;
  everything in it applies only while "启用" is on, folded or not; off,
  the detector hears the plain input with both channels fully linked):
  a small side-chain EQ (`plugins/sc-eq.js`) over the input spectrum, up
  to 6 bands of Low/High Cut, Bell, Low/High Shelf, Band Pass (the
  detector hears only that band, e.g. sibilance for de-essing), each with
  a slope (cuts, shelves and band pass 6..48 dB/oct, bell 12..48) and a Q
  (the width on a bell or band pass, a resonance on cuts and shelves above 6 dB/oct, as in the EQ),
  with the EQ's gestures (double-click adds, drag (a cut's node up or
  down: its resonance), wheel for Q or a cut's slope,
  Alt+click resets gain, right-click deletes; no listen or keyboard, on
  purpose; a one-row info box by the node edits on/off, type, frequency,
  gain, Q, slope and delete as the EQ's does; the graph's height is
  adjustable); level (−24..+24 dB, what the detector hears; lowering it by
  n dB is the same as raising the threshold by n dB, the audio is not
  touched; the display shows levels as the detector hears them, shifted
  by this amount, while the threshold stays put); stereo link (0 % each
  channel on its own, 100 % both by the louder); and a held listen button
  that plays what the detector hears. The old high-pass/low-pass settings
  load as Low/High Cut bands.
- Right of the curve, "历史 / 响应" in the top row switches between the
  history and a response view: a 1 kHz test burst run through the
  compressor as set (24 dB quieter around it), drawn like the history from
  the tone's envelope (input as a line over its fill, output, reduction),
  without the side chain (its level, link and EQ are left out: the EQ
  would color the 1 kHz test tone and the level move the threshold, which
  says little about the dynamics). Its time axis has a thin lead-in
  (wider with lookahead, to show the reduction starting early), then the
  burst and the time after it on equal halves (ticks counted from the
  burst's start and end), so attack and release read alike at any length;
  the view after the burst lasts until the reduction has settled back,
  and a burst much longer than its attack takes to settle shows that part
  on most of its half and the steady rest squeezed (without ticks), so neither
  is cut off mid-curve and the attack stays readable.
  With it, two knobs after the others set the burst (level in dBFS peak,
  length); a plate at the top right has the legend, the reduction it
  reaches and the times to 90 % of it and back to 10 % (left out when the
  recovery runs past the view). It updates as the knobs move and uses the same detector and
  envelope code as the audio (`CompCore` in comp-dsp.js), so it shows each
  style, knee, hold, auto release, lookahead or detector delay and range
  as they act.
- The output panel (button at the right of the top row) also has the
  reduction scale (0..200 %, default 100): the gain reduction applied is
  multiplied by it (the curve, history, response and auto gain follow).
  Above 100 % a steep ratio would make the curve fall (louder in, quieter
  out); by default the scale is capped where the curve becomes flat (as
  ∞:1, at ratio / (ratio − 1)); "允许负压缩比" lifts the cap for that
  effect (a "negative ratio", as on some hardware).
- Styles: **Clean** (peak detector, smoothing exactly as set), **Classic**
  (feedback: the detector hears the signal after the gain reduction, so the
  set ratio holds statically but the action is softer; the envelope is kept
  from moving faster than the feedback loop stays stable, which limits the
  fastest attack at high ratios), **Opto** (RMS detector, 10 ms window,
  with auto release always on).
- Auto release: two envelopes, a fast one (attack, 0.3 × release) and a
  slow one that builds up only under sustained reduction (2 × release up,
  3 × release down); the deeper wins, so short peaks recover fast and long
  compression slowly. Auto gain adds half the static reduction of a 0 dBFS
  signal.
- Smoothing is on the gain reduction in dB (one-pole, attack while the
  reduction deepens, release otherwise), per channel after the link.
  Without AudioWorklet the compressor passes the signal through unchanged.
- States from the old `DynamicsCompressorNode` version (no `v`) keep
  threshold, ratio, knee, attack and release; their makeup becomes the gain.

Not (yet) there compared with Pro-C 2: the other five styles, mid/side
side-chain linking, external side chain, and oversampling of its own (the
site-wide oversampling applies).
