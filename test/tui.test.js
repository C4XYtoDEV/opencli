import test from 'node:test';
import assert from 'node:assert/strict';
import { strip, truncate, width, wrap, setColorDepth, bold, fg } from '../src/tui/ansi.js';
import { Keys } from '../src/tui/keys.js';
import { Editor } from '../src/tui/editor.js';
import { Markdown, renderMarkdown } from '../src/tui/markdown.js';
import { diffLines, countDiff, parseUnified, renderDiff } from '../src/tui/diff.js';
import { hero } from '../src/logo.js';
import { Approval } from '../src/ui.js';

setColorDepth(24);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const collect = async (...chunks) => {
  const got = [];
  const k = new Keys((e) => got.push(e));
  for (const c of chunks) k.feed(Buffer.from(c));
  await sleep(45);
  return got;
};

test('width counts wide, combining and styled text', () => {
  assert.equal(width('déjàvu'), 6);
  assert.equal(width(bold('abc')), 3);
  assert.equal(width('漢字'), 4);
  assert.equal(width('🙂'), 2);
  assert.equal(width('e\u0301'), 1);
});

test('wrap keeps every line within the limit and loses no text', () => {
  const src = `Alice has ${bold(fg('#ff0000', 'a very red cat indeed'))} i anextrémelylongwordwithoutspacesthatdoesnotfit end`;
  for (const w of [5, 11, 20, 33]) {
    const lines = wrap(src, w);
    for (const l of lines) assert.ok(width(l) <= w, `${w}: ${JSON.stringify(strip(l))}`);
    assert.equal(lines.map(strip).join('').replace(/ /g, ''), strip(src).replace(/ /g, ''));
  }
});

test('truncate never exceeds the limit', () => {
  for (const w of [1, 3, 8]) assert.ok(width(truncate(fg('#112233', 'déjàvu 漢字 text'), w)) <= w);
});

test('keys: arrows, modifiers, Alt+Enter, Ctrl+J, Shift+Tab', async () => {
  const k = await collect('\x1b[A', '\x1b[1;5C', '\x1b\r', '\n', '\x1b[Z', '\x1b[13;2u', '\x03');
  assert.deepEqual(k.map((e) => [e.name, e.ctrl, e.alt, e.shift]), [
    ['up', false, false, false], ['right', true, false, false], ['enter', false, true, false],
    ['enter', true, false, false], ['tab', false, false, true], ['enter', false, false, true], ['c', true, false, false]]);
});

test('keys: a lone escape and a split UTF-8 character', async () => {
  assert.equal((await collect('\x1b'))[0].name, 'escape');
  const b = Buffer.from('é');
  const got = [];
  const k = new Keys((e) => got.push(e));
  k.feed(b.subarray(0, 1)); k.feed(b.subarray(1));
  assert.equal(got[0].ch, 'é');
});

test('keys: bracketed paste split anywhere arrives whole', async () => {
  const src = '\x1b[200~line 1\r\nline 2\x1b[31m\x1b[201~x';
  for (let i = 1; i < src.length; i++) {
    const got = [];
    const k = new Keys((e) => got.push(e));
    k.feed(src.slice(0, i)); k.feed(src.slice(i));
    await sleep(0);
    const p = got.find((e) => e.type === 'paste');
    if (i >= 6) assert.equal(p?.text, 'line 1\nline 2\x1b[31m', `split at ${i}`);
  }
});

test('editor: typing, word delete, vertical moves and history', () => {
  const e = new Editor({ history: ['older'] });
  e.insert('one two three');
  e.key({ name: 'backspace', ctrl: true }, 40);
  assert.equal(e.value, 'one two ');
  e.insert('\nsecond');
  e.key({ name: 'up' }, 40);
  assert.equal(e.pos, 6);
  e.key({ name: 'up' }, 40);
  assert.equal(e.value, 'older');
  e.key({ name: 'down' }, 40);
  assert.equal(e.value, 'one two \nsecond');
});

test('editor: cursor stays inside the field at every position', () => {
  const e = new Editor();
  e.set('abcdefghij\nklmno 漢字漢字 x');
  for (let p = 0; p <= e.value.length; p++) {
    e.pos = p;
    const { rows, cursor } = e.layout(5);
    assert.ok(cursor.col < 5 || cursor.col <= width(rows[cursor.row].text), `pos ${p}`);
    assert.ok(rows.every((r) => width(r.text) <= 5));
  }
});

