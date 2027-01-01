// What a model connected through an API can do on this computer.
// (Codex and Claude Code bring their own tools.)
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';
import { globMatcher, inside, isBinary, listFiles, nameIn } from './files.js';
import { t } from './i18n.js';
import { identify } from './images.js';
import { killTree, which } from './proc.js';
import { onlyReads } from './readonly.js';
import { diffLines } from './tui/diff.js';

const WIN = process.platform === 'win32';
const MAX_OUTPUT = 30000;
const str = (description) => ({ type: 'string', description });
const int = (description) => ({ type: 'integer', description });
const schema = (properties, required) => ({ type: 'object', properties, required, additionalProperties: false });

/** An expected failure: `message` is for the model, `note` for the person watching. */
export class ToolError extends Error { constructor(message, note = t('note.failed')) { super(message); this.note = note; } }

export const shell = WIN
  ? (which('pwsh') ? { file: which('pwsh'), name: 'PowerShell 7' } : { file: 'powershell.exe', name: 'Windows PowerShell 5.1 (no && or ||; use ; and if ($?) { })' })
  : { file: which('bash') || '/bin/sh', name: 'bash' };

const clip = (s, max = MAX_OUTPUT) => (s.length <= max ? s
  : `${s.slice(0, max / 3)}\n\n[... ${s.length - max} characters left out ...]\n\n${s.slice(-(max * 2) / 3)}`);

const full = (ctx, p) => path.resolve(ctx.cwd, p);
const short = (ctx, p) => { const r = nameIn(ctx.cwd, full(ctx, p)); return path.isAbsolute(r) ? r : r.replace(/\\/g, '/'); };
const stamp = (file) => { const s = fs.statSync(file); return `${s.mtimeMs}:${s.size}`; };

function readText(file, label) {
  let buf;
  try { buf = fs.readFileSync(file); } catch (e) {
    throw new ToolError(e.code === 'ENOENT' ? `File not found: ${label}` : e.code === 'EISDIR' ? `${label} is a directory. Use glob to list it.` : `Cannot read ${label}: ${e.message}`, t({ ENOENT: 'note.noFile', EISDIR: 'note.isFolder' }[e.code] || 'note.unreadable'));
  }
  if (isBinary(buf)) throw new ToolError(`${label} is a binary file (${buf.length} bytes).${identify(buf) ? ' It is a picture: you see pictures only when the user attaches them to a message, for example with @path.' : ''}`, t('note.binary'));
  return buf.toString('utf8');
}

function save(ctx, file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
  ctx.seen.set(file, stamp(file));
}

export function runShell(command, { cwd, timeout = 120, signal, onData }) {
  return new Promise((ok) => {
    const args = WIN
      ? ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command',
        `$ProgressPreference='SilentlyContinue'; [Console]::OutputEncoding=$OutputEncoding=[Text.UTF8Encoding]::new($false); $global:LASTEXITCODE=0\n${command}\n$__ok=$?; if ($LASTEXITCODE) { exit $LASTEXITCODE } elseif (-not $__ok) { exit 1 }`]
      : ['-c', command];
    const child = spawn(shell.file, args, { cwd, windowsHide: true, detached: !WIN, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, NO_COLOR: '1', PAGER: 'cat', GIT_PAGER: 'cat', GIT_TERMINAL_PROMPT: '0' } });
    let output = '', over = false;
    const timer = setTimeout(() => { over = true; killTree(child); }, timeout * 1000);
    const abort = () => killTree(child);
    signal?.addEventListener('abort', abort, { once: true });
    for (const s of [child.stdout, child.stderr]) {
      const dec = new StringDecoder('utf8');
      s.on('data', (d) => {
        const text = dec.write(d).replace(/\r\n/g, '\n');
        // Keeps memory flat when a command never stops printing.
        output = output.length > 2e6 ? output.slice(-1e6) + text : output + text;
        onData?.(text);
      });
    }
    const end = (code, err) => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      ok({ output: err ? `${output}${err.message}` : output, code, timedOut: over });
    };
    child.on('error', (e) => end(-1, e));
    child.on('close', (code) => end(code));
  });
}

