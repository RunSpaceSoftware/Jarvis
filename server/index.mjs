import http from 'node:http';
import dns from 'node:dns';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { loadConfig, saveConfig, publicConfig, ensureWorkspace, workspaceDir, normaliseModelBase, mergeConfig as mergeDeep, CONFIG_PATH, SECRETS_DIR, DATA_DIR } from './config.mjs';
import * as store from './store.mjs';
import { Agent, bus } from './agent.mjs';
import { Telegram } from './telegram.mjs';
import { listSkills, loadSkills, getSkill } from './skills.mjs';
import { allowedCommands, undoCheckpoint } from './tools.mjs';
import { listApprovals, resolveApproval, answerQuestion, approvalGrants, clearApprovalGrants } from './approvals.mjs';
import { loadToken, allowedHostSet, originProblem, tokenOk, linkTokenOk, sessionCookie } from './auth.mjs';
import { normaliseAutomationInput, newWebhookToken, describeAutomation } from './automations.mjs';
import { transcribeAudio, MAX_TRANSCRIBE_BYTES } from './transcribe.mjs';

// VPN DNS often returns a synthetic IPv6 address first; native fetch otherwise stalls.
dns.setDefaultResultOrder('ipv4first');

const WEB_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'web');
const TTS_HELPER = path.join(path.dirname(fileURLToPath(import.meta.url)), 'edge-tts-stream.py');
const cfg = loadConfig();
if (!fs.existsSync(CONFIG_PATH)) saveConfig(cfg);
const API_TOKEN = loadToken();

const agent = new Agent(cfg);
const telegram = new Telegram(cfg, agent);
agent.telegram = telegram;

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.webp': 'image/webp',
  '.ico': 'image/x-icon', '.woff2': 'font/woff2', '.map': 'application/json'
};

const MAX_UPLOAD_BYTES = 25 * 1024 * 1024;
const MAX_VIDEO_UPLOAD_BYTES = 60 * 1024 * 1024;
const VIDEO_UPLOAD_TYPES = {
  '.mp4': ['video/mp4'], '.m4v': ['video/mp4', 'video/x-m4v'],
  '.mov': ['video/quicktime'], '.webm': ['video/webm']
};
const UPLOAD_TYPES = {
  '.pdf': ['application/pdf'],
  '.png': ['image/png'],
  '.jpg': ['image/jpeg', 'image/jpg'], '.jpeg': ['image/jpeg', 'image/jpg'],
  '.webp': ['image/webp'], '.gif': ['image/gif'],
  '.csv': ['text/csv', 'application/csv', 'text/plain', 'application/vnd.ms-excel'],
  '.xls': ['application/vnd.ms-excel', 'application/x-msexcel'],
  '.xlsx': ['application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'],
  ...VIDEO_UPLOAD_TYPES
};
const uploadLimit = (name) => (VIDEO_UPLOAD_TYPES[path.extname(name).toLowerCase()] ? MAX_VIDEO_UPLOAD_BYTES : MAX_UPLOAD_BYTES);

function uploadMime(name, declared) {
  const ext = path.extname(name).toLowerCase();
  const allowed = UPLOAD_TYPES[ext];
  if (!allowed) throw new Error('Only PDF, image, CSV, Excel and video files can be attached');
  if (declared && declared !== 'application/octet-stream' && !allowed.includes(declared)) throw new Error('File content does not match its extension');
  return allowed[0];
}

function uploadName(raw) {
  const name = path.basename(String(raw || '').replace(/\0/g, '')).replace(/[^\w.() -]/g, '_').replace(/\s+/g, ' ').trim().slice(-100);
  return name && name !== '.' && name !== '..' ? name : 'upload';
}

function cleanAttachments(value) {
  if (!Array.isArray(value)) return [];
  return value.slice(0, 8).map((f) => {
    const rel = String(f?.path || '');
    const ext = path.extname(rel).toLowerCase();
    if (!/^uploads\/[^/\\]+$/.test(rel) || !UPLOAD_TYPES[ext]) return null;
    return { name: uploadName(f.name || path.basename(rel)), path: rel, mime: UPLOAD_TYPES[ext][0], size: Math.max(0, Number(f.size) || 0) };
  }).filter(Boolean);
}

const SEC_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'Cross-Origin-Resource-Policy': 'same-origin',
  'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self' blob:; connect-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'"
};

function sendJson(res, status, body) {
  const data = JSON.stringify(body);
  res.writeHead(status, { ...SEC_HEADERS, 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(data);
}

function sendText(res, status, text, type = 'text/plain; charset=utf-8') {
  res.writeHead(status, { ...SEC_HEADERS, 'Content-Type': type, 'Cache-Control': 'no-store' });
  res.end(text);
}

const EDGE_VOICE_RE = /^[a-z]{2}-[A-Z]{2}-[A-Za-z0-9]+Neural$/;

function synthesizeSpeech(text, voice) {
  return new Promise((resolve, reject) => {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    const file = path.join(DATA_DIR, 'tts-' + process.pid + '-' + Date.now() + '-' + Math.random().toString(36).slice(2) + '.mp3');
    const args = ['-m', 'edge_tts', '--voice', voice, '--rate=-4%', '--pitch=-2Hz', '--text', text, '--write-media', file];
    let settled = false;
    const cleanup = () => { try { fs.unlinkSync(file); } catch {} };
    const child = spawn('python', args, { windowsHide: true, stdio: 'ignore' });
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try { child.kill(); } catch {}
      cleanup();
      reject(new Error('edge-tts timed out'));
    }, 30000);
    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      cleanup();
      reject(err);
    });
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        if (code !== 0) throw new Error('edge-tts exited with code ' + code);
        const audio = fs.readFileSync(file);
        if (!audio.length) throw new Error('edge-tts returned an empty file');
        resolve(audio);
      } catch (err) {
        reject(err);
      } finally {
        cleanup();
      }
    });
  });
}