test('editor: a long paste folds and expands back', () => {
  const e = new Editor();
  const big = Array.from({ length: 30 }, (_, i) => `linia ${i}`).join('\n');
  e.insert('Zobacz: ');
  e.paste(big);
  assert.match(e.value, /pasted text #1, 30 lines/);
  assert.equal(e.expand(), `Zobacz: ${big}`);
});

test('markdown: streaming in any chunks equals rendering at once', () => {
  const src = '# Title\n\nText with **bold** and `code`.\n\n- one\n  - two\n1. three\n\n| a | b |\n|---|---|\n| 1 | two |\n\n```js\nconst x = 1; // ok\n\n\nfoo()\n```\n\n> quote\n\nend';
  const whole = renderMarkdown(src, 40);
  for (const n of [1, 3, 7, 50]) {
    const m = new Markdown(40);
    const out = [];
    for (let i = 0; i < src.length; i += n) { out.push(...m.push(src.slice(i, i + n))); m.tail(); }
    out.push(...m.end());
    assert.deepEqual(out, whole, `chunks of ${n}`);
  }
  assert.ok(whole.every((l) => width(l) <= 40));
  assert.match(whole.map(strip).join('\n'), /1 │ two/);
});

test('markdown: snake_case and globs are left alone', () => {
  assert.equal(strip(renderMarkdown('file my_long_name.js and 2 * 3 * 4', 80)[0]), 'file my_long_name.js and 2 * 3 * 4');
});

test('diff: counts and line numbers', () => {
  const d = diffLines('a\nb\nc\nd', 'a\nB\nc\nd\ne');
  assert.deepEqual(countDiff(d), { add: 2, del: 1 });
  assert.equal(d.find((x) => x.text === 'e').b, 5);
  const u = parseUnified('@@ -3,2 +3,3 @@\n x\n-y\n+z\n+w\n');
  assert.deepEqual(u.map((x) => [x.op, x.a, x.b]), [[' ', 3, 3], ['-', 4, null], ['+', null, 4], ['+', null, 5]]);
  assert.ok(renderDiff(d, 30).every((l) => width(l) <= 30));
});

test('logo: fits every terminal size and settles', () => {
  for (const [c, r] of [[120, 40], [76, 24], [64, 20], [40, 16], [24, 10]]) {
    for (const t of [0, 400, 900, 5000, Infinity]) {
      const rows = hero(t, c, r, ['v1', 'model']);
      assert.ok(rows.every((l) => width(l) <= c), `${c}x${r} t=${t}`);
    }
  }
});

test('pictures in the text field: one Backspace takes a whole one, and only those still there are sent', () => {
  const e = new Editor();
  e.insert('look');
  e.attach({ file: 'x', name: 'a.png' });
  e.attach({ file: 'y', name: null });
  e.insert('ok');
  assert.equal(e.value, 'look [image #1: a.png] [image #2] ok');
  assert.deepEqual(e.attached().map((i) => i.file), ['x', 'y']);
  for (let i = 0; i < 4; i++) e.key({ name: 'backspace' }, 80);
  assert.equal(e.value, 'look [image #1: a.png] ');
  const images = e.attached(), text = e.value;
  assert.deepEqual(images.map((i) => i.tag), ['[image #1: a.png]']);
  e.clear();
  assert.deepEqual(e.attached(), []);
  e.restore(text, images);
  assert.equal(e.attached().length, 1);
  e.attach({ file: 'z', name: null });
  assert.match(e.value, /\[image #3\]/); // numbers are never used twice
});

test('the question: 3 stays "no", 4 ends all questions and is not offered while planning', () => {
  const press = (o, ...names) => { const got = []; const a = new Approval({ kind: 'shell', title: 'npm test' }, (r) => got.push(r), o); for (const n of names) a.key(n.length === 1 ? { name: n, ch: n } : { name: n }); return { got, a }; };
  assert.deepEqual(press({}, '1').got, [{ yes: true, always: false, all: false }]);
  assert.deepEqual(press({}, '2').got, [{ yes: true, always: true, all: false }]);
  assert.deepEqual(press({}, '3').got, []);
  assert.deepEqual(press({}, '4').got, [{ yes: true, always: false, all: true }]);
  assert.deepEqual(press({}, 'up', 'enter').got, [{ yes: true, always: false, all: true }]);
  assert.deepEqual(press({ all: false }, '4').got, []);
  assert.match(press({}).a.render(100, 30).lines.join('\n'), /until I quit OpenCLI/);
  assert.doesNotMatch(press({ all: false }).a.render(100, 30).lines.join('\n'), /until I quit OpenCLI/);
});
