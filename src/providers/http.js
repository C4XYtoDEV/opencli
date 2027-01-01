// Shared HTTP bits for the OpenAI-style APIs: errors, retries and SSE parsing.
import { t } from '../i18n.js';

export class ApiError extends Error {
  constructor(message, { status = 0, body = '' } = {}) { super(message); this.name = 'ApiError'; this.status = status; this.body = body; }
}

export function describe(status, body) {
  let detail = '';
  try {
    const j = JSON.parse(body);
    const e = j.error ?? j;
    detail = typeof e === 'string' ? e : e.metadata?.raw || e.message || j.detail || j.title || '';
    if (typeof detail !== 'string') detail = JSON.stringify(detail);
  } catch { detail = /<html|<!doctype/i.test(body) ? '' : body; }
  detail = detail.trim().slice(0, 400);
  const hint = [401, 402, 403, 404, 429].includes(status) ? t(`http.${status}`) : t(status >= 500 ? 'http.server' : 'http.other', status);
  return [hint, detail].filter(Boolean).join('\n');
}

const wait = (ms, signal) => new Promise((ok, no) => {
  const timer = setTimeout(ok, ms);
  signal?.addEventListener('abort', () => { clearTimeout(timer); no(signal.reason); }, { once: true });
});

/** POSTs JSON. Retries rate limits, server errors and dropped connections before any output. */
export async function post(url, { headers = {}, body, signal, onRetry, tries = 4 }) {
  for (let n = 1; ; n++) {
    let res, failure;
    try {
      res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body), signal });
    } catch (e) {
      if (signal?.aborted) throw e;
      failure = new ApiError(t('net.down', new URL(url).host), { body: String(e.cause?.code || e.message) });
    }
    if (res?.ok) return res;
    if (res) {
      const text = await res.text().catch(() => '');
      failure = new ApiError(describe(res.status, text), { status: res.status, body: text });
    }
    // Some local servers say 500 when the model cannot see pictures, and waiting will not change that.
    const again = !res || res.status === 429 || res.status === 408 || (res.status >= 500 && !/image input|mmproj/i.test(failure.body));
    if (!again || n >= tries) throw failure;
    const after = Number(res?.headers.get('retry-after'));
    if (after > 60) throw failure;
    const ms = after > 0 ? after * 1000 : Math.min(15000, 800 * 2 ** n);
    onRetry?.(n, ms, failure);
    await wait(ms, signal);
  }
}

export async function getJson(url, { headers = {}, timeout = 15000 } = {}) {
  let res;
  try { res = await fetch(url, { headers, signal: AbortSignal.timeout(timeout) }); } catch {
    throw new ApiError(t('net.address', new URL(url).host));
  }
  const text = await res.text();
  if (!res.ok) throw new ApiError(describe(res.status, text), { status: res.status, body: text });
  try { return JSON.parse(text); } catch { throw new ApiError(t('net.notApi', new URL(url).host)); }
}

/** Yields the JSON payload of each server-sent event. */
export async function* sse(res) {
  const decoder = new TextDecoder();
  let buf = '', data = [];
  const take = function* (line) {
    if (line === '') {
      if (data.length) { const d = data.join('\n'); data = []; if (d.trim() !== '[DONE]') { let j; try { j = JSON.parse(d); } catch { return; } yield j; } }
    } else if (line.startsWith('data:')) data.push(line.slice(line[5] === ' ' ? 6 : 5));
  };
  for await (const chunk of res.body) {
    buf += decoder.decode(chunk, { stream: true });
    const lines = buf.split(/\r\n|\n|\r(?!$)/);
    buf = lines.pop();
    for (const l of lines) yield* take(l);
  }
  yield* take(buf.replace(/\r$/, ''));
  yield* take('');
}

// Some models reject optional fields. Rather than keep a list of who rejects what,
// drop the field the error names, try again, and remember it for that model.
const quirks = new Map();
const OPTIONAL = [
  // Not when it is this one picture that is wrong, and not every server answers with a proper status.
  { name: 'images', re: /image|vision|mmproj|multi-?modal|content\b.{0,80}\b(string|text)\b/i, not: /too (large|big|many)|size|exceed|dimension|corrupt|decod|invalid image|base64|media.?type|format/i },
  { name: 'tools', re: /\btools?\b|function.?call/i },
  { name: 'effort', re: /reasoning|effort|thinking/i },
  { name: 'max', re: /max_(completion_|output_)?tokens|maximum context|too (large|many) .*tokens/i },
  { name: 'usage', re: /stream_options|include_usage/i },
  { name: 'include', re: /\binclude\b|encrypted_content/i },
];
/** Tells the person what the model turned out not to do. */
export const dropped = (emit) => (name) => {
  const text = name === 'tools' ? t('reply.noTools') : name === 'images' ? t('reply.noImages') : null;
  if (text) emit({ type: 'notice', level: 'warn', text });
};
export async function adaptive(key, send, onDrop, pictures = false) {
  const off = quirks.get(key) || new Set();
  for (;;) {
    try { return await send(off); } catch (e) {
      const said = e.body || e.message, known = e.status === 400 || e.status === 422 || (e.status === 404 && /tool/i.test(said));
      const hit = OPTIONAL.find((o) => !off.has(o.name) && o.re.test(said) && !o.not?.test(said)
        && (o.name === 'images' ? pictures && (known || [404, 415, 500, 501].includes(e.status)) : known));
      if (!hit) throw e;
      off.add(hit.name);
      quirks.set(key, off);
      onDrop?.(hit.name);
    }
  }
}
