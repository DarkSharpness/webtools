# Design

Conventions every tool follows, so the tools look and behave as one set.
Shared code implements most of them: `shared/theme.css` for the look,
`shared/controls.js` for the interactions.

## Look

### Theme: Nord

Colors follow [Nord](https://www.nordtheme.com/) the way its own website uses
it: Polar Night greys and Snow Storm whites for nearly everything, Frost blues
as the only color, and hierarchy by lightness. Aurora colors (red, orange,
yellow, green, purple) are not used in the interface: on these greys they
read as muddy or jarring.

- **Dark** (default): one step deeper than stock Nord, as darker Nord ports
  do: page `#242933`, panels `#2e3440` (nord0), controls `#3b4252` and
  `#434c5e`. Text Snow Storm. The brightest blue, nord8 `#88c0d0`, is the one
  accent (primary button, accents, sliders).
- **Light**: Snow Storm backgrounds, Polar Night text. On a light background
  the darkest blue, nord10 `#5e81ac`, is the most prominent, so it is the
  accent; nord8 stays for the primary button (with dark text, as on
  nordtheme.com).
- No pure white or pure black anywhere.
- Every color comes from Nord's 16 colors. Small adjustments of lightness
  or saturation are allowed (e.g. for contrast in the light theme); a hue
  that is not in Nord is not.
- Aurora (red, orange, yellow, green, purple) is used only where it is
  forced: data colors, when hue has to tell several series apart and greys
  and Frost blues are not enough. Controls, buttons and text never use it.
  Today this is the EQ's channel curves and their nodes (`--ch-*`) and
  the compressor's gain reduction (`--gr`, nord11 `#bf616a` in both
  themes, red as in most compressors):

  | Channel | Dark theme | Light theme |
  |---|---|---|
  | Left | nord9 `#81a1c1` | nord10 `#5e81ac` |
  | Right | nord11 `#bf616a` (red = right, as on RCA cables) | nord11 `#bf616a` |
  | Mid | nord14 `#a3be8c` | nord14, darker `#7d9a62` |
  | Side | nord15 `#b48ead` | nord15, darker `#9a6f94` |

  A new data color takes the next unused Nord color (nord12 orange, then
  nord13 yellow), adjusted only in lightness if needed.
- The theme follows the system by default ("跟随系统", also live when the
  system switches); choosing 深色 or 浅色 in the corner saves that choice
  (`webtools.theme`), and "跟随系统" removes it again.

All colors, radii and shadows are CSS variables set per theme in
`shared/theme.css`. Tool stylesheets use only those variables, never raw
color values.

### Levels of emphasis

Three levels, used the same way everywhere (e.g. metronome bars, EQ bands):

| Level | Dark | Light |
|---|---|---|
| accent (strongest) | nord8 `#88c0d0` | nord10 `#5e81ac` |
| normal | nord10 `#5e81ac` | nord8 `#88c0d0` |
| minor | nord3 `#4c566a` | `#c5cdda` |

### Components

- Panels: one background step above the page, thin border, radius 10px.
- Buttons: outlined (transparent, 1px border), like nordtheme.com. The one
  primary action per page (e.g. play) is filled with nord8. A primary button
  in its "active" state (e.g. stop while playing) becomes outlined in the
  accent color and keeps its size.
- Corner widget (bottom right, every page): theme switch and a gear for
  site-wide settings, saved together as `webtools.output`: the output
  gain ("增益", -24..+24 dB, default 0, right before the clip: up drives
  into it as a simple limiter, down lowers everything; its own slider
  range, outside the linked pair), the output
  ceiling ("峰值上限", -12..0 dBFS, default 0; the output never exceeds
  it), where the output clip starts to be soft (-24..0 dBFS, default -3,
  never above the ceiling), both absolute levels and linked by default
  (a link button with a bracket, as in the EQ's output: moving one moves
  both, keeping the difference; unlinked, a ceiling lowered under the
  start pushes it down) and
  oversampling (1×/2×/4×, the
  engine runs at the sound card's rate times this; read when the context
  is created, so a change shows a "刷新" button until the page reloads). Each
  section's explanation is folded behind an "i" button by its title
  (closed at first); short status lines (the soft clip, the processing
  rate) stay visible.
- Layout: content 1200px wide at most by default; room at the bottom for
  the fixed theme switch. The width is adjustable with the handles on both
  edges of the content (`shared/page-width.js`, shared by all tools as
  `webtools.width`).
- Resize handles (`resizeHandle()` in `shared/controls.js`, used for the page
  width, the EQ graph height and the EQ panel/output split) follow the same
  gestures as other controls: relative drag, Shift fine, double-click to type
  px, Alt+click for the default. Each has a minimum that keeps the view
  usable. Grips show only on hover.
