import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { problem, runShell, runTool, TOOLS } from '../src/tools.js';
import { globMatcher, inside, nameIn } from '../src/files.js';

const WIN = process.platform === 'win32';
function setup({ mode = 'ask', answer = { yes: true } } = {}) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'opencli-'));
  const asked = [], events = [];
  const ctx = { cwd, mode: () => mode, allowed: new Set(), seen: new Map(), signal: new AbortController().signal, emit: (e) => events.push(e), ask: async (r) => { asked.push(r); return answer; } };
  return { cwd, ctx, asked, events, call: (name, args) => runTool({ id: 'x', name, args: JSON.stringify(args) }, ctx) };
}

test('shell: output, accented letters, exit codes, errors, time limit', async () => {
  const at = { cwd: os.tmpdir() };
  assert.equal((await runShell('echo "naïve café"', at)).output.trim(), 'naïve café');
  assert.equal((await runShell(WIN ? 'cmd /c exit 3' : '(exit 3)', at)).code, 3);
  const missing = await runShell(WIN ? 'Get-Item no-such-thing' : 'ls no-such-thing', at);
  assert.notEqual(missing.code, 0);
  assert.match(missing.output, /no-such-thing/);
  assert.doesNotMatch(missing.output, /CLIXML/);
  assert.match((await runShell('node -e "console.log(1+1, \'a b\')"', at)).output, /2 a b/);
  const slow = await runShell(WIN ? 'Start-Sleep 20' : 'sleep 20', { ...at, timeout: 1 });
  assert.equal(slow.timedOut, true);
});

test('edit keeps Windows line endings and refuses unclear matches', async () => {
  const { cwd, call } = setup();
  const f = path.join(cwd, 'a.txt');
  fs.writeFileSync(f, 'one\r\ntwo\r\none\r\n');
  assert.match((await call('edit', { path: 'a.txt', old_text: 'one', new_text: 'x' })).output, /2 times/);
  assert.ok(!(await call('edit', { path: 'a.txt', old_text: 'two\none', new_text: 'three\n$& one' })).error);
  assert.equal(fs.readFileSync(f, 'utf8'), 'one\r\nthree\r\n$& one\r\n');
});

test('write refuses to replace a file nobody has read, and one changed since', async () => {
  const { cwd, call } = setup();
  const f = path.join(cwd, 'a.txt');
  fs.writeFileSync(f, 'important');
  assert.match((await call('write', { path: 'a.txt', content: 'fresh' })).output, /Read it first/);
  await call('read', { path: 'a.txt' });
  fs.writeFileSync(f, 'changed from outside');
  assert.ok((await call('write', { path: 'a.txt', content: 'fresh' })).error);
  await call('read', { path: 'a.txt' });
  assert.ok(!(await call('write', { path: 'a.txt', content: 'fresh' })).error);
  assert.ok(!(await call('write', { path: 'new/folder/b.txt', content: 'b' })).error);
  assert.equal(fs.readFileSync(path.join(cwd, 'new/folder/b.txt'), 'utf8'), 'b');
});

test('a declined change does not happen and the model is told why', async () => {
  const { cwd, call, asked } = setup({ answer: { yes: false, message: 'use another name' } });
  const r = await call('write', { path: 'a.txt', content: 'x' });
  assert.equal(asked.length, 1);
  assert.match(r.output, /use another name/);
  assert.equal(fs.existsSync(path.join(cwd, 'a.txt')), false);
});

