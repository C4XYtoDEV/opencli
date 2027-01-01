// The interactive program: state, drawing, keys and commands.
import os from 'node:os';
import path from 'node:path';
import { compact, runTurn } from './agent.js';
import { config, HOME, listSessions, loadHistory, newSession, saveConfig, saveHistory, saveKey, saveSession } from './config.js';
import { listFiles } from './files.js';
import { fromClipboard, IMAGE_KEY, loadAll, picturesIn, ROOM, weight } from './images.js';
import { LANGUAGES, lang, setLang, t } from './i18n.js';
import { hero, INTRO_MS, SPINNER, SWEEP_MS } from './logo.js';
import { CMD, forget, launch, openUrl, which } from './proc.js';
import * as claudeCode from './providers/claude-code.js';
import * as codex from './providers/codex.js';
import { getJson } from './providers/http.js';
import { AMBIENT, connected, forgetModels, models, provider, PROVIDERS, recognise, status } from './providers/index.js';
import { setAccent, setBackground, setDark, theme } from './theme.js';
import { runShell } from './tools.js';
import { bg, bold, fg, padEnd, truncate, width, wrap } from './tui/ansi.js';
import { countDiff, renderDiff } from './tui/diff.js';
import { Editor } from './tui/editor.js';
import { Keys } from './tui/keys.js';
import { Markdown, renderMarkdown } from './tui/markdown.js';
import { Screen } from './tui/screen.js';
import { Approval, Field, Picker, search } from './ui.js';

export const VERSION = '0.1.1';
const CALM_AFTER = SWEEP_MS * 6; // the light stops moving when nobody is typing

export const MODES = ['ask', 'edit', 'plan', 'full'];
const CYCLE = ['ask', 'edit', 'plan'];

const COMMANDS = ['model', 'connect', 'effort', 'mode', 'image', 'new', 'resume', 'compact', 'status', 'language', 'theme', 'logo', 'help', 'exit'];
const ALIAS = { clear: 'new', quit: 'exit', models: 'model', login: 'connect', lang: 'language' };

const KINDS = ['read', 'glob', 'grep', 'edit', 'write', 'delete', 'shell', 'web', 'other'];
const kindName = (kind) => t(`kind.${kind}`).padEnd(10);
const EFFORTS = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'];
const effortName = (e) => (EFFORTS.includes(e) ? t(`effort.${e}`) : e);

export const homeShort = (p) => { const h = os.homedir(); return p === h ? '~' : p.startsWith(h + path.sep) ? `~${p.slice(h.length)}` : p; };
const count = (n) => (n >= 1e6 ? t('num.million', (n / 1e6).toFixed(n % 1e6 ? 1 : 0)) : n >= 1000 ? t('num.thousand', Math.round(n / 1000)) : String(n));
const money = (v) => `$${v < 0.1 ? v.toFixed(3) : v.toFixed(2)}`;
const time = (ms) => { const s = Math.round(ms / 1000); return s < 60 ? t('time.s', s) : t('time.min', Math.floor(s / 60), s % 60); };
/** A message without the names of its pictures. */
const untagged = (text, images) => images.reduce((s, i) => s.replace(i.tag, ''), text).replace(/ {2,}/g, ' ').trim();
const priceOf = (m) => (m.price?.input != null ? (m.price.input || m.price.output ? `$${+m.price.input.toFixed(2)} / $${+(m.price.output || 0).toFixed(2)}` : t('price.free')) : '');

export class App {
  constructor({ cwd, session, prompt, files = [], mode }) {
    this.cwd = cwd;
    this.screen = new Screen();
    this.editor = new Editor({ history: loadHistory() });
    this.keys = new Keys((ev) => this.onEvent(ev));
    this.session = session || newSession(cwd);
    this.firstPrompt = prompt;
    this.firstFiles = files;
    this.mode = mode || (CYCLE.includes(config.mode) ? config.mode : 'ask');
    this.model = config.current;
    this.overlay = null;
    this.busy = null;
    this.queue = [];
    this.allowed = new Set();
    this.seen = new Map();
    this.menu = 0;
    this.menuHidden = null;
    this.context = session?.context || 0;
    this.logo = { start: Date.now(), until: Date.now() + CALM_AFTER };
    this.last = null; // what was printed last, for spacing
    this.lastRoomy = false;
    setAccent(this.model && provider(this.model.provider)?.color);
  }

  // ---------------------------------------------------------------- start and end

  async run() {
    const { stdin, stdout } = process;
    stdin.setRawMode(true);
    stdin.resume();
    stdin.on('data', (d) => this.keys.feed(d));
    stdout.write(`\x1b[?2004h\x1b]0;OpenCLI · ${path.basename(this.cwd)}\x07`);
    stdout.on('resize', () => { clearTimeout(this.resizing); this.resizing = setTimeout(() => { this.screen.resized(); this.draw(); }, 50); });
    process.on('exit', () => { codex.stop(); stdout.write('\x1b[?2004l\x1b[?25h'); });
    process.on('uncaughtException', (e) => this.crash(e));
    process.on('unhandledRejection', (e) => this.crash(e));
    for (const s of ['SIGTERM', 'SIGHUP']) process.on(s, () => this.exit(0));

    await this.askBackground();
    this.logo.start = Date.now();
    this.ticker();
    if (this.session.history.length) this.replay();
    const ready = this.model && provider(this.model.provider) && status(provider(this.model.provider)) === 'ready';
    if (!ready) this.model = null;
    const begin = () => { if (!ready) this.connect(true); else this.first(); };
    const first = config.language ? begin : () => this.pickLanguage(begin);
    if (ready && config.language) first(); else setTimeout(first, config.animation ? INTRO_MS : 0);
    this.draw();
  }

  /**
   * Asks the terminal for its background colour, so the palette suits light themes too.
   * Some Windows terminals never pass the question on, hence /theme.
   */
  askBackground() {
    const accent = () => setAccent(this.model && provider(this.model.provider)?.color);
    if (config.theme) { setDark(config.theme === 'dark'); accent(); return null; }
    const hint = /;(\d+)$/.exec(process.env.COLORFGBG || '');
    if (hint) { setDark(![7, 15].includes(+hint[1])); accent(); }
    return new Promise((ok) => {
      const t = setTimeout(ok, 150);
      this.onOsc = (data) => {
        const m = /^11;rgb:([\da-f]+)\/([\da-f]+)\/([\da-f]+)/i.exec(data);
        if (m) setBackground(m.slice(1).map((v) => parseInt(v.slice(0, 2).padEnd(2, '0'), 16)));
        accent();
        clearTimeout(t);
        ok();
      };
      process.stdout.write('\x1b]11;?\x07');
    });
  }

