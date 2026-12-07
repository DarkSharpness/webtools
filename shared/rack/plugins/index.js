// Every plugin the rack can load, keyed by its stable id.
import { EqPlugin } from './eq.js';
import { CompressorPlugin } from './compressor.js';
import { GainPlugin } from './gain.js';

export const PLUGINS = Object.fromEntries(
  [EqPlugin, CompressorPlugin, GainPlugin].map(P => [P.id, P]));
