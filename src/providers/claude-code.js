// Claude Code through its own command line, with the user's own sign-in.
// One `claude -p` run per turn; the session id ties the turns together. Questions about
// permission come over stdin and stdout, so they get the same panel as everything else.
import fs from 'node:fs';
import path from 'node:path';
import { inside, nameIn } from '../files.js';
import { t } from '../i18n.js';
import { parts } from '../images.js';
import { killTree, launch, readLines, which } from '../proc.js';
import { onlyReads } from '../readonly.js';
import { diffLines } from '../tui/diff.js';
import { claudePicture } from './anthropic.js';

export const installed = () => !!which('claude');

export const MODELS = [
  { id: 'opus', name: 'Claude Opus' },
  { id: 'sonnet', name: 'Claude Sonnet' },
  { id: 'haiku', name: 'Claude Haiku' },
  { id: 'fable', name: 'Claude Fable' },
].map((m) => ({ ...m, efforts: ['low', 'medium', 'high', 'xhigh', 'max'] }));

function env() {
  const e = {
    ...process.env,
    CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: '1', // a turn ends when the answer does
    CLAUDE_BASH_MAINTAIN_PROJECT_WORKING_DIR: '1', // a question does not say which folder a command would start in
  };
  // Variables that would make the child think it runs inside another Claude session.
  for (const k of Object.keys(e)) if (/^CLAUDECODE$|^CLAUDE_CODE_(ENTRYPOINT|SSE_PORT|SESSION|CHILD)/.test(k)) delete e[k];
  return e;
}

export function signedIn() {
  return new Promise((ok) => {
    let out = '';
    const p = launch(which('claude'), ['auth', 'status'], { stdio: ['ignore', 'pipe', 'ignore'], env: env() });
    p.stdout.on('data', (d) => { out += d; });
    p.on('error', () => ok(false));
    p.on('close', () => { try { ok(!!JSON.parse(out).loggedIn); } catch { ok(false); } });
  });
}

const MODE = { plan: 'plan', ask: 'manual', edit: 'acceptEdits', full: 'bypassPermissions' };
const KIND = { Bash: 'shell', PowerShell: 'shell', Read: 'read', Write: 'write', Edit: 'edit', NotebookEdit: 'edit', Glob: 'glob', Grep: 'grep', WebFetch: 'web', WebSearch: 'web' };
// Tools that need a form or a schedule this interface does not have.
const WITHOUT = ['AskUserQuestion', 'EnterPlanMode', 'EnterWorktree', 'ExitWorktree', 'ScheduleWakeup', 'CronCreate'].join(',');
const textOf = (c) => (typeof c === 'string' ? c : (c || []).map((b) => b.text || '').join('\n'));
const lf = (s) => String(s ?? '').replace(/\r\n/g, '\n');

/** What an Edit or Write is about to do to the file as it is now. */
function preview(file, kind, i) {
  let before = '';
  try { before = lf(fs.readFileSync(file, 'utf8')); } catch { /* a new file */ }
  const drop = (s) => s.replace(/\n$/, '');
  if (kind === 'write') return diffLines(drop(before), drop(lf(i.content)));
  const old = lf(i.old_string), now = lf(i.new_string ?? i.new_source);
  if (!old || !before.includes(old)) return diffLines(drop(old), drop(now));
  return diffLines(drop(before), drop(i.replace_all ? before.split(old).join(now) : before.replace(old, () => now)));
}

/** The change that was really made, as Claude Code reports it. */
function made(result, kind, i) {
  const out = [];
  for (const h of result?.structuredPatch || []) {
    if (out.length) out.push({ gap: true });
    let a = h.oldStart, b = h.newStart;
    for (const l of h.lines) if (l[0] !== '\\') { const op = l[0] === '+' || l[0] === '-' ? l[0] : ' '; out.push({ op, text: l.slice(1), a: op === '+' ? null : a++, b: op === '-' ? null : b++ }); }
  }
  if (out.length) return out;
  return kind === 'write' ? diffLines('', lf(i.content).replace(/\n$/, '')) : null;
}

