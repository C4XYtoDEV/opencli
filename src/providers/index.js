// Everything OpenCLI can talk to. To add a provider, add an entry here and its `about.<id>` text in locales/.
import { config, savedKey } from '../config.js';
import { t } from '../i18n.js';
import { listClaudeModels } from './anthropic.js';
import * as claudeCode from './claude-code.js';
import * as codex from './codex.js';
import { ApiError, describe, getJson } from './http.js';

// Away from Windows the official installers need nothing installed beforehand.
const install = (npm, script) => (process.platform === 'win32' ? `npm install -g ${npm}` : `curl -fsSL ${script}`);
const perMillion = (v) => (v == null ? null : Number(v) * 1e6);
const bearer = (key) => ({ authorization: `Bearer ${key}` });

/** Whether a model takes pictures, from the kinds of input it lists. Undefined when it lists none. */
const sees = (input) => (Array.isArray(input) ? input.some((x) => String(x).startsWith('image')) : undefined);

// OpenCode publishes, for every model, which API it speaks, its limits and its prices.
async function openCodeModels(go) {
  const { data } = await getJson(`https://opencode.ai/inference/${go ? 'go/' : ''}v1/models`);
  return data.flatMap((m) => {
    const api = ['responses', 'messages', 'chat-completions'].find((a) => m.api?.[a]);
    const price = m.cost?.text;
    // Free models answer only to OpenCode's own client, so offering them would be a dead end.
    if (m.type !== 'chat' || !api || !m.capabilities?.tools?.supported || (!go && !price?.input?.price)) return [];
    return [{
      id: m.id, name: m.name, api, base: m.api[api].base_url, context: m.limit?.context, output: m.limit?.output,
      efforts: m.capabilities.reasoning?.effort || [],
      images: sees(m.modalities?.input),
      adaptive: api === 'messages' && /^claude-/.test(m.id) && !/-4-5$/.test(m.id),
      price: go ? null : { input: price.input.price, output: price.output?.price, cached: price.input.cache?.read },
      released: m.release_date,
    }];
  }).sort((a, b) => String(b.released).localeCompare(String(a.released)));
}

const NOT_CHAT = /embed|tts|whisper|dall-e|image|audio|realtime|moderation|transcribe|sora|babbage|davinci|instruct|search|computer-use|guard|safety|nemoguard|clip|retriever|translate|detector|gliner|ising|decision|decider|reason2|starcoder/i;

async function openAiModels(key) {
  const [mine, known] = await Promise.all([
    getJson('https://api.openai.com/v1/models', { headers: bearer(key) }),
    openCodeModels(false).catch(() => []), // only for limits and effort levels OpenAI does not list
  ]);
  const extra = new Map(known.map((m) => [m.id, m]));
  return mine.data.filter((m) => /^(gpt|o\d|codex|chatgpt)/.test(m.id) && !NOT_CHAT.test(m.id)).sort((a, b) => b.created - a.created)
    .map((m) => { const k = extra.get(m.id); return { id: m.id, name: k?.name || m.id, context: k?.context, output: k?.output, efforts: k?.efforts || [], images: k?.images, price: k?.price }; });
}

async function openRouterModels() {
  const { data } = await getJson('https://openrouter.ai/api/v1/models');
  return data.filter((m) => m.supported_parameters?.includes('tools') && m.architecture?.output_modalities?.includes('text') && !/:(batch|tee)$/.test(m.id))
    .map((m) => ({
      id: m.id, name: m.name, context: m.context_length, output: m.top_provider?.max_completion_tokens, images: sees(m.architecture?.input_modalities),
      efforts: [...(m.reasoning?.supported_efforts || [])].filter((e) => e !== 'none').reverse(),
      price: { input: perMillion(m.pricing?.prompt), output: perMillion(m.pricing?.completion), cached: perMillion(m.pricing?.input_cache_read) },
    }));
}

const plainModels = async (base, key) => (await getJson(`${base}/models`, { headers: key ? bearer(key) : {} })).data
  .filter((m) => !NOT_CHAT.test(m.id)).map((m) => ({ id: m.id, name: m.id, efforts: [], context: m.context_length || m.max_model_len }));

// Providers whose model list is public cannot be checked by listing, so send a request that
// is refused for its key before it is refused for its content, or costs a single token.
async function probe(url, key, body) {
  let res;
  try { res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', ...bearer(key) }, body: JSON.stringify(body), signal: AbortSignal.timeout(20000) }); } catch {
    throw new ApiError(t('net.down', new URL(url).host));
  }
  const text = await res.text();
  if (res.status === 401 || res.status === 403) throw new ApiError(describe(res.status, text), { status: res.status });
}
const openCodeCheck = (key) => probe('https://opencode.ai/inference/openai/v1/chat/completions', key, {});