test('modes: what asks, what runs, what is refused', async () => {
  const edit = setup({ mode: 'edit' });
  await edit.call('write', { path: 'a.txt', content: 'x' });
  assert.equal(edit.asked.length, 0);
  await edit.call('shell', { command: 'echo 1' });
  assert.equal(edit.asked.length, 0, 'looking around needs no permission');
  await edit.call('shell', { command: 'echo 1 > b.txt' });
  assert.equal(edit.asked.length, 1);
  await edit.call('write', { path: '../opencli-poza.txt', content: 'x' });
  assert.equal(edit.asked.at(-1).outside, true);
  fs.rmSync(path.join(edit.cwd, '../opencli-poza.txt'), { force: true });

  const plan = setup({ mode: 'plan' });
  assert.ok((await plan.call('write', { path: 'a.txt', content: 'x' })).error);
  assert.ok((await plan.call('shell', { command: 'echo 1' })).error);
  assert.equal(plan.asked.length, 0);

  const ask = setup({ answer: { yes: true, always: true } });
  await ask.call('shell', { command: 'echo 1 > b.txt' });
  await ask.call('shell', { command: 'echo 1 > b.txt' });
  assert.equal(ask.asked.length, 1);
  await ask.call('shell', { command: 'echo 1 > b.txt; echo 2' });
  assert.equal(ask.asked.length, 2, 'permission covers only the exact command');
});

test('reading outside the project asks, also through a link', async () => {
  const { cwd, call, asked } = setup();
  await call('read', { path: path.join(os.homedir(), 'does-not-exist.txt') });
  assert.equal(asked.length, 1);
  const other = fs.mkdtempSync(path.join(os.tmpdir(), 'opencli-other-'));
  fs.symlinkSync(other, path.join(cwd, 'link'), 'junction');
  assert.equal(inside(cwd, path.join(cwd, 'link', 'file.txt')), false);
  assert.equal(inside(cwd, path.join(cwd, 'new', 'file.txt')), true);
  assert.equal(inside(cwd, path.join(cwd, '..name')), true);
});

test('a project opened through a link still shows short file names', async () => {
  const { cwd, call } = setup(), link = `${cwd}-link`, real = fs.realpathSync.native(cwd);
  fs.symlinkSync(cwd, link, 'junction');
  assert.equal(nameIn(link, path.join(real, 'src', 'a.txt')), path.join('src', 'a.txt'));
  assert.equal(nameIn(link, 'src/a.txt'), path.join('src', 'a.txt'));
  assert.equal(nameIn(link, real), '.');
  assert.equal(nameIn(cwd, path.join(cwd, '..name')), '..name');
  const away = path.join(path.dirname(cwd), 'away.txt');
  assert.equal(nameIn(cwd, '../away.txt'), away);
  assert.match((await call('write', { path: path.join(real, 'b.txt'), content: 'b' })).output, /\bb\.txt/);
  fs.rmSync(link, { recursive: false, force: true });
});

test('glob and grep', async () => {
  const { cwd, call } = setup();
  fs.mkdirSync(path.join(cwd, 'src/deep'), { recursive: true });
  fs.mkdirSync(path.join(cwd, 'node_modules/x'), { recursive: true });
  for (const f of ['src/a.js', 'src/deep/b.js', 'src/c.ts', 'node_modules/x/d.js']) fs.writeFileSync(path.join(cwd, f), `// file ${f}\nconst wanted = 1;\n`);
  assert.equal((await call('glob', { pattern: '*.js' })).output, 'src/a.js\nsrc/deep/b.js');
  assert.equal((await call('glob', { pattern: 'src/*.{js,ts}' })).output, 'src/a.js\nsrc/c.ts');
  assert.match((await call('grep', { pattern: 'WANTED', ignore_case: true, glob: '*.ts' })).output, /^src\/c\.ts:2: const wanted = 1;$/);
  assert.ok((await call('grep', { pattern: '(' })).error);
  assert.ok(globMatcher('**/*.md')('README.md') && globMatcher('src/**')('src/a/b') && !globMatcher('src/*')('src/a/b'));
});

test('bad calls come back as errors instead of crashing', async () => {
  const { ctx, call } = setup();
  assert.ok((await runTool({ id: '1', name: 'read', args: '{"path": "a' }, ctx)).error);
  assert.ok((await call('unknown', {})).error);
  assert.match((await call('read', {})).output, /path is missing/);
  assert.match((await call('read', { path: 5 })).output, /must be string/);
  assert.ok(!problem({ path: 'a' }, TOOLS.find((t) => t.name === 'read').schema));
});