export function runClaudeCode({ model, effort, mode, cwd, text, images = [], state, emit, ask, allowed, signal }) {
  const args = ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--include-partial-messages',
    '--permission-prompt-tool', 'stdio', '--permission-mode', MODE[mode], '--disallowedTools', WITHOUT, '--model', model.id];
  if (effort && model.efforts?.includes(effort)) args.push('--effort', effort);
  if (state.id) args.push('--resume', state.id);

  return new Promise((ok, no) => {
    const child = launch(which('claude'), args, { cwd, stdio: ['pipe', 'pipe', 'pipe'], env: env(), detached: process.platform !== 'win32' });
    const rel = (p) => (p ? nameIn(cwd, p) : '');
    const calls = new Map();
    let reply = '', result = null, errors = '', stopped = false, input = 0, planFile = null, timer;
    const say = (delta) => { reply += delta; emit({ type: 'text', delta }); };
    const send = (m) => child.stdin.write(`${JSON.stringify(m)}\n`);
    // Asks for a clean stop first, so that the conversation can be resumed from here.
    const abort = () => { send({ type: 'control_request', request_id: 'stop', request: { subtype: 'interrupt' } }); timer = setTimeout(() => killTree(child), 2500); };
    signal.addEventListener('abort', abort, { once: true });
    child.stderr.on('data', (d) => { errors = (errors + d).slice(-2000); });
    child.stdin.on('error', () => {});
    send({ type: 'user', message: { role: 'user', content: images.length ? parts({ text, images }, claudePicture, (s) => ({ type: 'text', text: s })) : text }, parent_tool_use_id: null, session_id: state.id || '' });

    const titleOf = (name, kind, i) => String(kind === 'shell' ? i.command
      : kind === 'other' ? `${name} ${i.description || i.query || ''}`.trim()
        : rel(i.file_path || i.notebook_path) || i.pattern || i.url || i.query || '');

    /** Answers "may I use this tool?". */
    async function permission({ tool_name: name, input: i = {}, decision_reason: reason, decision_reason_type: why, matched_ask_rule: rule, server_policy_ask_only: policy }) {
      if (name === 'ExitPlanMode') {
        // Leaving plan mode is the user's move (Shift+Tab), so the plan is shown and the turn ends.
        let plan = i.plan || '';
        if (!plan && planFile) try { plan = fs.readFileSync(planFile, 'utf8'); } catch { /* the reply has to do */ }
        if (plan.trim() && !reply.includes(plan.trim())) say(`${reply && !reply.endsWith('\n') ? '\n\n' : ''}${plan.trim()}`);
        stopped = true;
        return { behavior: 'deny', message: 'The user has the plan now and will decide.', interrupt: true };
      }
      const kind = KIND[name] || 'other';
      const file = i.file_path || i.notebook_path, outside = !!file && !inside(cwd, path.resolve(cwd, file));
      const title = titleOf(name, kind, i);
      const key = kind === 'shell' ? `shell:${i.command}` : outside ? `outside:${kind}:${title}` : kind === 'edit' || kind === 'write' ? 'edits'
        : name === 'WebFetch' && URL.canParse(i.url) ? `web:${new URL(i.url).host}` : `tool:${name}`;
      // Claude Code also stops at commands that only read. Its own doubts are settled here, but a
      // rule or hook somebody set up to be asked is theirs.
      const looks = kind === 'shell' && [undefined, null, 'other', 'subcommandResults'].includes(why) && !rule && !policy
        && !i.dangerouslyDisableSandbox && onlyReads(i.command, cwd, { ps: name === 'PowerShell' });
      if (!looks && !allowed.has(key)) {
        const details = Object.entries(i).map(([k, v]) => `${k}: ${typeof v === 'string' ? v : JSON.stringify(v)}`).join('\n');
        const a = await ask({
          kind, outside, reason: typeof reason === 'string' ? reason : null, title: kind === 'other' ? `${name}\n${details}` : title,
          diffs: file && kind !== 'read' ? [{ path: title, diff: preview(path.resolve(cwd, file), kind, i) }] : null,
        });
        if (!a.yes) {
          stopped = !!a.stop;
          return { behavior: 'deny', message: a.message ? `The user declined this and said: ${a.message}` : 'The user declined this. Do not retry it; ask what they would prefer.', interrupt: !!a.stop };
        }
        if (a.always) allowed.add(key);
      }
      return { behavior: 'allow', updatedInput: i };
    }

    readLines(child.stdout, (line) => {
      let m;
      try { m = JSON.parse(line); } catch { return; }
      if (m.session_id) state.id = m.session_id;
      const main = !m.parent_tool_use_id;
      if (m.type === 'control_request') {
        const answer = (response) => send({ type: 'control_response', response: { request_id: m.request_id, ...response } });
        if (m.request.subtype !== 'can_use_tool') answer({ subtype: 'error', error: 'Not supported by this client' });
        else permission(m.request).then((response) => answer({ subtype: 'success', response }), (e) => answer({ subtype: 'error', error: e.message }));
      } else if (m.type === 'stream_event' && main) {
        const ev = m.event;
        if (ev.type === 'message_start') { const u = ev.message.usage || {}; input = (u.input_tokens || 0) + (u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0); }
        if (ev.type === 'message_delta' && ev.usage) emit({ type: 'usage', input, output: ev.usage.output_tokens || 0 });
        if (ev.type === 'content_block_start' && ev.content_block?.type === 'text' && reply && !reply.endsWith('\n')) say('\n\n');
        if (ev.delta?.type === 'text_delta') say(ev.delta.text);
        if (ev.delta?.type === 'thinking_delta') emit({ type: 'reasoning', delta: ev.delta.thinking });
      } else if (m.type === 'assistant') {
        for (const b of m.message.content || []) {
          if (b.type !== 'tool_use' || b.name === 'ExitPlanMode') continue;
          const i = b.input || {}, kind = KIND[b.name] || 'other';
          if (b.name === 'TodoWrite' && Array.isArray(i.todos)) { emit({ type: 'plan', steps: i.todos.map((x) => ({ text: x.content, status: x.status === 'in_progress' ? 'active' : x.status === 'completed' ? 'done' : 'todo' })) }); continue; }
          // In plan mode Claude keeps its plan in a file of its own. It is shown as the reply instead.
          if (mode === 'plan' && /[\\/]plans[\\/][^\\/]+\.md$/.test(i.file_path || '')) { planFile = i.file_path; continue; }
          calls.set(b.id, { kind, input: i });
          emit({ type: 'tool_start', id: b.id, kind, title: titleOf(b.name, kind, i) });
        }
      } else if (m.type === 'user' && Array.isArray(m.message?.content)) {
        const no = stopped || m.tool_result_meta?.[0]?.permission_decision?.decision === 'reject';
        for (const b of m.message.content) {
          const c = b.type === 'tool_result' && calls.get(b.tool_use_id);
          if (!c) continue;
          const change = !b.is_error && ['edit', 'write'].includes(c.kind) ? made(m.tool_use_result, c.kind, c.input) : null;
          emit({ type: 'tool_end', id: b.tool_use_id, ok: !b.is_error, note: b.is_error && no ? t('note.declined') : '', output: b.is_error && no ? '' : textOf(b.content).replace(/<\/?tool_use_error>/g, ''), diff: change });
        }
      } else if (m.type === 'system' && m.subtype === 'api_retry') emit({ type: 'retry', n: m.attempt, ms: m.retry_delay_ms });
      else if (m.type === 'result') {
        result = m;
        const window = Math.max(0, ...Object.values(m.modelUsage || {}).map((x) => x.contextWindow || 0));
        if (window) emit({ type: 'usage', context: window });
        child.stdin.end();
      }
    });

    child.on('error', no);
    child.on('close', (code) => {
      clearTimeout(timer);
      signal.removeEventListener('abort', abort);
      if (signal.aborted || stopped) { ok({ text: reply }); return; }
      const why = (result?.is_error && (result.result || result.errors?.join('\n'))) || errors.trim();
      if (!result || result.is_error) {
        if (state.id && /no conversation found/i.test(why)) { state.id = null; ok({ lost: true }); return; }
        no(new Error(/log ?in|authenticat/i.test(why) ? t('claude.login') : why.split('\n').slice(-4).join('\n') || t('claude.exit', code)));
        return;
      }
      if (!reply && result.result) say(result.result);
      ok({ text: reply });
    });
  });
}
