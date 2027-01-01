// Turns raw terminal input into key and paste events.
import { StringDecoder } from 'node:string_decoder';

const CSI_LETTER = { A: 'up', B: 'down', C: 'right', D: 'left', H: 'home', F: 'end' };
const CSI_TILDE = { 1: 'home', 3: 'delete', 4: 'end', 5: 'pageup', 6: 'pagedown', 7: 'home', 8: 'end' };
const CODEPOINT = { 13: 'enter', 9: 'tab', 27: 'escape', 127: 'backspace', 8: 'backspace', 32: 'space' };

export class Keys {
  /** @param {(ev: object) => void} emit */
  constructor(emit) {
    this.emit = emit;
    this.decoder = new StringDecoder('utf8');
    this.buf = '';
    this.paste = null;
    this.timer = null;
  }

  feed(chunk) {
    clearTimeout(this.timer);
    this.buf += typeof chunk === 'string' ? chunk : this.decoder.write(chunk);
    this.drain(false);
    // A lone ESC is either the key itself or the start of a sequence still on its way.
    if (this.buf) this.timer = setTimeout(() => this.drain(true), 30);
  }

  key(name, mod = 1, ch) {
    const m = mod - 1;
    this.emit({ type: 'key', name, ch, shift: !!(m & 1), alt: !!(m & 2), ctrl: !!(m & 4) });
  }

  drain(flush) {
    while (this.buf) {
      if (this.paste !== null) {
        const end = this.buf.indexOf('\x1b[201~');
        if (end < 0) {
          // Keep a tail back in case the end marker is split across chunks.
          const keep = Math.min(5, this.buf.length);
          this.paste += this.buf.slice(0, this.buf.length - keep);
          this.buf = this.buf.slice(this.buf.length - keep);
          return;
        }
        const text = (this.paste + this.buf.slice(0, end)).replace(/\r\n?/g, '\n');
        this.paste = null;
        this.buf = this.buf.slice(end + 6);
        this.emit({ type: 'paste', text });
        continue;
      }
      const b = this.buf;
      if (b[0] === '\x1b') {
        let m;
        if ((m = /^\x1b\[200~/.exec(b))) { this.paste = ''; this.buf = b.slice(6); continue; }
        if ((m = /^\x1b\]([^\x07\x1b]*)(?:\x07|\x1b\\)/.exec(b))) {
          this.buf = b.slice(m[0].length);
          this.emit({ type: 'osc', data: m[1] });
          continue;
        }
        if ((m = /^\x1b[[O]([0-9;:?<>=]*)([A-Za-z~])/.exec(b))) {
          this.buf = b.slice(m[0].length);
          this.csi(m[1], m[2]);
          continue;
        }
        if (b.length === 1 || /^\x1b[[\]O][^A-Za-z~\x07]*$/.test(b)) {
          if (!flush) return;
          this.buf = b.length === 1 ? '' : b.slice(1);
          this.key('escape');
          continue;
        }
        if (b[1] === '\x1b') { this.buf = b.slice(1); this.key('escape'); continue; }
        const ch = String.fromCodePoint(b.codePointAt(1));
        this.buf = b.slice(1 + ch.length);
        if (ch === '\r' || ch === '\n') this.key('enter', 3);
        else if (ch === '\x7f' || ch === '\b') this.key('backspace', 3);
        else this.key(ch.toLowerCase(), 3, ch);
        continue;
      }
      const ch = String.fromCodePoint(b.codePointAt(0));
      if (ch >= ' ' && ch !== '\x7f') {
        // Take the whole printable run: fast typing and plain pastes arrive in one piece.
        const run = /^[^\x00-\x1f\x7f]+/.exec(b)[0];
        this.buf = b.slice(run.length);
        // Terminals without bracketed paste send newlines as Enter; treat a multi-line burst as a paste.
        this.emit({ type: 'key', name: run.length === ch.length ? ch : 'text', ch: run, shift: false, alt: false, ctrl: false });
        continue;
      }
      this.buf = b.slice(1);
      if (ch === '\r') this.key('enter');
      else if (ch === '\n') this.key('enter', 5); // Ctrl+J
      else if (ch === '\t') this.key('tab');
      else if (ch === '\x7f') this.key('backspace');
      else if (ch === '\b') this.key('backspace', process.platform === 'win32' ? 5 : 1);
      else if (ch === '\0') this.key('space', 5);
      else this.key(String.fromCharCode(ch.charCodeAt(0) + 96), 5);
    }
  }

  csi(params, final) {
    const p = params.split(/[;:]/).map(Number);
    if (final === 'Z') return this.key('tab', 2);
    if (CSI_LETTER[final]) return this.key(CSI_LETTER[final], p[1] || 1);
    if (final === 'u') {
      const name = CODEPOINT[p[0]] || String.fromCodePoint(p[0] || 32);
      return this.key(name, p[1] || 1, p[0] >= 32 && !(p[1] > 2) ? String.fromCodePoint(p[0]) : undefined);
    }
    if (final === '~') {
      if (p[0] === 27) return this.key(CODEPOINT[p[2]] || 'unknown', p[1] || 1);
      if (CSI_TILDE[p[0]]) return this.key(CSI_TILDE[p[0]], p[1] || 1);
    }
  }
}
