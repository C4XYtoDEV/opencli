// OpenAI Responses API: OpenAI itself, and the GPT, Grok and Muse models on OpenCode.
import { t } from '../i18n.js';
import { base64, parts, withoutPictures } from '../images.js';
import { ApiError, adaptive, dropped, post, sse } from './http.js';

const say = (text) => ({ type: 'input_text', text });
const picture = (i) => ({ type: 'input_image', image_url: `data:${i.type};base64,${base64(i)}` });

export function toInput(history, origin, sees = true) {
  const out = [];
  for (const h of history) {
    if (h.role === 'user') out.push({ role: 'user', content: !h.images?.length ? [say(h.text)] : sees ? parts(h, picture, say) : [say(withoutPictures(h))] });
    else if (h.role === 'assistant') {
      if (h.raw?.kind === 'responses' && h.raw.origin === origin) { out.push(...h.raw.items); continue; }
      if (h.text) out.push({ role: 'assistant', content: [{ type: 'output_text', text: h.text }] });
      for (const c of h.toolCalls || []) out.push({ type: 'function_call', call_id: c.id, name: c.name, arguments: c.args || '{}' });
    } else for (const r of h.results) out.push({ type: 'function_call_output', call_id: r.id, output: r.output });
  }
  return out;
}

// Nothing is stored on the server, so item ids mean nothing there and reasoning is only
// useful in its encrypted form.
const replayable = (items) => items
  .filter((i) => i.type !== 'reasoning' || i.encrypted_content)
  .map(({ id, status, ...rest }) => rest);

export async function streamResponses({ base, key, provider, model, system, history, tools, effort, signal, emit }) {
  const origin = `${provider}/${model.id}`;
  const res = await adaptive(origin, (off) => {
    const body = { model: model.id, stream: true, store: false, instructions: system, input: toInput(history, origin, model.images !== false && !off.has('images')) };
    if (!off.has('include')) body.include = ['reasoning.encrypted_content'];
    if (tools.length && !off.has('tools')) body.tools = tools.map((t) => ({ type: 'function', name: t.name, description: t.description, parameters: t.schema, strict: false }));
    if (model.efforts?.length && !off.has('effort')) body.reasoning = { summary: 'auto', ...(effort && model.efforts.includes(effort) ? { effort } : {}) };
    return post(`${base}/responses`, { headers: { authorization: `Bearer ${key}` }, body, signal, onRetry: (n, ms) => emit({ type: 'retry', n, ms }) });
  }, dropped(emit), history.some((h) => h.images?.length));

  let text = '', final = null;
  const items = [];
  for await (const ev of sse(res)) {
    switch (ev.type) {
      case 'response.output_text.delta': text += ev.delta; emit({ type: 'text', delta: ev.delta }); break;
      case 'response.refusal.delta': text += ev.delta; emit({ type: 'text', delta: ev.delta }); break;
      case 'response.reasoning_summary_text.delta': emit({ type: 'reasoning', delta: ev.delta }); break;
      case 'response.reasoning_summary_part.added': emit({ type: 'reasoning', delta: '\n\n' }); break;
      // Separate messages in one reply would otherwise run together.
      case 'response.output_item.added': if (ev.item?.type === 'message' && text && !text.endsWith('\n')) { text += '\n\n'; emit({ type: 'text', delta: '\n\n' }); } break;
      case 'response.output_item.done': items.push(ev.item); break;
      case 'response.completed': case 'response.incomplete': final = ev.response; break;
      case 'response.failed': throw new ApiError(ev.response?.error?.message || t('reply.broken'));
      case 'error': throw new ApiError(ev.message || ev.error?.message || t('reply.broken'));
    }
  }
  if (!final) throw new ApiError(t('net.cut'));
  const cut = final.status === 'incomplete' || final.incomplete_details;
  const calls = cut ? [] : items.filter((i) => i.type === 'function_call').map((i) => ({ id: i.call_id, name: i.name, args: i.arguments }));
  const u = final.usage;
  return {
    text,
    toolCalls: calls,
    stop: cut ? (final.incomplete_details?.reason === 'content_filter' ? 'refusal' : 'max') : 'ok',
    raw: cut ? null : { kind: 'responses', origin, items: replayable(items) },
    usage: u && { input: u.input_tokens || 0, output: u.output_tokens || 0, cached: u.input_tokens_details?.cached_tokens || 0 },
  };
}