export const PROVIDERS = [
  { id: 'codex', name: 'Codex', kind: 'codex', color: '#58b8a0', cli: 'codex', install: install('@openai/codex', 'https://chatgpt.com/codex/install.sh | sh'), login: ['login'], models: codex.listModels },
  { id: 'claude-code', name: 'Claude Code', kind: 'claude-code', color: '#d98a6a', cli: 'claude', install: install('@anthropic-ai/claude-code', 'https://claude.ai/install.sh | bash'), login: ['auth', 'login'], models: async () => claudeCode.MODELS },
  { id: 'openrouter', name: 'OpenRouter', kind: 'chat', color: '#8f9bff', env: 'OPENROUTER_API_KEY', prefix: 'sk-or-', keyUrl: 'https://openrouter.ai/settings/keys', base: 'https://openrouter.ai/api/v1', models: openRouterModels, check: (key) => getJson('https://openrouter.ai/api/v1/key', { headers: bearer(key) }) },
  { id: 'opencode', name: 'OpenCode Zen', kind: 'auto', color: '#e0b64f', env: 'OPENCODE_API_KEY', keyUrl: 'https://opencode.ai/console', models: () => openCodeModels(false), check: openCodeCheck },
  { id: 'opencode-go', name: 'OpenCode Go', kind: 'auto', color: '#e0b64f', env: 'OPENCODE_API_KEY', keyUrl: 'https://opencode.ai/console', models: () => openCodeModels(true), check: openCodeCheck },
  { id: 'nvidia', name: 'NVIDIA', kind: 'chat', color: '#8cc63f', env: 'NVIDIA_API_KEY', prefix: 'nvapi-', keyUrl: 'https://build.nvidia.com/settings/api-keys', base: 'https://integrate.api.nvidia.com/v1', models: () => plainModels('https://integrate.api.nvidia.com/v1'),
    check: async (key) => { const [m] = await plainModels('https://integrate.api.nvidia.com/v1'); await probe('https://integrate.api.nvidia.com/v1/chat/completions', key, { model: m?.id, max_tokens: 1, messages: [{ role: 'user', content: 'hi' }] }); } },
  { id: 'anthropic', name: 'Claude API', kind: 'claude', color: '#d98a6a', env: 'ANTHROPIC_API_KEY', prefix: 'sk-ant-', keyUrl: 'https://platform.claude.com/settings/keys', ambient: true, models: (key) => listClaudeModels({ key }), check: (key) => listClaudeModels({ key }) },
  { id: 'openai', name: 'OpenAI API', kind: 'responses', color: '#58b8a0', env: 'OPENAI_API_KEY', prefix: 'sk-', keyUrl: 'https://platform.openai.com/api-keys', base: 'https://api.openai.com/v1', models: openAiModels, check: (key) => getJson('https://api.openai.com/v1/models', { headers: bearer(key) }) },
  { id: 'custom', get name() { return t('custom.name'); }, kind: 'chat', color: '#b9b9b2', models: (key) => plainModels(config.custom.base, key) },
];

export const provider = (id) => PROVIDERS.find((p) => p.id === id);
export const keyOf = (p) => savedKey(p.id) || (p.env && process.env[p.env]) || null;
export const AMBIENT = '(ant)';
export const realKey = (p) => { const k = keyOf(p); return k === AMBIENT ? undefined : k; };

/** 'ready' | 'login' | 'install' | 'key' */
export function status(p) {
  if (p.kind === 'codex') return !codex.installed() ? 'install' : codex.signedIn() || config.codex ? 'ready' : 'login';
  if (p.kind === 'claude-code') return !claudeCode.installed() ? 'install' : config.claudeCode ? 'ready' : 'login';
  if (p.id === 'custom') return config.custom ? 'ready' : 'key';
  return keyOf(p) ? 'ready' : 'key';
}
export const connected = () => PROVIDERS.filter((p) => status(p) === 'ready');

const KEY = /^(sk-or-[\w-]{20,}|sk-ant-[\w-]{20,}|nvapi-[\w-]{20,}|sk-[\w-]{20,})$/;
/** The providers a pasted key may belong to, or null when it is not a key. */
export function recognise(text) {
  const key = text.trim();
  if (!KEY.test(key)) return null;
  const sure = PROVIDERS.find((p) => p.prefix && key.startsWith(p.prefix) && p.id !== 'openai');
  if (sure) return [sure];
  // OpenCode's keys start with a plain sk- as well, and so did OpenAI's older ones.
  return (/^sk-(proj|svcacct|admin)-|T3BlbkFJ/.test(key) ? ['openai'] : ['opencode', 'opencode-go', 'openai']).map(provider);
}

const cache = new Map();
export async function models(p) {
  const hit = cache.get(p.id);
  if (hit && Date.now() - hit.at < 10 * 60e3) return hit.list;
  const list = (await p.models(realKey(p))).map((m) => ({ ...m, provider: p.id }));
  cache.set(p.id, { at: Date.now(), list });
  return list;
}
export const forgetModels = (id) => cache.delete(id);
