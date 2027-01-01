// Pictures: finding them in text, bringing them to size, and what each kind of model receives.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import zlib from 'node:zlib';
import { mock } from './mock.js';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'opencli-pics-'));
process.env.OPENCLI_HOME = home;
process.env.OPENCODE_API_KEY = 'sk-test-key';
const { CLIPBOARD_MAC, fromClipboard, identify, load, loadAll, mentioned, picturesIn } = await import('../src/images.js');
const { newSession } = await import('../src/config.js');
const { runTurn } = await import('../src/agent.js');
test.after(() => fs.rmSync(home, { recursive: true, force: true }));

const WIN = process.platform === 'win32', CAN_REDRAW = WIN || process.platform === 'darwin';
const cwd = path.join(home, 'my project');
fs.mkdirSync(path.join(cwd, 'art'), { recursive: true });

function png(width, height) {
  const chunk = (type, data) => {
    const body = Buffer.concat([Buffer.from(type), data]), out = Buffer.alloc(body.length + 8);
    out.writeUInt32BE(data.length, 0); body.copy(out, 4); out.writeUInt32BE(zlib.crc32(body), body.length + 4);
    return out;
  };
  const head = Buffer.alloc(13);
  head.writeUInt32BE(width, 0); head.writeUInt32BE(height, 4); head.set([8, 2], 8);
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 13, 10, 26, 10]), chunk('IHDR', head), chunk('IDAT', zlib.deflateSync(Buffer.alloc((width * 3 + 1) * height, 0))), chunk('IEND', Buffer.alloc(0))]);
}
function bmp(width, height) {
  const b = Buffer.alloc(54 + width * height * 4, 0x80);
  b.fill(0, 0, 54); b.write('BM'); b.writeUInt32LE(b.length, 2); b.writeUInt32LE(54, 10); b.writeUInt32LE(40, 14);
  b.writeInt32LE(width, 18); b.writeInt32LE(height, 22); b.writeUInt16LE(1, 26); b.writeUInt16LE(32, 28);
  return b;
}
const put = (name, data) => { const f = path.join(cwd, name); fs.writeFileSync(f, data); return f; };
const a = put('a.png', png(4, 3)), b = put('art/b c.png', png(5, 3));
put('notes.txt', 'x');
const sized = (i) => { const { type, width, height } = identify(fs.readFileSync(i.file)); return [type, width, height]; };

test('the type and size come from the content, not from the name', () => {
  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 4, 1, 2, 0xff, 0xc2, 0, 11, 8, 0, 30, 0, 40, 3, 0, 0, 0]);
  const gif = Buffer.from('GIF89a\x10\x00\x20\x00', 'latin1');
  const webp = (kind, rest) => Buffer.concat([Buffer.from(`RIFF\0\0\0\0WEBP${kind}\0\0\0\0`, 'latin1'), Buffer.from(rest)]);
  for (const [buf, want] of [
    [png(7, 9), ['image/png', 7, 9]], [jpeg, ['image/jpeg', 40, 30]], [gif, ['image/gif', 16, 32]],
    [webp('VP8X', [0, 0, 0, 0, 9, 0, 0, 19, 0, 0]), ['image/webp', 10, 20]], [webp('VP8L', [0x2f, 9, 0xc0, 4, 0]), ['image/webp', 10, 20]], [webp('VP8 ', [0, 0, 0, 0x9d, 1, 0x2a, 10, 0, 20, 0]), ['image/webp', 10, 20]],
  ]) { const i = identify(buf); assert.deepEqual([i.type, i.width, i.height], want); }
  for (const bad of ['', 'plain text, no picture', '\xff\xd8\xff']) assert.equal(identify(Buffer.from(bad, 'latin1')), null);
});

test('a picture is kept as it is, and again is the same copy', async () => {
  const [one, two] = await loadAll([a, a]);
  assert.equal(one.file, two.file);
  assert.deepEqual(fs.readFileSync(one.file), fs.readFileSync(a));
  assert.deepEqual([one.type, one.name, one.from, one.size], ['image/png', 'a.png', a, fs.statSync(a).size]);
});

