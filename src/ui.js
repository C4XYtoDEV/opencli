// The panels that take the place of the input field: lists, key entry, approvals.
import { t } from './i18n.js';
import { Editor } from './tui/editor.js';
import { bold, fg, padEnd, strip, truncate, width, wrap } from './tui/ansi.js';
import { renderDiff } from './tui/diff.js';
import { theme } from './theme.js';

const fold = (s) => s.toLowerCase().normalize('NFD').replace(/\p{M}/gu, '').replace(/ł/g, 'l');

/** Ranks items by how well they match every word of the query. */
export function search(items, query, textOf) {
  const words = fold(query).split(/\s+/).filter(Boolean);
  if (!words.length) return items;
  return items.map((item, i) => {
    const text = fold(textOf(item));
    let score = 0;
    for (const w of words) {
      const at = text.indexOf(w);
      if (at < 0) return null;
      score += at === 0 || /[^\p{L}\p{N}]/u.test(text[at - 1]) ? 2 : 1;
    }
    return { item, i, score };
  }).filter(Boolean).sort((a, b) => b.score - a.score || a.i - b.i).map((x) => x.item);
}

export const keysHint = (...pairs) => pairs.map(([k, what]) => `${fg(theme.text, k)} ${fg(theme.muted, what)}`).join(fg(theme.faint, '   '));
const heading = (title, sub, cols) => [` ${bold(fg(theme.ink, title))}`, ...(sub ? wrap(fg(theme.muted, sub), cols - 2).map((l) => ` ${l}`) : [])];

export class Picker {
  /**
   * o: { title, sub, items: [{ label, detail, group, mark, value }], filter, empty, onMove, onPick, onCancel, onPaste, extra(query) }
   */
  constructor(o) {
    Object.assign(this, { items: [], index: 0, loading: false, ...o });
    this.editor = new Editor();
    const at = this.items.findIndex((i) => i.current);
    if (at > 0) this.index = at;
  }

  shown() {
    const q = this.editor.value.trim();
    const list = search(this.items, q, (i) => `${strip(i.label)} ${i.keywords || ''} ${i.group || ''}`);
    return q && this.extra ? [...list, ...this.extra(q)] : list;
  }

  render(cols, rows) {
    const list = this.shown();
    this.index = Math.max(0, Math.min(this.index, list.length - 1));
    const out = [fg(theme.line, '─'.repeat(cols)), ...heading(this.title, this.sub, cols)];
    let cursor = null;
    if (this.filter) {
      const { rows: r, cursor: c } = this.editor.layout(cols - 6);
      out.push(` ${fg(theme.accent, '›')} ${r[0].text || fg(theme.faint, t('list.search'))}`);
      cursor = { row: out.length - 1, col: 3 + (c.row ? 0 : c.col) };
    }
    out.push('');

    // Group names take rows too, so the window is measured in rows.
    const room = Math.max(3, Math.min(16, rows - out.length - 3));
    const grouped = !this.editor.value.trim();
    const lines = [];
    let chosen = 0;
    list.forEach((item, i) => {
      if (grouped && item.group && item.group !== list[i - 1]?.group) { if (lines.length) lines.push(''); lines.push(` ${fg(theme.muted, item.group)}`); }
      const on = i === this.index;
      if (on) chosen = lines.length;
      const detail = item.detail ? (width(item.detail) < cols / 2 ? item.detail : truncate(item.detail, Math.floor(cols / 2))) : '';
      const space = cols - 5 - (detail ? width(detail) + 2 : 0);
      const label = truncate(item.label, Math.max(8, space));
      const text = on ? bold(fg(theme.ink, label)) : fg(theme.text, label);
      const mark = item.mark ? `${item.mark} ` : '';
      lines.push(` ${on ? fg(theme.accent, '›') : ' '} ${padEnd(mark + text, space)}  ${fg(theme.muted, detail)}`);
    });
    const from = Math.max(0, Math.min(chosen - Math.floor(room / 2), lines.length - room));
    const view = lines.slice(from, from + room);
    if (from > 0 && view.length) view[0] = ` ${fg(theme.faint, `  ${t('list.above', from)}`)}`;
    if (from + room < lines.length) view[view.length - 1] = ` ${fg(theme.faint, `  ${t('list.below', lines.length - from - room)}`)}`;
    out.push(...view);
    if (!list.length && !this.loading) out.push(` ${fg(theme.muted, this.empty || t('list.empty'))}`);
    if (this.loading) out.push(` ${fg(theme.muted, `  ${t('list.loading')}`)}`);
    if (this.note) out.push('', ...wrap(this.note, cols - 2).map((l) => ` ${l}`));
    out.push('', ` ${keysHint(['↑↓', t('key.move')], ['Enter', t('key.confirm')], ['Esc', t(this.onCancel ? 'key.back' : 'key.close')])}`);
    return { lines: out, cursor };
  }

