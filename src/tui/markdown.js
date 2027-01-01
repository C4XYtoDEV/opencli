// Streaming markdown. A source line is rendered for good once it is complete,
// so text already on screen never has to be drawn again.
import { bold, fg, italic, padEnd, strike, truncate, underline, width, wrap } from './ansi.js';
import { theme } from '../theme.js';

const KEYWORDS = new Set(('abstract and as async await break case catch class const continue def default del delete do elif else enum except export extends ' +
  'false False final finally fn for foreach from func function global if impl implements import in instanceof interface is lambda let match mod mut new nil None not null ' +
  'of or package pass private protected pub public raise return self static struct super switch this throw trait true True try type typeof undefined use var void where while with yield ' +
  'echo then fi done esac local param begin end select insert update into values set create table').split(' '));

function highlight(line, lang) {
  if (!lang || /^(text|txt|plain|console|output|markdown|md)$/i.test(lang)) return fg(theme.text, line);
  if (/^diff|patch$/i.test(lang)) {
    return fg(line[0] === '+' ? theme.ok : line[0] === '-' ? theme.bad : line.startsWith('@@') ? theme.muted : theme.text, line);
  }
  const hash = /^(py|python|sh|bash|zsh|shell|powershell|ps1|pwsh|ya?ml|toml|ini|rb|ruby|r|make|dockerfile|perl)$/i.test(lang);
  const re = new RegExp(`(${hash ? '#.*' : '\\/\\/.*|\\/\\*.*?(?:\\*\\/|$)|<!--.*?(?:-->|$)'}${/^sql|lua$/i.test(lang) ? '|--.*' : ''})|("(?:[^"\\\\]|\\\\.)*"|'(?:[^'\\\\]|\\\\.)*'|\`(?:[^\`\\\\]|\\\\.)*\`)|(\\b\\d[\\w.]*\\b)|([A-Za-z_$][\\w$]*)`, 'g');
  let out = '', last = 0;
  for (const m of line.matchAll(re)) {
    out += fg(theme.text, line.slice(last, m.index));
    if (m[1]) out += fg(theme.faint, m[0]);
    else if (m[2]) out += fg(theme.ok, m[0]);
    else if (m[3]) out += fg(theme.warn, m[0]);
    else if (KEYWORDS.has(m[0])) out += fg(theme.accent, m[0]);
    else out += fg(theme.ink, m[0]);
    last = m.index + m[0].length;
  }
  return out + fg(theme.text, line.slice(last));
}

export function inline(s) {
  const keep = [];
  const hold = (v) => `\x00${keep.push(v) - 1}\x00`;
  s = s.replace(/(`+)(.+?)\1/g, (_, __, c) => hold(fg(theme.accent, c.trim() || c)));
  s = s.replace(/\\([\\`*_{}[\]()#+\-.!|>~])/g, (_, c) => hold(c));
  s = s.replace(/!?\[([^\]]+)\]\((<[^>]+>|[^)\s]+)[^)]*\)/g, (_, t, u) => {
    u = u.replace(/^<|>$/g, '');
    return t === u ? hold(underline(u)) : `${underline(t)} ${hold(fg(theme.muted, `(${u})`))}`;
  });
  s = s.replace(/\*\*(?=\S)(.+?)(?<=\S)\*\*/g, (_, t) => bold(t));
  s = s.replace(/(?<![\w])__(?=\S)(.+?)(?<=\S)__(?![\w])/g, (_, t) => bold(t));
  s = s.replace(/(?<![\w*])\*(?=[^\s*])(.+?)(?<=[^\s*])\*(?![\w*])/g, (_, t) => italic(t));
  s = s.replace(/(?<![\w_])_(?=[^\s_])(.+?)(?<=[^\s_])_(?![\w_])/g, (_, t) => italic(t));
  s = s.replace(/~~(.+?)~~/g, (_, t) => strike(t));
  return s.replace(/\x00(\d+)\x00/g, (_, i) => keep[i]);
}

const cells = (row) => row.trim().replace(/^\||\|$/g, '').split(/(?<!\\)\|/).map((c) => c.trim().replace(/\\\|/g, '|'));