async function readBuffer(req, max = 4_000_000) {
  let size = 0;
  const chunks = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > max) throw new Error('Request body too large');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

async function readRaw(req, max = 4_000_000) {
  return (await readBuffer(req, max)).toString('utf8');
}

async function readJson(req) {
  const raw = await readRaw(req);
  if (!raw) return {};
  return JSON.parse(raw);
}

function automationOut(a) {
  return a ? { ...a, description: describeAutomation(a), webhookPath: a.kind === 'webhook' ? '/hook/' + a.token : '' } : null;
}

function checkpointDiff(before, after) {
  const a = String(before ?? '').split('\n');
  const b = String(after ?? '').split('\n');
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) { endA--; endB--; }
  const removed = a.slice(start, endA);
  const added = b.slice(start, endB);
  return {
    startLine: start + 1,
    removed: removed.slice(0, 400),
    added: added.slice(0, 400),
    truncated: removed.length > 400 || added.length > 400
  };
}

async function handleWebhook(req, res, url) {
  if ((req.method || 'GET') !== 'POST') {
    res.setHeader('Allow', 'POST');
    return sendJson(res, 405, { ok: false, error: 'Use POST' });
  }
  const token = url.pathname.slice('/hook/'.length);
  if (!/^[a-f0-9]{48}$/.test(token)) return sendJson(res, 404, { ok: false, error: 'Not found' });
  const hook = store.getWebhookByToken(token);
  if (!hook || !hook.enabled) return sendJson(res, 404, { ok: false, error: 'Not found' });
  let raw;
  try { raw = await readRaw(req, 64 * 1024); }
  catch { return sendJson(res, 413, { ok: false, error: 'Payload too large (max 64 KB)' }); }
  let payload = null;
  if (raw.trim()) {
    if (/application\/json/i.test(String(req.headers['content-type'] || ''))) {
      try { payload = JSON.parse(raw); }
      catch { return sendJson(res, 400, { ok: false, error: 'Invalid JSON payload' }); }
    } else {
      payload = raw;
    }
  }
  agent.triggerWebhook(hook, payload);
  return sendJson(res, 202, { ok: true, id: hook.id });
}

function sanitiseSafety(raw) {
  const patch = { ...(raw || {}) };
  if (patch.workspace !== undefined) {
    const value = String(patch.workspace || '').trim();
    if (!value) throw new Error('Workspace path is required');
    if (value.length > 500 || value.includes('\0')) throw new Error('Invalid workspace path');
    try {
      patch.workspace = ensureWorkspace({ safety: { workspace: value } });
    } catch (err) {
      throw new Error('Workspace is not usable: ' + err.message);
    }
  }
  if (patch.allowedCommands !== undefined) {
    const list = Array.isArray(patch.allowedCommands)
      ? patch.allowedCommands
      : String(patch.allowedCommands || '').split(/[\s,]+/);
    const commands = [...new Set(list
      .map((s) => String(s || '').trim().toLowerCase().replace(/[.]((exe)|(cmd)|(bat)|(com))$/, ''))
      .filter(Boolean))];
    for (const c of commands) {
      if (!/^[a-z0-9._-]{1,40}$/.test(c) || c.startsWith('.')) throw new Error('Invalid command name: ' + c);
    }
    if (commands.length > 50) throw new Error('Too many allowed commands (max 50)');
    patch.allowedCommands = commands;
  }
  const truthy = (v) => v === true || v === 1 || v === 'true' || v === '1';
  for (const key of ['allowShell', 'blockSecrets', 'requireApproval', 'approveShell']) {
    if (patch[key] !== undefined) patch[key] = truthy(patch[key]);
  }
  const ALLOWED = ['workspace', 'allowedCommands', 'allowShell', 'blockSecrets', 'requireApproval', 'approveShell'];
  for (const key of Object.keys(patch)) if (!ALLOWED.includes(key)) delete patch[key];
  return patch;
}

function visibleMessages() {
  return store.listMessages(agent.sessionId, 400).filter((m) => !m.hidden && m.role !== 'tool');
}

function bootstrap() {
  return {
    ok: true,
    config: publicConfig(cfg),
    state: agent.snapshot(),
    messages: visibleMessages(),
    sessions: store.listSessions(),
    memories: store.listMemories(80),
    events: store.listEvents(80),
    stats: store.stats(),
    now: Date.now()
  };
}