- Icon buttons (`shared/icons.js`) for compact, common actions: power =
  on/off, headphones = listen (solo), ✕ = delete, arrows for move and
  previous/next (drawn as icons, not text glyphs, which are too thin).
  Every icon button carries a Chinese `title`.
- Listen is held, not toggled: it lasts while the button is pressed, and
  dragging sideways while holding sweeps the frequency.

### Type

- System fonts: PingFang SC / Microsoft YaHei for Chinese. No web fonts for
  now (Chinese ones are megabytes).
- Numbers that change (tempo, values) use the numeric font variable with
  tabular figures, so they do not shift sideways.

## Interaction

One set of gestures for every control (sliders, bars, handles, number
boxes). Where vendors differ, these follow the most common audio-software
convention.

| Gesture | Meaning |
|---|---|
| Drag | Change the value. Every control is **relative**, sliders included: the value moves with the pointer from where it was, and a click alone changes nothing (no jump to the click position). |
| Shift+drag | Fine adjustment: a tenth of the speed and finer steps. |
| Double-click | Type an exact value. On a readout (e.g. `−6.0 dB`) the text itself becomes editable in place, unit kept; on a graphic control (bar, handle) a small box pops up over it. Enter or leaving the box commits, Escape cancels. |
| Right-click (Mac: also Ctrl+click) | On a value control: same as double-click. Objects may give it their own meaning where that is the usual one, e.g. deleting an EQ band. |
| Alt/Option+click | Reset to the default value. |

Notes:

- Sliders do not jump to a click on the track, unlike the browser default.
  A jump would let the first click of a double-click change the value (and
  the sound, e.g. a sudden loud volume) before the editor opens; DAW faders
  avoid jumps for the same reason. `onEdit` in `shared/controls.js` makes
  every range input relative.
- Knobs (`knob()` in `shared/controls.js`) drag vertically: up is more,
  200 px for the full range. Their readout below edits in place.
- Every rack effect has an output meter on its right: peak over RMS in
  dBFS, a held peak line, and the highest peak on top (click to clear).
  Right-click opens its settings (mode: peak, true peak, VU, LUFS; range;
  peak hold), the same for every meter: the meter is not a value control,
  so right-click is its menu, as on an EQ node it deletes.
- Only Shift modifies a drag. Ctrl/Cmd do not modify clicks or drags: on
  a Mac, Ctrl+click is a right-click to the browser anyway, so it simply
  edits. Ctrl/Cmd+Z and Ctrl+Y (or Ctrl+Shift+Z) undo and redo, per rack
  plugin (the card used last).
- Alt+click resets; Shift+click (without dragging) stays free for
  multi-select later.
- Keyboard: arrow keys step a value by 1 and Shift+arrow by 10, the usual
  operating-system convention. That Shift means coarse on keys but fine on
  drags is deliberate: each matches its own domain's convention.
- Space plays and pauses in tools that play. Pause keeps the position;
  playing again resumes from there.
- Exception, timelines: a seek bar (e.g. the rack's file progress) is a
  position, not a value. A click jumps there and a drag scrubs, as in every
  media player; nothing sounds louder because of a jump.
- The EQ graph (`shared/rack/plugins/eq.js`) follows these too, with its
  own additions: double-click empty space (or a key) adds a band, a
  double-click on a node does nothing, Alt+click a node resets its gain,
  right-click deletes it, Delete removes the selected band, and the wheel
  over a node changes its Q (cuts: its slope).

## Text

- Interface text is Chinese; code, comments and docs are English.
  Exceptions on purpose: established audio terms stay English where they
  are short labels, e.g. the EQ channels Left / Right / Stereo / Mid / Side
  and the filter types Bell / Low Shelf / High Shelf / Low Cut / High Cut /
  Notch, the cut slope Brickwall, and the compressor styles Clean /
  Classic / Opto.
- Help text is a list, one idea per item; key names in `<kbd>`.
- Numbers: the minus sign is `−` (U+2212), silence is `−∞ dB`, levels show
  one decimal (`−6.0 dB`, `+3.5 dB`, `0.0 dB`).
- Volume sliders show their level in dB next to them; typing a level means
  typing dB. They are faders (`gainSlider()`): up to +6 dB, gain = max *
  pos^3, so 0 dB sits at about 79% and the cut range is wide (half way is
  -12 dB); a fader never puts 0 dB in the middle.
- Anything that takes a while (e.g. decoding a large file) says so where
  its result will appear, with a small spinner.
- Frequencies of controls (e.g. EQ bands) show in Hz with 5 significant
  digits: `20.000 Hz`, `89.123 Hz`, `1234.5 Hz`, `12345 Hz`. Axis labels
  stay short: `50`, `1k`, `10k`.