  crash(e) {
    this.screen.finish();
    process.stdin.setRawMode?.(false);
    console.error(`${t('crash')}\n${e?.stack || e}`);
    try { saveSession(this.session); } catch { /* the error above matters more */ }
    process.exit(1);
  }

  exit(code = 0) {
    this.busy?.abort.abort();
    saveHistory(this.editor.history);
    saveSession(this.session);
    this.overlay = null;
    this.editor.clear();
    this.screen.render(this.logo ? this.heroLines(Infinity, 20) : ['']);
    this.screen.finish();
    if (this.session.history.length) process.stdout.write(`  ${fg(theme.muted, t('exit.resume'))} ${CMD} --continue\n`);
    process.exit(code);
  }

  ticker() {
    const moving = () => (config.animation && this.logo && Date.now() < this.logo.until) || this.busy;
    setInterval(() => { if (moving()) this.draw(); else if (this.wasMoving) this.draw(); this.wasMoving = moving(); }, 60);
  }

  // ---------------------------------------------------------------- drawing

  get cols() { return this.screen.cols - 1; }

  draw() {
    if (this.drawing) return;
    this.drawing = setImmediate(() => { this.drawing = null; this.paint(); });
  }

  heroLines(at, rows) {
    const p = this.model && provider(this.model.provider);
    return hero(at, this.cols, rows, [
      fg(theme.muted, `v${VERSION}`),
      p ? `${fg(theme.accent, '●')} ${fg(theme.ink, this.model.name)} ${fg(theme.muted, `· ${p.name}`)}` : fg(theme.muted, t('hero.noModel')),
      fg(theme.muted, truncate(homeShort(this.cwd), Math.max(10, this.cols - 32))),
    ]);
  }

  paint() {
    const cols = this.cols, rows = this.screen.rows;
    const bottom = this.overlay ? this.overlay.render(cols, rows) : this.inputBlock(cols, rows);
    const top = [];
    if (this.busy) top.push(...this.busyLines(cols, rows - bottom.lines.length - 2));
    for (const q of this.queue) top.push(`  ${fg(theme.faint, t('queued'))} ${fg(theme.muted, truncate(q.shown.replace(/\n/g, ' '), cols - 16))}`);
    if (this.logo) {
      const still = !config.animation || Date.now() > this.logo.until;
      const room = rows - bottom.lines.length - top.length - 3;
      const h = this.heroLines(still ? Infinity : Date.now() - this.logo.start, room);
      if (h.length) top.unshift('', ...h);
    }
    if ((top.length || this.last) && top.at(-1) !== '') top.push('');
    const lines = [...top, ...bottom.lines];
    this.screen.render(lines, bottom.cursor && { row: top.length + bottom.cursor.row, col: bottom.cursor.col });
  }

  inputBlock(cols, rows) {
    const inner = cols - 6;
    const { rows: text, cursor } = this.editor.layout(inner);
    const max = Math.max(1, Math.min(10, rows - 8));
    const from = Math.max(0, Math.min(cursor.row - max + 1, text.length - max));
    const edge = this.mode === 'full' ? theme.bad : this.mode === 'plan' ? theme.accent : theme.line;
    const bar = (s) => fg(edge, s);
    const hint = this.busy ? t('input.busy') : this.editor.value.startsWith('!') ? '' : t('input.hint');
    const lines = [bar(`╭${'─'.repeat(cols - 2)}╮`)];
    text.slice(from, from + max).forEach((r, i) => {
      const body = !this.editor.value ? fg(theme.faint, truncate(hint, inner)) : r.text;
      lines.push(`${bar('│')} ${i + from ? ' ' : fg(theme.accent, this.editor.value.startsWith('!') ? '!' : '›')} ${padEnd(body, inner)} ${bar('│')}`);
    });
    lines.push(bar(`╰${'─'.repeat(cols - 2)}╯`));

    const menu = this.suggestions();
    if (menu.length) {
      const n = Math.min(12, Math.max(3, rows - lines.length - 4));
      this.menu = Math.min(this.menu, menu.length - 1);
      const start = Math.max(0, Math.min(this.menu - n + 1, menu.length - n));
      const w = Math.min(Math.floor(cols / 2), Math.max(...menu.map((m) => width(m.label))) + 2);
      menu.slice(start, start + n).forEach((m, i) => {
        const on = i + start === this.menu;
        lines.push(` ${on ? fg(theme.accent, '›') : ' '} ${padEnd(on ? bold(fg(theme.ink, truncate(m.label, w))) : fg(theme.text, truncate(m.label, w)), w)} ${fg(theme.muted, truncate(m.about || '', cols - w - 5))}`);
      });
    } else lines.push(this.statusLine(cols));
    return { lines, cursor: { row: 1 + cursor.row - from, col: 4 + cursor.col } };
  }

  statusLine(cols) {
    if (this.toast) return ` ${fg(theme.warn, truncate(this.toast, cols - 2))}`;
    const left = `${fg(this.mode === 'full' ? theme.bad : theme.text, t(`mode.${this.mode}`))} ${fg(theme.faint, 'Shift+Tab')}`;
    const parts = [];
    if (this.model) {
      parts.push(`${fg(theme.accent, '●')} ${fg(theme.text, this.model.name)}`);
      if (this.effort()) parts.push(fg(theme.muted, t('line.thinks', effortName(this.effort()))));
      const window = this.window || this.model.context;
      if (this.context && window) { const pct = Math.round((this.context / window) * 100); parts.push(fg(pct > 75 ? theme.warn : theme.muted, t('line.context', pct))); }
      if (this.session.usage.cost) parts.push(fg(theme.muted, money(this.session.usage.cost)));
    } else parts.push(fg(theme.muted, t('line.noModel')));
    const sep = fg(theme.faint, '  ');
    while (parts.length > 1 && width(left) + width(parts.join(sep)) + 4 > cols) parts.pop();
    const right = parts.join(sep);
    return ` ${padEnd(left, Math.max(width(left) + 2, cols - 2 - width(right)))}${right}`;
  }

