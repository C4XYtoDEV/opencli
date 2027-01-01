// Inline renderer. Finished output goes into normal scrollback; only the "live"
// block at the bottom (input, spinner, menus) is ever redrawn.
import { strip, truncate, width } from './ansi.js';

export class Screen {
  constructor(out = process.stdout) {
    this.out = out;
    this.live = [];
    this.cursor = null;
    this.at = { row: 0, col: 0 };
    this.pending = [];
  }

  get cols() { return Math.max(20, this.out.columns || 80); }
  get rows() { return Math.max(8, this.out.rows || 24); }

  /** Queue lines that become permanent scrollback on the next render. */
  print(lines) { this.pending.push(...(Array.isArray(lines) ? lines : [lines])); }

  render(live, cursor = null) {
    const max = this.rows - 1;
    let cut = 0;
    if (live.length > max) { cut = live.length - max; live = live.slice(cut); }
    live = live.map((l) => (width(l) > this.cols - 1 ? truncate(l, this.cols - 1) : l));
    if (!live.length) live = [''];
    if (cursor) cursor = { row: Math.max(0, cursor.row - cut), col: Math.min(cursor.col, this.cols - 1) };

    const printed = this.pending;
    this.pending = [];
    const same = !printed.length && live.length === this.live.length && live.every((l, i) => l === this.live[i]);
    if (same && cursor?.row === this.cursor?.row && cursor?.col === this.cursor?.col) return;

    let s = '\x1b[?2026h\x1b[?25l';
    s += this.at.row ? `\x1b[${this.at.row}A\r` : '\r';
    for (const line of printed) s += `\x1b[K${line}\r\n`;
    live.forEach((line, i) => {
      // Rows that already show the right text are skipped, which avoids flicker.
      if (printed.length || line !== this.live[i]) s += `\x1b[K${line}`;
      if (i < live.length - 1) s += '\r\n';
    });
    let row = live.length - 1;
    const written = printed.length + live.length;
    if (written < this.live.length) s += '\r\n\x1b[J\x1b[A';
    const target = cursor || { row, col: 0 };
    if (row > target.row) s += `\x1b[${row - target.row}A`;
    s += `\r${target.col ? `\x1b[${target.col}C` : ''}`;
    if (cursor) s += '\x1b[?25h';
    this.out.write(`${s}\x1b[?2026l`);
    this.live = live;
    this.cursor = cursor;
    this.at = target;
  }

  /** The terminal re-wrapped our rows: work out how many there are now and wipe them. */
  resized() {
    const cols = this.cols;
    let up = 0;
    for (let i = 0; i < this.at.row; i++) up += Math.max(1, Math.ceil(width(this.live[i]) / cols));
    up += Math.floor(this.at.col / cols);
    this.out.write(`${up ? `\x1b[${up}A` : ''}\r\x1b[J`);
    this.live = [];
    this.at = { row: 0, col: 0 };
    this.cursor = null;
  }

  /** Leaves the last live block on screen and moves below it. */
  finish() {
    const down = this.live.length - 1 - this.at.row;
    this.out.write(`${down > 0 ? `\x1b[${down}B` : ''}\r\n\x1b[?25h`);
    this.live = [];
    this.at = { row: 0, col: 0 };
  }

  clear() {
    this.out.write('\x1b[2J\x1b[H');
    this.live = [];
    this.at = { row: 0, col: 0 };
  }

  get text() { return this.live.map(strip).join('\n'); }
}
