// A stand-in for the model APIs. It answers chat completions, Responses and Anthropic
// Messages with whatever the test scripts, in small pieces like the real ones.
import http from 'node:http';

const pieces = (s, n = 7) => s.match(new RegExp(`[\\s\\S]{1,${n}}`, 'g')) || [];

function chat(r, body) {
  const out = [], ev = (delta, finish = null) => out.push({ data: { model: body.model, choices: [{ index: 0, delta, finish_reason: finish }] } });
  ev({ role: 'assistant', content: '' });
  for (const p of pieces(r.reasoning || '')) ev({ reasoning_content: p });
  for (const p of pieces(r.text || '')) ev({ content: p });
  (r.tools || []).forEach((t, i) => {
    ev({ tool_calls: [{ index: i, id: `call_${i}_${t.name}`, type: 'function', function: { name: t.name, arguments: '' } }] });
    for (const p of pieces(JSON.stringify(t.args))) ev({ tool_calls: [{ index: i, function: { arguments: p } }] });
  });
  if (!r.cut) {
    ev({}, r.stop || (r.tools ? 'tool_calls' : 'stop'));
    out.push({ data: { choices: [], usage: { prompt_tokens: 1000, completion_tokens: 50, prompt_tokens_details: { cached_tokens: 400 } } } });
    out.push({ data: '[DONE]' });
  }
  return out;
}

function responses(r) {
  const out = [], ev = (type, rest) => out.push({ event: type, data: { type, ...rest } });
  if (r.reasoning) {
    for (const p of pieces(r.reasoning)) ev('response.reasoning_summary_text.delta', { delta: p });
    ev('response.output_item.done', { item: { type: 'reasoning', id: 'rs_1', summary: [], encrypted_content: 'sealed' } });
  }
  if (r.text) {
    ev('response.output_item.added', { item: { type: 'message' } });
    for (const p of pieces(r.text)) ev('response.output_text.delta', { delta: p });
    ev('response.output_item.done', { item: { type: 'message', id: 'msg_1', status: 'completed', role: 'assistant', content: [{ type: 'output_text', text: r.text }] } });
  }
  (r.tools || []).forEach((t, i) => ev('response.output_item.done', { item: { type: 'function_call', id: `fc_${i}`, call_id: `call_${i}_${t.name}`, name: t.name, arguments: JSON.stringify(t.args), status: 'completed' } }));
  if (!r.cut) ev('response.completed', { response: { status: 'completed', usage: { input_tokens: 1000, output_tokens: 50, input_tokens_details: { cached_tokens: 400 } } } });
  return out;
}

function messages(r, body) {
  const out = [], ev = (type, rest) => out.push({ event: type, data: { type, ...rest } });
  ev('message_start', { message: { id: 'msg_1', type: 'message', role: 'assistant', model: body.model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 600, cache_read_input_tokens: 400, cache_creation_input_tokens: 0, output_tokens: 1 } } });
  let i = 0;
  const block = (start, deltas) => { ev('content_block_start', { index: i, content_block: start }); for (const delta of deltas) ev('content_block_delta', { index: i, delta }); ev('content_block_stop', { index: i++ }); };
  if (r.reasoning) block({ type: 'thinking', thinking: '', signature: '' }, [...pieces(r.reasoning).map((thinking) => ({ type: 'thinking_delta', thinking })), { type: 'signature_delta', signature: 'signed' }]);
  if (r.text) block({ type: 'text', text: '' }, pieces(r.text).map((text) => ({ type: 'text_delta', text })));
  (r.tools || []).forEach((t, n) => block({ type: 'tool_use', id: `toolu_${n}_${Math.random().toString(36).slice(2)}`, name: t.name, input: {} }, pieces(JSON.stringify(t.args)).map((partial_json) => ({ type: 'input_json_delta', partial_json }))));
  if (!r.cut) {
    ev('message_delta', { delta: { stop_reason: r.stop || (r.tools ? 'tool_use' : 'end_turn'), stop_sequence: null }, usage: { output_tokens: 50 } });
    ev('message_stop', {});
  }
  return out;
}

/**
 * Starts the server. `answer(body, n, path)` returns what the model does with request n:
 * { text, reasoning, tools: [{ name, args }], stop, cut, delay } or { status, body, headers }.
 */
export async function mock(answer) {
  const requests = [];
  const server = http.createServer(async (req, res) => {
    let raw = '';
    for await (const d of req) raw += d;
    const path = req.url.split('?')[0];
    if (req.method === 'GET') { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ data: [{ id: 'mock-large' }, { id: 'mock-small' }] })); return; }
    const body = raw ? JSON.parse(raw) : {};
    const make = path.endsWith('/chat/completions') ? chat : path.endsWith('/responses') ? responses : path.endsWith('/messages') ? messages : null;
    if (!make) { res.statusCode = 404; res.end('{}'); return; }
    requests.push({ path, body, headers: req.headers });
    const r = await answer(body, requests.length, path);
    if (r.status) { res.writeHead(r.status, { 'content-type': 'application/json', ...r.headers }); res.end(JSON.stringify(r.body || {})); return; }
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    for (const e of make(r, body)) {
      if (res.destroyed) return;
      res.write(`${e.event ? `event: ${e.event}\n` : ''}data: ${typeof e.data === 'string' ? e.data : JSON.stringify(e.data)}\n\n`);
      if (r.delay) await new Promise((ok) => setTimeout(ok, r.delay));
    }
    res.end();
  });
  await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
  server.unref(); // a failed test must not keep the run alive
  return { url: `http://127.0.0.1:${server.address().port}`, requests, close: () => { server.closeAllConnections(); return new Promise((ok) => server.close(ok)); } };
}
