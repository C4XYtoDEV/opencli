// Codex through its own app protocol (`codex app-server`): ChatGPT sign-in, live text, approvals.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { t } from '../i18n.js';
import { parts } from '../images.js';
import { nameIn } from '../files.js';
import { killTree, launch, readLines, which } from '../proc.js';
import { parseUnified } from '../tui/diff.js';

const VERSION = '0.1.1';
let server = null;

export const installed = () => !!which('codex');
export const signedIn = () => fs.existsSync(path.join(process.env.CODEX_HOME || path.join(os.homedir(), '.codex'), 'auth.json')) || !!process.env.CODEX_API_KEY;

/** Asks Codex itself, for when it keeps the sign-in somewhere else, such as the system's keychain. */
export const checkSignIn = () => new Promise((ok) => {
  if (signedIn()) { ok(true); return; }
  const p = launch(which('codex'), ['login', 'status'], { stdio: 'ignore' });
  p.on('error', () => ok(false));
  p.on('close', (code) => ok(code === 0));
});

class Server {
  constructor() {
    this.seq = 0;
    this.waiting = new Map();
    this.listener = null;
    this.loaded = new Set();
    this.errors = '';
    this.child = launch(which('codex'), ['app-server'], { stdio: ['pipe', 'pipe', 'pipe'] });
    this.child.stderr.on('data', (d) => { this.errors = (this.errors + d).slice(-2000); });
    this.child.stdin.on('error', () => {});
    this.child.on('error', (e) => this.down(e));
    this.child.on('exit', () => this.down(new Error(t('codex.closed', this.errors.trim().split('\n').at(-1) || ''))));
    readLines(this.child.stdout, (l) => this.receive(l));
  }

  down(err) {
    if (server === this) server = null;
    for (const w of this.waiting.values()) w.no(err);
    this.waiting.clear();
    this.listener?.({ method: 'down', params: { error: err } });
  }

  send(msg) { this.child.stdin.write(`${JSON.stringify(msg)}\n`); }
  call(method, params) {
    const id = ++this.seq;
    return new Promise((ok, no) => { this.waiting.set(id, { ok, no }); this.send({ id, method, params }); });
  }

  receive(line) {
    let m;
    try { m = JSON.parse(line); } catch { return; }
    if (m.method) {
      if (m.id === undefined) this.listener?.(m);
      else this.respond(m);
      return;
    }
    const w = this.waiting.get(m.id);
    this.waiting.delete(m.id);
    if (m.error) w?.no(new Error(m.error.message || t('codex.error'))); else w?.ok(m.result);
  }

  async respond(m) {
    const result = await this.onRequest?.(m).catch(() => null);
    if (result) this.send({ id: m.id, result });
    else this.send({ id: m.id, error: { code: -32601, message: 'Not supported by this client' } });
  }
}

async function connect() {
  if (server) { await server.ready; return server; }
  const s = (server = new Server());
  s.ready = s.call('initialize', { clientInfo: { name: 'opencli', title: 'OpenCLI', version: VERSION }, capabilities: null })
    .then(() => s.send({ method: 'initialized' }));
  await s.ready;
  return s;
}
export const stop = () => { if (server) killTree(server.child); server = null; };

export async function listModels() {
  const s = await connect();
  const { data } = await s.call('model/list', {});
  return data.filter((m) => !m.hidden).map((m) => ({
    id: m.model, name: m.displayName, note: m.description, isDefault: m.isDefault, images: m.inputModalities?.includes('image'),
    efforts: m.supportedReasoningEfforts.map((e) => e.reasoningEffort).filter((e) => e !== 'persistent'),
  }));
}

const policy = (mode, cwd) => {
  const write = { type: 'workspaceWrite', writableRoots: [cwd], networkAccess: false, excludeTmpdirEnvVar: false, excludeSlashTmp: false };
  const read = { type: 'readOnly', networkAccess: false };
  return {
    plan: { approvalPolicy: 'never', sandbox: 'read-only', sandboxPolicy: read },
    // Commands run locked to reading. To change anything Codex has to come out and ask.
    ask: { approvalPolicy: 'on-request', sandbox: 'read-only', sandboxPolicy: read },
    edit: { approvalPolicy: 'on-request', sandbox: 'workspace-write', sandboxPolicy: write },
    full: { approvalPolicy: 'never', sandbox: 'danger-full-access', sandboxPolicy: { type: 'dangerFullAccess' } },
  }[mode];
};

// Codex wraps commands in the system shell; people only care about what is inside.
const bare = (item) => item.commandActions?.length && item.commandActions.every((a) => a.command)
  ? [...new Set(item.commandActions.map((a) => a.command))].join(' ; ')
  : (item.command || '').replace(/^"?[^"]*?(?:powershell|pwsh|bash|zsh|sh|cmd)(?:\.exe)?"?\s+(?:-\w+\s+)*?(?:-Command|-lc|-c|\/c)\s+/i, '').replace(/^(["'])([\s\S]*)\1$/, '$2');

const changeDiff = (c) => (c.kind.type === 'update' || /^@@ /m.test(c.diff)
  ? parseUnified(c.diff)
  : c.diff.replace(/\n$/, '').split('\n').map((text, i) => ({ op: c.kind.type === 'delete' ? '-' : '+', text, a: i + 1, b: i + 1 })));

