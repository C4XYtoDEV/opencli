// Whole turns against a stand-in server: what goes out, what comes back, what runs.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { mock } from './mock.js';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'opencli-home-'));
process.env.OPENCLI_HOME = home;
for (const k of ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'OPENAI_API_KEY', 'OPENROUTER_API_KEY', 'NVIDIA_API_KEY']) delete process.env[k];
process.env.OPENCODE_API_KEY = 'sk-test-key';
const { config, newSession, saveConfig, saveKey } = await import('../src/config.js');
const { runTurn, transcript } = await import('../src/agent.js');
const { models, provider, recognise } = await import('../src/providers/index.js');
const { toClaude } = await import('../src/providers/anthropic.js');
test.after(() => fs.rmSync(home, { recursive: true, force: true }));

const folder = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'opencli-work-')); fs.writeFileSync(path.join(d, 'a.txt'), 'one\ntwo\nthree\n'); return d; };

/** One turn. Returns everything that was shown. */
async function turn(session, model, text, { mode = 'ask', answer = () => ({ yes: true }), context = 0, allowed = new Set(), signal = new AbortController().signal } = {}) {
  const events = [], asked = [];
  session.history.push({ role: 'user', text });
  await runTurn(session, {
    model, effort: 'high', mode: () => mode, allowed, seen: new Map(), context, signal,
    ask: async (q) => { asked.push(q); return answer(q); }, emit: (e) => events.push({ ...e }),
  });
  return { events, asked, said: events.filter((e) => e.type === 'text').map((e) => e.delta).join(''), ended: events.filter((e) => e.type === 'tool_end') };
}

const WORK = [
  { reasoning: '**Reading the file** first', text: 'Let me look at the file.', tools: [{ name: 'read', args: { path: 'a.txt' } }, { name: 'glob', args: { pattern: '*.txt' } }] },
  { tools: [{ name: 'edit', args: { path: 'a.txt', old_text: 'two', new_text: '2' } }] },
  { text: 'Done, naïve café déjà vu.' },
];
const script = (steps) => { let i = 0; return () => steps[i++] ?? { text: 'end' }; };

// The same work through each of the three protocols.
for (const api of ['chat-completions', 'responses', 'messages']) {
  test(`${api}: reads, asks, edits and answers`, async () => {
    const srv = await mock(script(WORK)), cwd = folder();
    const model = { id: `m-${api}`, name: 'M', provider: 'opencode', api, base: `${srv.url}/v1`, efforts: ['low', 'high'], context: 100000, output: 8000, adaptive: true, price: { input: 2, output: 10, cached: 0.5 } };
    const session = newSession(cwd);
    const r = await turn(session, model, 'change two to 2');
    await srv.close();

    assert.equal(fs.readFileSync(path.join(cwd, 'a.txt'), 'utf8'), 'one\n2\nthree\n');
    assert.equal(r.said, 'Let me look at the file.Done, naïve café déjà vu.');
    assert.deepEqual(r.asked.map((q) => q.kind), ['edit']);
    assert.ok(r.ended.every((e) => e.ok));
    assert.equal(r.ended.length, 3);
    assert.match(r.events.filter((e) => e.type === 'reasoning').map((e) => e.delta).join(''), /Reading the file/);
    const u = r.events.find((e) => e.type === 'usage');
    assert.deepEqual([u.input, u.output, u.cached], [1000, 50, 400]);
    assert.ok(Math.abs(u.cost - (600 * 2 + 400 * 0.5 + 50 * 10) / 1e6) < 1e-9);

    const [first, second, third] = srv.requests.map((q) => q.body);
    assert.equal(srv.requests[0].headers.authorization, 'Bearer sk-test-key');
    const sent = JSON.stringify(second);
    if (api === 'chat-completions') {
      assert.equal(first.reasoning_effort, 'high');
      assert.equal(second.messages.at(-3).reasoning_content, '**Reading the file** first');
      assert.deepEqual(second.messages.slice(-2).map((m) => m.tool_call_id), second.messages.at(-3).tool_calls.map((c) => c.id));
      assert.match(second.messages.at(-2).content, /2\ttwo/);
    } else if (api === 'responses') {
      assert.equal(first.reasoning.effort, 'high');
      assert.equal(first.store, false);
      assert.match(sent, /"encrypted_content":"sealed"/);
      assert.doesNotMatch(sent, /"rs_1"|"fc_0"/);
      assert.deepEqual(second.input.slice(-2).map((i) => i.type), ['function_call_output', 'function_call_output']);
    } else {
      assert.deepEqual(first.thinking, { type: 'adaptive', display: 'summarized' });
      assert.deepEqual(first.output_config, { effort: 'high' });
      assert.deepEqual(second.messages.at(-2).content[0], { type: 'thinking', thinking: '**Reading the file** first', signature: 'signed' });
      assert.deepEqual(second.messages.at(-1).content.map((c) => c.type), ['tool_result', 'tool_result']);
      assert.equal(first.fallbacks, undefined);
    }
    // History only ever grows, so the provider's cache keeps working.
    const list = (b) => b.messages || b.input;
    assert.deepEqual(list(third).slice(0, list(second).length), list(second));
  });
}

