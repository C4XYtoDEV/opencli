// The Claude Code adapter against a small stand-in for the `claude` program, which speaks
// the same stream-json lines: one Write that needs a yes, then an answer.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'opencli-claude-'));
process.env.OPENCLI_HOME = path.join(dir, 'home');
const fake = path.join(dir, 'fake.mjs');
fs.writeFileSync(fake, `#!/usr/bin/env node
import fs from 'node:fs';
import readline from 'node:readline';
const args = process.argv.slice(2), out = (m) => console.log(JSON.stringify({ session_id: 's-1', parent_tool_use_id: null, ...m }));
fs.appendFileSync(${JSON.stringify(path.join(dir, 'args.log'))}, JSON.stringify(args) + '\\n');
if (args[args.indexOf('--resume') + 1] === 'gone') { console.error('No conversation found with session ID: gone'); process.exit(1); }
const say = (text) => { out({ type: 'stream_event', event: { type: 'content_block_start', content_block: { type: 'text' } } }); out({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text } } }); };
const end = () => out({ type: 'result', subtype: 'success', is_error: false, result: '', modelUsage: { m: { contextWindow: 200000 } } });
const input = { file_path: process.cwd() + '/n.txt', content: 'a\\nb\\n' };
readline.createInterface({ input: process.stdin }).on('line', (l) => {
  const m = JSON.parse(l);
  if (m.type === 'user') {
    fs.appendFileSync(${JSON.stringify(path.join(dir, 'user.log'))}, JSON.stringify(m.message.content) + '\\n');
    // A message may name the question to ask, as JSON.
    const wanted = typeof m.message.content === 'string' && m.message.content.startsWith('{') ? JSON.parse(m.message.content) : { tool_name: 'Write', input };
    say('Writing.');
    out({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 't1', name: wanted.tool_name, input: wanted.input }] } });
    out({ type: 'control_request', request_id: 'r1', request: { subtype: 'can_use_tool', ...wanted } });
  } else if (m.type === 'control_response') {
    const r = m.response.response, yes = r.behavior === 'allow';
    out({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't1', is_error: !yes, content: yes ? 'ok' : r.message }] }, tool_result_meta: [{ permission_decision: { decision: yes ? 'accept' : 'reject' } }] });
    if (!r.interrupt) say(yes ? 'Done.' : 'Heard: ' + r.message);
    end();
  } else if (m.type === 'control_request') end();
});
`);
if (process.platform === 'win32') fs.writeFileSync(path.join(dir, 'claude.cmd'), `@"${process.execPath}" "${fake}" %*\r\n`);
else { fs.copyFileSync(fake, path.join(dir, 'claude')); fs.chmodSync(path.join(dir, 'claude'), 0o755); }
process.env.PATH = dir + path.delimiter + process.env.PATH;
const { runClaudeCode } = await import('../src/providers/claude-code.js');
test.after(() => fs.rmSync(dir, { recursive: true, force: true }));

async function run(answer, { state = { id: null }, allowed = new Set(), mode = 'ask', text = 'write "n" & go', images } = {}) {
  const events = [], asked = [];
  const r = await runClaudeCode({ model: { id: 'opus', efforts: ['high'] }, effort: 'high', mode, cwd: dir, text, images, state, allowed, signal: new AbortController().signal,
    emit: (e) => events.push(e), ask: async (q) => { asked.push(q); return answer; } });
  return { ...r, state, asked, end: events.find((e) => e.type === 'tool_end'), window: events.find((e) => e.context)?.context };
}

test('a question shows the change, and a yes goes back', async () => {
  const r = await run({ yes: true });
  assert.equal(r.text, 'Writing.\n\nDone.');
  assert.equal(r.state.id, 's-1');
  assert.equal(r.window, 200000);
  assert.equal(r.asked[0].title, 'n.txt');
  assert.equal(r.asked[0].outside, false);
  assert.deepEqual(r.asked[0].diffs[0].diff.map((d) => d.op + d.text), ['+a', '+b']);
  assert.equal(r.end.ok, true);
});

test('a no can carry a reason or stop the turn', async () => {
  const told = await run({ yes: false, message: 'another name' });
  assert.match(told.text, /another name/);
  assert.equal(told.end.note, 'declined');
  assert.equal((await run({ yes: false, stop: true })).text, 'Writing.');
});

test('"do not ask again" holds for the next turn, and modes reach the program', async () => {
  const allowed = new Set();
  await run({ yes: true, always: true }, { allowed });
  const again = await run({ yes: false }, { allowed, state: { id: 's-1' }, mode: 'edit' });
  assert.equal(again.asked.length, 0);
  const args = JSON.parse(fs.readFileSync(path.join(dir, 'args.log'), 'utf8').trim().split('\n').at(-1));
  assert.equal(args[args.indexOf('--permission-mode') + 1], 'acceptEdits');
  assert.equal(args[args.indexOf('--resume') + 1], 's-1');
  assert.equal(args[args.indexOf('--effort') + 1], 'high');
});

test('commands that only read run without a question, unless somebody set a rule', async () => {
  fs.mkdirSync(path.join(dir, 'sub'), { recursive: true });
  const asks = async (command, rest = {}, tool_name = 'Bash') => (await run({ yes: false }, { mode: 'edit', text: JSON.stringify({ tool_name, input: { command }, ...rest }) })).asked.length;
  const doubt = { decision_reason: 'This command changes directory before running a version-control command', decision_reason_type: 'other' };
  const command = "cd sub; git log -3 --format='%h %an %ad %s' origin/main; ls -la --time-style=full-iso . | cut -c20-; echo; git diff --stat origin/main -- .";
  assert.equal(await asks(command, doubt), 0);
  assert.equal(await asks('git status'), 0);
  assert.equal(await asks('cd sub; git push', doubt), 1);
  assert.equal(await asks('cat ../secret.txt', { blocked_path: 'x' }), 1);
  assert.equal(await asks('git status', { decision_reason_type: 'rule' }), 1);
  assert.equal(await asks('git status', { decision_reason_type: 'hook' }), 1);
  assert.equal(await asks('git status', { ...doubt, matched_ask_rule: { toolName: 'Bash' } }), 1);
  assert.equal(await asks('Get-Content a.txt | Select-Object -First 3', {}, 'PowerShell'), 0);
  assert.equal(await asks('Get-Content a.txt | Select-Object -First 3', {}, 'Bash'), 1);
});

test('pictures go in front of the text', async () => {
  const file = path.join(dir, 'p.png'), image = { file, type: 'image/png', tag: '[image #1]' };
  fs.writeFileSync(file, 'abc');
  await run({ yes: true }, { text: '[image #1] what is it?', images: [image] });
  const sent = JSON.parse(fs.readFileSync(path.join(dir, 'user.log'), 'utf8').trim().split('\n').at(-1));
  assert.deepEqual(sent, [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'YWJj' } }, { type: 'text', text: '[image #1] what is it?' }]);
});

test('a session that is gone is reported, so that the turn starts over', async () => {
  const r = await run({ yes: true }, { state: { id: 'gone' } });
  assert.equal(r.lost, true);
  assert.equal(r.state.id, null);
});
