// Claude through the official SDK: Anthropic's API, and the Claude models on OpenCode.
import { t } from '../i18n.js';
import { base64, parts, withoutPictures } from '../images.js';
import { ApiError, describe } from './http.js';

const MAX_OUTPUT = 128000;
// Models whose declined requests the API can hand to another Claude model in the same call.
const FALLBACK = /^claude-(fable-5-[12]|opus-5(-[56])?|sonnet-5-[56])$/;

let sdk;
const load = async () => (sdk ||= (await import('@anthropic-ai/sdk')).default);

export async function client({ base, key, bearer }) {
  const Anthropic = await load();
  const baseURL = base?.replace(/\/v1$/, '');
  if (bearer) return new Anthropic({ baseURL, authToken: key, apiKey: null });
  // With no key the SDK finds its own sign-in (environment or `ant auth login`).
  return new Anthropic({ ...(baseURL ? { baseURL } : {}), ...(key ? { apiKey: key } : {}) });
}

export async function listClaudeModels(auth) {
  const api = await client(auth);
  const out = [];
  try {
    for await (const m of api.models.list({ limit: 100 })) {
      const c = m.capabilities;
      out.push({
        id: m.id, name: m.display_name, context: m.max_input_tokens, output: m.max_tokens,
        adaptive: !!c?.thinking?.types?.adaptive?.supported,
        efforts: c?.effort?.supported ? ['low', 'medium', 'high', 'xhigh', 'max'].filter((e) => c.effort[e]?.supported) : [],
      });
    }
  } catch (e) { throw await friendly(e); }
  return out;
}

async function friendly(e) {
  const Anthropic = await load();
  if (e instanceof Anthropic.APIUserAbortError) return e;
  if (e instanceof Anthropic.APIConnectionError) return new ApiError(t('net.down', 'api.anthropic.com'));
  if (e instanceof Anthropic.APIError && e.status) return new ApiError(describe(e.status, JSON.stringify(e.error ?? { error: { message: e.message } })), { status: e.status });
  return e;
}

export const claudePicture = (i) => ({ type: 'image', source: { type: 'base64', media_type: i.type, data: base64(i) } });

export function toClaude(history, provider, sees = true) {
  const out = [];
  for (const h of history) {
    if (h.role === 'user') out.push({ role: 'user', content: !h.images?.length ? h.text : sees ? parts(h, claudePicture, (text) => ({ type: 'text', text })) : withoutPictures(h) });
    else if (h.role === 'assistant') {
      // Replies go back exactly as they came, thinking included: the API checks that.
      if (h.raw?.kind === 'claude' && h.raw.provider === provider) { out.push({ role: 'assistant', content: h.raw.content }); continue; }
      const content = h.text?.trim() ? [{ type: 'text', text: h.text }] : [];
      for (const c of h.toolCalls || []) { let input = {}; try { input = JSON.parse(c.args || '{}'); } catch { /* sent as empty */ } content.push({ type: 'tool_use', id: c.id.replace(/[^\w-]/g, '_'), name: c.name, input }); }
      if (content.length) out.push({ role: 'assistant', content });
    } else out.push({ role: 'user', content: h.results.map((r) => ({ type: 'tool_result', tool_use_id: r.id.replace(/[^\w-]/g, '_'), content: r.output || '(puste)', ...(r.error ? { is_error: true } : {}) })) });
  }
  return out;
}

export async function streamClaude({ base, key, bearer, provider, model, system, history, tools, effort, signal, emit }) {
  const Anthropic = await load();
  const api = await client({ base, key, bearer });
  const direct = provider === 'anthropic';
  const fallback = direct && FALLBACK.test(model.id);
  const messages = toClaude(history, provider, model.images !== false);
  const params = {
    model: model.id,
    max_tokens: Math.min(model.output || 32000, MAX_OUTPUT),
    system,
    messages,
    cache_control: { type: 'ephemeral' },
    tools: tools.map((t) => ({ name: t.name, description: t.description, input_schema: t.schema, ...(direct ? { eager_input_streaming: true } : {}) })),
    ...(model.adaptive ? { thinking: { type: 'adaptive', display: 'summarized' } } : {}),
    ...(effort && model.efforts?.includes(effort) ? { output_config: { effort } } : {}),
    ...(fallback ? { betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default' } : {}),
  };

  let text = '', message;
  for (let attempt = 0; ; attempt++) {
    text = '';
    const stream = (fallback ? api.beta.messages : api.messages).stream(params, { signal });
    try {
      for await (const ev of stream) {
        if (ev.type === 'content_block_start' && ev.content_block.type === 'text' && text && !text.endsWith('\n')) { text += '\n\n'; emit({ type: 'text', delta: '\n\n' }); }
        if (ev.type === 'content_block_start' && ev.content_block.type === 'fallback') emit({ type: 'notice', level: 'warn', text: t('reply.fallback', ev.content_block.from?.model || model.id, ev.content_block.to?.model) });
        if (ev.type !== 'content_block_delta') continue;
        if (ev.delta.type === 'text_delta') { text += ev.delta.text; emit({ type: 'text', delta: ev.delta.text }); }
        else if (ev.delta.type === 'thinking_delta') emit({ type: 'reasoning', delta: ev.delta.thinking });
      }
      message = await stream.finalMessage();
      break;
    } catch (e) {
      // Unreadable tool input or a dropped connection: ask again, unless text is already on screen.
      if (signal?.aborted || e instanceof Anthropic.APIError || text || attempt >= 2) throw await friendly(e);
    }
  }

  const u = message.usage;
  const input = (u.input_tokens || 0) + (u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0);
  const stop = { end_turn: 'ok', tool_use: 'ok', stop_sequence: 'ok', pause_turn: 'pause', max_tokens: 'max', model_context_window_exceeded: 'max', refusal: 'refusal' }[message.stop_reason] || 'error';
  const run = message.stop_reason === 'tool_use';
  return {
    text,
    toolCalls: run ? message.content.filter((b) => b.type === 'tool_use').map((b) => ({ id: b.id, name: b.name, args: JSON.stringify(b.input) })) : [],
    stop,
    // A cut-off or refused turn may hold calls that never ran, so only its text is kept.
    raw: ['ok', 'pause'].includes(stop) && (run || !message.content.some((b) => b.type === 'tool_use')) ? { kind: 'claude', provider, content: message.content } : null,
    usage: { input, output: u.output_tokens || 0, cached: u.cache_read_input_tokens || 0, written: u.cache_creation_input_tokens || 0 },
  };
}
