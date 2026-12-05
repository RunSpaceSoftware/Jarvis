import { modelKey, isLocalBase } from './config.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function apiBase(cfg) {
  return String(cfg.model.baseUrl || '').replace(/\/+$/, '');
}

function headers(cfg) {
  const key = modelKey();
  const h = { 'Content-Type': 'application/json' };
  if (key) h.Authorization = 'Bearer ' + key;
  return h;
}

async function readError(res) {
  let text = '';
  try { text = await res.text(); } catch {}
  let message = text.slice(0, 600);
  try { const j = JSON.parse(text); message = j.error?.message || j.message || message; } catch {}
  if (res.status === 401 || res.status === 403) message = 'Model API rejected the key (' + res.status + '): ' + message;
  return new Error(message || ('Model request failed with HTTP ' + res.status));
}

function buildBody(cfg, { messages, tools, stream, temperature, maxTokens }) {
  const body = {
    model: cfg.model.model,
    messages,
    stream: Boolean(stream),
    temperature: temperature ?? cfg.model.temperature
  };
  const limit = Number(maxTokens) || Number(cfg.model.maxTokens) || 0;
  if (limit > 0) body.max_tokens = Math.max(1, Math.floor(limit));
  if (tools && tools.length) {
    body.tools = tools;
    body.tool_choice = 'auto';
  }
  return body;
}

// DNS blips, TLS resets and dropped response bodies are worth retrying; bad config is not.
const NET_ERR = /fetch failed|ECONN|ETIMEDOUT|EAI_AGAIN|UND_ERR|socket|terminated|network|EPIPE|timeout/i;
export function isTransientNetError(err) {
 const text = String(err?.message || '') + ' ' + String(err?.cause?.code || '') + ' ' + String(err?.cause?.message || '');
 return NET_ERR.test(text);
}

const backoff = (n) => Math.min(8000, 600 * 2 ** n) + Math.floor(Math.random() * 250);

export async function chat(cfg, { messages, tools = [], onDelta, onLog, signal, temperature, maxTokens }) {
 const key = modelKey();
 if (!key && !isLocalBase(cfg.model.baseUrl)) {
 throw new Error('No model API key. Put your key in secrets/model_key.txt (or set OPENAI_API_KEY) and reload.');
 }
 const tries = 5;
 let lastErr;
 let emitted = false;
 for (let attempt = 0; attempt < tries; attempt++) {
 if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
 try {
 const res = await fetch(apiBase(cfg) + '/chat/completions', {
 method: 'POST', headers: headers(cfg), signal,
 body: JSON.stringify(buildBody(cfg, { messages, tools, stream: true, temperature, maxTokens }))
 });
 if (!res.ok) {
 const err = await readError(res);
 if ((res.status === 429 || res.status >= 500) && attempt < tries - 1) { const ms = backoff(attempt); lastErr = err; try { onLog?.('Model API returned HTTP ' + res.status + ' — retrying in ' + Math.round(ms / 1000) + 's (' + (attempt + 1) + '/' + tries + ')'); } catch {} await sleep(ms); continue; }
 throw err;
 }
 return await parseStream(res, (text) => { emitted = true; onDelta?.(text); });
 } catch (err) {
 if (err.name === 'AbortError') throw err;
 lastErr = err;
 if (!isTransientNetError(err) || attempt === tries - 1) break;
 // A retry after partial output must not replay that text into the live stream.
 if (emitted) onDelta = () => {};
 const ms = backoff(attempt);
 try { onLog?.('Model connection dropped (' + String(err?.message || err).slice(0, 80) + ') — retrying in ' + Math.round(ms / 1000) + 's (' + (attempt + 1) + '/' + tries + ')'); } catch {}
 await sleep(ms);
 }
 }
 throw lastErr;
}

async function parseStream(res, onDelta) {
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let content = '';
  let finishReason = null;
  let usage = null;
  const calls = new Map();
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const lines = buffer.split('\n');
    buffer = lines.pop() ?? '';
    for (const raw of lines) {
      const line = raw.trim();
      if (!line.startsWith('data:')) continue;
      const payload = line.slice(5).trim();
      if (!payload || payload === '[DONE]') continue;
      let json;
      try { json = JSON.parse(payload); } catch { continue; }
      if (json.usage) usage = json.usage;
      const choice = json.choices?.[0];
      if (!choice) continue;
      if (choice.finish_reason) finishReason = choice.finish_reason;
      const delta = choice.delta || {};
      if (typeof delta.content === 'string' && delta.content) {
        content += delta.content;
        onDelta?.(delta.content);
      }
      if (Array.isArray(delta.tool_calls)) {
        for (const tc of delta.tool_calls) {
          const idx = tc.index ?? calls.size;
          const cur = calls.get(idx) || { id: '', type: 'function', function: { name: '', arguments: '' } };
          if (tc.id) cur.id = tc.id;
          if (tc.function?.name) cur.function.name += tc.function.name;
          if (tc.function?.arguments) cur.function.arguments += tc.function.arguments;
          calls.set(idx, cur);
        }
      }
    }
  }
  return { content, toolCalls: [...calls.values()].filter((c) => c.function.name), usage, finishReason };
}

export function parseCompletion(raw) {
  const text = String(raw || '').trim();
  if (!text) throw new Error('Model returned an empty response');
  try { return JSON.parse(text); } catch {}
  const marker = text.indexOf('data:');
  if (marker > 0) {
    try { return JSON.parse(text.slice(0, marker).trim()); } catch {}
  }
  let content = '';
  let saw = false;
  let usage = null;
  let finishReason = null;
  for (const line of text.split(/\r?\n/)) {
    if (!line.startsWith('data:')) continue;
    const payload = line.slice(5).trim();
    if (!payload || payload === '[DONE]') continue;
    let json;
    try { json = JSON.parse(payload); } catch { continue; }
    const choice = json.choices?.[0];
    if (!choice) continue;
    saw = true;
    if (json.usage) usage = json.usage;
    if (choice.finish_reason) finishReason = choice.finish_reason;
    if (typeof choice.message?.content === 'string') content += choice.message.content;
    if (typeof choice.delta?.content === 'string') content += choice.delta.content;
  }
  if (saw) return { choices: [{ message: { content }, finish_reason: finishReason }], usage };
  throw new Error('Model returned a non-JSON response (' + text.length + ' bytes)');
}

export async function complete(cfg, { messages, signal, temperature = 0.2, maxTokens } = {}) {
  const key = modelKey();
  if (!key && !isLocalBase(cfg.model.baseUrl)) throw new Error('No model API key configured');
  const body = buildBody(cfg, { messages, tools: [], stream: false, temperature });
  if (maxTokens) body.max_tokens = maxTokens;
  const res = await fetch(apiBase(cfg) + '/chat/completions', {
    method: 'POST', headers: headers(cfg), signal, body: JSON.stringify(body)
  });
  if (!res.ok) throw await readError(res);
  const json = parseCompletion(await res.text());
  return json.choices?.[0]?.message?.content || '';
}

export function estimateTokens(text) {
  return Math.ceil(String(text || '').length / 4);
}