async function api(req, res, url) {
  const method = req.method || 'GET';
  const parts = url.pathname.split('/').filter(Boolean);
  if (url.pathname === '/api/health') return sendJson(res, 200, { ok: true, uptime: process.uptime() });
  if (url.pathname === '/api/bootstrap' && method === 'GET') return sendJson(res, 200, bootstrap());
  if (url.pathname === '/api/events' && method === 'GET') return events(req, res);

  if (url.pathname === '/api/tts' && method === 'GET') {
    const text = String(url.searchParams.get('text') || '').replace(/\s+/g, ' ').trim().slice(0, 1200);
    if (!text) return sendJson(res, 400, { ok: false, error: 'text is required' });
    const requested = String(url.searchParams.get('voice') || '');
    const voice = EDGE_VOICE_RE.test(requested) ? requested : 'en-GB-RyanNeural';
    let child;
    try {
      child = spawn('python', [TTS_HELPER], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    } catch (err) {
      return sendJson(res, 503, { ok: false, error: 'Neural voice unavailable: ' + err.message });
    }
    let closed = false;
    let started = false;
    let errors = '';
    let timer;
    const stop = () => {
      if (closed) return;
      closed = true;
      clearTimeout(timer);
      try { child.kill(); } catch {}
    };
    timer = setTimeout(() => { stop(); res.destroy(); }, 30000);
    child.stderr.on('data', (chunk) => { errors += chunk.toString().slice(0, 300); });
    child.on('error', (err) => {
      if (closed) return;
      closed = true;
      clearTimeout(timer);
      if (!res.headersSent) sendJson(res, 503, { ok: false, error: 'Neural voice unavailable: ' + err.message });
      else res.destroy();
    });
    child.stdout.once('data', (chunk) => {
      if (closed) return;
      started = true;
      res.writeHead(200, { 'Content-Type': 'audio/mpeg', 'Cache-Control': 'no-store', 'X-Accel-Buffering': 'no' });
      res.write(chunk);
      child.stdout.pipe(res);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (!started) {
        if (closed) return;
        closed = true;
        if (!res.headersSent) sendJson(res, 503, { ok: false, error: 'Neural voice unavailable: ' + (errors.trim() || 'edge-tts exited with code ' + code) });
        return;
      }
      if (code !== 0) res.destroy();
      closed = true;
    });
    res.on('close', stop);
    child.stdin.end(JSON.stringify({ text, voice }));
    return;
  }

  if (url.pathname === '/api/tts' && method === 'POST') {
    const body = await readJson(req);
    const text = String(body.text || '').replace(/\s+/g, ' ').trim().slice(0, 1200);
    if (!text) return sendJson(res, 400, { ok: false, error: 'text is required' });
    const requested = String(body.voice || '');
    const voice = EDGE_VOICE_RE.test(requested) ? requested : 'en-GB-RyanNeural';
    try {
      const audio = await synthesizeSpeech(text, voice);
      res.writeHead(200, {
        'Content-Type': 'audio/mpeg',
        'Content-Length': audio.length,
        'Cache-Control': 'no-store'
      });
      res.end(audio);
    } catch (err) {
      sendJson(res, 503, { ok: false, error: 'Neural voice unavailable: ' + err.message });
    }
    return;
  }

  if (url.pathname === '/api/transcribe' && method === 'POST') {
    const type = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
    if (!/^audio\//.test(type) && type !== 'application/octet-stream') {
      return sendJson(res, 415, { ok: false, error: 'Send the audio as audio/*' });
    }
    let buffer;
    try {
      buffer = await readBuffer(req, MAX_TRANSCRIBE_BYTES);
    } catch (err) {
      const tooLarge = /too large/i.test(err.message);
      return sendJson(res, tooLarge ? 413 : 400, { ok: false, error: tooLarge ? 'Audio clip is larger than 25 MB' : err.message });
    }
    if (!buffer.length) return sendJson(res, 400, { ok: false, error: 'Audio clip is empty' });
    try {
      const result = await transcribeAudio(cfg, buffer, { mimeType: type });
      return sendJson(res, 200, { ok: true, ...result });
    } catch (err) {
      return sendJson(res, 503, { ok: false, error: 'Transcription unavailable: ' + err.message });
    }
  }

  if (url.pathname === '/api/upload' && method === 'POST') {
    const name = uploadName(url.searchParams.get('name'));
    const declared = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
    let mime;
    try { mime = uploadMime(name, declared); } catch (err) { return sendJson(res, 415, { ok: false, error: err.message }); }
    let buffer;
    const limit = uploadLimit(name);
    try { buffer = await readBuffer(req, limit); } catch (err) { return sendJson(res, 413, { ok: false, error: 'File is larger than ' + Math.round(limit / (1024 * 1024)) + ' MB' }); }
    if (!buffer.length) return sendJson(res, 400, { ok: false, error: 'File is empty' });
    const root = ensureWorkspace(cfg);
    const dir = path.join(root, 'uploads');
    fs.mkdirSync(dir, { recursive: true });
    const stored = Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8) + '-' + name;
    const abs = path.join(dir, stored);
    fs.writeFileSync(abs, buffer, { flag: 'wx' });
    const rel = 'uploads/' + stored;
    try { store.addAudit({ actor: 'user', sessionId: agent.sessionId, action: 'file.upload', target: rel, status: 'ok', detail: name, data: { name, mime, size: buffer.length } }); } catch {}
    return sendJson(res, 200, { ok: true, file: { name, path: rel, mime, size: buffer.length } });
  }

  if (url.pathname === '/api/chat' && method === 'POST') {
    const body = await readJson(req);
    const text = String(body.text || '').trim();
    if (!text) return sendJson(res, 400, { ok: false, error: 'text is required' });
    if (/^\/(stop|pause)$/i.test(text)) {
      agent.stopCurrent('Stopped from the interface');
      return sendJson(res, 200, { ok: true, stopped: true });
    }
    const item = agent.enqueue(text, 'ui', { attachments: cleanAttachments(body.attachments) });
    return sendJson(res, 202, { ok: true, id: item?.id, configured: cfg.model.configured });
  }
  if (url.pathname === '/api/stop' && method === 'POST') {
    agent.stopCurrent('Stopped from the interface');
    return sendJson(res, 200, { ok: true });
  }

  if (url.pathname === '/api/session/new' && method === 'POST') {
    const body = await readJson(req).catch(() => ({}));
    const id = agent.newSession(body.title || 'New thread');
    return sendJson(res, 200, { ok: true, id, messages: visibleMessages() });
  }
  if (url.pathname === '/api/session/switch' && method === 'POST') {
    const body = await readJson(req);
    agent.switchSession(Number(body.id));
    const anchor = Number(body.anchor) || 0;
    const anchorMessage = anchor ? store.getMessage(anchor) : null;
    const messages = anchorMessage && anchorMessage.session_id === agent.sessionId
      ? store.messagesAround(agent.sessionId, anchor, 40)
      : visibleMessages();
    return sendJson(res, 200, { ok: true, id: agent.sessionId, messages });
  }

  if (url.pathname === '/api/search' && method === 'GET') {
    const q = String(url.searchParams.get('q') || '').trim();
    return sendJson(res, 200, { ok: true, query: q, results: q.length >= 2 ? store.searchMessages(q, 40) : [] });
  }

  if (parts[0] === 'api' && parts[1] === 'messages' && parts[2] && (parts[3] === 'edit' || parts[3] === 'regenerate') && method === 'POST') {
    if (agent.pumping) return sendJson(res, 409, { ok: false, error: 'Stop the current turn before editing or regenerating' });
    const message = store.getMessage(Number(parts[2]));
    if (!message || message.session_id !== agent.sessionId || message.hidden || message.role === 'tool') return sendJson(res, 404, { ok: false, error: 'Message not found in this thread' });
    if (parts[3] === 'edit') {
      if (message.role !== 'user') return sendJson(res, 400, { ok: false, error: 'Only your messages can be edited' });
      const body = await readJson(req);
      const text = String(body.text || '').trim();
      if (!text) return sendJson(res, 400, { ok: false, error: 'text is required' });
      store.deleteMessagesFrom(agent.sessionId, message.id);
      store.clearSummaryFrom(agent.sessionId, message.id);
      const item = agent.enqueue(text, 'ui', { attachments: message.attachments });
      agent.emit('conversation', { sessionId: agent.sessionId, messages: visibleMessages() });
      store.addAudit({ actor: 'user', sessionId: agent.sessionId, action: 'message.edit', target: '#' + message.id, status: 'ok', detail: text.slice(0, 300) });
      return sendJson(res, 200, { ok: true, id: item?.id, messages: visibleMessages() });
    }
    if (message.role !== 'assistant') return sendJson(res, 400, { ok: false, error: 'Only Jarvis replies can be regenerated' });
    const previous = store.previousUserMessage(agent.sessionId, message.id);
    if (!previous) return sendJson(res, 400, { ok: false, error: 'No user message to regenerate from' });
    store.deleteMessagesFrom(agent.sessionId, message.id);
    store.clearSummaryFrom(agent.sessionId, message.id);
    agent.enqueue(previous.content, 'ui', { persist: false, id: previous.id, created_at: previous.created_at, attachments: previous.attachments });
    agent.emit('conversation', { sessionId: agent.sessionId, messages: visibleMessages() });
    store.addAudit({ actor: 'user', sessionId: agent.sessionId, action: 'message.regenerate', target: '#' + message.id, status: 'ok', detail: previous.content.slice(0, 300) });
    return sendJson(res, 200, { ok: true, id: previous.id, messages: visibleMessages() });
  }

  if (url.pathname === '/api/goals' && method === 'GET') return sendJson(res, 200, { ok: true, goals: store.listGoals(50), runs: store.listRuns(null, 20) });
  if (url.pathname === '/api/goals' && method === 'POST') {
    const body = await readJson(req);
    const title = String(body.title || '').trim();
    if (!title) return sendJson(res, 400, { ok: false, error: 'title is required' });
    const goal = store.createGoal({ title, detail: String(body.detail || '') });
    store.updateGoal(goal.id, { next_wake: Date.now() });
    agent.emit('goal', store.getGoal(goal.id));
    agent.emit('state', agent.snapshot());
    if (cfg.agent.autopilot) agent.pump().catch((e) => agent.emit('log', { level: 'error', text: e.message }));
    return sendJson(res, 200, { ok: true, goal: store.getGoal(goal.id) });
  }
  if (parts[0] === 'api' && parts[1] === 'goals' && parts[2] && (method === 'PATCH' || method === 'POST')) {
    const body = await readJson(req);
    const id = Number(parts[2]);
    const patch = {};
    if (body.status) { patch.status = String(body.status); patch.next_wake = body.status === 'active' ? Date.now() : 0; }
    if (body.progress != null) patch.progress = Math.max(0, Math.min(100, Number(body.progress)));
    if (body.note != null) patch.note = String(body.note);
    if (body.title) patch.title = String(body.title);
    if (body.detail != null) patch.detail = String(body.detail);
    const goal = store.updateGoal(id, patch);
    if (!goal) return sendJson(res, 404, { ok: false, error: 'Mission not found' });
    store.addEvent('goal', 'Mission #' + id + ' → ' + goal.status);
    agent.emit('goal', goal);
    agent.emit('state', agent.snapshot());
    if (goal.status === 'active' && cfg.agent.autopilot) agent.pump().catch(() => {});
    return sendJson(res, 200, { ok: true, goal });
  }
  if (parts[0] === 'api' && parts[1] === 'goals' && parts[2] && method === 'DELETE') {
    store.deleteGoal(Number(parts[2]));
    agent.emit('state', agent.snapshot());
    return sendJson(res, 200, { ok: true });
  }
  if (parts[0] === 'api' && parts[1] === 'reminders' && parts[2] && method === 'DELETE') {
    const id = Number(parts[2]);
    if (!id || !store.cancelReminder(id)) return sendJson(res, 404, { ok: false, error: 'Pending reminder not found' });
    agent.emit('reminder', { action: 'cancelled', id, text: 'Reminder #' + id + ' cancelled' });
    agent.emit('state', agent.snapshot());
    return sendJson(res, 200, { ok: true });
  }

  if (url.pathname === '/api/automations' && method === 'GET') {
    return sendJson(res, 200, { ok: true, automations: store.listAutomations(100).map(automationOut) });
  }
  if (url.pathname === '/api/automations' && method === 'POST') {
    const body = await readJson(req);
    const name = String(body.name || '').trim().slice(0, 120);
    const prompt = String(body.prompt || '').trim();
    if (!name) return sendJson(res, 400, { ok: false, error: 'name is required' });
    if (!prompt) return sendJson(res, 400, { ok: false, error: 'prompt is required' });
    if (prompt.length > 8000) return sendJson(res, 400, { ok: false, error: 'prompt is too long (max 8000 chars)' });
    let spec;
    try { spec = normaliseAutomationInput(body.kind, body); }
    catch (err) { return sendJson(res, 400, { ok: false, error: err.message }); }
    const token = spec.kind === 'webhook' ? newWebhookToken() : '';
    const auto = store.createAutomation({ name, prompt, ...spec, token });
    const out = automationOut(auto);
    store.addEvent('automation', 'Created ' + out.kind + ' #' + out.id + ': ' + out.name);
    agent.emit('automation', { action: 'created', automation: out });
    agent.emit('state', agent.snapshot());
    agent.scheduleWake();
    return sendJson(res, 200, { ok: true, automation: out });
  }
  if (parts[0] === 'api' && parts[1] === 'automations' && parts[2] && method === 'PATCH') {
    const id = Number(parts[2]);
    const body = await readJson(req);
    if (typeof body.enabled !== 'boolean') return sendJson(res, 400, { ok: false, error: 'enabled must be true or false' });
    const auto = store.updateAutomation(id, { enabled: body.enabled ? 1 : 0 });
    if (!auto) return sendJson(res, 404, { ok: false, error: 'Automation not found' });
    const out = automationOut(auto);
    store.addEvent('automation', (out.enabled ? 'Enabled ' : 'Paused ') + '#' + out.id + ': ' + out.name);
    agent.emit('automation', { action: out.enabled ? 'enabled' : 'paused', automation: out });
    agent.emit('state', agent.snapshot());
    agent.scheduleWake();
    if (out.enabled) agent.pump().catch((e) => agent.emit('log', { level: 'error', text: e.message }));
    return sendJson(res, 200, { ok: true, automation: out });
  }
  if (parts[0] === 'api' && parts[1] === 'automations' && parts[2] && method === 'DELETE') {
    const id = Number(parts[2]);
    if (!store.deleteAutomation(id)) return sendJson(res, 404, { ok: false, error: 'Automation not found' });
    store.addEvent('automation', 'Deleted #' + id);
    agent.emit('automation', { action: 'deleted', id });
    agent.emit('state', agent.snapshot());
    agent.scheduleWake();
    return sendJson(res, 200, { ok: true });
  }

  if (url.pathname === '/api/memories' && method === 'GET') {
    const q = url.searchParams.get('q');
    return sendJson(res, 200, { ok: true, memories: q ? store.searchMemories(q, 50) : store.listMemories(200) });
  }
  if (url.pathname === '/api/memories' && method === 'POST') {
    const body = await readJson(req);
    const text = String(body.text || '').trim();
    if (!text) return sendJson(res, 400, { ok: false, error: 'text is required' });
    const id = store.addMemory(text, String(body.kind || 'fact'), String(body.tags || ''));
    return sendJson(res, 200, { ok: true, id });
  }
  if (parts[0] === 'api' && parts[1] === 'memories' && parts[2] && method === 'DELETE') {
    store.deleteMemory(Number(parts[2]));
    return sendJson(res, 200, { ok: true });
  }

  if (url.pathname === '/api/skills' && method === 'GET') return sendJson(res, 200, { ok: true, skills: listSkills() });
  if (url.pathname === '/api/skills/reload' && method === 'POST') {
    loadSkills();
    agent.emit('state', agent.snapshot());
    return sendJson(res, 200, { ok: true, skills: listSkills().map((s) => ({ name: s.name, description: s.description })) });
  }
  if (parts[0] === 'api' && parts[1] === 'skills' && parts[2] && method === 'GET') {
    const skill = getSkill(decodeURIComponent(parts[2]));
    return skill ? sendJson(res, 200, { ok: true, skill }) : sendJson(res, 404, { ok: false, error: 'Skill not found' });
  }

  if (url.pathname === '/api/mcp' && method === 'GET') return sendJson(res, 200, { ok: true, servers: agent.mcp.list() });
  if (url.pathname === '/api/mcp' && method === 'POST') {
    const body = await readJson(req);
    const name = String(body.name || '').trim();
    if (!/^[a-zA-Z0-9_-]{1,40}$/.test(name)) return sendJson(res, 400, { ok: false, error: 'name must be 1-40 chars: letters, numbers, _ or -' });
    let args = body.args;
    if (typeof args === 'string') args = args.trim() ? args.trim().split(/\s+/) : [];
    if (!Array.isArray(args)) args = [];
    if (!body.url && !body.command) return sendJson(res, 400, { ok: false, error: 'command or url is required' });
    if (body.url && !/^https?:\/\//i.test(String(body.url))) return sendJson(res, 400, { ok: false, error: 'MCP url must start with http:// or https://' });
    if (!body.url) {
      const rawCommand = String(body.command);
      const bare = rawCommand.toLowerCase().replace(/[.]((exe)|(cmd)|(bat)|(com))$/, '');
      if (/[\\/:]/.test(rawCommand) || !allowedCommands(cfg).includes(bare)) {
        return sendJson(res, 403, { ok: false, error: 'MCP command "' + rawCommand + '" must be a bare program name that is listed under Settings → Sandbox → Allowed commands.' });
      }
    }
    cfg.mcpServers[name] = body.url
      ? { url: String(body.url), headers: body.headers || {}, enabled: true }
      : { command: String(body.command), args, env: body.env || {}, enabled: true };
    saveConfig(cfg);
    try { await agent.mcp.startOne(name); } catch (err) {
      agent.emit('state', agent.snapshot());
      return sendJson(res, 200, { ok: false, error: err.message, servers: agent.mcp.list() });
    }
    agent.emit('state', agent.snapshot());
    return sendJson(res, 200, { ok: true, servers: agent.mcp.list() });
  }
  if (parts[0] === 'api' && parts[1] === 'mcp' && parts[2] && method === 'DELETE') {
    const name = decodeURIComponent(parts[2]);
    await agent.mcp.stopOne(name);
    delete cfg.mcpServers[name];
    saveConfig(cfg);
    agent.emit('state', agent.snapshot());
    return sendJson(res, 200, { ok: true, servers: agent.mcp.list() });
  }
  if (parts[0] === 'api' && parts[1] === 'mcp' && parts[2] && parts[3] === 'restart' && method === 'POST') {
    try { await agent.mcp.restartOne(decodeURIComponent(parts[2])); } catch (err) {
      return sendJson(res, 200, { ok: false, error: err.message, servers: agent.mcp.list() });
    }
    agent.emit('state', agent.snapshot());
    return sendJson(res, 200, { ok: true, servers: agent.mcp.list() });
  }

  if (url.pathname === '/api/config' && method === 'GET') return sendJson(res, 200, { ok: true, config: publicConfig(cfg) });
  if (url.pathname === '/api/config' && method === 'POST') {
    const body = await readJson(req);
    const patch = {};
    for (const key of ['name', 'user', 'model', 'agent', 'telegram', 'voice', 'safety']) {
      if (body[key] === undefined) continue;
      if (key === 'name' || key === 'user') { patch[key] = String(body[key]).slice(0, 80); continue; }
      if (!body[key] || typeof body[key] !== 'object' || Array.isArray(body[key])) return sendJson(res, 400, { ok: false, error: key + ' must be an object' });
      patch[key] = body[key];
    }
    if (patch.telegram) {
      patch.telegram = { ...patch.telegram };
      delete patch.telegram.chatId; // only /pair may set the paired chat
      delete patch.telegram.userId;
    }
    if (patch.safety) {
      try { patch.safety = sanitiseSafety(patch.safety); }
      catch (err) { return sendJson(res, 400, { ok: false, error: err.message }); }
    }
    mergeDeep(cfg, patch);
    if (patch.model) cfg.model.baseUrl = normaliseModelBase(cfg.model.baseUrl);
    saveConfig(cfg);
    if (cfg.agent.autopilot) { agent.scheduleWake(); agent.pump().catch(() => {}); }
    if (body.telegram) telegram.restart().catch(() => {});
    agent.emit('state', agent.snapshot());
    return sendJson(res, 200, { ok: true, config: publicConfig(cfg) });
  }
  if (url.pathname === '/api/secrets' && method === 'POST') {
    const body = await readJson(req);
    const writes = [
      ['modelKey', 'model_key.txt'],
      ['transcribeKey', 'transcribe_key.txt'],
      ['telegramToken', 'telegram_token.txt'],
      ['discordToken', 'discord_token.txt']
    ];
    const written = [];
    for (const [field, file] of writes) {
      const value = String(body[field] || '').trim();
      if (!value) continue;
      if (value.length < 8) return sendJson(res, 400, { ok: false, error: field + ' looks too short' });
      fs.mkdirSync(SECRETS_DIR, { recursive: true });
      fs.writeFileSync(path.join(SECRETS_DIR, file), value + '\n', { mode: 0o600 });
      written.push(field);
    }
    if (written.includes('telegramToken')) telegram.restart().catch(() => {});
    agent.emit('state', agent.snapshot());
    return sendJson(res, 200, { ok: true, written, config: publicConfig(cfg) });
  }
  if (url.pathname === '/api/telegram/test' && method === 'POST') {
    try {
      const result = await telegram.send('✅ Jarvis Telegram bridge is working. Reply here to talk to me.');
      return sendJson(res, 200, { ok: true, result });
    } catch (err) {
      return sendJson(res, 200, { ok: false, error: err.message });
    }
  }

  if (url.pathname === '/api/approvals' && method === 'GET') return sendJson(res, 200, { ok: true, approvals: listApprovals(), grants: approvalGrants(), deferred: agent.deferredList() });
  if (url.pathname === '/api/approvals/history' && method === 'GET') {
    const limit = Math.min(500, Math.max(1, Number(url.searchParams.get('limit')) || 100));
    return sendJson(res, 200, { ok: true, history: store.listApprovalHistory(limit) });
  }
  if (url.pathname === '/api/approvals/grants' && method === 'GET') return sendJson(res, 200, { ok: true, ...approvalGrants() });
  if (url.pathname === '/api/approvals/grants' && method === 'DELETE') {
    clearApprovalGrants();
    store.addAudit({ actor: 'user', action: 'approval.grants_cleared', target: 'approvals', status: 'ok' });
    return sendJson(res, 200, { ok: true, ...approvalGrants() });
  }
  if (parts[0] === 'api' && parts[1] === 'approvals' && parts[2] && (parts[3] === 'approve' || parts[3] === 'deny') && method === 'POST') {
    const body = await readJson(req).catch(() => ({}));
    const decision = parts[3] === 'deny' ? 'deny' : (['once', 'session', 'always'].includes(body.scope) ? body.scope : 'once');
    const id = Number(parts[2]);
    if (agent.resolveApprovalRequest(id, decision, 'interface')) return sendJson(res, 200, { ok: true, decision });
    const found = resolveApproval(id, decision, 'interface');
    return found ? sendJson(res, 200, { ok: true, decision }) : sendJson(res, 404, { ok: false, error: 'No pending approval with that id' });
  }
  if (parts[0] === 'api' && parts[1] === 'approvals' && parts[2] && parts[3] === 'answer' && method === 'POST') {
    const body = await readJson(req);
    const answer = String(body.answer ?? '').replace(/\0/g, '').trim().slice(0, 4000);
    if (!answer) return sendJson(res, 400, { ok: false, error: 'answer is required' });
    const found = answerQuestion(Number(parts[2]), answer, 'interface');
    return found ? sendJson(res, 200, { ok: true }) : sendJson(res, 404, { ok: false, error: 'No pending question with that id' });
  }

  if (url.pathname === '/api/audit' && method === 'GET') {
    const limit = Math.min(1000, Math.max(1, Number(url.searchParams.get('limit')) || 250));
    return sendJson(res, 200, { ok: true, audit: store.listAudit(limit) });
  }
  if (url.pathname === '/api/spend' && method === 'GET') {
    const limit = Math.min(500, Math.max(1, Number(url.searchParams.get('limit')) || 100));
    const goalId = Number(url.searchParams.get('goalId')) || null;
    return sendJson(res, 200, { ok: true, spend: store.listSpend(limit, goalId), totals: store.spendTotals(goalId) });
  }
  if (url.pathname === '/api/checkpoints' && method === 'GET') {
    return sendJson(res, 200, { ok: true, checkpoints: store.listCheckpoints(100) });
  }
  if (parts[0] === 'api' && parts[1] === 'checkpoints' && parts[2] && method === 'GET') {
    const cp = store.getCheckpoint(Number(parts[2]));
    if (!cp) return sendJson(res, 404, { ok: false, error: 'Checkpoint not found' });
    return sendJson(res, 200, { ok: true, checkpoint: { ...cp, diff: checkpointDiff(cp.before, cp.after) } });
  }
  if (parts[0] === 'api' && parts[1] === 'checkpoints' && parts[2] && parts[3] === 'undo' && method === 'POST') {
    try {
      const result = undoCheckpoint(Number(parts[2]), cfg, { sessionId: agent.sessionId });
      return sendJson(res, 200, { ok: true, ...result });
    } catch (err) {
      return sendJson(res, 409, { ok: false, error: err.message });
    }
  }

  if (url.pathname === '/api/backup' && method === 'GET') {
    const name = 'jarvis-backup-' + new Date().toISOString().replace(/[:.]/g, '-') + '.db';
    const file = path.join(DATA_DIR, name);
    try {
      store.backupDatabase(file);
      const data = fs.readFileSync(file);
      store.addAudit({ actor: 'user', action: 'data.backup', target: name, status: 'ok', detail: data.length + ' bytes' });
      res.writeHead(200, { ...SEC_HEADERS, 'Content-Type': 'application/vnd.sqlite3', 'Content-Disposition': 'attachment; filename="' + name + '"', 'Content-Length': data.length, 'Cache-Control': 'no-store' });
      return res.end(data);
    } catch (err) {
      return sendJson(res, 500, { ok: false, error: 'Backup failed: ' + err.message });
    } finally {
      try { fs.rmSync(file, { force: true }); } catch {}
    }
  }
  if (url.pathname === '/api/export' && method === 'GET') {
    const name = 'jarvis-export-' + new Date().toISOString().slice(0, 10) + '.json';
    const payload = { ...store.exportData(), config: publicConfig(cfg) };
    const data = Buffer.from(JSON.stringify(payload, null, 2));
    store.addAudit({ actor: 'user', action: 'data.export', target: name, status: 'ok', detail: data.length + ' bytes' });
    res.writeHead(200, { ...SEC_HEADERS, 'Content-Type': 'application/json; charset=utf-8', 'Content-Disposition': 'attachment; filename="' + name + '"', 'Content-Length': data.length, 'Cache-Control': 'no-store' });
    return res.end(data);
  }
  if (url.pathname === '/api/restore' && method === 'POST') {
    if (agent.pumping) return sendJson(res, 409, { ok: false, error: 'Stop the current turn before restoring a backup' });
    let buf;
    try { buf = await readBuffer(req, 100 * 1024 * 1024); }
    catch (err) { return sendJson(res, 413, { ok: false, error: err.message }); }
    if (!buf.length) return sendJson(res, 400, { ok: false, error: 'Upload a SQLite backup file' });
    const tmp = path.join(DATA_DIR, 'restore-upload-' + process.pid + '-' + Date.now() + '.db');
    try {
      fs.writeFileSync(tmp, buf);
      const result = store.restoreDatabase(tmp);
      agent.sessionId = store.activeSession();
      store.addAudit({ actor: 'user', action: 'data.restore', target: 'jarvis.db', status: 'ok', detail: 'Restored ' + buf.length + ' bytes; previous database at ' + path.basename(result.safety) });
      agent.emit('session', { id: agent.sessionId });
      agent.emit('state', agent.snapshot());
      agent.emit('log', { level: 'warn', text: 'Database restored from backup. Restart Jarvis to be safe.' });
      return sendJson(res, 200, { ok: true, sessionId: agent.sessionId, safety: path.basename(result.safety) });
    } catch (err) {
      return sendJson(res, 400, { ok: false, error: 'Restore failed: ' + err.message });
    } finally {
      try { fs.rmSync(tmp, { force: true }); } catch {}
    }
  }

  if (url.pathname === '/api/events/history' && method === 'GET') return sendJson(res, 200, { ok: true, events: store.listEvents(200) });

  return sendJson(res, 404, { ok: false, error: 'Unknown API route' });
}

function events(req, res) {
  res.writeHead(200, {
    ...SEC_HEADERS,
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no'
  });
  res.write('retry: 2000\n\n');
  const onEvent = (event) => {
    try { res.write('data: ' + JSON.stringify(event) + '\n\n'); } catch {}
  };
  bus.on('event', onEvent);
  const ping = setInterval(() => { try { res.write(': ping\n\n'); } catch {} }, 15000);
  const cleanup = () => { clearInterval(ping); bus.off('event', onEvent); };
  req.on('close', cleanup);
  res.on('close', cleanup);
  onEvent({ type: 'state', at: Date.now(), ...agent.snapshot() });
}

function serveStatic(req, res, url) {
  let rel;
  try { rel = decodeURIComponent(url.pathname); } catch { return sendText(res, 400, 'Bad request'); }
  if (rel.includes('\0')) return sendText(res, 400, 'Bad request');
  if (rel === '/' || rel === '') rel = '/index.html';
  const root = path.resolve(WEB_DIR);
  const file = path.resolve(root, '.' + path.normalize(rel));
  if (!file.startsWith(root + path.sep) || !fs.existsSync(file) || !fs.statSync(file).isFile()) {
    return sendText(res, 404, 'Not found');
  }
  const ext = path.extname(file).toLowerCase();
  res.writeHead(200, { ...SEC_HEADERS, 'Content-Type': MIME[ext] || 'application/octet-stream', 'Cache-Control': 'no-store' });
  fs.createReadStream(file).pipe(res);
}

const UNAUTHORIZED_PAGE = '<!doctype html><meta charset="utf-8"><title>Jarvis</title><body style="font-family:system-ui;background:#04070c;color:#dceaf2;padding:3rem"><h2>Sign in required</h2><p>Open the sign-in link printed in the Jarvis console window (it looks like <code>http://127.0.0.1:8787/?token=…</code>), or read <code>data/api_token.txt</code>.</p></body>';

const server = http.createServer(async (req, res) => {
  let url;
  try { url = new URL(req.url || '/', 'http://localhost'); }
  catch { return sendJson(res, 400, { ok: false, error: 'Bad request' }); }
  try {
    const problem = originProblem(req, url, allowedHostSet(cfg, Number(cfg.server.port) || 8787));
    if (problem) return sendJson(res, problem.status, { ok: false, error: problem.error });
    if (url.pathname.startsWith('/hook/')) return await handleWebhook(req, res, url);
    if (url.pathname !== '/api/health') {
      const link = url.searchParams.get('token');
      if (!url.pathname.startsWith('/api/') && link !== null) {
        if (!linkTokenOk(link, API_TOKEN)) return sendText(res, 403, 'Invalid token');
        res.writeHead(302, { ...SEC_HEADERS, Location: '/', 'Set-Cookie': sessionCookie(API_TOKEN), 'Cache-Control': 'no-store' });
        return res.end();
      }
      if (!tokenOk(req, API_TOKEN)) {
        if (url.pathname.startsWith('/api/')) return sendJson(res, 401, { ok: false, error: 'Unauthorized. Open the sign-in link printed in the Jarvis console.' });
        return sendText(res, 401, UNAUTHORIZED_PAGE, 'text/html; charset=utf-8');
      }
    }
    if (url.pathname.startsWith('/api/')) return await api(req, res, url);
    return serveStatic(req, res, url);
  } catch (err) {
    console.error('[http]', err);
    if (!res.headersSent) sendJson(res, 500, { ok: false, error: err.message });
    else res.end();
  }
});

agent.start();
telegram.start();

const port = Number(cfg.server.port) || 8787;
const host = cfg.server.host || '127.0.0.1';
server.listen(port, host, () => {
  console.log('');
  console.log('  JARVIS  ·  http://' + host + ':' + port);
  const shown = ['0.0.0.0', '::'].includes(host) ? '127.0.0.1' : (host.includes(':') ? '[' + host + ']' : host);
  console.log('  sign in (first visit per browser): http://' + shown + ':' + port + '/?token=' + API_TOKEN);
  console.log('  workspace: ' + workspaceDir(cfg));
  console.log('  model: ' + cfg.model.model + ' @ ' + cfg.model.baseUrl + (publicConfig(cfg).model.configured ? '' : '  (no API key yet)'));
  console.log('  telegram: ' + telegram.status().state + (cfg.telegram.chatId ? ' · paired' : ' · not paired'));
  console.log('');
});

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    console.log('\nShutting down...');
    agent.stop();
    telegram.stop().catch(() => {});
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 1500).unref();
  });
}
