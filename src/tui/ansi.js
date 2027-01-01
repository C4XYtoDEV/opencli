// Colour, width and wrapping helpers. Everything that measures text goes through here.

const ANSI = /\x1b\[[0-9;:?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;
const segmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' });

export const strip = (s) => s.replace(ANSI, '');

function colorDepth() {
  const e = process.env;
  if (e.NO_COLOR) return 0;
  if (/truecolor|24bit/i.test(e.COLORTERM || '') || e.WT_SESSION || process.platform === 'win32') return 24;
  if (/256/.test(e.TERM || '')) return 8;
  return process.stdout.isTTY ? 4 : 0;
}
let depth = colorDepth();
export const setColorDepth = (d) => { depth = d; };

export function parseHex(hex) {
  const n = parseInt(hex.slice(1), 16);
  return [n >> 16, (n >> 8) & 255, n & 255];
}
export const mix = (a, b, t) => a.map((v, i) => Math.round(v + (b[i] - v) * t));

// With 256 colours there is a 6x6x6 cube and a finer ramp of greys. Near-greys use the ramp, or
// every shade of the interface would fall into one of five steps. Tints keep their hue.
const LEVELS = [0, 95, 135, 175, 215, 255];
const nearest = (v) => LEVELS.reduce((best, l, i) => (Math.abs(l - v) < Math.abs(LEVELS[best] - v) ? i : best), 0);
export function to256([r, g, b]) {
  const [x, y, z] = [r, g, b].map(nearest), cube = 16 + 36 * x + 6 * y + z;
  if (Math.max(r, g, b) - Math.min(r, g, b) > 12) return cube;
  const grey = (r + g + b) / 3, step = Math.max(0, Math.min(23, Math.round((grey - 8) / 10)));
  return Math.abs(LEVELS[y] - grey) <= Math.abs(8 + 10 * step - grey) ? cube : 232 + step;
}

function code([r, g, b], bg) {
  if (depth === 24) return `\x1b[${bg ? 48 : 38};2;${r};${g};${b}m`;
  return `\x1b[${bg ? 48 : 38};5;${to256([r, g, b])}m`;
}
const rgbOf = (c) => (typeof c === 'string' ? parseHex(c) : c);
export const fg = (c, s) => (depth < 8 || !s ? s : `${code(rgbOf(c), false)}${s}\x1b[39m`);
export const bg = (c, s) => (depth < 8 ? s : `${code(rgbOf(c), true)}${s}\x1b[49m`);

const sgr = (on, off) => (s) => (depth === 0 || !s ? s : `\x1b[${on}m${s}\x1b[${off}m`);
export const bold = sgr(1, 22);
export const italic = sgr(3, 23);
export const underline = sgr(4, 24);
export const strike = sgr(9, 29);

function clusterWidth(g) {
  const cp = g.codePointAt(0);
  if (cp < 32 || (cp >= 0x7f && cp < 0xa0)) return 0;
  if (cp < 0x300) return 1;
  if (/^\p{M}|^[\u200b-\u200f\u2060\ufeff]/u.test(g)) return 0;
  if (g.includes('\ufe0f') || /^\p{Emoji_Presentation}/u.test(g)) return 2;
  if (
    (cp >= 0x1100 && cp <= 0x115f) || (cp >= 0x2e80 && cp <= 0x303e) || (cp >= 0x3041 && cp <= 0xa4cf) ||
    (cp >= 0xac00 && cp <= 0xd7a3) || (cp >= 0xf900 && cp <= 0xfaff) || (cp >= 0xfe30 && cp <= 0xfe6f) ||
    (cp >= 0xff00 && cp <= 0xff60) || (cp >= 0xffe0 && cp <= 0xffe6) || (cp >= 0x20000 && cp <= 0x3fffd)
  ) return 2;
  return 1;
}

export const graphemes = (s) => Array.from(segmenter.segment(s), (x) => x.segment);

export function width(s) {
  const t = strip(s);
  if (/^[\x20-\x7e]*$/.test(t)) return t.length;
  let w = 0;
  for (const g of graphemes(t)) w += clusterWidth(g);
  return w;
}

// Splits into [escape | grapheme] tokens, so that styles survive cutting.
function* tokens(s) {
  let last = 0;
  for (const m of s.matchAll(ANSI)) {
    if (m.index > last) for (const g of graphemes(s.slice(last, m.index))) yield { g, w: clusterWidth(g) };
    yield { esc: m[0] };
    last = m.index + m[0].length;
  }
  if (last < s.length) for (const g of graphemes(s.slice(last))) yield { g, w: clusterWidth(g) };
}

export function truncate(s, max, tail = '…') {
  if (width(s) <= max) return s;
  let out = '', w = 0, styled = false;
  for (const t of tokens(s)) {
    if (t.esc) { out += t.esc; styled = true; continue; }
    if (w + t.w > max - width(tail)) break;
    out += t.g; w += t.w;
  }
  return out + tail + (styled ? '\x1b[0m' : '');
}

export const padEnd = (s, w) => s + ' '.repeat(Math.max(0, w - width(s)));

// Tracks open SGR codes so a wrapped line can reopen them.
function applySgr(open, esc) {
  const m = /^\x1b\[([0-9;]*)m$/.exec(esc);
  if (!m) return;
  const p = m[1];
  if (p === '' || p === '0') { open.clear(); return; }
  const key = /^(38|39)/.test(p) ? 'fg' : /^(48|49)/.test(p) ? 'bg' : /^(1|2|22)$/.test(p) ? 'bold'
    : /^(3|23)$/.test(p) ? 'italic' : /^(4|24)$/.test(p) ? 'under' : /^(9|29)$/.test(p) ? 'strike' : p;
  if (/^(39|49|22|23|24|29)$/.test(p)) open.delete(key);
  else open.set(key, esc);
}

/** Wraps styled text to `max` columns, on words where it can. */
export function wrap(s, max, { hard = false } = {}) {
  max = Math.max(1, max);
  const out = [];
  for (const raw of s.split('\n')) {
    if (width(raw) <= max) { out.push(raw); continue; }
    const open = new Map();
    let line = '', w = 0, word = '', ww = 0;
    const startLine = () => { line = [...open.values()].join(''); w = 0; };
    let openAtWord = new Map();
    const pushLine = () => { out.push(line.replace(/ +$/, '') + (line.includes('\x1b[') ? '\x1b[0m' : '')); };
    const flushWord = () => { line += word; w += ww; word = ''; ww = 0; };
    for (const t of tokens(raw)) {
      if (t.esc) { word += t.esc; applySgr(open, t.esc); continue; }
      const space = t.g === ' ';
      if (space && !hard) {
        flushWord();
        if (w + 1 > max) { pushLine(); startLine(); } else { line += ' '; w += 1; }
        openAtWord = new Map(open);
        continue;
      }
      if (w + ww + t.w > max) {
        if (!hard && w > 0 && ww + t.w <= max) {
          pushLine();
          line = [...openAtWord.values()].join(''); w = 0;
        } else {
          flushWord(); pushLine(); startLine(); openAtWord = new Map(open);
        }
      }
      word += t.g; ww += t.w;
    }
    flushWord();
    pushLine();
  }
  return out;
}
