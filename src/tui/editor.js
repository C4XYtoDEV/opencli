// The text field: multi-line editing, history, folded pastes and attached pictures.
import { t } from '../i18n.js';
import { graphemes, truncate, width } from './ansi.js';

const FOLD_LINES = 6;
const FOLD_CHARS = 1200;

export class Editor {
  constructor({ history = [] } = {}) {
    this.value = '';
    this.pos = 0;
    this.history = history;
    this.hist = -1;
    this.draft = '';
    this.pastes = new Map();
    this.pasteCount = 0;
    this.images = new Map();
    this.imageCount = 0;
  }

  set(text, pos = text.length) { this.value = text; this.pos = pos; }
  clear() { this.set(''); this.hist = -1; this.pastes.clear(); this.images.clear(); }
  insert(text) {
    this.value = this.value.slice(0, this.pos) + text + this.value.slice(this.pos);
    this.pos += text.length;
  }

  paste(text) {
    const lines = text.split('\n').length;
    if (lines <= FOLD_LINES && text.length <= FOLD_CHARS) return this.insert(text);
    const id = ++this.pasteCount;
    const tag = lines > 1 ? t('paste.lines', id, lines) : t('paste.chars', id, text.length);
    this.pastes.set(tag, text);
    this.insert(tag);
  }

  /** Puts a picture into the message, shown by its name. */
  attach(image) {
    const tag = t('image.tag', ++this.imageCount, image.name && truncate(image.name, 30));
    this.images.set(tag, { ...image, tag });
    const before = this.value[this.pos - 1], after = this.value[this.pos];
    this.insert(`${before && !/\s/.test(before) ? ' ' : ''}${tag}${after && /\s/.test(after) ? '' : ' '}`);
  }

  /** The pictures still in the text, in the order they stand there. */
  attached() {
    return [...this.images.values()].filter((i) => this.value.includes(i.tag)).sort((a, b) => this.value.indexOf(a.tag) - this.value.indexOf(b.tag));
  }

  /** Brings back a message that could not be sent. */
  restore(text, images = []) {
    this.set(text);
    for (const i of images) this.images.set(i.tag, i);
  }

  /** How much Backspace takes: a folded paste or a picture goes as a whole. */
  back() {
    const before = this.value.slice(0, this.pos);
    const tag = [...this.pastes.keys(), ...this.images.keys()].find((x) => before.endsWith(x));
    return tag ? tag.length : this.prev();
  }

  /** The text with folded pastes put back. */
  expand() {
    let v = this.value;
    for (const [tag, text] of this.pastes) v = v.split(tag).join(text);
    return v;
  }

  remember(text) {
    if (text.trim() && this.history.at(-1) !== text) this.history.push(text);
    if (this.history.length > 200) this.history.shift();
  }

  prev() { const g = graphemes(this.value.slice(0, this.pos)); return g.length ? g.at(-1).length : 0; }
  next() { const g = graphemes(this.value.slice(this.pos, this.pos + 40)); return g.length ? g[0].length : 0; }
  wordLeft() { return this.value.slice(0, this.pos).replace(/[\p{L}\p{N}_]*[^\p{L}\p{N}_]*$/u, '').length; }
  wordRight() { return this.pos + (/^[^\p{L}\p{N}_]*[\p{L}\p{N}_]*/u.exec(this.value.slice(this.pos))?.[0].length || 0); }
  lineStart() { return this.value.lastIndexOf('\n', this.pos - 1) + 1; }
  lineEnd() { const i = this.value.indexOf('\n', this.pos); return i < 0 ? this.value.length : i; }
  cut(from, to) { this.value = this.value.slice(0, from) + this.value.slice(to); this.pos = from; }

  /** Lays the text out in `cols` columns. Also gives the cursor's place. */
  layout(cols) {
    const rows = [];
    let start = 0, text = '', w = 0, i = 0;
    let cur = null;
    const mark = () => { if (i === this.pos) cur = { row: rows.length, col: w }; };
    for (const g of graphemes(this.value)) {
      if (g === '\n') { mark(); rows.push({ text, start, end: i }); i += 1; start = i; text = ''; w = 0; continue; }
      const gw = width(g);
      if (w + gw > cols) { rows.push({ text, start, end: i }); start = i; text = ''; w = 0; }
      mark();
      text += g; w += gw; i += g.length;
    }
    if (w >= cols && i === this.pos) { rows.push({ text, start, end: i }); start = i; text = ''; w = 0; }
    mark();
    rows.push({ text, start, end: i });
    return { rows, cursor: cur || { row: rows.length - 1, col: w } };
  }

  /** Moves by one visual row. False when already at the edge. */
  vertical(dir, cols) {
    const { rows, cursor } = this.layout(cols);
    const row = rows[cursor.row + dir];
    if (!row) return false;
    let w = 0, p = row.start;
    for (const g of graphemes(row.text)) { if (w + width(g) > cursor.col) break; w += width(g); p += g.length; }
    this.pos = p;
    return true;
  }

  recall(dir) {
    if (!this.history.length) return;
    if (this.hist < 0) { if (dir > 0) return; this.draft = this.value; this.hist = this.history.length; }
    this.hist += dir;
    if (this.hist >= this.history.length) { this.hist = -1; this.set(this.draft); return; }
    this.hist = Math.max(0, this.hist);
    this.set(this.history[this.hist]);
  }

  /** Handles an editing key. Returns true when the key was used. */
  key(k, cols) {
    const word = k.ctrl || k.alt;
    switch (k.name) {
      case 'left': this.pos = word ? this.wordLeft() : this.pos - this.prev(); return true;
      case 'right': this.pos = word ? this.wordRight() : this.pos + this.next(); return true;
      case 'home': this.pos = this.lineStart(); return true;
      case 'end': this.pos = this.lineEnd(); return true;
      case 'up': if (!this.vertical(-1, cols)) this.recall(-1); return true;
      case 'down': if (!this.vertical(1, cols)) this.recall(1); return true;
      case 'backspace': this.cut(word ? this.wordLeft() : this.pos - this.back(), this.pos); return true;
      case 'delete': this.cut(this.pos, word ? this.wordRight() : this.pos + this.next()); return true;
    }
    if (k.ctrl) {
      if (k.name === 'a') { this.pos = this.lineStart(); return true; }
      if (k.name === 'e') { this.pos = this.lineEnd(); return true; }
      if (k.name === 'u') { this.cut(this.lineStart(), this.pos); return true; }
      if (k.name === 'k') { this.cut(this.pos, this.lineEnd()); return true; }
      if (k.name === 'w') { this.cut(this.wordLeft(), this.pos); return true; }
      return false;
    }
    if (k.alt) {
      if (k.name === 'b') { this.pos = this.wordLeft(); return true; }
      if (k.name === 'f') { this.pos = this.wordRight(); return true; }
      return false;
    }
    if (k.ch) { this.insert(k.ch); return true; }
    return false;
  }
}