test('large and unusual pictures are redrawn, and what cannot be used is explained', async () => {
  const big = await load(put('big.png', png(3000, 1500)));
  if (CAN_REDRAW) assert.deepEqual(sized(big), ['image/png', 2000, 1000]); else assert.ok([2000, 3000].includes(sized(big)[1]));
  if (CAN_REDRAW) assert.deepEqual(sized(await load(put('old.bmp', bmp(6, 4)))), ['image/png', 6, 4]);
  await assert.rejects(load(put('fake.png', 'not a picture')), /can’t read fake\.png/);
  await assert.rejects(load(path.join(cwd, 'gone.png')), /can’t open gone\.png/);
  await assert.rejects(load(cwd), /can’t open/);
  assert.deepEqual(fs.readdirSync(path.join(home, 'images')).filter((f) => f.startsWith('new-')), []);
});

test('files dropped on the window are told apart from text', () => {
  const ok = (text, want) => assert.deepEqual(picturesIn(text, cwd), want, text);
  ok(`"${b}"`, [b]);
  ok(b, [b]);
  ok(`'${b}' `, [b]);
  ok(`"${a}" "${b}"`, [a, b]);
  ok(`${pathToFileURL(b)}\n${pathToFileURL(a)}\n`, [b, a]);
  if (!WIN) ok(`${b.replace(/ /g, '\\ ')} ${a.replace(/ /g, '\\ ')} `, [b, a]);
  ok('a.png', null);
  ok(`look at "${a}"`, null);
  ok(path.join(cwd, 'notes.txt'), null);
  ok(path.join(cwd, 'gone.png'), null);
  ok('\\\\server\\share\\a.png', null);
  ok('//server/share/a.png', null);
  ok('', null);
  assert.deepEqual(picturesIn('a.png', cwd, { relative: true }), [a]);
});

test('@path in a message finds pictures, also with spaces in the name', () => {
  const ok = (text, want) => assert.deepEqual(mentioned(text, cwd), want, text);
  ok('what is @a.png?', [a]);
  ok('@a.png and @art/b c.png, compare', [a, b]);
  ok('(@a.png) @a.png', [a]);
  ok('mail me@a.png', []);
  ok('@notes.txt @gone.png @a.png.bak @//server/a.png', []);
});

// Only on GitHub's machines: it replaces what is on the clipboard.
test('the clipboard of a Mac gives a copied picture and a copied file', { skip: !(process.env.CI && process.platform === 'darwin') }, async () => {
  const script = (s) => execFileSync('/usr/bin/osascript', ['-e', s]);
  script(`set the clipboard to (read (POSIX file "${a}") as «class PNGf»)`);
  const direct = spawnSync('/usr/bin/osascript', ['-e', CLIPBOARD_MAC, path.join(home, 'direct.png')], { encoding: 'utf8' });
  assert.equal(direct.status, 0, direct.stderr); // the program itself keeps quiet about errors
  const [copied] = await fromClipboard();
  assert.deepEqual([...sized(copied), copied.name], ['image/png', 4, 3, null]);
  script(`set the clipboard to POSIX file "${b}"`);
  assert.deepEqual((await fromClipboard()).map((i) => i.name), ['b c.png']);
  script('set the clipboard to "just text"');
  assert.deepEqual(await fromClipboard(), []);
});

// ------------------------------------------------------------------ what models receive

const model = (api, url, rest) => ({ id: `see-${api}-${rest?.id || ''}`, name: 'M', provider: 'opencode', api, base: `${url}/v1`, efforts: [], context: 100000, output: 8000, ...rest });
async function send(session, m, message) {
  const notices = [];
  session.history.push({ role: 'user', ...message });
  await runTurn(session, { model: m, effort: null, mode: () => 'ask', allowed: new Set(), seen: new Map(), context: 0, signal: new AbortController().signal, ask: async () => ({ yes: false }), emit: (e) => e.type === 'notice' && notices.push(e.text) });
  return notices;
}
const data = fs.readFileSync(a).toString('base64'), address = `data:image/png;base64,${data}`;