test('Claude API: the official host gets the fallback option', async () => {
  const srv = await mock(() => ({ text: 'Hello' }));
  process.env.ANTHROPIC_BASE_URL = srv.url;
  saveKey('anthropic', 'sk-ant-test');
  const r = await turn(newSession(folder()), { id: 'claude-opus-5-6', provider: 'anthropic', efforts: ['high'], adaptive: true, output: 128000 }, 'hej');
  saveKey('anthropic', null);
  delete process.env.ANTHROPIC_BASE_URL;
  await srv.close();
  assert.equal(r.said, 'Hello');
  assert.equal(srv.requests[0].body.fallbacks, 'default');
  assert.match(JSON.stringify(srv.requests[0].headers), /sk-ant-test/);
  assert.match(srv.requests[0].headers['anthropic-beta'], /server-side-fallback-2026-07-01/);
});

test('changing the model keeps the conversation, without the other one’s reasoning', async () => {
  const srv = await mock(script([...WORK, { text: 'I remember.' }, { text: 'So do I.' }])), cwd = folder(), session = newSession(cwd);
  const on = (api) => ({ id: `x-${api}`, provider: 'opencode', api, base: `${srv.url}/v1`, efforts: [], adaptive: true });
  await turn(session, on('chat-completions'), 'change two to 2');
  await turn(session, on('messages'), 'what did you do?');
  await turn(session, on('responses'), 'a ty?');
  await srv.close();
  const claude = srv.requests[3].body, gpt = srv.requests[4].body;
  assert.doesNotMatch(JSON.stringify(claude.messages), /najpierw/);
  const uses = claude.messages.flatMap((m) => (Array.isArray(m.content) ? m.content : [])).filter((c) => c.type === 'tool_use').map((c) => c.id);
  const results = claude.messages.flatMap((m) => (Array.isArray(m.content) ? m.content : [])).filter((c) => c.type === 'tool_result').map((c) => c.tool_use_id);
  assert.deepEqual(uses, results);
  assert.match(JSON.stringify(gpt.input), /I remember/);
  assert.match(transcript(session.history), /\[used edit: .*\]/);
});

test('a refusal with a reason reaches the model, and "stop" ends the turn', async () => {
  const shell = { tools: [{ name: 'shell', args: { command: 'echo no > b.txt' } }] };
  const srv = await mock(script([shell, { text: 'Understood.' }, shell, { text: 'this must not appear' }])), session = newSession(folder());
  saveConfig({ custom: { base: srv.url } });
  const model = { id: 'c1', provider: 'custom', efforts: [] };
  const a = await turn(session, model, 'x', { answer: () => ({ yes: false, message: 'use npm' }) });
  assert.equal(a.said, 'Understood.');
  assert.match(srv.requests[1].body.messages.at(-1).content, /use npm/);
  const b = await turn(session, model, 'y', { answer: () => ({ yes: false, stop: true }) });
  await srv.close();
  assert.equal(b.said, '');
  assert.equal(srv.requests.length, 3);
  assert.equal(session.history.at(-1).role, 'tool'); // every call has its result, so the next message is valid
});