export const TOOLS = [
  {
    name: 'read', kind: 'read', readOnly: true,
    description: 'Read a text file. Returns numbered lines. Large files are returned in parts: use offset and limit for the rest.',
    schema: schema({ path: str('File path, relative to the working directory or absolute'), offset: int('First line to read, counted from 1'), limit: int('Number of lines, 2000 by default') }, ['path']),
    title: (a, ctx) => short(ctx, a.path), paths: (a) => [a.path],
    async run(a, ctx) {
      const file = full(ctx, a.path), lines = readText(file, a.path).split(/\r?\n/);
      if (lines.at(-1) === '') lines.pop();
      ctx.seen.set(file, stamp(file));
      const from = Math.max(1, a.offset || 1), part = lines.slice(from - 1, from - 1 + (a.limit || 2000));
      if (!part.length) return { output: lines.length ? `The file has only ${lines.length} lines.` : '(empty file)', note: t('note.empty') };
      let text = part.map((l, i) => `${from + i}\t${l.length > 2000 ? `${l.slice(0, 2000)}…` : l}`).join('\n');
      if (text.length > 100000) text = `${text.slice(0, 100000)}\n[cut: ask for a smaller range]`;
      const last = from + part.length - 1;
      return { output: last < lines.length ? `${text}\n[lines ${from}-${last} of ${lines.length}]` : text, note: part.length < lines.length ? t('note.part', from, last, lines.length) : t('note.lines', lines.length) };
    },
  },
  {
    name: 'glob', kind: 'glob', readOnly: true,
    description: 'Find files by name pattern, for example "src/**/*.ts" or "*.md". Skips files ignored by git.',
    schema: schema({ pattern: str('Glob pattern'), path: str('Directory to search, the working directory by default') }, ['pattern']),
    title: (a) => a.pattern + (a.path ? `  ${t('tool.in', a.path)}` : ''), paths: (a) => [a.path || '.'],
    async run(a, ctx) {
      const match = globMatcher(a.pattern), hits = listFiles(full(ctx, a.path || '.')).filter(match).sort();
      return { output: hits.length ? hits.slice(0, 300).join('\n') + (hits.length > 300 ? `\n[${hits.length - 300} more]` : '') : 'No files found.', note: t('note.files', hits.length) };
    },
  },
  {
    name: 'grep', kind: 'grep', readOnly: true,
    description: 'Search file contents with a JavaScript regular expression. Returns path:line: text.',
    schema: schema({ pattern: str('Regular expression'), path: str('File or directory, the working directory by default'), glob: str('Only files matching this pattern, for example "*.py"'), ignore_case: { type: 'boolean' } }, ['pattern']),
    title: (a) => `/${a.pattern}/${a.ignore_case ? 'i' : ''}${a.glob ? `  ${a.glob}` : ''}${a.path ? `  ${t('tool.in', a.path)}` : ''}`, paths: (a) => [a.path || '.'],
    async run(a, ctx) {
      let re;
      try { re = new RegExp(a.pattern, a.ignore_case ? 'i' : ''); } catch (e) { throw new ToolError(`Invalid regular expression: ${e.message}`, t('note.badPattern')); }
      const base = full(ctx, a.path || '.');
      if (!fs.existsSync(base)) throw new ToolError(`Path not found: ${a.path}`, t('note.noPath'));
      const single = fs.statSync(base).isFile(), match = a.glob ? globMatcher(a.glob) : () => true;
      const hits = [];
      let total = 0, n = 0;
      for (const f of single ? [''] : listFiles(base).filter(match)) {
        if (ctx.signal?.aborted) break;
        if (++n % 200 === 0) await new Promise((r) => setImmediate(r)); // keeps the interface alive
        const file = path.join(base, f);
        let buf;
        try { if (fs.statSync(file).size > 2e6) continue; buf = fs.readFileSync(file); } catch { continue; }
        if (isBinary(buf)) continue;
        buf.toString('utf8').split(/\r?\n/).forEach((l, i) => { if (re.test(l)) { total++; if (hits.length < 200) hits.push(`${short(ctx, file)}:${i + 1}: ${l.trim().slice(0, 300)}`); } });
      }
      return { output: hits.length ? hits.join('\n') + (total > hits.length ? `\n[${total - hits.length} more matches]` : '') : 'No matches.', note: t('note.hits', total) };
    },
  },
  {
    name: 'edit', kind: 'edit',
    description: 'Replace exact text in a file. old_text must match the file exactly, including indentation, and appear once unless replace_all is set. Leave out the line numbers that read shows.',
    schema: schema({ path: str('File path'), old_text: str('Text to replace'), new_text: str('Replacement'), replace_all: { type: 'boolean' } }, ['path', 'old_text', 'new_text']),
    title: (a, ctx) => short(ctx, a.path), paths: (a) => [a.path],
    prepare(a, ctx) {
      const file = full(ctx, a.path), raw = readText(file, a.path), crlf = raw.includes('\r\n');
      const before = crlf ? raw.replace(/\r\n/g, '\n') : raw, old = a.old_text.replace(/\r\n/g, '\n'), now = a.new_text.replace(/\r\n/g, '\n');
      if (!old) throw new ToolError('old_text is empty. Use write to create a file.');
      if (old === now) throw new ToolError('old_text and new_text are the same.');
      const count = before.split(old).length - 1;
      if (!count) throw new ToolError(`old_text was not found in ${a.path}. Read the file again and copy the text exactly.`, t('note.noText'));
      if (count > 1 && !a.replace_all) throw new ToolError(`old_text appears ${count} times in ${a.path}. Add surrounding lines to make it unique, or set replace_all.`, t('note.repeated'));
      const after = before.split(old).join(now);
      const drop = (s) => s.replace(/\n$/, '');
      return { diff: diffLines(drop(before), drop(after)), run: async () => { save(ctx, file, crlf ? after.replace(/\n/g, '\r\n') : after); return { output: `Edited ${short(ctx, a.path)}.` }; } };
    },
  },
  {
    name: 'write', kind: 'write',
    description: 'Create a file or replace all of its contents. Use edit for changes to an existing file. Read an existing file before replacing it.',
    schema: schema({ path: str('File path'), content: str('Full contents') }, ['path', 'content']),
    title: (a, ctx) => short(ctx, a.path), paths: (a) => [a.path],
    prepare(a, ctx) {
      const file = full(ctx, a.path), exists = fs.existsSync(file);
      if (exists && ctx.seen.get(file) !== stamp(file)) throw new ToolError(`${a.path} already exists and has not been read in its current state. Read it first.`, t('note.readFirst'));
      const before = exists ? readText(file, a.path).replace(/\r\n/g, '\n') : '';
      return { diff: diffLines(before.replace(/\n$/, ''), a.content.replace(/\r\n/g, '\n').replace(/\n$/, '')), run: async () => { save(ctx, file, a.content); return { output: `${exists ? 'Replaced' : 'Created'} ${short(ctx, a.path)}.` }; } };
    },
  },
  {
    name: 'shell', kind: 'shell',
    description: `Run a command in the working directory with ${shell.name}. Each call starts a new shell, so directory changes and variables do not carry over. There is no keyboard input. Do not start servers or watchers that never exit.`,
    schema: schema({ command: str('The command'), timeout: int('Seconds before the command is stopped, 120 by default, 600 at most') }, ['command']),
    title: (a) => a.command,
    async run(a, ctx, emit) {
      const r = await runShell(a.command, { cwd: ctx.cwd, timeout: Math.min(600, Math.max(1, a.timeout || 120)), signal: ctx.signal, onData: (delta) => emit({ type: 'tool_output', delta }) });
      const tail = r.timedOut ? '\n[stopped: time limit reached]' : r.code ? `\n[exit code ${r.code}]` : '';
      return { output: (clip(r.output.trimEnd()) || '(no output)') + tail, show: r.output.trimEnd(), failed: !!r.code || r.timedOut, note: r.timedOut ? t('note.timeout') : r.code ? t('out.code', r.code) : '' };
    },
  },
  {
    name: 'plan', kind: 'plan', readOnly: true,
    description: 'Show the user a short task list for work with three or more steps. Send the whole list each time, with one step active.',
    schema: schema({ steps: { type: 'array', items: schema({ text: str('Step'), status: { type: 'string', enum: ['todo', 'active', 'done'] } }, ['text', 'status']) } }, ['steps']),
    title: () => '',
    async run(a, ctx, emit) { emit({ type: 'plan', steps: a.steps }); return { output: 'Shown.' }; },
  },
];

