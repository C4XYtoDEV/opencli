// OpenAI Chat Completions: OpenRouter, NVIDIA, most OpenCode models, custom servers.
import { t } from '../i18n.js';
import { base64, parts, withoutPictures } from '../images.js';
import { ApiError, adaptive, dropped, post, sse } from './http.js';

const asParts = (c) => (typeof c === 'string' ? [{ type: 'text', text: c }] : c);
const join = (a, b) => (typeof a === 'string' && typeof b === 'string' ? `${a}\n\n${b}` : [...asParts(a), ...asParts(b)]);
const picture = (i) => ({ type: 'image_url', image_url: { url: `data:${i.type};base64,${base64(i)}` } });

export function toMessages(history, origin, sees = true) {
  const out = [];
  for (const h of history) {
    if (h.role === 'user') {
      const content = !h.images?.length ? h.text : sees ? parts(h, picture, (text) => ({ type: 'text', text })) : withoutPictures(h);
      // Some chat templates refuse two user messages in a row, which an interrupted turn leaves behind.
      if (out.at(-1)?.role === 'user') out.at(-1).content = join(out.at(-1).content, content); else out.push({ role: 'user', content });
    } else if (h.role === 'assistant') {
      const m = { role: 'assistant', content: h.text || (h.toolCalls?.length ? null : '') };
      if (h.toolCalls?.length) m.tool_calls = h.toolCalls.map((c) => ({ id: c.id, type: 'function', function: { name: c.name, arguments: c.args || '{}' } }));
      // Reasoning goes back only to the model that wrote it.
      if (h.raw?.kind === 'chat' && h.raw.origin === origin) Object.assign(m, h.raw.extra);
      out.push(m);
    } else for (const r of h.results) out.push({ role: 'tool', tool_call_id: r.id, content: r.output });
  }
  return out;
}

export async function streamChat({ base, key, provider, model, system, history, tools, effort, signal, emit }) {
  const origin = `${provider}/${model.id}`;
  const res = await adaptive(origin, (off) => {
    const body = { model: model.id, stream: true, messages: [{ role: 'system', content: system }, ...toMessages(history, origin, model.images !== false && !off.has('images'))] };
    if (!off.has('usage')) body.stream_options = { include_usage: true };
    if (tools.length && !off.has('tools')) body.tools = tools.map((t) => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.schema } }));
    if (!off.has('max')) body.max_tokens = Math.min(model.output || 16384, 32000);
    if (effort && model.efforts?.includes(effort) && !off.has('effort')) {
      if (provider === 'openrouter') body.reasoning = { effort }; else body.reasoning_effort = effort;
    }
    return post(`${base}/chat/completions`, { headers: key ? { authorization: `Bearer ${key}` } : {}, body, signal, onRetry: (n, ms) => emit({ type: 'retry', n, ms }) });
  }, dropped(emit), history.some((h) => h.images?.length));

  let text = '', stop = null, usage = null, thought = '', thoughtField = null;
  const calls = [], details = [];
  for await (const ev of sse(res)) {
    if (ev.error) throw new ApiError(typeof ev.error === 'string' ? ev.error : ev.error.message || t('reply.broken'), { status: Number(ev.error.code) || 0 });
    if (ev.usage) usage = ev.usage;
    const c = ev.choices?.[0];
    if (!c) continue;
    const d = c.delta || {};
    if (d.content) { text += d.content; emit({ type: 'text', delta: d.content }); }
    const field = ['reasoning_content', 'reasoning'].find((f) => typeof d[f] === 'string' && d[f]);
    if (field) { thoughtField ||= field; thought += d[field]; emit({ type: 'reasoning', delta: d[field] }); }
    for (const r of d.reasoning_details || []) {
      const same = details.find((x) => x.type === r.type && (x.index ?? 0) === (r.index ?? 0));
      if (!same) details.push({ ...r });
      else for (const [k, v] of Object.entries(r)) same[k] = ['text', 'summary', 'data'].includes(k) && typeof v === 'string' ? (same[k] || '') + v : v ?? same[k];
    }
    for (const t of d.tool_calls || []) {
      const i = t.index ?? calls.length;
      const call = (calls[i] ||= { id: '', name: '', args: '' });
      if (t.id) call.id = t.id;
      if (t.function?.name) call.name = call.name || t.function.name;
      if (t.function?.arguments) call.args += typeof t.function.arguments === 'string' ? t.function.arguments : JSON.stringify(t.function.arguments);
    }
    if (c.finish_reason) stop = c.finish_reason;
  }
  const toolCalls = calls.filter((c) => c?.name).map((c, i) => ({ ...c, id: c.id || `call_${Date.now()}_${i}` }));
  if (!stop && !text && !toolCalls.length) throw new ApiError(t('reply.none'));
  // A reply cut off half way can leave a broken call, and that must not run.
  if (!stop && toolCalls.length) throw new ApiError(t('net.cut'));
  const extra = details.length ? { reasoning_details: details } : thought && thoughtField === 'reasoning_content' ? { reasoning_content: thought } : null;
  return {
    text,
    toolCalls: stop === 'length' ? [] : toolCalls,
    stop: stop === 'length' ? 'max' : stop === 'content_filter' ? 'refusal' : 'ok',
    raw: extra && { kind: 'chat', origin, extra },
    usage: usage && { input: usage.prompt_tokens || 0, output: usage.completion_tokens || 0, cached: usage.prompt_tokens_details?.cached_tokens || 0, cost: usage.cost },
  };
}
