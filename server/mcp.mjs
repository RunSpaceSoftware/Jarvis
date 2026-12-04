import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { ROOT, SECRETS_DIR } from './config.mjs';
import { googleAccessToken, googleConnected } from './google-token.mjs';

const PROTOCOL = '2024-11-05';

const VAR_RE = /\$\{([A-Z0-9_]+)\}/g;

function secretFor(name) {
 const file = path.join(SECRETS_DIR, name.toLowerCase() + '.txt');
 if (!fs.existsSync(file)) return '';
 try { return fs.readFileSync(file, 'utf8').trim(); } catch { return ''; }
}

// Fills ${NAME} with a secret file (secrets/name.txt) or an environment variable.
export function resolveVars(input, missing = new Set()) {
 if (typeof input === 'string') {
  return input.replace(VAR_RE, (_, name) => {
   const value = process.env[name] || secretFor(name);
   if (!value) { missing.add(name); return ''; }
   return value;
  });
 }
 if (Array.isArray(input)) return input.map((v) => resolveVars(v, missing));
 if (input && typeof input === 'object') {
  const out = {};
  for (const [k, v] of Object.entries(input)) out[k] = resolveVars(v, missing);
  return out;
 }
 return input;
}

function needsAuth(message) {
 const err = new Error(message);
 err.code = 'NEEDS_AUTH';
 return err;
}

const NET_RE = /fetch failed|ECONNRESET|ETIMEDOUT|EAI_AGAIN|socket/i;

async function fetchRetry(url, opts, tries = 3) {
 for (let i = 1; ; i++) {
  try { return await fetch(url, opts); } catch (err) {
 if (i >= tries || !NET_RE.test(String(err?.message) + String(err?.cause?.code))) {
 if (/^fetch failed$/.test(String(err?.message))) throw new Error('fetch failed (' + (err?.cause?.code || err?.cause?.errno || 'network') + ')');
 throw err;
 }
   await new Promise((r) => setTimeout(r, 250 * i));
  }
 }
}

function withTimeout(promise, ms, label) {
  let timer;
  return Promise.race([
    promise.finally(() => clearTimeout(timer)),
    new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(label + ' timed out after ' + ms + 'ms')), ms); })
  ]);
}

class StdioClient {
  constructor(name, conf) {
    this.name = name;
    this.conf = conf;
    this.proc = null;
    this.nextId = 1;
    this.pending = new Map();
    this.buffer = '';
    this.tools = [];
  }

  async start() {
    const args = Array.isArray(this.conf.args) ? this.conf.args : [];
    this.proc = spawn(this.conf.command, args, {
      cwd: this.conf.cwd ? this.conf.cwd : ROOT,
      env: { ...process.env, ...(this.conf.env || {}) },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      shell: process.platform === 'win32'
    });
    this.proc.stdout.setEncoding('utf8');
    this.proc.stdout.on('data', (chunk) => this.onData(chunk));
    this.proc.stderr.setEncoding('utf8');
    this.proc.stderr.on('data', (chunk) => {
      const line = chunk.trim();
      if (line) this.conf.onLog?.(this.name, line.slice(0, 400));
    });
    this.proc.on('exit', (code) => this.onExit(code));
    await withTimeout(this.request('initialize', {
      protocolVersion: PROTOCOL,
      capabilities: { roots: { listChanged: false } },
      clientInfo: { name: 'jarvis', version: '1.0.0' }
    }), 25000, 'MCP initialize');
    this.notify('notifications/initialized', {});
    const listed = await withTimeout(this.request('tools/list', {}), 20000, 'MCP tools/list');
    this.tools = listed.tools || [];
  }

  onData(chunk) {
    this.buffer += chunk;
    let idx;
    while ((idx = this.buffer.indexOf('\n')) !== -1) {
      const line = this.buffer.slice(0, idx).trim();
      this.buffer = this.buffer.slice(idx + 1);
      if (!line) continue;
      let msg;
      try { msg = JSON.parse(line); } catch { continue; }
      this.onMessage(msg);
    }
  }

