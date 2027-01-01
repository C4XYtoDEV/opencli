// Small line diff for showing file edits.
import { bg, fg, padEnd, truncate } from './ansi.js';
import { t } from '../i18n.js';
import { theme } from '../theme.js';

/** Returns [{ op: ' ' | '-' | '+', text, a, b }] with line numbers on both sides. */
export function diffLines(before, after) {
  const A = before === '' ? [] : before.split('\n'), B = after === '' ? [] : after.split('\n');
  let s = 0, e = 0;
  while (s < A.length && s < B.length && A[s] === B[s]) s++;
  while (e < A.length - s && e < B.length - s && A[A.length - 1 - e] === B[B.length - 1 - e]) e++;
  const a = A.slice(s, A.length - e), b = B.slice(s, B.length - e);
  const mid = [];
  if (a.length * b.length > 4e6) {
    a.forEach((t) => mid.push(['-', t]));
    b.forEach((t) => mid.push(['+', t]));
  } else {
    const n = b.length + 1;
    const t = new Uint32Array((a.length + 1) * n);
    for (let i = a.length - 1; i >= 0; i--) for (let j = b.length - 1; j >= 0; j--) {
      t[i * n + j] = a[i] === b[j] ? t[(i + 1) * n + j + 1] + 1 : Math.max(t[(i + 1) * n + j], t[i * n + j + 1]);
    }
    let i = 0, j = 0;
    while (i < a.length || j < b.length) {
      if (i < a.length && j < b.length && a[i] === b[j]) { mid.push([' ', a[i]]); i++; j++; }
      else if (i < a.length && (j >= b.length || t[(i + 1) * n + j] >= t[i * n + j + 1])) mid.push(['-', a[i++]]);
      else mid.push(['+', b[j++]]);
    }
  }
  const all = [...A.slice(0, s).map((x) => [' ', x]), ...mid, ...(e ? A.slice(-e) : []).map((x) => [' ', x])];
  let an = 1, bn = 1;
  return all.map(([op, text]) => ({ op, text, a: op === '+' ? null : an++, b: op === '-' ? null : bn++ }));
}

export const countDiff = (d) => ({ add: d.filter((x) => x.op === '+').length, del: d.filter((x) => x.op === '-').length });

/** Parses a unified diff, such as the ones Codex sends. */
export function parseUnified(text) {
  const out = [];
  let a = 1, b = 1, seen = false;
  for (const l of text.replace(/\n$/, '').split('\n')) {
    const h = /^@@ -(\d+)(?:,\d+)? \+(\d+)/.exec(l);
    if (h) { a = +h[1]; b = +h[2]; if (seen) out.push({ gap: true }); seen = true; continue; }
    if (/^(---|\+\+\+|diff |index |\\ )/.test(l) && !(seen && /^[-+]/.test(l) && !/^(---|\+\+\+) /.test(l))) continue;
    const op = l[0] === '+' || l[0] === '-' ? l[0] : ' ';
    out.push({ op, text: l.slice(1), a: op === '+' ? null : a++, b: op === '-' ? null : b++ });
  }
  return out;
}

/** Draws the changed lines with a little context. */
export function renderDiff(d, cols, { context = 2, max = 24 } = {}) {
  const show = d.map((x, i) => x.gap || d.slice(Math.max(0, i - context), i + context + 1).some((y) => y.op === '+' || y.op === '-'));
  const num = String(Math.max(1, ...d.map((x) => x.b || x.a || 0))).length;
  const rows = [];
  let hidden = false;
  d.forEach((x, i) => {
    if (!show[i] || x.gap) { hidden = true; return; }
    if (hidden && rows.length) rows.push(fg(theme.faint, `${' '.repeat(num)} ⋯`));
    hidden = false;
    const body = `${String(x.b || x.a).padStart(num)} ${x.op} ${x.text.replace(/\t/g, '    ')}`;
    const cut = truncate(body, cols);
    if (x.op === ' ') rows.push(fg(theme.muted, cut));
    else rows.push(bg(x.op === '+' ? theme.addBg : theme.delBg, fg(x.op === '+' ? theme.ok : theme.bad, padEnd(cut, cols))));
  });
  return rows.length > max ? [...rows.slice(0, max), fg(theme.faint, t('out.more', rows.length - max))] : rows;
}
