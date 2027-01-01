// The mark and the wordmark, and the light that moves over them.
import { LOGO } from './logo-data.js';
import { bold, fg, mix, parseHex, truncate } from './tui/ansi.js';
import { theme } from './theme.js';

// Letters are drawn on a pixel grid (two pixels per terminal row) with the same
// two-pixel stroke and clipped corners as the mark.
const FONT = {
  O: ['.####.', '######', '##..##', '##..##', '##..##', '##..##', '######', '.####.'],
  P: ['#####.', '######', '##..##', '##..##', '######', '#####.', '##....', '##....'],
  E: ['######', '######', '##....', '#####.', '#####.', '##....', '######', '######'],
  N: ['##...##', '###..##', '####.##', '#######', '##.####', '##..###', '##...##', '##...##'],
  C: ['.#####', '######', '##....', '##....', '##....', '##....', '######', '.#####'],
  L: ['##....', '##....', '##....', '##....', '##....', '##....', '######', '######'],
  I: ['##', '##', '##', '##', '##', '##', '##', '##'],
};
const word = [...'OPENCLI'].reduce((rows, ch) => rows.map((r, i) => (r ? r + '.' : '') + FONT[ch][i]), Array(8).fill(''));
const WORD_COLS = word[0].length;
const WORD_ROWS = 4;
const HALF = [' ', '▀', '▄', '█'];
const wordGlyphs = Array.from({ length: WORD_ROWS }, (_, r) =>
  Array.from({ length: WORD_COLS }, (_, c) => HALF[(word[r * 2][c] === '#' ? 1 : 0) + (word[r * 2 + 1][c] === '#' ? 2 : 0)]).join(''));

const NOISE = '/\\|<>[]{}=+*#%01_-:;~^';
// Cheap stable hash: the same cell resolves at the same moment in every frame.
const hash = (x, y) => { const n = Math.sin(x * 127.1 + y * 311.7) * 43758.5453; return n - Math.floor(n); };
const clamp = (v) => Math.max(0, Math.min(1, v));
const ease = (v) => 1 - (1 - clamp(v)) ** 3;

export const INTRO_MS = 1500;
export const SWEEP_MS = 3600;

// Runs of the same colour share one escape sequence.
function paint(cells) {
  let out = '', run = '', color = null;
  const flush = () => { if (run) out += color ? fg(color, run) : run; run = ''; };
  for (const [ch, col] of cells) {
    const key = col && col.join();
    if (key !== (color && color.join())) { flush(); color = col; }
    run += ch;
  }
  flush();
  return out;
}

function shade(t, faceIndex) {
  // Light orbits the cube: each face peaks a third of a turn after the last one.
  const phase = ((t / SWEEP_MS) * Math.PI * 2) - (faceIndex * Math.PI * 2) / 3;
  return (Math.cos(phase) + 1) / 2;
}

/** Rows of the cube at time `t` in ms. `t = Infinity` gives the resting state. */
export function cube(t, size = 'large') {
  const { cols, rows, glyphs, faces } = LOGO[size];
  const ink = parseHex(theme.ink), accent = parseHex(theme.accent);
  const low = mix(ink, parseHex(theme.dark ? '#000000' : '#ffffff'), 0.45);
  const still = !Number.isFinite(t);
  return Array.from({ length: rows }, (_, r) => paint(Array.from({ length: cols }, (_, c) => {
    const f = faces[r][c];
    if (f === '.') return [' ', null];
    const n = Number(f) - 1;
    if (still) return [glyphs[r][c], mix(ink, low, [0, 0.35, 0.6][n])];
    const start = n * 220 + hash(c, r) * 520;
    if (t < start) return [' ', null];
    if (t < start + 190) return [NOISE[Math.floor(hash(c + Math.floor(t / 45), r) * NOISE.length)], accent];
    const lit = shade(t, n);
    return [glyphs[r][c], mix(low, mix(ink, accent, 0.25 + 0.35 * (1 - lit)), ease(lit))];
  })));
}

/** Rows of the OPENCLI wordmark at time `t` in ms. */
export function wordmark(t) {
  const ink = parseHex(theme.ink), accent = parseHex(theme.accent);
  const still = !Number.isFinite(t);
  const beam = ((t % SWEEP_MS) / SWEEP_MS) * (WORD_COLS + 46) - 14;
  return wordGlyphs.map((row, r) => paint([...row].map((ch, c) => {
    if (ch === ' ') return [' ', null];
    if (still) return [ch, ink];
    const start = 260 + (c / WORD_COLS) * 800 + hash(c, r + 40) * 160;
    if (t < start) return [' ', null];
    if (t < start + 170) return [NOISE[Math.floor(hash(c, r + Math.floor(t / 45)) * NOISE.length)], accent];
    if (t < INTRO_MS) return [ch, ink];
    // The beam leans like the edges of the mark.
    const d = Math.abs(c + (r - 1.5) * 2 - beam);
    return [ch, mix(ink, accent, clamp(1 - d / 7))];
  })));
}

/** The header in the largest form that fits `cols` x `rows`. */
export function hero(t, cols, rows, info) {
  const fits = (max, n) => info.slice(0, n).map((l) => truncate(l, max));
  const beside = (size, top, mark, lines) => {
    const left = cube(t, size), side = Array(left.length).fill('');
    mark.forEach((l, i) => { side[top + i] = l; });
    lines.forEach((l, i) => { side[top + mark.length + 1 + i] = l; });
    return left.map((l, i) => `  ${l}  ${side[i]}`);
  };
  if (cols >= 76 && rows >= 13) return beside('large', 2, wordmark(t), fits(cols - 30, 4));
  if (cols >= 64 && rows >= 8) return beside('small', 0, wordmark(t), fits(cols - 20, 2));
  if (cols >= 34 && rows >= 8) return beside('small', 1, [bold(fg(theme.ink, 'OPENCLI'))], fits(cols - 20, 3));
  return rows >= 2 ? [`  ${bold(fg(theme.ink, 'OPENCLI'))}  ${truncate(info[0] || '', Math.max(1, cols - 14))}`] : [];
}

// Working indicator: a tiny hexagon with light running round its edge (two braille cells).
const RING = [[1, 0], [2, 0], [3, 1], [3, 2], [2, 3], [1, 3], [0, 2], [0, 1]];
const DOT = [[0x01, 0x08], [0x02, 0x10], [0x04, 0x20], [0x40, 0x80]];
export const SPINNER = RING.map((_, k) => {
  const cells = [0, 0];
  for (let i = 0; i < 5; i++) {
    const [x, y] = RING[(k + i) % RING.length];
    cells[x >> 1] |= DOT[y][x & 1];
  }
  return cells.map((b) => String.fromCharCode(0x2800 + b)).join('');
});