  onMessage(msg) {
    if (msg.id != null && (msg.result !== undefined || msg.error !== undefined)) {
      const pending = this.pending.get(msg.id);
      if (!pending) return;
      this.pending.delete(msg.id);
      if (msg.error) pending.reject(new Error(msg.error.message || 'MCP error'));
      else pending.resolve(msg.result);
      return;
    }
    if (msg.id != null && msg.method) {
      // Server-initiated request we do not support; answer politely so it does not hang.
      this.write({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'Not supported by Jarvis' } });
    }
  }

  onExit(code) {
    for (const [, p] of this.pending) p.reject(new Error('MCP server ' + this.name + ' exited (' + code + ')'));
    this.pending.clear();
    this.conf.onExit?.(this.name, code);
  }

  write(obj) {
    if (!this.proc || this.proc.killed) throw new Error('MCP server ' + this.name + ' is not running');
    this.proc.stdin.write(JSON.stringify(obj) + '\n');
  }

  request(method, params, timeoutMs = 30000) {
    const id = this.nextId++;
    const p = new Promise((resolve, reject) => this.pending.set(id, { resolve, reject }));
    try { this.write({ jsonrpc: '2.0', id, method, params }); }
    catch (err) { this.pending.delete(id); return Promise.reject(err); }
    return withTimeout(p, timeoutMs, 'MCP ' + method);
  }

  notify(method, params) {
    this.write({ jsonrpc: '2.0', method, params });
  }

  async callTool(tool, args) {
    return this.request('tools/call', { name: tool, arguments: args || {} }, this.conf.timeoutMs || 120000);
  }

  close() {
    try { this.proc?.kill(); } catch {}
  }
}

class HttpClient {
  constructor(name, conf) {
    this.name = name;
    this.conf = conf;
    this.url = conf.url;
    this.sessionId = null;
    this.nextId = 1;
    this.tools = [];
  }

 async headers() {
 const h = { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', ...(this.conf.headers || {}) };
 if (this.conf.getHeaders) Object.assign(h, await this.conf.getHeaders());
 if (this.sessionId) h['mcp-session-id'] = this.sessionId;
 return h;
 }

 async post(body) {
 const res = await fetchRetry(this.url, { method: 'POST', headers: await this.headers(), body: JSON.stringify(body) }, this.conf.retries || 3);
 const sid = res.headers.get('mcp-session-id');
 if (sid) this.sessionId = sid;
 if (res.status === 202 || res.status === 204) return null;
 const text = await res.text();
 const ct = res.headers.get('content-type') || '';
 let msg = null;
 if (text.trim()) {
 if (ct.includes('text/event-stream')) {
 for (const block of text.split('\n\n')) {
 if (msg) break;
 for (const line of block.split('\n')) {
 if (!line.startsWith('data:')) continue;
 try { const m = JSON.parse(line.slice(5).trim()); if (m.id === body.id) { msg = m; break; } } catch {}
 }
 }
 } else {
 try { msg = JSON.parse(text); } catch {}
 }
 }
 if (!res.ok) {
 // Google Workspace MCP answers some valid JSON-RPC results with HTTP 403; trust the payload, not the status.
 if (msg && (msg.result !== undefined || msg.error)) {
 this.conf.onLog?.(this.name, 'HTTP ' + res.status + ' answered ' + (body.method || 'request') + '; using the JSON-RPC payload');
 return msg;
 }
 throw new Error('MCP HTTP ' + res.status + ': ' + text.slice(0, 300));
 }
 return msg;
 }

  async request(method, params) {
    const id = this.nextId++;
    const msg = await withTimeout(this.post({ jsonrpc: '2.0', id, method, params }), 30000, 'MCP ' + method);
    if (!msg) throw new Error('MCP HTTP returned no response for ' + method);
    if (msg.error) throw new Error(msg.error.message || 'MCP error');
    return msg.result || {};
  }

  async start() {
    await this.request('initialize', {
      protocolVersion: PROTOCOL,
      capabilities: {},
      clientInfo: { name: 'jarvis', version: '1.0.0' }
    });
    await this.post({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} });
    const listed = await this.request('tools/list', {});
    this.tools = listed.tools || [];
  }