test('modes: plan changes nothing, edit asks only for commands', async () => {
  const both = { tools: [{ name: 'edit', args: { path: 'a.txt', old_text: 'one', new_text: '1' } }, { name: 'shell', args: { command: 'echo ok > b.txt' } }, { name: 'write', args: { path: '.git/hooks/pre-commit', content: 'x' } }] };
  const srv = await mock(script([both, { text: '.' }, both, { text: '.' }])), cwd = folder();
  saveConfig({ custom: { base: srv.url } });
  const model = { id: 'c2', provider: 'custom', efforts: [] };
  const plan = await turn(newSession(cwd), model, 'x', { mode: 'plan' });
  assert.deepEqual([plan.asked.length, plan.ended.filter((e) => e.ok).length], [0, 0]);
  assert.match(fs.readFileSync(path.join(cwd, 'a.txt'), 'utf8'), /^one/);
  const edit = await turn(newSession(cwd), model, 'x', { mode: 'edit', allowed: new Set(['edits']), answer: () => ({ yes: false }) });
  await srv.close();
  assert.deepEqual(edit.asked.map((q) => q.kind), ['shell', 'write']);
  assert.match(fs.readFileSync(path.join(cwd, 'a.txt'), 'utf8'), /^1/);
  assert.ok(!fs.existsSync(path.join(cwd, '.git')));
});

test('errors: clear message, retry, and dropping fields a model refuses', async () => {
  const session = newSession(folder());
  const steps = [
    { status: 401, body: { error: { message: 'bad key' } } },
    { status: 429, headers: { 'retry-after': '0.01' }, body: {} }, { text: 'after a retry' },
    { status: 400, body: { error: { message: 'reasoning_effort is not supported' } } }, { status: 404, body: { error: { message: 'No endpoints found that support tool use' } } }, { text: 'without tools' },
  ];
  const srv = await mock(script(steps));
  saveConfig({ custom: { base: srv.url } });
  const model = { id: 'c3', provider: 'custom', efforts: ['high'] };
  await assert.rejects(turn(session, model, 'a'), /key is wrong.*\/connect/s);
  const again = await turn(session, model, 'b');
  assert.equal(again.said, 'after a retry');
  assert.ok(again.events.some((e) => e.type === 'retry'));
  const bare = await turn(session, model, 'c');
  await srv.close();
  assert.equal(bare.said, 'without tools');
  assert.ok(bare.events.some((e) => e.type === 'notice' && /can’t use tools/.test(e.text)));
  assert.equal(srv.requests.at(-1).body.tools, undefined);
  assert.equal(srv.requests.at(-1).body.reasoning_effort, undefined);
  // The failed first message and the second were joined, as strict chat templates need.
  const roles = srv.requests.at(-1).body.messages.map((m) => m.role);
  assert.ok(roles.every((role, i) => role !== 'user' || roles[i - 1] !== 'user'));
});

for (const api of ['chat-completions', 'responses', 'messages']) {
  test(`${api}: a reply cut off half way runs nothing`, async () => {
    const srv = await mock(() => ({ cut: true, tools: [{ name: 'write', args: { path: 'zly.txt', content: 'x' } }] })), cwd = folder();
    const model = { id: `cut-${api}`, provider: 'opencode', api, base: `${srv.url}/v1`, efforts: [] };
    await assert.rejects(turn(newSession(cwd), model, 'x', { mode: 'full' }));
    await srv.close();
    assert.ok(!fs.existsSync(path.join(cwd, 'zly.txt')));
  });
}

