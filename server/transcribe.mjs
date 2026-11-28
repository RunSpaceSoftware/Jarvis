import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { isLocalBase, modelKey, transcribeKey } from './config.mjs';

export const DEFAULT_TRANSCRIBE_MODEL = 'gpt-4o-mini-transcribe';
const DEFAULT_LOCAL_MODEL = 'base.en';
export const MAX_TRANSCRIBE_BYTES = 25 * 1024 * 1024;

const WHISPER_SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), 'whisper-local.py');
const LOCAL_TIMEOUT_MS = 300000;
const EXT_BY_MIME = {
  'audio/webm': '.webm',
  'audio/ogg': '.ogg',
  'audio/mp4': '.m4a',
  'audio/mpeg': '.mp3',
  'audio/wav': '.wav',
  'audio/x-wav': '.wav',
  'audio/flac': '.flac'
};

function audioExt(mimeType) {
  return EXT_BY_MIME[String(mimeType || '').split(';')[0].trim().toLowerCase()] || '.webm';
}

async function readError(res) {
  let text = '';
  try { text = await res.text(); } catch {}
  let message = text.slice(0, 600);
  try { const j = JSON.parse(text); message = j.error?.message || j.message || message; } catch {}
  if (res.status === 401 || res.status === 403) message = 'Transcription API rejected the key (' + res.status + '): ' + message;
  return new Error(message || ('Transcription request failed with HTTP ' + res.status));
}

function localModelName(value) {
  const model = String(value || DEFAULT_LOCAL_MODEL).trim().slice(0, 100);
  if (!model) throw new Error('No local Whisper model configured.');
  if (!/^[\w./-]+$/.test(model)) throw new Error('Local Whisper model names may only contain letters, numbers, dots, dashes, underscores and slashes.');
  return model;
}

function localLanguage(value) {
  const language = String(value || '').trim().slice(0, 20);
  return /^(auto|detect)$/i.test(language) ? '' : language;
}

function errorTail(stderr, stdout) {
  return String(stderr || stdout || '').trim().split(/\r?\n/).filter(Boolean).slice(-8).join('\n').slice(-1200);
}

function startError(err) {
  return new Error(err.code === 'ENOENT'
    ? 'Python not found. Install Python, then run: python -m pip install faster-whisper'
    : 'Could not start local Whisper: ' + err.message);
}

function runWhisper(file, model, language, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new Error('Local transcription cancelled.'));
    let child;
    try { child = spawn(process.env.JARVIS_PYTHON || 'python', [WHISPER_SCRIPT, file, model, language], { windowsHide: true }); }
    catch (err) { return reject(startError(err)); }
    let stdout = '';
    let stderr = '';
    let settled = false;
    let timer = null;
    let onAbort = () => {};
    const done = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      fn(value);
    };
    onAbort = () => {
      try { child.kill(); } catch {}
      done(reject, new Error('Local transcription cancelled.'));
    };
    timer = setTimeout(() => {
      try { child.kill(); } catch {}
      done(reject, new Error('Local Whisper timed out after 5 minutes. The first run may still be downloading the model; retry.'));
    }, LOCAL_TIMEOUT_MS);
    signal?.addEventListener('abort', onAbort, { once: true });
    child.stdout.on('data', (d) => { if (stdout.length < 200000) stdout += d.toString(); });
    child.stderr.on('data', (d) => { if (stderr.length < 8000) stderr += d.toString(); });
    child.on('error', (err) => done(reject, startError(err)));
    child.on('close', (code) => {
      if (code !== 0) return done(reject, new Error(errorTail(stderr, stdout) || ('Local Whisper exited with code ' + code)));
      const line = stdout.trim().split(/\r?\n/).filter(Boolean).pop() || '';
      try {
        const data = JSON.parse(line);
        done(resolve, { text: String(data.text || '').trim() });
      } catch {
        done(reject, new Error('Local Whisper returned invalid JSON.' + (errorTail(stderr, '') ? ' ' + errorTail(stderr, '') : '')));
      }
    });
  });
}

async function transcribeLocal(cfg, buffer, opts = {}) {
  const model = localModelName(opts.localModel ?? cfg.voice?.localModel);
  const language = localLanguage(opts.language ?? cfg.voice?.language);
  const mimeType = String(opts.mimeType || 'audio/webm').split(';')[0].trim().toLowerCase();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-whisper-'));
  const file = path.join(dir, 'voice' + audioExt(mimeType));
  try {
    fs.writeFileSync(file, buffer, { mode: 0o600 });
    const result = await runWhisper(file, model, language, opts.signal);
    return { text: result.text, model };
  } finally {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  }
}

export async function transcribeAudio(cfg, buffer, opts = {}) {
  if (!buffer?.length) throw new Error('Audio clip is empty.');
  if (buffer.length > MAX_TRANSCRIBE_BYTES) throw new Error('Audio clip is larger than 25 MB.');
  if (String(cfg.voice?.transcribeEngine || 'api').toLowerCase() === 'local') return transcribeLocal(cfg, buffer, opts);
  const base = String(cfg.voice?.transcribeBaseUrl || 'https://api.openai.com/v1').replace(/\/+$/, '');
  const sameAsChat = base === String(cfg.model?.baseUrl || '').replace(/\/+$/, '');
  const key = transcribeKey() || (sameAsChat ? modelKey() : '');
  if (!key && !isLocalBase(base)) {
    throw new Error('No transcription key. Add one in Settings, use Local Whisper, or point Voice → Transcription base URL at a local OpenAI-compatible server.');
  }
  const model = String(opts.model || cfg.voice?.transcribeModel || DEFAULT_TRANSCRIBE_MODEL).trim().slice(0, 100);
  if (!model) throw new Error('No transcription model configured.');
  const mimeType = String(opts.mimeType || 'audio/webm').split(';')[0].trim().toLowerCase();
  const filename = String(opts.filename || ('voice' + audioExt(mimeType))).slice(-120);
  const form = new FormData();
  form.append('file', new Blob([buffer], { type: mimeType }), filename);
  form.append('model', model);
  const language = String(opts.language ?? cfg.voice?.language ?? '').trim().slice(0, 20);
  if (language) form.append('language', language);
  const headers = {};
  if (key) headers.Authorization = 'Bearer ' + key;
  const res = await fetch(base + '/audio/transcriptions', {
    method: 'POST',
    headers,
    body: form,
    signal: opts.signal || AbortSignal.timeout(90000)
  });
  if (!res.ok) throw await readError(res);
  let data;
  try { data = await res.json(); } catch { throw new Error('Transcription API returned invalid JSON.'); }
  const text = String(data.text || data.transcription || '').trim();
  return { text, model };
}