  async callTool(tool, args) {
    return this.request('tools/call', { name: tool, arguments: args || {} });
  }

  close() {}
}

export class McpManager {
  constructor(cfg, emit) {
    this.cfg = cfg;
    this.emit = emit || (() => {});
    this.clients = new Map();
    this.status = new Map();
    this.toolMap = new Map();
 this.starting = new Map();
 this.lastRevive = new Map();
  }

 confFor(name) {
 const raw = this.cfg.mcpServers?.[name];
 if (!raw) return null;
 if (raw.google && !googleConnected()) throw needsAuth('Google account not connected. Run npm run google-auth.');
 const missing = new Set();
 const resolved = resolveVars({ command: raw.command, args: raw.args, env: raw.env, url: raw.url, headers: raw.headers }, missing);
 if (missing.size) {
 const varName = [...missing][0];
 throw needsAuth('Missing ' + [...missing].join(', ') + '. Save secrets/' + varName.toLowerCase() + '.txt or set the ' + varName + ' environment variable.');
 }
 const conf = {
 ...raw,
 ...resolved,
 onLog: (n, line) => this.emit('log', { level: 'mcp', text: n + ': ' + line }),
 onExit: (n, code) => {
 this.status.set(n, { name: n, state: 'stopped', error: 'exited ' + code, tools: 0 });
 this.emit('mcp', this.list());
 }
 };
if (raw.google) { conf.retries = 5; conf.getHeaders = async () => ({ Authorization: 'Bearer ' + await googleAccessToken() }); }
 return conf;
 }

 // A configured server that failed to start is revived on demand, at most once every 30s.
 nameForTool(fullName) {
 const rest = String(fullName).replace(/^mcp__/, '');
 for (const name of [...new Set([...Object.keys(this.cfg.mcpServers || {}), ...this.clients.keys()])].sort((a, b) => b.length - a.length)) {
 if (rest.startsWith(name + '__')) return name;
 }
 return null;
 }

 toolHint(fullName) {
 const server = this.nameForTool(fullName);
 const client = server && this.clients.get(server);
 if (!client) return '';
 const names = (client.tools || []).map((t) => t.name);
 const near = names.filter((n) => n.split('_')[0] === String(fullName).split('__').pop().split('_')[0]);
 const shown = (near.length ? near : names).slice(0, 12);
 return shown.length ? '. ' + server + ' has: ' + shown.join(', ') + (names.length > shown.length ? ', …' : '') : '';
 }

 async ensure(name, force = false) {
 if (this.clients.has(name)) return this.clients.get(name);
 const raw = this.cfg.mcpServers?.[name];
 if (!raw || raw.enabled === false) return null;
 if (!force && Date.now() - (this.lastRevive.get(name) || 0) < 30000) return null;
 this.lastRevive.set(name, Date.now());
 try { return await this.startOne(name); } catch { return null; }
 }

 async startOne(name) {
 if (this.starting.has(name)) return this.starting.get(name);
 let p;
 p = this.startNow(name).finally(() => { if (this.starting.get(name) === p) this.starting.delete(name); });
 this.starting.set(name, p);
 return p;
 }

 async startNow(name) {
 await this.stopOne(name);
 this.status.set(name, { name, state: 'starting', tools: 0 });
 this.emit('mcp', this.list());
 let client;
 try {
 const conf = this.confFor(name);
 if (!conf) throw new Error('Unknown MCP server: ' + name);
 client = conf.url ? new HttpClient(name, conf) : new StdioClient(name, conf);
 await client.start();
 this.clients.set(name, client);
 this.status.set(name, { name, state: 'ready', tools: (client.tools || []).length, transport: conf.url ? 'http' : 'stdio' });
 this.rebuildToolMap();
 this.emit('mcp', this.list());
 return client;
 } catch (err) {
 try { client?.close(); } catch {}
 const state = err.code === 'NEEDS_AUTH' ? 'needs_auth' : 'error';
 this.status.set(name, { name, state, tools: 0, error: err.message });
 this.emit('mcp', this.list());
 throw err;
 }
 }

