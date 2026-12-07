// Metronome click sounds, synthesized on the shared audio engine.
import { env, osc, filter, noise } from './audio.js';

// play(t, f, g, d): f is the pitch for this accent level (base * PITCH[level]),
// g the peak gain, d the output node (undefined: the shared bus). `gain`
// evens out loudness across sounds: each peaks near 0.8 at full volume (beep
// lower; it is long).
export const CLICKS = {
  woodblock: {
    name: '木鱼', gain: 0.64, base: 820,
    play(t, f, g, d) {
      const o = osc(t, 'sine', f, env(t, g, 0.1, 0, d), 0.1);
      o.frequency.setValueAtTime(f * 1.12, t);
      o.frequency.exponentialRampToValueAtTime(f, t + 0.012);
      osc(t, 'sine', f * 2.72, env(t, g * 0.3, 0.035, 0, d), 0.035);
      noise(t, filter('bandpass', f * 3, 1.5, env(t, g * 0.9, 0.012, 0, d)), 0.012);
    },
  },
  click: {
    name: '机械咔哒', gain: 0.75, base: 1600,
    play(t, f, g, d) {
      noise(t, filter('bandpass', f * 2, 1.2, env(t, g * 1.8, 0.02, 0, d)), 0.02);
      osc(t, 'triangle', f, env(t, g * 0.6, 0.025, 0, d), 0.025);
    },
  },
  beep: {
    name: '电子音', gain: 1, base: 880,
    play(t, f, g, d) {
      osc(t, 'square', f, filter('lowpass', f * 3, 0.7, env(t, g * 0.45, 0.03, 0.05, d)), 0.08);
    },
  },
  cowbell: {
    name: '牛铃', gain: 0.7, base: 560,
    play(t, f, g, d) {
      const bp = filter('bandpass', f * 1.9, 2, env(t, g * 0.9, 0.22, 0, d));
      osc(t, 'square', f, bp, 0.22);
      osc(t, 'square', f * 1.48, bp, 0.22);
    },
  },
  hihat: {
    name: '踩镲', gain: 0.65, base: 6500,
    play(t, f, g, d) {
      noise(t, filter('highpass', f, 1, env(t, g * 1.2, 0.05, 0, d)), 0.05);
    },
  },
  sine: {
    name: '纯音', gain: 0.82, base: 990,
    play(t, f, g, d) {
      osc(t, 'sine', f, env(t, g, 0.06, 0, d), 0.06);
    },
  },
};

// Accent levels: first beat of the bar, other beats, subdivisions.
const PITCH = { bar: 1.6, beat: 1.3, sub: 1 };

// Play click `sound` at audio time t. vol is 0..1; it is mapped with a
// power of 1.5, which is closer to perceived loudness than linear. dest is
// the output node (default: the shared bus).
export function playClick(sound, t, level, vol, dest) {
  const g = Math.pow(vol, 1.5);
  if (g <= 0) return;
  const s = CLICKS[sound] || CLICKS.woodblock;
  s.play(t, s.base * PITCH[level], g * s.gain, dest);
}