function table(rows, cols) {
  const grid = rows.filter((_, i) => i !== 1).map((r) => cells(r).map(inline));
  const n = Math.max(...grid.map((r) => r.length));
  const room = Math.max(n * 4, cols - (n - 1) * 3);
  const w = Array.from({ length: n }, (_, c) => Math.max(1, ...grid.map((r) => width(r[c] || ''))));
  // Shrink the widest column until the table fits.
  while (w.reduce((a, b) => a + b, 0) > room) { const i = w.indexOf(Math.max(...w)); if (w[i] <= 4) break; w[i]--; }
  const out = [];
  grid.forEach((r, i) => {
    const parts = w.map((cw, c) => wrap(r[c] || '', cw));
    for (let k = 0; k < Math.max(...parts.map((p) => p.length)); k++) {
      out.push(parts.map((p, c) => { const t = padEnd(truncate(p[k] || '', w[c]), w[c]); return i ? t : bold(t); }).join(fg(theme.line, ' │ ')).trimEnd());
    }
    if (!i) out.push(fg(theme.line, w.map((cw) => '─'.repeat(cw)).join('─┼─')));
  });
  return out;
}

export class Markdown {
  constructor(cols) { this.cols = cols; this.rest = ''; this.fence = null; this.rows = []; this.blank = true; }

  line(src) {
    const cols = this.cols;
    const f = /^(\s*)(`{3,}|~{3,})\s*([\w+#.-]*)/.exec(src);
    if (this.fence) {
      if (f && f[2][0] === this.fence.mark[0] && f[2].length >= this.fence.mark.length && !f[3]) { this.fence = null; return []; }
      return wrap(src.replace(/\t/g, '    ').replace(new RegExp(`^ {0,${this.fence.indent}}`), ''), cols - 2, { hard: true })
        .map((l) => `  ${highlight(l, this.fence.lang)}`);
    }
    if (f) { this.fence = { mark: f[2], lang: f[3], indent: f[1].length }; return f[3] ? [fg(theme.faint, `  ${f[3]}`)] : []; }
    if (!src.trim()) return [''];
    let m;
    if ((m = /^(#{1,6})\s+(.*?)\s*#*$/.exec(src))) return wrap(bold(fg(theme.ink, m[1].length === 1 ? inline(m[2]).toUpperCase() : inline(m[2]))), cols);
    if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(src)) return [fg(theme.line, '─'.repeat(Math.min(cols, 40)))];
    if ((m = /^\s*>\s?(.*)$/.exec(src))) return wrap(inline(m[1]), cols - 2).map((l) => fg(theme.line, '│ ') + fg(theme.muted, l));
    if ((m = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/.exec(src))) {
      const pad = ' '.repeat(Math.min(12, m[1].replace(/\t/g, '  ').length));
      let mark = /\d/.test(m[2]) ? m[2] : '•', body = m[3];
      const box = /^\[([ xX])\]\s+/.exec(body);
      if (box) { mark = box[1] === ' ' ? '□' : '■'; body = body.slice(box[0].length); }
      const hang = ' '.repeat(mark.length + 1);
      return wrap(inline(body), cols - pad.length - hang.length).map((l, i) => pad + (i ? hang : `${fg(theme.muted, mark)} `) + l);
    }
    return wrap(inline(src.trim()), cols);
  }

  flushTable() {
    const rows = this.rows;
    this.rows = [];
    if (!rows.length) return [];
    return rows.length > 1 && /^\s*\|?[\s:|-]+$/.test(rows[1]) && rows[1].includes('-') ? table(rows, this.cols) : rows.flatMap((r) => this.line(r));
  }

  feed(src) {
    if (!this.fence && /^\s*\|.*\|?\s*$/.test(src)) { this.rows.push(src); return []; }
    return [...this.flushTable(), ...this.line(src)];
  }

  // Outside code: never two blank rows in a row, and none at the very start.
  take(src) {
    const code = !!this.fence;
    return this.feed(src).filter((l) => {
      const blank = !l.trim();
      const keep = code || !(blank && this.blank);
      this.blank = blank;
      return keep;
    });
  }

  /** Adds streamed text and returns the rows that are now final. */
  push(delta) {
    const parts = (this.rest + delta).split('\n');
    this.rest = parts.pop();
    return parts.flatMap((p) => this.take(p.replace(/\r$/, '')));
  }

  /** Rows still being written, for the live area only. */
  tail() {
    const saved = { fence: this.fence && { ...this.fence }, rows: [...this.rows] };
    const out = this.rows.length ? [...this.flushTable(), ...(this.rest ? this.line(this.rest) : [])] : this.rest ? this.line(this.rest) : [];
    this.fence = saved.fence;
    this.rows = saved.rows;
    return out;
  }

  end() {
    const out = this.rest ? this.take(this.rest) : [];
    this.rest = '';
    return [...out, ...this.flushTable()];
  }
}

export const renderMarkdown = (text, cols) => { const m = new Markdown(cols); return [...m.push(text), ...m.end()]; };
