// Command line: options, one-off questions and starting the interactive program.
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { App, MODES, VERSION } from './app.js';
import { runTurn } from './agent.js';
import { config, listSessions, newSession, saveConfig, saveSession } from './config.js';
import { setLang, systemLang, t } from './i18n.js';
import { loadAll } from './images.js';
import { CMD } from './proc.js';
import { stop } from './providers/codex.js';
import { models, provider, PROVIDERS, status } from './providers/index.js';

const ids = PROVIDERS.map((p) => p.id).join(', ');
const fail = (text) => { console.error(text); process.exit(1); };

async function findModel(spec) {
  const [id, ...rest] = spec.split('/');
  const p = provider(id);
  if (!p || !rest.length) fail(t('cli.spec', ids));
  if (status(p) !== 'ready') fail(t('cli.notConnected', p.name, CMD));
  const list = await models(p).catch((e) => fail(e.message));
  return list.find((m) => m.id === rest.join('/')) || fail(t('cli.noModel', p.name, rest.join('/')));
}

async function readStdin() {
  const parts = [];
  for await (const d of process.stdin) parts.push(d);
  return Buffer.concat(parts).toString('utf8').trim();
}

async function once(text, { cwd, mode, files }) {
  const model = config.current;
  if (!model || status(provider(model.provider)) !== 'ready') fail(t('cli.connectFirst', CMD));
  const piped = process.stdin.isTTY ? '' : await readStdin();
  text = [text, piped].filter(Boolean).join('\n\n');
  if (!text) fail(t('cli.question', CMD));
  const session = newSession(cwd);
  session.title = text.slice(0, 80);
  const images = (await loadAll(files).catch((e) => fail(e.message))).map((i, n) => ({ ...i, tag: t('image.tag', n + 1, i.name) }));
  if (images.length && model.images === false) fail(t('image.blind', model.name));
  session.history.push({ role: 'user', text, ...(images.length ? { images } : {}) });
  const abort = new AbortController();
  process.on('SIGINT', () => abort.abort());
  let wrote = '';
  const say = (s) => { process.stdout.write(s); wrote = (wrote + s).slice(-2); };
  try {
    await runTurn(session, {
      model, effort: model.efforts?.includes(config.effort) ? config.effort : null, mode: () => mode || 'ask', allowed: new Set(), seen: new Map(), context: 0, signal: abort.signal,
      // Nobody is here to answer, so anything that needs a yes is refused.
      ask: async (r) => { console.error(t('cli.refused', r.title.split('\n')[0])); return { yes: false }; },
      emit: (ev) => {
        // Text before and after a tool call is set apart by one empty line.
        if (ev.type === 'text') say(!wrote ? ev.delta.trimStart() : wrote.endsWith('\n') ? ev.delta.replace(/^\n+/, '\n') : ev.delta);
        if (ev.type === 'tool_start' && wrote && !wrote.endsWith('\n')) say('\n');
        if (ev.type === 'notice') console.error(ev.text);
      },
    });
  } catch (e) { process.exitCode = 1; console.error(`\n${e.message}`); }
  if (!wrote.endsWith('\n')) process.stdout.write('\n');
  saveSession(session);
  stop();
}

export async function main(argv) {
  setLang(config.language || systemLang());
  let args;
  try {
    args = parseArgs({
      args: argv, allowPositionals: true,
      options: {
        print: { type: 'boolean', short: 'p' }, continue: { type: 'boolean', short: 'c' }, model: { type: 'string', short: 'm' }, mode: { type: 'string' }, image: { type: 'string', short: 'i', multiple: true },
        cwd: { type: 'string' }, 'no-animation': { type: 'boolean' }, version: { type: 'boolean', short: 'v' }, help: { type: 'boolean', short: 'h' },
      },
    });
  } catch (e) { fail(`${e.message}\n\n${t('cli.options', CMD)}`); }
  const { values: o, positionals } = args;
  if (o.help) { console.log(t('cli.help', CMD, VERSION, MODES.join(', '), ids)); return; }
  if (o.version) { console.log(VERSION); return; }
  if (o.mode && !MODES.includes(o.mode)) fail(t('cli.noMode', o.mode, MODES.join(', ')));
  const cwd = path.resolve(o.cwd || process.cwd());
  if (!fs.existsSync(cwd)) fail(t('cli.noFolder', cwd));
  const files = (o.image || []).map((f) => path.resolve(f));
  process.chdir(cwd);
  if (o['no-animation']) config.animation = false;
  if (o.model) saveConfig({ current: await findModel(o.model) });

  const text = positionals.join(' ').trim();
  if (o.print || !process.stdin.isTTY || !process.stdout.isTTY) { await once(text, { cwd, mode: o.mode, files }); return; }
  const session = o.continue ? listSessions(cwd)[0] : null;
  await new App({ cwd, session, prompt: text, files, mode: o.mode }).run();
}