  async stopOne(name) {
    const client = this.clients.get(name);
    if (client) { try { client.close(); } catch {} }
    this.clients.delete(name);
    this.status.set(name, { name, state: 'stopped', tools: 0 });
    this.rebuildToolMap();
  }

 async startAll() {
 // Google endpoints reset TLS when several handshakes race, so their servers go one at a time.
 const serial = [];
 for (const [name, conf] of Object.entries(this.cfg.mcpServers || {})) {
 if (conf.enabled === false) { this.status.set(name, { name, state: 'disabled', tools: 0 }); continue; }
 if (conf.google) { serial.push(this.startOne(name).catch((err) => { if (err.code !== 'NEEDS_AUTH') this.emit('log', { level: 'error', text: 'MCP ' + name + ': ' + err.message }); })); continue; }
 this.startOne(name).catch((err) => { if (err.code !== 'NEEDS_AUTH') this.emit('log', { level: 'error', text: 'MCP ' + name + ': ' + err.message }); });
 }
 for (const p of serial) await p;
 }

  async restartAll() {
    for (const name of this.clients.keys()) await this.stopOne(name);
    await this.startAll();
  }

  async restartOne(name) {
    await this.startOne(name);
    return this.list().find((s) => s.name === name);
  }

  rebuildToolMap() {
    this.toolMap.clear();
    for (const [server, client] of this.clients) {
      for (const tool of client.tools || []) {
        const full = 'mcp__' + server + '__' + tool.name;
 this.toolMap.set(full, { server, tool: tool.name, readOnly: tool.annotations?.readOnlyHint === true });
      }
    }
  }

  toolDefs() {
    const defs = [];
 for (const [name, conf] of Object.entries(this.cfg.mcpServers || {})) {
 if (conf.enabled !== false && !this.clients.has(name)) this.ensure(name).catch(() => {});
 }
    for (const [server, client] of this.clients) {
      for (const tool of client.tools || []) {
        const full = 'mcp__' + server + '__' + tool.name;
 this.toolMap.set(full, { server, tool: tool.name, readOnly: tool.annotations?.readOnlyHint === true });
        defs.push({
          type: 'function',
          function: {
            name: full,
            description: '[' + server + ' MCP] ' + (tool.description || tool.name).slice(0, 500),
            parameters: tool.inputSchema || { type: 'object', properties: {} }
          }
        });
      }
    }
    return defs;
  }

  has(fullName) { return this.toolMap.has(fullName); }

 info(fullName) {
 const entry = this.toolMap.get(fullName);
 return entry ? { server: entry.server, tool: entry.tool, readOnly: entry.readOnly === true } : null;
 }

  async call(fullName, args) {
 let entry = this.toolMap.get(fullName);
 if (!entry) {
 const server = this.nameForTool(fullName);
 if (server) { await this.ensure(server, true); entry = this.toolMap.get(fullName); }
 }
 if (!entry) throw new Error('Unknown MCP tool: ' + fullName + this.toolHint(fullName));
    const client = this.clients.get(entry.server);
    if (!client) throw new Error('MCP server not running: ' + entry.server);
    const result = await client.callTool(entry.tool, args);
    const content = result?.content || [];
    const text = content.map((c) => (c.type === 'text' ? c.text : c.type === 'image' ? '[image ' + (c.mimeType || '') + ']' : '[' + c.type + ']')).join('\n');
    if (result?.isError) throw new Error(text || 'MCP tool failed');
    return text || '(no output)';
  }

  list() {
    return Object.keys(this.cfg.mcpServers || {}).map((name) => this.status.get(name) || { name, state: 'idle', tools: 0 });
  }
}