test('interrupting keeps what was said and the next message works', async () => {
  const srv = await mock(script([{ text: 'word '.repeat(200), delay: 5 }, { text: 'Here.' }])), session = newSession(folder());
  saveConfig({ custom: { base: srv.url } });
  const model = { id: 'c4', provider: 'custom', efforts: [] }, stop = new AbortController();
  setTimeout(() => stop.abort(), 120);
  const r = await turn(session, model, 'write on', { signal: stop.signal });
  assert.ok(r.said.length > 5 && r.said.length < 1200);
  assert.equal(session.history.at(-1).text, r.said.trim());
  assert.equal((await turn(session, model, 'are you there?')).said, 'Here.');
  await srv.close();
});

test('a nearly full context is summarised first', async () => {
  const srv = await mock(script([{ text: 'one' }, { text: 'SUMMARY' }, { text: 'next' }])), session = newSession(folder());
  saveConfig({ custom: { base: srv.url } });
  const model = { id: 'c5', provider: 'custom', efforts: [], context: 10000 };
  await turn(session, model, 'first');
  const r = await turn(session, model, 'second', { context: 9000 });
  await srv.close();
  assert.equal(r.said, 'next');
  const last = JSON.stringify(srv.requests.at(-1).body.messages);
  assert.match(last, /SUMMARY/);
  assert.doesNotMatch(last, /pierwsza/);
});

test('keys: recognised by prefix, ambiguous ones are not guessed', () => {
  const ids = (k) => recognise(k)?.map((p) => p.id) ?? null;
  const tail = 'a1b2c3d4e5f6a7b8c9d0e1f2';
  assert.deepEqual(ids(`sk-or-v1-${tail}`), ['openrouter']);
  assert.deepEqual(ids(` nvapi-${tail}\n`), ['nvidia']);
  assert.deepEqual(ids(`sk-ant-api03-${tail}`), ['anthropic']);
  assert.deepEqual(ids(`sk-proj-${tail}`), ['openai']);
  assert.deepEqual(ids(`sk-${tail}`), ['opencode', 'opencode-go', 'openai']);
  assert.equal(ids('fix sk-something'), null);
});

test('Claude needs its own id format and non-empty results', () => {
  const m = toClaude([{ role: 'user', text: 'a' }, { role: 'assistant', text: ' ', toolCalls: [{ id: 'functions.read:0', name: 'read', args: 'broken' }] }, { role: 'tool', results: [{ id: 'functions.read:0', output: '' }] }], 'anthropic');
  assert.equal(m[1].content[0].id, m[2].content[0].tool_use_id);
  assert.match(m[1].content[0].id, /^[\w-]+$/);
  assert.ok(m[2].content[0].content);
});

test('own server: lists models', async () => {
  const srv = await mock(() => ({ text: '' }));
  saveConfig({ custom: { base: srv.url } });
  assert.deepEqual((await models(provider('custom'))).map((m) => m.id), ['mock-large', 'mock-small']);
  await srv.close();
});

test('opencli -p prints only the answer and refuses what needs a yes', async () => {
  const srv = await mock(script([{ tools: [{ name: 'write', args: { path: 'n.txt', content: 'x' } }] }, { text: 'Answer.' }])), cwd = folder();
  const mine = fs.mkdtempSync(path.join(os.tmpdir(), 'opencli-home-'));
  fs.writeFileSync(path.join(mine, 'config.json'), JSON.stringify({ language: 'en', custom: { base: srv.url }, current: { id: 'c6', name: 'c6', provider: 'custom', efforts: [] } }));
  const bin = fileURLToPath(new URL('../bin/opencli.js', import.meta.url));
  const r = await new Promise((ok) => { const c = execFile(process.execPath, [bin, '-p', 'do it', '--cwd', cwd], { env: { ...process.env, OPENCLI_HOME: mine } }, (e, out, err) => ok({ code: e?.code ?? 0, out, err })); c.stdin.end('piped text'); });
  await srv.close();
  assert.deepEqual([r.code, r.out], [0, 'Answer.\n']);
  assert.match(r.err, /needs approval/);
  assert.ok(!fs.existsSync(path.join(cwd, 'n.txt')));
  assert.match(srv.requests[0].body.messages.at(-1).content, /do it\n\npiped text/);
});