/** Runs one turn. `state` keeps the Codex thread id between turns. */
export async function runCodex({ model, effort, mode, cwd, text, images = [], state, emit, ask, signal }) {
  const s = await connect();
  const rules = policy(mode, cwd);
  const open = { model: model.id, cwd, approvalPolicy: rules.approvalPolicy, sandbox: rules.sandbox };
  if (state.id && !s.loaded.has(state.id)) {
    try { await s.call('thread/resume', { threadId: state.id, ...open, excludeTurns: true }); } catch { state.id = null; state.lost = true; }
  }
  if (!state.id) state.id = (await s.call('thread/start', open)).thread.id;
  s.loaded.add(state.id);
  if (state.lost) { delete state.lost; return { lost: true }; }

  const rel = (p) => nameIn(cwd, p);
  const files = new Map();
  let reply = '', turnId = null, failure = null, finish;
  const finished = new Promise((ok) => { finish = ok; });

  const started = (item) => {
    if (item.type === 'commandExecution') emit({ type: 'tool_start', id: item.id, kind: 'shell', title: bare(item) });
    else if (item.type === 'fileChange') files.set(item.id, item.changes);
    else if (item.type === 'mcpToolCall') emit({ type: 'tool_start', id: item.id, kind: 'other', title: `${item.server} › ${item.tool}` });
    else if (item.type === 'webSearch') emit({ type: 'tool_start', id: item.id, kind: 'web', title: item.query || '' });
    else if (item.type === 'agentMessage' && reply) { reply += '\n\n'; emit({ type: 'text', delta: '\n\n' }); }
  };
  const ended = (item) => {
    if (item.type === 'commandExecution') {
      const ok = item.status === 'completed' && !item.exitCode;
      emit({ type: 'tool_end', id: item.id, ok, output: item.aggregatedOutput || '', note: item.status === 'declined' ? t('note.declined') : item.exitCode ? t('out.code', item.exitCode) : '' });
    } else if (item.type === 'fileChange') {
      item.changes.forEach((c, i) => {
        const id = `${item.id}:${i}`;
        emit({ type: 'tool_start', id, kind: c.kind.type === 'add' ? 'write' : c.kind.type === 'delete' ? 'delete' : 'edit', title: rel(c.path) });
        emit({ type: 'tool_end', id, ok: item.status === 'completed', diff: item.status === 'completed' ? changeDiff(c) : null, note: item.status === 'declined' ? t('note.declined') : '' });
      });
    } else if (item.type === 'mcpToolCall') emit({ type: 'tool_end', id: item.id, ok: !item.error, output: item.error?.message || '' });
    else if (item.type === 'webSearch') emit({ type: 'tool_end', id: item.id, ok: true, title: item.query || '' });
    else if (item.type === 'contextCompaction') emit({ type: 'notice', level: 'info', text: t('codex.shortened') });
  };

  s.listener = ({ method, params: p }) => {
    if (method === 'down') { failure = p.error; finish(); return; }
    if (p.threadId && p.threadId !== state.id) return;
    switch (method) {
      case 'turn/started': turnId = p.turn.id; if (signal.aborted) interrupt(); break;
      case 'item/agentMessage/delta': reply += p.delta; emit({ type: 'text', delta: p.delta }); break;
      case 'item/reasoning/summaryTextDelta': emit({ type: 'reasoning', delta: p.delta }); break;
      case 'item/reasoning/summaryPartAdded': emit({ type: 'reasoning', delta: '\n\n' }); break;
      case 'item/started': started(p.item); break;
      case 'item/completed': ended(p.item); break;
      case 'item/commandExecution/outputDelta': emit({ type: 'tool_output', id: p.itemId, delta: p.delta }); break;
      case 'turn/plan/updated': emit({ type: 'plan', steps: p.plan.map((x) => ({ text: x.step, status: x.status === 'inProgress' ? 'active' : x.status === 'completed' ? 'done' : 'todo' })) }); break;
      case 'thread/tokenUsage/updated': emit({ type: 'usage', input: p.tokenUsage.last.inputTokens, output: p.tokenUsage.last.outputTokens, context: p.tokenUsage.modelContextWindow }); break;
      case 'error': if (!p.willRetry) failure = new Error(p.error.message); else emit({ type: 'retry', n: 1, ms: 0 }); break;
      case 'turn/completed':
        if (p.turn.status === 'failed') failure = new Error(p.turn.error?.message || failure?.message || t('codex.failed'));
        finish();
        break;
    }
  };
  s.onRequest = async ({ method, params: p }) => {
    if (method === 'item/commandExecution/requestApproval') {
      const a = await ask({ kind: 'shell', title: bare(p), reason: p.reason, cwd: p.cwd && rel(p.cwd) !== '.' ? p.cwd : null });
      return { decision: a.yes ? (a.always ? 'acceptForSession' : 'accept') : a.stop ? 'cancel' : 'decline' };
    }
    if (method === 'item/fileChange/requestApproval') {
      const changes = files.get(p.itemId) || [];
      const a = await ask({ kind: 'edit', title: changes.map((c) => rel(c.path)).join(', ') || t('codex.files'), diffs: changes.map((c) => ({ path: rel(c.path), diff: changeDiff(c) })), reason: p.reason });
      return { decision: a.yes ? (a.always ? 'acceptForSession' : 'accept') : a.stop ? 'cancel' : 'decline' };
    }
    return null;
  };
  const interrupt = () => { if (turnId) s.call('turn/interrupt', { threadId: state.id, turnId }).catch(() => finish()); };
  signal.addEventListener('abort', interrupt, { once: true });

  try {
    await s.call('turn/start', {
      threadId: state.id, input: parts({ text, images }, (i) => ({ type: 'localImage', path: i.file }), (s) => ({ type: 'text', text: s, text_elements: [] })), model: model.id, cwd,
      ...(effort && model.efforts?.includes(effort) ? { effort } : {}), approvalPolicy: rules.approvalPolicy, sandboxPolicy: rules.sandboxPolicy,
    });
    await finished;
  } finally {
    signal.removeEventListener('abort', interrupt);
    s.listener = null;
    s.onRequest = null;
  }
  if (failure && !signal.aborted) throw failure;
  return { text: reply };
}