/** Checks model output against the small part of JSON Schema used above. */
export function problem(value, s, at = 'input') {
  const type = Array.isArray(value) ? 'array' : value === null ? 'null' : typeof value;
  if (s.type === 'integer' ? !Number.isInteger(value) : s.type !== type) return `${at} must be ${s.type}, got ${type}`;
  if (s.enum && !s.enum.includes(value)) return `${at} must be one of ${s.enum.join(', ')}`;
  if (type === 'object') {
    for (const k of s.required || []) if (!(k in value)) return `${at}.${k} is missing`;
    for (const [k, v] of Object.entries(value)) { if (!s.properties[k]) return `${at}.${k} is not a known field`; const p = problem(v, s.properties[k], `${at}.${k}`); if (p) return p; }
  }
  if (type === 'array') for (let i = 0; i < value.length; i++) { const p = problem(value[i], s.items, `${at}[${i}]`); if (p) return p; }
  return null;
}

/** Runs one tool call from the model, asking the user first where the mode requires it. */
export async function runTool(call, ctx) {
  const fail = (output) => ({ id: call.id, output, error: true });
  const tool = TOOLS.find((x) => x.name === call.name);
  if (!tool) return fail(`Unknown tool: ${call.name}. Available: ${TOOLS.map((x) => x.name).join(', ')}.`);
  let args;
  try { args = JSON.parse(call.args || '{}'); } catch { return fail('The tool input is not valid JSON. Send the call again.'); }
  // Optional fields often arrive as null.
  if (args && typeof args === 'object') for (const k of Object.keys(args)) if (args[k] === null) delete args[k];
  const wrong = problem(args, tool.schema);
  if (wrong) return fail(`Invalid input: ${wrong}.`);

  const silent = tool.kind === 'plan';
  const title = tool.title(args, ctx);
  const emit = (ev) => ctx.emit({ id: call.id, ...ev });
  const show = (extra) => { if (!silent) emit({ type: 'tool_end', ...extra }); };
  if (!silent) emit({ type: 'tool_start', kind: tool.kind, title });
  try {
    if (ctx.mode() === 'plan' && !tool.readOnly) {
      show({ ok: false, note: t('note.planMode') });
      return fail('The user has plan mode on: nothing may be changed or run. Describe what you would do instead.');
    }
    const prepared = tool.prepare?.(args, ctx);
    const outside = (tool.paths?.(args) || []).some((p) => !inside(ctx.cwd, full(ctx, p)));
    // A hook written into Git's own folder would run later without a question, so that always asks.
    const hidden = !tool.readOnly && (tool.paths?.(args) || []).some((p) => /[\\/]\.git([\\/]|$)/i.test(full(ctx, p)));
    const mode = ctx.mode();
    const key = outside ? `outside:${tool.kind}:${title}` : tool.kind === 'shell' ? `shell:${args.command}` : 'edits';
    const need = mode !== 'full' && (hidden || (!ctx.allowed.has(key) && (outside || (tool.kind === 'shell' ? !onlyReads(args.command, ctx.cwd) : !tool.readOnly && mode === 'ask'))));
    if (need) {
      const a = await ctx.ask({ kind: tool.kind, title, outside, diffs: prepared ? [{ path: title, diff: prepared.diff }] : null });
      if (!a.yes) {
        show({ ok: false, note: t('note.declined') });
        return { ...fail(a.message ? `The user declined this and said: ${a.message}` : 'The user declined this. Do not retry it; ask what they would prefer.'), stop: a.stop };
      }
      if (a.always) ctx.allowed.add(key);
    }
    const r = prepared ? await prepared.run() : await tool.run(args, ctx, emit);
    show({ ok: !r.failed, note: r.note, diff: prepared?.diff, output: r.show });
    return { id: call.id, output: r.output };
  } catch (e) {
    if (ctx.signal?.aborted) { show({ ok: false, note: t('note.stopped') }); return fail('Interrupted by the user.'); }
    show(e instanceof ToolError ? { ok: false, note: e.note } : { ok: false, note: t('note.error'), output: e.message });
    return fail(e.message);
  }
}