  busyLines(cols, room) {
    const b = this.busy, out = [];
    const tail = b.md ? b.md.tail() : [];
    const rest = [];
    for (const tool of b.tools.values()) {
      const dot = fg(Date.now() % 900 < 450 ? theme.accent : theme.faint, '■');
      rest.push(` ${dot} ${fg(theme.muted, kindName(tool.kind))} ${fg(theme.ink, truncate(tool.title.split('\n')[0], cols - 16))}`);
      for (const l of tool.tail.split('\n').filter((x) => x.trim()).slice(-4)) rest.push(`   ${fg(theme.line, '│')} ${fg(theme.muted, truncate(l.replace(/\t/g, '  '), cols - 6))}`);
    }
    if (b.plan) rest.push(...(rest.length ? [''] : []), ...this.planLines(b.plan, cols));
    if (!this.overlay) {
      const label = b.label || t(b.tools.size ? 'busy.works' : b.md ? 'busy.writes' : 'busy.thinks');
      const spin = fg(theme.accent, SPINNER[Math.floor(Date.now() / 90) % SPINNER.length]);
      if (rest.length) rest.push('');
      rest.push(` ${spin} ${fg(theme.text, truncate(label, cols - 30))}  ${fg(theme.faint, time(this.worked(b)))}  ${fg(theme.faint, t('busy.esc'))}`);
    }
    if (tail.length) {
      const fit = tail.slice(-Math.max(1, room - rest.length - 2));
      out.push(...(b.fresh ? [''] : []), ...fit.map((l, i) => this.indent(l, b.fresh && i === 0 && fit.length === tail.length)), '');
    } else if (this.last) out.push('');
    return [...out, ...rest];
  }

  /** How long the turn has run, without the time it spent waiting for an answer. */
  worked(b) { return Date.now() - b.start - b.waited - (b.asked ? Date.now() - b.asked : 0); }

  indent(line, first) { return first ? ` ${fg(theme.accent, '●')} ${line}` : `   ${line}`; }

  planLines(steps, cols) {
    return steps.slice(0, 12).map((s) => {
      const mark = s.status === 'done' ? fg(theme.ok, '■') : s.status === 'active' ? fg(theme.accent, '▣') : fg(theme.faint, '□');
      const text = truncate(s.text, cols - 6);
      return `   ${mark} ${s.status === 'active' ? bold(fg(theme.ink, text)) : fg(s.status === 'done' ? theme.muted : theme.text, text)}`;
    });
  }

  // ---------------------------------------------------------------- printing into scrollback

  /** Starts a block. Blocks are set apart by one empty row, runs of short tool rows are not. */
  gap(kind) {
    if (this.last && !(kind === 'tool' && this.last === 'tool' && !this.lastRoomy)) this.screen.print('');
    this.last = kind;
    this.lastRoomy = false;
  }

  print(kind, lines) { this.gap(kind); this.screen.print(lines); this.draw(); }

  printUser(text) {
    const w = this.cols;
    this.print('user', wrap(text, w - 5).map((l, i) => bg(theme.strip, padEnd(` ${fg(theme.accent, i ? ' ' : '›')} ${fg(theme.ink, l)}`, w))));
  }

  notice(text, level = 'info') {
    const color = { info: theme.muted, warn: theme.warn, error: theme.bad }[level];
    this.print('notice', wrap(text, this.cols - 4).map((l, i) => ` ${fg(color, i ? ' ' : level === 'info' ? '·' : '▲')} ${fg(level === 'error' && !i ? theme.ink : color, l)}`));
  }