  key(k, close) {
    const list = this.shown(), was = this.index;
    const step = (d) => { this.index = (this.index + d + list.length) % Math.max(1, list.length); };
    if (k.name === 'escape' || (k.ctrl && k.name === 'c')) { close(); this.onCancel?.(); } else if (k.name === 'up' || (k.ctrl && k.name === 'p')) step(-1);
    else if (k.name === 'down' || k.name === 'tab' || (k.ctrl && k.name === 'n')) step(1);
    else if (k.name === 'pageup') this.index = Math.max(0, this.index - 10);
    else if (k.name === 'pagedown') this.index = Math.min(list.length - 1, this.index + 10);
    else if (k.name === 'enter') { const item = list[this.index]; if (item) { close(); this.onPick(item.value, item); } } else if (this.filter) { const before = this.editor.value; this.editor.key(k, 1e6); if (this.editor.value !== before) this.index = 0; } else if (/^[1-9]$/.test(k.ch || '') && list[k.ch - 1]) { this.index = k.ch - 1; }
    if (this.index !== was) this.onMove?.(list[this.index]?.value);
  }

  paste(text, close) {
    if (this.onPaste?.(text, close)) return;
    if (this.filter) { this.editor.insert(text.replace(/\s+/g, ' ')); this.index = 0; }
  }
}

export class Field {
  /** o: { title, sub, secret, value, optional, hint, onSubmit, onCancel, onOpen } */
  constructor(o) {
    Object.assign(this, o);
    this.editor = new Editor();
    this.editor.set(o.value || '');
  }

  render(cols) {
    const v = this.editor.value;
    const out = [fg(theme.line, '─'.repeat(cols)), ...heading(this.title, this.sub, cols), ''];
    // A key shows only its first and last characters.
    const shown = this.secret ? (v.length > 14 ? `${v.slice(0, 6)}${'•'.repeat(Math.min(24, v.length - 10))}${v.slice(-4)}` : '•'.repeat(v.length)) : v;
    const text = truncate(shown, cols - 6);
    out.push(` ${fg(theme.accent, '›')} ${text || fg(theme.faint, this.hint || '')}`);
    const cursor = { row: out.length - 1, col: 3 + (this.secret ? width(text) : Math.min(cols - 6, width(v.slice(0, this.editor.pos)))) };
    if (this.error) out.push('', ...wrap(fg(theme.bad, this.error), cols - 2).map((l) => ` ${l}`));
    if (this.busy) out.push('', ` ${fg(theme.muted, this.busy)}`);
    out.push('', ` ${keysHint(['Enter', t('key.next')], ...(this.onOpen ? [['Ctrl+O', t('key.page')]] : []), ['Esc', t('key.back')])}`);
    return { lines: out, cursor: this.busy ? null : cursor };
  }

  async key(k, close) {
    if (k.name === 'escape' || (k.ctrl && k.name === 'c')) { this.closed = true; close(); this.onCancel?.(); return; }
    if (this.busy) return;
    if (k.ctrl && k.name === 'o') { this.onOpen?.(); return; }
    if (k.name === 'enter') {
      const v = this.editor.value.trim();
      if (!v && !this.optional) return;
      this.error = null;
      try { await this.onSubmit(v, this, close); } catch (e) { this.busy = null; this.error = e.message; }
      return;
    }
    if (k.name !== 'up' && k.name !== 'down') { this.error = null; this.editor.key(k, 1e6); }
  }

  paste(text) { if (!this.busy) { if (this.error && this.secret) this.editor.clear(); this.error = null; this.editor.insert(text.replace(/\s+/g, '')); } }
}