for (const [api, pick, want] of [
  ['chat-completions', (q) => q.messages[1].content, [{ type: 'text', text: `@a.png (file: ${a})` }, { type: 'image_url', image_url: { url: address } }, { type: 'text', text: 'see @a.png' }]],
  ['responses', (q) => q.input[0].content, [{ type: 'input_text', text: `@a.png (file: ${a})` }, { type: 'input_image', image_url: address }, { type: 'input_text', text: 'see @a.png' }]],
  ['messages', (q) => q.messages[0].content, [{ type: 'text', text: `@a.png (file: ${a})` }, { type: 'image', source: { type: 'base64', media_type: 'image/png', data } }, { type: 'text', text: 'see @a.png' }]],
]) {
  test(`${api}: a picture goes before the text, in every later request too`, async () => {
    const srv = await mock(() => ({ text: 'I see it.' })), session = newSession(cwd);
    assert.deepEqual(await send(session, model(api, srv.url), { text: 'see @a.png' }), []);
    await send(session, model(api, srv.url), { text: 'and now?' });
    await srv.close();
    for (const q of srv.requests) assert.deepEqual(pick(q.body), want);
  });
}

test('a pasted picture goes without a name, several with theirs', async () => {
  const srv = await mock(() => ({ text: 'ok' })), session = newSession(cwd);
  const [x, y] = (await loadAll([a, b])).map((i, n) => ({ ...i, from: null, tag: `[image #${n + 1}]` }));
  await send(session, model('chat-completions', srv.url), { text: '[image #1] one', images: [x] });
  await send(session, model('chat-completions', srv.url), { text: '[image #1] [image #2] two', images: [x, y] });
  fs.rmSync(y.file);
  await send(session, model('chat-completions', srv.url), { text: 'three' });
  await srv.close();
  const last = srv.requests.at(-1).body.messages.filter((m) => m.role === 'user').map((m) => (typeof m.content === 'string' ? m.content : m.content.map((p) => p.text || p.type)));
  assert.deepEqual(last, [['image_url', '[image #1] one'], ['[image #1]', 'image_url', '[image #2] is no longer available.', '[image #1] [image #2] two'], 'three']);
});

test('a model that turns out not to see gets the text, and the person is told once', async () => {
  for (const [status, body] of [[404, 'No endpoints found that support image input'], [400, 'unknown variant `image_url`, expected `text`'], [500, 'image input is not supported - hint: provide the mmproj']]) {
    const srv = await mock((q) => (JSON.stringify(q.messages).includes('image_url') ? { status, body: { error: { message: body } } } : { text: 'I got only text.' }));
    const session = newSession(cwd), m = model('chat-completions', srv.url, { id: String(status) });
    assert.match((await send(session, m, { text: 'see @a.png' })).join(), /can’t see pictures/);
    assert.deepEqual(await send(session, m, { text: 'again' }), []);
    await srv.close();
    assert.equal(srv.requests.length, 3);
    assert.match(srv.requests[1].body.messages[1].content, /^see @a\.png\n\n\[Attached but not visible to you/);
  }
  // A problem with the picture itself is shown as it is.
  const srv = await mock(() => ({ status: 400, body: { error: { message: 'Invalid image: dimensions exceed the limit' } } }));
  await assert.rejects(send(newSession(cwd), model('chat-completions', srv.url, { id: 'odd' }), { text: 'see @a.png' }), /dimensions exceed/);
  await srv.close();
  assert.equal(srv.requests.length, 1);
});

test('a model known not to see is never sent a picture', async () => {
  const srv = await mock(() => ({ text: 'ok' })), session = newSession(cwd);
  await send(session, model('messages', srv.url), { text: 'see @a.png' });
  await send(session, model('chat-completions', srv.url, { images: false }), { text: 'and @a.png' });
  await srv.close();
  assert.equal(session.history.at(-2).images, undefined);
  assert.doesNotMatch(JSON.stringify(srv.requests[1].body), /base64/);
});