  printTool({ kind, title }, { ok, note, output, diff }) {
    this.gap('tool');
    const cols = this.cols, out = [];
    const c = diff && countDiff(diff);
    const info = c ? [c.add && fg(theme.ok, `+${c.add}`), c.del && fg(theme.bad, `−${c.del}`)].filter(Boolean).join(' ') : note ? fg(ok ? theme.muted : theme.bad, note) : '';
    const room = cols - 16 - (info ? width(info) + 2 : 0);
    const lines = kind === 'shell' ? wrap(title, room) : [truncate(title, room)];
    lines.slice(0, 4).forEach((l, i) => out.push(i ? `${' '.repeat(14)}${fg(theme.ink, l)}` : ` ${fg(ok ? theme.ok : theme.bad, '■')} ${fg(theme.muted, kindName(kind))} ${fg(theme.ink, l)}${info ? `  ${info}` : ''}`));
    if (lines.length > 4) out.push(`${' '.repeat(14)}${fg(theme.faint, t('out.more', lines.length - 4))}`);
    if (diff?.length) { out.push(...renderDiff(diff, cols - 5).map((l) => `   ${l}`)); this.lastRoomy = true; } else if (output?.trim() && (kind === 'shell' || !ok)) {
      const all = output.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '').replace(/[^\n]*\r(?!\n)/g, '').trimEnd().split('\n');
      const cut = all.slice(-6);
      if (all.length > cut.length) out.push(`   ${fg(theme.line, '│')} ${fg(theme.faint, t('out.earlier', all.length - cut.length))}`);
      for (const l of cut) out.push(`   ${fg(theme.line, '│')} ${fg(theme.muted, truncate(l.replace(/\t/g, '    '), cols - 6))}`);
      this.lastRoomy = true;
    }
    this.screen.print(out);
    this.draw();
  }

  printAssistant(text) {
    this.print('text', renderMarkdown(text, this.cols - 4).map((l, i) => this.indent(l, i === 0)));
  }

  replay() {
    this.settleLogo();
    for (const h of this.session.history.slice(-30)) {
      if (h.role === 'user') this.printUser(h.text.length > 2000 ? `${h.text.slice(0, 2000)}…` : h.text);
      else if (h.role === 'assistant' && h.text) this.printAssistant(h.text);
    }
  }

  /** Moves the logo from the live area into scrollback, at rest. */
  settleLogo() {
    if (!this.logo) return;
    this.logo = null;
    this.screen.print(['', ...this.heroLines(Infinity, this.screen.rows - 8)]);
    this.last = 'logo';
  }

  flash(text, ms = 2500) {
    this.toast = text;
    clearTimeout(this.toastTimer);
    this.toastTimer = setTimeout(() => { this.toast = null; this.draw(); }, ms);
    this.draw();
  }

  // ---------------------------------------------------------------- input

  onEvent(ev) {
    if (ev.type === 'osc') { this.onOsc?.(ev.data); return; }
    if (this.suspended) return;
    if (this.logo) this.logo.until = Math.max(this.logo.until, Date.now() + CALM_AFTER / 3);
    // A question can pop up in the middle of a word. What was meant for the message must not
    // answer it, so keys keep going to the message until there is a short pause.
    const typing = Date.now() - (this.lastKey || 0) < 600;
    if (this.overlay instanceof Approval && (this.overlay.calm ||= !typing) === false) {
      this.lastKey = Date.now();
      if (ev.type === 'paste') this.pasted(ev.text); else if (ev.ch || ev.name === 'backspace') this.editor.key(ev, this.cols - 6);
      this.draw();
      return;
    }
    if (this.overlay) {
      const o = this.overlay, close = () => { if (this.overlay === o) this.overlay = null; this.draw(); };
      // Closing a list counts as the first Ctrl+C, or a list that leads to another would take four.
      if (ev.ctrl && ev.name === 'c' && !this.busy && !(o instanceof Approval)) this.leave();
      if (ev.type === 'paste') o.paste(ev.text, close);
      else Promise.resolve(o.key(ev, close)).then(() => this.draw());
      this.draw();
      return;
    }
    this.lastKey = Date.now();
    // Without bracketed paste a dropped file arrives as one fast run of letters.
    if (ev.type === 'paste' || (ev.name === 'text' && picturesIn(ev.ch, this.cwd))) { this.pasted(ev.text ?? ev.ch); this.menuHidden = null; } else this.onKey(ev);
    this.draw();
  }

  /** Pasted text goes in as it is, files of pictures dropped on the window as pictures. */
  pasted(text) {
    // Some terminals answer "paste" with nothing at all when the clipboard holds a picture.
    if (!text) { this.attach(fromClipboard, { quiet: true }); return; }
    const files = /^[/!]/.test(this.editor.value) ? null : picturesIn(text, this.cwd);
    if (files) this.attach(() => loadAll(files)); else this.editor.paste(text);
  }

  /** Puts pictures into the message. Enter waits until they are there. */
  attach(find, { quiet = false } = {}) {
    const slow = setTimeout(() => !quiet && this.flash(t('image.loading')), 200);
    const job = Promise.resolve(this.attaching).then(find).then((images) => {
      for (const i of images) this.editor.attach(i);
      if (images.length) { this.toast = null; this.menuHidden = null; } else if (!quiet) this.flash(t('image.none'));
      return images.length > 0 || quiet;
    }, (e) => { this.flash(e.message, 6000); return false; }).finally(() => {
      clearTimeout(slow);
      if (this.attaching === job) this.attaching = null;
      this.draw();
    });
    this.attaching = job;
  }

  /** Ctrl+C with nothing left to stop: the second one in a row ends the program. */
  leave() {
    if (this.leaving) this.exit();
    this.leaving = true;
    setTimeout(() => { this.leaving = false; }, 2500);
    this.flash(t('exit.again'));
  }

  onKey(k) {
    const menu = this.suggestions();
    if (k.ctrl && k.name === 'c') {
      if (this.busy) { this.interrupt(); return; }
      if (this.editor.value) { this.editor.clear(); return; }
      this.leave();
      return;
    }
    if (k.ctrl && k.name === 'd' && !this.editor.value) { this.exit(); return; }
    if (k.ctrl && k.name === 'l') { this.screen.clear(); return; }
    if ((k.ctrl || k.alt) && k.name === 'v') { this.attach(fromClipboard); return; }
    if (k.name === 'escape') {
      if (menu.length) this.menuHidden = this.editor.value;
      else if (this.busy) this.interrupt();
      return;
    }
    if (k.name === 'tab' && k.shift) { this.setMode(CYCLE[(CYCLE.indexOf(this.mode) + 1) % CYCLE.length]); return; }
    if (menu.length) {
      if (k.name === 'up') { this.menu = (this.menu - 1 + menu.length) % menu.length; return; }
      if (k.name === 'down') { this.menu = (this.menu + 1) % menu.length; return; }
      if (k.name === 'tab') { menu[this.menu].fill(); return; }
      if (k.name === 'enter' && !k.alt && !k.shift && !k.ctrl) {
        const m = menu[this.menu];
        m.fill();
        if (!m.command) return;
      }
    }
    if (k.name === 'enter') {
      // Shift+Enter, Alt+Enter and Ctrl+J add a line, and so does a trailing backslash.
      if (k.shift || k.alt || k.ctrl) { this.editor.insert('\n'); return; }
      if (this.editor.value[this.editor.pos - 1] === '\\') { this.editor.key({ name: 'backspace' }, 1); this.editor.insert('\n'); return; }
      if (this.attaching) { this.attaching.then((ok) => { if (ok) { this.onKey(k); this.draw(); } }); return; }
      const text = this.editor.expand().trim(), shown = this.editor.value.trim(), images = this.editor.attached();
      if (!text) return;
      if (!recognise(text)) this.editor.remember(untagged(text, images));
      this.editor.clear();
      this.submit(text, { shown, images });
      return;
    }
    const was = this.editor.value;
    this.editor.key(k, this.cols - 6);
    if (this.editor.value !== was) { this.menu = 0; this.menuHidden = null; }
  }

  suggestions() {
    const { value, pos } = this.editor;
    if (this.menuHidden === value || this.editor.hist >= 0) return [];
    if (/^\/\S*$/.test(value)) {
      const q = value.slice(1).toLowerCase();
      const about = (c) => t(`cmd.${c}`);
      const hits = [...COMMANDS.filter((c) => c.startsWith(q)), ...(q ? search(COMMANDS.filter((c) => !c.startsWith(q)), q, (c) => `${c} ${about(c)}`) : [])];
      return hits.map((c) => ({ label: `/${c}`, about: about(c), command: true, fill: () => this.editor.set(`/${c}`) }));
    }
    const at = /(?:^|\s)@([^\s@]*)$/.exec(value.slice(0, pos));
    if (at) {
      if (!this.files || Date.now() - this.files.at > 15000) this.files = { at: Date.now(), list: listFiles(this.cwd) };
      return search(this.files.list, at[1], (f) => f).slice(0, 30)
        .filter((f) => f !== at[1])
        .map((f) => ({ label: f, fill: () => { const start = pos - at[1].length; this.editor.set(`${value.slice(0, start)}${f} ${value.slice(pos)}`, start + f.length + 1); } }));
    }
    return [];
  }

  // ---------------------------------------------------------------- turns

  submit(text, { shown = text, images = [] } = {}) {
    const owners = recognise(text);
    if (owners) { this.addKey(owners, text.trim()); return; }
    if (/^\/[a-z]/i.test(text) && !text.includes('\n')) {
      const [name, ...rest] = text.slice(1).split(/\s+/);
      const c = ALIAS[name.toLowerCase()] || name.toLowerCase();
      // A path such as /etc/hosts is a message, not a command.
      if (COMMANDS.includes(c)) { this.command(c, rest.join(' ')); return; }
      if (!name.includes('/')) { this.flash(t('cmd.unknown', name)); return; }
    }
    if (this.busy) { this.queue.push({ text, shown, images }); this.draw(); return; }
    if (text.startsWith('!')) { this.runOwn(text.slice(1).trim()); return; }
    if (!this.model) { this.editor.restore(text, images); this.connect(true); return; }
    const stuck = images.length && (this.model.images === false ? t('image.blind', this.model.name)
      : weight(this.session.history) + weight([{ images }]) > ROOM ? t('image.tooMany') : null);
    if (stuck) { this.notice(stuck, 'warn'); this.editor.restore(text, images); this.draw(); return; }
    this.settleLogo();
    this.printUser(shown);
    this.session.title ||= (untagged(text, images) || text).replace(/\s+/g, ' ').slice(0, 80);
    this.session.history.push({ role: 'user', text, ...(images.length ? { images } : {}) });
    this.turn();
  }

  begin(label) {
    this.busy = { start: Date.now(), abort: new AbortController(), tools: new Map(), md: null, label, thought: '', plan: null, waited: 0, asked: 0 };
    this.draw();
    return this.busy;
  }

  endText() {
    const b = this.busy;
    if (!b?.md) return;
    this.pushText(b.md.end());
    b.md = null;
  }

  pushText(lines) {
    if (!lines.length) return;
    const b = this.busy;
    if (b.fresh) this.gap('text');
    this.screen.print(lines.map((l, i) => this.indent(l, b.fresh && i === 0)));
    b.fresh = false;
  }

  emit(ev) {
    const b = this.busy;
    if (!b) return;
    switch (ev.type) {
      case 'text':
        b.label = null;
        if (!b.md) { if (!ev.delta.trim()) break; b.md = new Markdown(this.cols - 4); b.fresh = true; ev.delta = ev.delta.replace(/^\s*\n/, ''); }
        this.pushText(b.md.push(ev.delta));
        break;
      case 'reasoning': {
        b.thought = (b.thought + ev.delta).slice(-4000);
        // The newest headline of the reasoning says best what is going on.
        const heads = [...b.thought.matchAll(/\*\*([^*\n]{3,80})\*\*/g)];
        b.label = heads.length ? heads.at(-1)[1] : t('busy.thinks');
        break;
      }
      case 'tool_start':
        this.endText();
        b.label = null;
        b.tools.set(ev.id, { kind: KINDS.includes(ev.kind) ? ev.kind : 'other', title: ev.title || '', tail: '' });
        break;
      case 'tool_output': { const tool = b.tools.get(ev.id); if (tool) tool.tail = (tool.tail + ev.delta).slice(-3000); break; }
      case 'tool_end': {
        const tool = b.tools.get(ev.id);
        if (!tool) break;
        b.tools.delete(ev.id);
        this.printTool({ ...tool, title: ev.title || tool.title }, ev);
        break;
      }
      case 'plan': b.plan = ev.steps; break;
      case 'usage': {
        const u = this.session.usage;
        if (ev.input != null) { this.context = ev.input + (ev.output || 0); u.input += ev.input; u.output += ev.output || 0; }
        if (ev.context) this.window = ev.context;
        if (ev.cost) u.cost += ev.cost;
        break;
      }
      case 'retry': b.label = ev.ms ? t('busy.retry', time(ev.ms)) : t('busy.reconnect'); break;
      case 'notice': this.endText(); this.notice(ev.text, ev.level); break;
    }
    this.draw();
  }

  /** One question at a time: a model can want several things at once. */
  ask(req) {
    const { signal } = this.busy.abort;
    const answer = (this.asking || Promise.resolve()).then(() => {
      if (signal.aborted) return { yes: false, stop: true };
      return this.mode === 'full' ? { yes: true } : this.question(req);
    });
    this.asking = answer;
    return answer;
  }

  question(req) {
    this.endText();
    return new Promise((ok) => {
      const b = this.busy, { signal } = b.abort;
      b.asked = Date.now();
      const panel = new Approval(req, (answer) => {
        b.waited += Date.now() - b.asked;
        b.asked = 0;
        if (this.overlay === panel) this.overlay = this.parked || null;
        this.parked = null;
        signal.removeEventListener('abort', drop);
        // Codex takes no explanation with a refusal, so it goes in as the next message.
        if (answer.message && provider(this.model.provider).kind === 'codex') this.queue.unshift({ text: answer.message, shown: answer.message });
        if (answer.all) this.setMode('full');
        ok(answer);
        if (answer.stop) b.abort.abort(); // also keeps queued messages from starting the next turn
        this.draw();
      }, { all: this.mode !== 'plan' });
      const drop = () => panel.done({ yes: false, stop: true });
      signal.addEventListener('abort', drop, { once: true });
      this.parked = this.overlay;
      this.overlay = panel;
      process.stdout.write('\x07');
      this.draw();
    });
  }

  async turn() {
    const b = this.begin();
    const { session, model } = this;
    this.window = model.context;
    try {
      await runTurn(session, {
        model, effort: this.effort(), mode: () => this.mode, allowed: this.allowed, seen: this.seen, context: this.context,
        ask: (r) => this.ask(r), emit: (ev) => this.emit(ev), signal: b.abort.signal, onProgress: () => saveSession(session),
      });
      this.endText();
    } catch (e) {
      this.endText();
      if (!b.abort.signal.aborted) this.notice(e.message || String(e), 'error');
    }
    if (b.plan) this.print('plan', this.planLines(b.plan, this.cols));
    if (b.abort.signal.aborted) this.notice(t('turn.stopped'), 'warn');
    else if (this.worked(b) > 20000) this.print('time', `   ${fg(theme.faint, t('turn.done', time(this.worked(b))))}`);
    this.busy = null;
    session.context = this.context;
    saveSession(session);
    if (!process.stdout.isTTY) return;
    this.draw();
    if (this.queue.length && !b.abort.signal.aborted) this.next();
    else if (this.queue.length) {
      const left = this.queue.splice(0);
      this.editor.restore(left.map((q) => q.text).join('\n'), left.flatMap((q) => q.images || []));
      this.draw();
    }
  }

  /** Sends what came with the command, once. */
  first() {
    const text = this.firstPrompt, files = this.firstFiles;
    this.firstPrompt = null;
    this.firstFiles = [];
    if (!files.length) { if (text) this.submit(text); return; }
    this.attach(() => loadAll(files));
    this.attaching.then((ok) => {
      if (!text) return;
      this.editor.insert(text);
      if (ok) this.onKey({ name: 'enter' });
      this.draw();
    });
  }

  /** Sends the message that has waited the longest. */
  next() { const { text, ...rest } = this.queue.shift(); this.submit(text, rest); }

  interrupt() {
    const b = this.busy;
    if (b.abort.signal.aborted) return;
    b.label = t('busy.stopping');
    b.abort.abort();
    this.draw();
  }

  /** `!command`: runs at once, and the model sees the result with the next message. */
  async runOwn(command) {
    if (!command) return;
    this.settleLogo();
    const b = this.begin();
    b.tools.set('own', { kind: 'shell', title: command, tail: '' });
    const r = await runShell(command, { cwd: this.cwd, timeout: 600, signal: b.abort.signal, onData: (d) => this.emit({ type: 'tool_output', id: 'own', delta: d }) });
    b.tools.clear();
    this.busy = null;
    this.printTool({ kind: 'shell', title: command }, { ok: !r.code, note: r.code ? t('out.code', r.code) : '', output: r.output });
    this.session.history.push({ role: 'user', text: `I ran this command myself: ${command}\n\n${r.output.slice(-8000)}${r.code ? `\n[exit code ${r.code}]` : ''}` });
    if (this.queue.length) this.next();
  }

  // ---------------------------------------------------------------- commands

  command(name, arg) {
    const needIdle = ['new', 'resume', 'compact'];
    if (this.busy && needIdle.includes(name)) { this.flash(t('cmd.busy')); return; }
    ({
      model: () => this.pickModel(arg),
      connect: () => this.connect(),
      effort: () => this.pickEffort(),
      mode: () => this.pickMode(),
      image: () => this.attach(!arg ? fromClipboard : () => loadAll(picturesIn(arg, this.cwd, { relative: true }) || [arg])),
      new: () => this.fresh(),
      resume: () => this.pickSession(),
      compact: () => this.compact(),
      status: () => this.showStatus(),
      language: () => this.pickLanguage(),
      theme: () => this.pickTheme(),
      logo: () => { this.logo = { start: Date.now(), until: Date.now() + CALM_AFTER }; },
      help: () => this.showHelp(),
      exit: () => this.exit(),
    })[name]();
    this.draw();
  }

  effort() { return this.model?.efforts?.includes(config.effort) ? config.effort : null; }

  modeText(mode) { return `${t(`mode.${mode}`)}: ${t(`modeAbout.${mode}`)}`; }

  setMode(mode) {
    this.mode = mode;
    // "Ask nothing" is never remembered: every start begins with a safe mode.
    if (mode !== 'full') saveConfig({ mode });
    this.flash(this.modeText(mode));
  }

  setModel(m) {
    this.model = m;
    const recent = [m, ...config.recent.filter((r) => r.id !== m.id || r.provider !== m.provider)].slice(0, 6);
    saveConfig({ current: m, recent });
    setAccent(provider(m.provider).color);
    this.window = m.context;
    if (!this.logo) this.notice(t('model.now', m.name, provider(m.provider).name));
    this.first();
    this.draw();
  }

  open(panel) { this.overlay = panel; this.draw(); return panel; }

  pickModel(query = '', only = null) {
    const list = only ? [only] : connected();
    if (!list.length) { this.connect(true); return; }
    const priced = list.some((p) => !p.cli);
    const item = (m, group) => ({
      label: m.name, keywords: `${m.id} ${provider(m.provider).name}`, group, value: m,
      detail: [m.context && count(m.context), priceOf(m) || (m.provider === 'claude-code' ? t(`claude.${m.id}`) : m.note)].filter(Boolean).join('  '),
      mark: fg(provider(m.provider).color, '●'), current: m.id === this.model?.id && m.provider === this.model?.provider,
    });
    const recent = only ? [] : config.recent.filter((m) => list.some((p) => p.id === m.provider)).map((m) => item(m, t('model.recent')));
    const panel = this.open(new Picker({
      title: only ? t('model.pickFrom', only.name) : t('model.pick'), filter: true, loading: true, items: recent,
      sub: priced ? t('model.sub') : null,
      extra: (q) => (/\s/.test(q) ? [] : list.filter((p) => !p.cli).map((p) => ({ label: t('model.useId', q), detail: p.name, value: { id: q, name: q, provider: p.id, efforts: [], ...(p.kind === 'auto' ? { base: 'https://opencode.ai/inference/openai/v1' } : {}) } }))),
      onPick: (m) => this.setModel(m),
      onCancel: only ? () => this.connect() : undefined,
    }));
    panel.editor.set(query);
    const groups = new Map();
    const failed = [];
    Promise.all(list.map(async (p) => {
      try { groups.set(p.id, (await models(p)).map((m) => item(m, only ? null : p.name))); } catch (e) { failed.push(`${p.name}: ${e.message.split('\n')[0]}`); }
      panel.items = [...recent, ...list.flatMap((x) => groups.get(x.id) || [])];
      if (failed.length) panel.note = fg(theme.bad, failed.join('\n'));
      this.draw();
    })).then(() => {
      panel.loading = false;
      const now = panel.items.findIndex((i) => i.current);
      if (now > 0 && !panel.index && !panel.editor.value) panel.index = now;
      this.draw();
    });
  }

  connect(first = false) {
    const label = { ready: fg(theme.ok, t('connect.ready')), login: t('connect.login'), install: t('connect.install'), key: t('connect.key') };
    // Sign-ins that already work come first.
    const order = (p) => (['ready', 'login'].includes(status(p)) ? 0 : 1);
    this.open(new Picker({
      title: t(first ? 'connect.first' : 'connect.title'),
      sub: t('connect.sub'),
      items: [...PROVIDERS].sort((a, b) => order(a) - order(b)).map((p) => ({ label: `${p.name}  ${fg(theme.muted, t(`about.${p.id}`))}`, detail: p.kind === 'claude-code' && status(p) === 'login' ? t('connect.installed') : label[status(p)], mark: fg(p.color, '●'), value: p })),
      onPick: (p) => this.connectTo(p),
      onPaste: (text, close) => { const owners = recognise(text); if (!owners) { this.flash(t('connect.unknownKey')); return true; } close(); this.addKey(owners, text.trim()); return true; },
    }));
  }

  async connectTo(p) {
    const back = () => this.connect();
    const st = status(p);
    if (st === 'install') {
      this.open(new Picker({
        title: t('install.title', p.name), sub: t('install.sub', p.install),
        items: [{ label: t('install.check'), value: 1 }], onCancel: back,
        onPick: () => { forget(); if (status(p) === 'install') this.flash(t('install.still')); this.connectTo(p); },
      }));
      return;
    }
    if (p.cli) {
      const wait = this.open(new Picker({ title: p.name, items: [], loading: true, onPick() {}, onCancel: back }));
      const ok = await (p.kind === 'codex' ? codex.checkSignIn() : claudeCode.signedIn());
      if (this.overlay !== wait) return;
      saveConfig(p.kind === 'codex' ? { codex: ok } : { claudeCode: ok });
      if (ok) { this.pickModel('', p); return; }
      this.open(new Picker({
        title: t('login.title', p.name), sub: t('login.sub'),
        items: [{ label: t('login.now'), value: 1 }], onCancel: back, onPick: () => this.signIn(p),
      }));
      return;
    }
    if (p.id === 'custom') { this.customServer(); return; }
    if (st === 'ready') {
      this.open(new Picker({
        title: p.name, onCancel: back,
        items: [{ label: t('manage.model'), value: 'model' }, { label: t('manage.key'), value: 'key' }, { label: t('manage.off'), value: 'off' }],
        onPick: (v) => {
          if (v === 'model') this.pickModel('', p);
          else if (v === 'key') this.askKey(p);
          else {
            saveKey(p.id, null); forgetModels(p.id);
            if (this.model?.provider === p.id && status(p) !== 'ready') { this.model = null; saveConfig({ current: null }); }
            this.flash(process.env[p.env] ? t('manage.offEnv', p.env) : t('manage.offDone', p.name));
          }
        },
      }));
      return;
    }
    this.askKey(p);
  }

  async signIn(p) {
    await this.suspend(() => new Promise((ok) => {
      const c = launch(which(p.cli), p.login, { stdio: 'inherit' });
      c.on('error', ok);
      c.on('close', ok);
    }));
    this.connectTo(p);
  }

  /** Hands the terminal to another program and takes it back afterwards. */
  async suspend(work) {
    this.suspended = true;
    this.overlay = null;
    this.screen.render(['']);
    process.stdin.setRawMode(false);
    process.stdin.pause();
    try { await work(); } finally {
      process.stdin.setRawMode(true);
      process.stdin.resume();
      this.suspended = false;
      this.screen.live = [];
      this.screen.at = { row: 0, col: 0 };
    }
  }

  askKey(p, value = '', error = null) {
    const f = this.open(new Field({
      title: t('secret.title', p.name), secret: true, value, optional: !!p.ambient, hint: p.prefix ? `${p.prefix}…` : t('secret.hint'),
      sub: [t('secret.from', p.keyUrl), p.ambient && t('secret.ambient')].filter(Boolean).join('\n'),
      onOpen: () => openUrl(p.keyUrl), onCancel: () => this.connect(),
      onSubmit: async (key, field, close) => {
        field.busy = t('secret.checking');
        this.draw();
        try { await p.check(key || undefined); } catch (e) {
          throw [401, 403].includes(e.status) ? new Error(t('secret.bad')) : e;
        }
        if (field.closed) return;
        saveKey(p.id, key || AMBIENT);
        forgetModels(p.id);
        close();
        this.pickModel('', p);
      },
    }));
    f.error = error;
    return f;
  }

  addKey(owners, key) {
    if (owners.length > 1) {
      // Never guess: a key tried at the wrong company has been shown to the wrong company.
      this.open(new Picker({
        title: t('secret.whose'), sub: t('secret.whoseSub'),
        items: owners.map((p) => ({ label: p.name, detail: t(`about.${p.id}`), mark: fg(p.color, '●'), value: p })),
        onPick: (p) => this.addKey([p], key), onCancel: () => this.connect(),
      }));
      return;
    }
    const f = this.askKey(owners[0], key);
    f.key({ name: 'enter' }, () => { if (this.overlay === f) this.overlay = null; }).then(() => this.draw());
  }

  customServer() {
    const list = async (base, key) => (await getJson(`${base}/models`, { headers: key ? { authorization: `Bearer ${key}` } : {}, timeout: 8000 })).data;
    this.open(new Field({
      title: t('server.title'), sub: t('server.sub'),
      value: config.custom?.base || 'http://localhost:11434/v1', onCancel: () => this.connect(),
      onSubmit: async (url, _, close) => {
        let base = url.replace(/\/+$/, '');
        if (!/^https?:\/\//.test(base)) base = `http://${base}`;
        close();
        this.open(new Field({
          title: t('server.key'), sub: t('server.keySub'), secret: true, optional: true, onCancel: () => this.customServer(),
          onSubmit: async (key, field, done) => {
            field.busy = t('server.connecting');
            this.draw();
            let data;
            try { data = await list(base, key); } catch (e) { if (/\/v\d+$/.test(base)) throw e; base += '/v1'; data = await list(base, key); }
            if (!Array.isArray(data)) throw new Error(t('server.noList'));
            if (field.closed) return;
            saveConfig({ custom: { base } });
            saveKey('custom', key || null);
            forgetModels('custom');
            done();
            this.pickModel('', provider('custom'));
          },
        }));
      },
    }));
  }

  pickEffort() {
    if (!this.model) { this.connect(true); return; }
    if (!this.model.efforts?.length) { this.flash(t('think.none', this.model.name)); return; }
    const now = this.effort();
    this.open(new Picker({
      title: t('think.title'), sub: t('think.sub'),
      items: [{ label: t('think.default'), detail: t('think.defaultAbout'), value: null, current: !now }, ...this.model.efforts.map((e) => ({ label: effortName(e), detail: effortName(e) === e ? '' : e, value: e, current: e === now }))],
      onPick: (e) => { saveConfig({ effort: e }); this.flash(t('think.set', e ? effortName(e) : t('think.default'))); },
    }));
  }

  pickMode() {
    this.open(new Picker({
      title: t('modes.title'),
      items: MODES.map((id) => ({ label: t(`mode.${id}`), detail: t(`modeAbout.${id}`), value: id, current: id === this.mode })),
      onPick: (m) => this.setMode(m),
    }));
  }

  /**
   * The interface switches while you move through the list, so you can see what you get.
   * The title is in all three languages, for whoever ended up in one they cannot read.
   */
  pickLanguage(then) {
    const was = lang;
    const panel = this.open(new Picker({
      title: 'Language · Język · Мова', sub: t('lang.sub'),
      items: Object.entries(LANGUAGES).map(([value, label]) => ({ label, value, current: value === lang })),
      onMove: (id) => { setLang(id); panel.sub = t('lang.sub'); },
      onPick: (id) => { setLang(id); saveConfig({ language: id }); then?.(); },
      onCancel: () => { setLang(was); then?.(); },
    }));
  }

  pickTheme() {
    this.open(new Picker({
      title: t('theme.title'), sub: t('theme.sub'),
      items: ['dark', 'light'].map((value) => ({ label: t(`theme.${value}`), value, current: theme.dark === (value === 'dark') })),
      onPick: (v) => { saveConfig({ theme: v }); setDark(v === 'dark'); setAccent(this.model && provider(this.model.provider).color); },
    }));
  }

  fresh(session = newSession(this.cwd)) {
    saveSession(this.session);
    this.session = session;
    this.allowed.clear();
    this.seen.clear();
    this.context = session.context || 0;
    this.last = null;
    this.screen.clear();
    this.logo = { start: Date.now(), until: Date.now() + CALM_AFTER };
  }

  pickSession() {
    const list = listSessions(this.cwd).filter((s) => s.id !== this.session.id);
    const ago = (at) => { const m = Math.round((Date.now() - at) / 60000); return m < 1 ? t('ago.now') : m < 60 ? t('ago.min', m) : m < 1440 ? t('ago.hours', Math.round(m / 60)) : new Date(at).toLocaleDateString(lang, { dateStyle: 'medium' }); };
    this.open(new Picker({
      title: t('resume.title'), filter: true, empty: t('resume.empty'),
      items: list.map((s) => ({ label: s.title || t('resume.untitled'), detail: ago(s.updated), value: s })),
      onPick: (s) => { this.fresh(s); this.replay(); },
    }));
  }

  async compact() {
    const p = this.model && provider(this.model.provider);
    if (!p) { this.connect(true); return; }
    if (p.cli) { this.flash(t('compact.auto', p.name)); return; }
    if (this.session.history.length < 3) { this.flash(t('compact.nothing')); return; }
    const b = this.begin(t('busy.summary'));
    try {
      await compact(this.session, { model: this.model, effort: null, signal: b.abort.signal, emit: () => {} });
      this.context = 0;
      this.seen.clear();
      saveSession(this.session);
      this.notice(t('compact.done'));
    } catch (e) { this.notice(b.abort.signal.aborted ? t('compact.stopped') : e.message, b.abort.signal.aborted ? 'warn' : 'error'); }
    this.busy = null;
    this.draw();
  }

  table(rows) {
    const w = Math.max(...rows.map((r) => width(r[0]))) + 2;
    return rows.flatMap(([k, v]) => wrap(v, this.cols - w - 4).map((l, i) => `   ${padEnd(i ? '' : fg(theme.muted, k), w)} ${fg(theme.text, l)}`));
  }

  showStatus() {
    this.settleLogo();
    const u = this.session.usage, m = this.model, window = this.window || m?.context;
    this.print('status', this.table([
      [t('info.model'), m ? `${m.name} (${provider(m.provider).name}, ${m.id})` : t('info.none')],
      [t('info.thinking'), this.effort() ? effortName(this.effort()) : t('think.default')],
      [t('info.mode'), this.modeText(this.mode)],
      [t('info.context'), this.context ? t('info.tokens', count(this.context), window && count(window)) : t('info.empty')],
      [t('info.usage'), t('info.inOut', count(u.input), count(u.output), u.cost && money(u.cost))],
      [t('info.connected'), connected().map((p) => p.name).join(', ') || t('info.nothing')],
      [t('info.folder'), this.cwd],
      [t('info.settings'), HOME],
    ]));
  }

  showHelp() {
    this.settleLogo();
    this.print('help', [
      ...this.table(COMMANDS.map((c) => [`/${c}`, t(`cmd.${c}`)])), '',
      ...this.table([[IMAGE_KEY, t('help.image')], ...['file', 'own', 'mode', 'line', 'history', 'esc', 'quit'].map((k) => t(`help.${k === 'line' && process.platform === 'darwin' ? 'lineMac' : k}`))]),
    ]);
  }
}