export class Approval {
  /** `all` offers to stop asking altogether. It comes last, so that 3 always means no. */
  constructor(req, done, { all = true } = {}) {
    this.req = req;
    this.done = done;
    this.index = 0;
    this.editor = null;
    const kind = ['shell', 'edit', 'write', 'read'].includes(req.kind) ? req.kind : 'other', title = t(`ask.${kind}`);
    this.title = req.outside && req.kind !== 'read' ? t('ask.outside', title) : title;
    this.options = [t('ask.yes'), t(`always.${req.outside ? 'place' : kind}`), t('ask.no'), ...(all ? [t('always.all')] : [])];
  }

  render(cols, rows) {
    const { req } = this;
    const out = [fg(theme.warn, '─'.repeat(cols)), ` ${bold(fg(theme.ink, this.title))}`, ''];
    if (req.diffs?.length) {
      const room = Math.max(4, rows - 12 - req.diffs.length * 2);
      for (const d of req.diffs.slice(0, 4)) {
        out.push(` ${fg(theme.ink, truncate(d.path, cols - 2))}`);
        out.push(...renderDiff(d.diff, cols - 3, { max: Math.max(3, Math.floor(room / Math.min(4, req.diffs.length))) }).map((l) => `  ${l}`));
      }
      if (req.diffs.length > 4) out.push(` ${fg(theme.muted, t('ask.files', req.diffs.length - 4))}`);
    } else {
      const lines = wrap(req.title, cols - 4);
      const room = Math.max(3, rows - 12);
      out.push(...lines.slice(0, room).map((l) => `  ${fg(theme.ink, l)}`));
      // Never hide part of a command that is waiting for a yes.
      if (lines.length > room) out.push(`  ${fg(theme.warn, t('ask.lines', lines.length - room))}`);
    }
    if (req.cwd) out.push(`  ${fg(theme.muted, t('ask.in', req.cwd))}`);
    if (req.reason) out.push(...wrap(fg(theme.muted, req.reason), cols - 4).map((l) => `  ${l}`));
    out.push('');
    let cursor = null;
    if (this.editor) {
      const { rows: r, cursor: c } = this.editor.layout(cols - 6);
      out.push(` ${fg(theme.muted, t('ask.instead'))}`);
      r.forEach((x, i) => out.push(` ${i ? ' ' : fg(theme.accent, '›')} ${x.text}`));
      cursor = { row: out.length - r.length + c.row, col: 3 + c.col };
      out.push('', ` ${keysHint(['Enter', t('key.send')], ['Esc', t('key.back')])}`);
    } else {
      this.options.forEach((o, i) => out.push(` ${i === this.index ? fg(theme.accent, '›') : ' '} ${fg(theme.muted, `${i + 1}`)} ${i === this.index ? bold(fg(theme.ink, o)) : fg(theme.text, o)}`));
      out.push('', ` ${keysHint(['Enter', t('key.confirm')], [`1–${this.options.length}`, t('key.direct')], ['Esc', t('key.refuse')])}`);
    }
    return { lines: out, cursor };
  }

  choose(i) {
    if (i === 2) { this.editor = new Editor(); return; }
    this.done({ yes: true, always: i === 1, all: i === 3 });
  }

  key(k) {
    if (this.editor) {
      if (k.name === 'escape') this.editor = null;
      else if (k.ctrl && k.name === 'c') this.done({ yes: false, stop: true });
      else if (k.name === 'enter') this.done({ yes: false, message: this.editor.value.trim() || undefined });
      else this.editor.key(k, 1e6);
      return;
    }
    if (k.name === 'escape' || (k.ctrl && k.name === 'c')) this.done({ yes: false, stop: true });
    else if (k.name === 'up') this.index = (this.index + this.options.length - 1) % this.options.length;
    else if (k.name === 'down' || k.name === 'tab') this.index = (this.index + 1) % this.options.length;
    else if (k.name === 'enter') this.choose(this.index);
    else if (/^[1-9]$/.test(k.ch || '') && this.options[k.ch - 1]) this.choose(k.ch - 1);
  }

  paste(text) { this.editor?.insert(text.replace(/\n/g, ' ')); }
}
