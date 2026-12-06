import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { requireApproval, askUser } from './approvals.mjs';
import { safeFetchText } from './netguard.mjs';
import { SECRETS_DIR, ensureWorkspace } from './config.mjs';
import * as store from './store.mjs';
import { getSkill, listSkills } from './skills.mjs';

// Tool output that comes from outside the machine: such turns can create untrusted memories.
export const UNTRUSTED_TOOLS = new Set(['web_fetch', 'web_search', 'browser', 'desktop', 'read_document', 'see_image', 'see_video', 'http_request']);



export function parseTags(raw) {
  try { const v = JSON.parse(raw || '[]'); return Array.isArray(v) ? v : []; } catch { return []; }
}
import { browserTool } from './browser.mjs';
import { desktopTool } from './desktop.mjs';
import { readDocument } from './docs.mjs';
import { seeImage, seeVideo } from './vision.mjs';
import { gitTool } from './git.mjs';
import { httpTool } from './http.mjs';
import { normaliseAutomationInput, newWebhookToken, describeAutomation } from './automations.mjs';

// MCP tools that can change outside state pause for approval unless the server marks them read-only.
const MCP_WRITE_RE = /(^|__)(add|accept|approve|archive|assign|close|comment|create|delete|dismiss|edit|fork|forward|label|lock|merge|move|pin|push|reopen|reply|rename|restore|run|send|set|share|star|submit|transfer|trigger|trash|unlock|unpin|unstar|update|upload|write)(_|$)/i;

const MAX_OUT = 20000;
const SKIP_DIRS = new Set(['.git', 'node_modules', 'secrets', '.diag', 'dist', 'build', '__pycache__', '.venv']);

export function truncate(text, max = MAX_OUT) {
  const s = String(text ?? '');
  return s.length > max ? s.slice(0, max) + '\n...[truncated ' + (s.length - max) + ' chars]' : s;
}

function repeatLabel(sec) {
  if (sec >= 86400 && sec % 86400 === 0) return (sec / 86400) + 'd';
  if (sec >= 3600 && sec % 3600 === 0) return (sec / 3600) + 'h';
  return Math.round(sec / 60) + 'm';
}

function inside(base, target) {
  const rel = path.relative(base, target);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function nearestExisting(p) {
  let cur = p;
  while (!fs.existsSync(cur)) {
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return cur;
}

function resolveSafe(p, cfg, forWrite = false) {
  if (!p || typeof p !== 'string') throw new Error('A path is required');
  const ws = ensureWorkspace(cfg);
  const realWs = fs.realpathSync(ws);
  const abs = path.isAbsolute(p) ? path.normalize(p) : path.resolve(ws, p);
  if (!inside(ws, abs)) throw new Error('Path is outside the workspace: ' + p);
  const realTarget = fs.existsSync(abs) ? fs.realpathSync(abs) : fs.realpathSync(nearestExisting(abs));
  if (!inside(realWs, realTarget)) throw new Error('Path escapes the workspace through a link: ' + p);
  if (cfg.safety.blockSecrets && inside(fs.existsSync(SECRETS_DIR) ? fs.realpathSync(SECRETS_DIR) : SECRETS_DIR, realTarget)) {
    throw new Error('Access to secrets/ is blocked for the agent. Ask the user instead.');
  }
  const rel = path.relative(realWs, realTarget);
  if (forWrite && (rel === '.git' || rel.startsWith('.git' + path.sep))) throw new Error('Refusing to write into .git');
  return abs;
}

function globToRegExp(glob) {
  let out = '^';
  const s = String(glob).replace(/\\/g, '/');
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === '*') {
      if (s[i + 1] === '*') { out += '.*'; i++; if (s[i + 1] === '/') i++; }
      else out += '[^/]*';
    } else if (c === '?') out += '[^/]';
    else if ('\\^$+()[]{}|.'.includes(c)) out += '\\' + c;
    else out += c;
  }
  return new RegExp(out + '$', 'i');
}

function walkFiles(dir, out, limit, depth = 0) {
  if (out.length >= limit || depth > 14) return;
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
  for (const entry of entries) {
    if (out.length >= limit) return;
    if (entry.name.startsWith('.') && entry.name !== '.jarvis') continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue;
      walkFiles(full, out, limit, depth + 1);
    } else if (entry.isFile()) {
      out.push(full);
    }
  }
}

function decodeEntities(s) {
  const named = { amp: '&', lt: '<', gt: '>', quot: '\"', '#39': "'", apos: "'", nbsp: ' ' };
  return String(s)
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCharCode(parseInt(n, 16)))
    .replace(/&([a-z#0-9]+);/gi, (m, n) => named[n.toLowerCase()] ?? m);
}

export function stripHtml(html) {
  return decodeEntities(String(html)
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, ' ')
    .replace(/<(br|\/p|\/div|\/li|\/h[1-6]|\/tr)[^>]*>/gi, '\n')
    .replace(/<[^>]+>/g, ' '))
    .replace(/[ \t\f\v]+/g, ' ')
    .replace(/\n\s*\n\s*\n+/g, '\n\n')
    .trim();
}

const FETCH_HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36',
  'Accept': 'text/html,application/xhtml+xml,application/json,text/plain;q=0.9,*/*;q=0.8',
  'Accept-Language': 'en-US,en;q=0.8'
};

async function fetchText(url, signal, timeoutMs = 25000) {
  const res = await fetch(url, {
    redirect: 'follow',
    signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs),
    headers: FETCH_HEADERS
  });
  const text = await res.text();
  return { res, text };
}

async function jinaSearch(query, signal) {
  // A VPN can make DuckDuckGo answer with a bot challenge. Jina's reader
  // fetches the same HTML from a different egress and returns it as markdown.
  const url = 'https://r.jina.ai/http://duckduckgo.com/html/?q=' + encodeURIComponent(query);
  const { res, text } = await fetchText(url, signal, 30000);
  if (!res.ok) return [];
  const results = [];
  const seen = new Set();
  const heads = [...text.matchAll(/^## \[(.+?)\]\((https?:\/\/[^\s)]+)\)/gm)];
  for (let i = 0; i < heads.length; i++) {
    const m = heads[i];
    let href = decodeEntities(m[2]);
    const uddg = href.match(/[?&]uddg=([^&]+)/);
    if (uddg) { try { href = decodeURIComponent(uddg[1]); } catch {} }
    if (href.startsWith('//')) href = 'https:' + href;
    if (!/^https?:/i.test(href) || seen.has(href)) continue;
    const end = i + 1 < heads.length ? heads[i + 1].index : text.length;
    const block = text.slice(m.index + m[0].length, end);
    const snippet = [...block.matchAll(/^\[([^\]\n]{20,})\]\([^)\n]+\)$/gm)]
      .map((x) => x[1].replace(/\*\*/g, ' ').replace(/\s+/g, ' ').trim())
      .filter((x) => /\s/.test(x) && !x.startsWith('www.'))
      .sort((a, b) => b.length - a.length)[0] || '';
    seen.add(href);
    results.push({ title: m[1].replace(/\*\*/g, ' ').replace(/\s+/g, ' ').trim(), url: href, snippet });
  }
  return results.slice(0, 8);
}

async function wikiSearch(query, signal) {
  // Last-resort index when both DuckDuckGo endpoints and the reader proxy fail.
  const url = 'https://en.wikipedia.org/w/rest.php/v1/search/page?q=' + encodeURIComponent(query) + '&limit=5';
  const { res, text } = await safeFetchText(url, { signal, timeoutMs: 20000, headers: { ...FETCH_HEADERS, 'User-Agent': 'Jarvis/1.0 (local research assistant)' } });
  if (!res.ok) return [];
  const data = JSON.parse(text);
  return (data.pages || []).map((p) => ({
    title: p.title,
    url: 'https://en.wikipedia.org/wiki/' + encodeURIComponent(p.key),
    snippet: stripHtml(p.excerpt || p.description || '').replace(/\s+/g, ' ').trim()
  })).filter((r) => r.title && r.url);
}

async function webSearch(query, signal) {
  const q = encodeURIComponent(query);
  let html = '';
  let results = [];
  try {
    const lite = await fetchText('https://lite.duckduckgo.com/lite/?q=' + q, signal);
    html = lite.text;
    const anchors = [...html.matchAll(/<a\s+([^>]*class=['\"][^'\"]*result-link[^'\"]*['\"][^>]*)>([\s\S]*?)<\/a>/gi)];
    const snippets = [...html.matchAll(/<td[^>]*class=['\"][^'\"]*result-snippet[^'\"]*['\"][^>]*>([\s\S]*?)<\/td>/gi)]
      .map((m) => stripHtml(m[1]).replace(/\s+/g, ' ').trim());
    results = anchors.map((m, i) => {
      const hrefMatch = m[1].match(/href=['\"]([^'\"]+)['\"]/i);
      let href = hrefMatch ? decodeEntities(hrefMatch[1]) : '';
      const uddg = href.match(/[?&]uddg=([^&]+)/);
      if (uddg) { try { href = decodeURIComponent(uddg[1]); } catch {} }
      if (href.startsWith('//')) href = 'https:' + href;
      return { title: stripHtml(m[2]).trim(), url: href, snippet: snippets[i] || '' };
    }).filter((r) => r.title && /^https?:/.test(r.url));
  } catch {}
  if (!results.length) {
    try {
      const fallback = await fetchText('https://html.duckduckgo.com/html/?q=' + q, signal);
      const blocks = [...fallback.text.matchAll(/<a[^>]*class=['\"][^'\"]*result__a[^'\"]*['\"][^>]*href=['\"]([^'\"]+)['\"][^>]*>([\s\S]*?)<\/a>/gi)];
      results = blocks.map((m) => {
        let href = decodeEntities(m[1]);
        const uddg = href.match(/[?&]uddg=([^&]+)/);
        if (uddg) { try { href = decodeURIComponent(uddg[1]); } catch {} }
        if (href.startsWith('//')) href = 'https:' + href;
        return { title: stripHtml(m[2]).trim(), url: href, snippet: '' };
      }).filter((r) => r.title && /^https?:/.test(r.url));
    } catch {}
  }
  if (!results.length) {
    try { results = await jinaSearch(query, signal); } catch {}
  }
  if (!results.length) {
    try { results = await wikiSearch(query, signal); } catch {}
  }
  if (!results.length) return 'No search results. The engine may be rate-limiting; try web_fetch on a known URL instead.';
  return results.slice(0, 8).map((r, i) => (i + 1) + '. ' + r.title + '\n   ' + r.url + (r.snippet ? '\n   ' + r.snippet : '')).join('\n');
}

export function parseCommandLine(input) {
  const s = String(input || '');
  if (!s.trim()) throw new Error('command is required');
  if (/[\0\r\n]/.test(s)) throw new Error('Newlines are not allowed in shell commands');
  const argv = [];
  let cur = '';
  let quote = null;
  let has = false;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (quote) {
      if (c === quote) quote = null;
      else cur += c;
      has = true;
    } else if (c === '"' || c === "'") {
      quote = c;
      has = true;
    } else if (/\s/.test(c)) {
      if (has) { argv.push(cur); cur = ''; has = false; }
    } else {
      cur += c;
      has = true;
    }
  }
  if (quote) throw new Error('Unclosed quote in shell command');
  if (has) argv.push(cur);
  if (!argv.length) throw new Error('command is required');
  return argv;
}

export function allowedCommands(cfg) {
  const raw = Array.isArray(cfg?.safety?.allowedCommands) ? cfg.safety.allowedCommands : [];
  return [...new Set(raw
    .map((s) => String(s || '').trim().toLowerCase().replace(/[.]((exe)|(cmd)|(bat)|(com))$/, ''))
    .filter((s) => /^[a-z0-9._-]{1,40}$/.test(s) && !s.startsWith('.')))];
}

function commandName(token) {
  const raw = String(token || '');
  if (!raw || /[\\/:]/.test(raw)) throw new Error('Use a bare program name, not a path: ' + raw);
  const name = raw.toLowerCase().replace(/[.]((exe)|(cmd)|(bat)|(com))$/, '');
  if (!/^[a-z0-9._-]{1,40}$/.test(name) || name.startsWith('.')) throw new Error('Invalid command name: ' + raw);
  return name;
}

function safeEnv() {
  const keep = new Set([
    'path', 'pathext', 'comspec', 'systemroot', 'systemdrive', 'windir', 'temp', 'tmp', 'tmpdir',
    'userprofile', 'homedrive', 'homepath', 'home', 'appdata', 'localappdata',
    'programfiles', 'programfiles(x86)', 'programdata', 'commonprogramfiles', 'commonprogramfiles(x86)',
    'number_of_processors', 'processor_architecture', 'os', 'username', 'userdomain', 'sessionname',
    'lang', 'lc_all', 'lc_ctype', 'term', 'user', 'logname', 'shell'
  ]);
  const env = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value == null) continue;
    if (keep.has(key.toLowerCase()) || /^LC_/i.test(key)) {
      env[process.platform === 'win32' ? key.toUpperCase() : key] = value;
    }
  }
  return env;
}

function resolveExecutable(token, env) {
  const isWin = process.platform === 'win32';
  const dirs = String(env.PATH || '').split(path.delimiter).map((s) => s.replace(/^"|"$/g, '')).filter((s) => s && path.isAbsolute(s));
  const exts = isWin ? String(env.PATHEXT || '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean) : [''];
  const candidates = [];
  const hasExt = isWin ? /[.](exe|cmd|bat|com)$/i.test(token) : token.includes('.');
  if (hasExt) candidates.push(token);
  else for (const ext of exts) candidates.push(token + ext.toLowerCase());
  for (const dir of dirs) {
    for (const name of candidates) {
      const full = path.join(dir, name);
      try {
        if (!fs.statSync(full).isFile()) continue;
        if (!isWin) fs.accessSync(full, fs.constants.X_OK);
        return full;
      } catch {}
    }
  }
  throw new Error('Command not found on PATH: ' + token);
}

function runShell(argv, timeoutSec, signal, cfg) {
  if (signal?.aborted) return Promise.resolve({ code: null, aborted: true, stdout: '', stderr: '' });
  const isWin = process.platform === 'win32';
  const ws = ensureWorkspace(cfg);
  const env = safeEnv();
  const exe = resolveExecutable(argv[0], env);
  let file = exe;
  let args = argv.slice(1);
  if (isWin && /[.](cmd|bat)$/i.test(exe)) {
    for (const a of args) {
      if (/["&|<>^%\r\n]/.test(a)) throw new Error('This .cmd program cannot take quotes or shell operators in arguments');
    }
    file = env.COMSPEC || 'cmd.exe';
    const line = '"' + exe + '"' + (args.length ? ' ' + args.map((a) => '"' + a + '"').join(' ') : '');
    args = ['/d', '/s', '/c', '"' + line + '"'];
  }
  return new Promise((resolve) => {
    const child = spawn(file, args, { cwd: ws, windowsHide: true, env, shell: false, detached: !isWin });
    const killTree = () => {
      if (!child.pid) return;
      if (isWin) spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, env });
      else { try { process.kill(-child.pid, 'SIGKILL'); } catch { child.kill('SIGKILL'); } }
    };
    let stdout = '';
    let stderr = '';
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      killTree();
      resolve({ code: null, timedOut: true, stdout: truncate(stdout, 12000), stderr: truncate(stderr, 4000) });
    }, Math.max(5, timeoutSec) * 1000);
    child.stdout.on('data', (d) => { stdout += d.toString(); if (stdout.length > 400000) stdout = stdout.slice(-300000); });
    child.stderr.on('data', (d) => { stderr += d.toString(); if (stderr.length > 100000) stderr = stderr.slice(-80000); });
    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code: null, stdout, stderr: stderr + '\n' + err.message });
    });
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (signal?.aborted) killTree();
      resolve({ code, timedOut: false, stdout, stderr });
    });
    if (signal) signal.addEventListener('abort', () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      killTree();
      resolve({ code: null, aborted: true, stdout: truncate(stdout, 12000), stderr: truncate(stderr, 4000) });
    }, { once: true });
  });
}

const pathProp = { type: 'string', description: 'Path relative to the workspace (or absolute inside it)' };

export const TOOL_DEFS = [
  { type: 'function', function: { name: 'shell', description: 'Run an allowlisted program inside the workspace. There is no shell: pipes, redirection, && and $variables are not interpreted. Only program names in the Settings allowlist are accepted. Use for builds, tests, git and scripts.', parameters: { type: 'object', properties: { command: { type: 'string', description: 'Program and arguments, e.g. npm run build' }, timeoutSec: { type: 'number', description: 'Timeout in seconds (default 120)' } }, required: ['command'] } } },
  { type: 'function', function: { name: 'read_file', description: 'Read a text file. Use offset/limit for large files.', parameters: { type: 'object', properties: { path: pathProp, offset: { type: 'number' }, limit: { type: 'number', description: 'Max lines (default 400)' } }, required: ['path'] } } },
  { type: 'function', function: { name: 'write_file', description: 'Create or fully overwrite a text file. Creates parent directories.', parameters: { type: 'object', properties: { path: pathProp, content: { type: 'string' } }, required: ['path', 'content'] } } },
  { type: 'function', function: { name: 'edit_file', description: 'Replace one exact occurrence of old_string with new_string in a file. Fails if the old string is missing or ambiguous.', parameters: { type: 'object', properties: { path: pathProp, old_string: { type: 'string' }, new_string: { type: 'string' } }, required: ['path', 'old_string', 'new_string'] } } },
  { type: 'function', function: { name: 'list_files', description: 'Find files whose path matches a glob such as **/*.ts. Returns up to 400 paths.', parameters: { type: 'object', properties: { pattern: { type: 'string', description: 'Glob pattern (default **/*)' } } } } },
  { type: 'function', function: { name: 'grep', description: 'Search file contents with a JavaScript regular expression. Returns matching lines with file and line number.', parameters: { type: 'object', properties: { pattern: { type: 'string' }, path: { type: 'string', description: 'File or folder (default workspace)' }, include: { type: 'string', description: 'Optional glob filter like *.js' } }, required: ['pattern'] } } },
  { type: 'function', function: { name: 'web_fetch', description: 'Fetch an http(s) URL and return readable text (HTML is stripped). Use for research and reading docs.', parameters: { type: 'object', properties: { url: { type: 'string' } }, required: ['url'] } } },
  { type: 'function', function: { name: 'web_search', description: 'Search the web (DuckDuckGo) and return titles, URLs and snippets.', parameters: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] } } },
  { type: 'function', function: { name: 'remember', description: 'Save a durable fact, preference, decision or research finding to long-term memory. Use short self-contained statements.', parameters: { type: 'object', properties: { text: { type: 'string' }, kind: { type: 'string', description: 'fact | preference | decision | research' }, tags: { type: 'string', description: 'Comma separated tags' } }, required: ['text'] } } },
  { type: 'function', function: { name: 'recall', description: 'Search long-term memory for relevant facts and past findings.', parameters: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] } } },
  { type: 'function', function: { name: 'goal_create', description: 'Create a persistent mission that Jarvis keeps working on autonomously across turns, including while the user is away. Use for multi-step or long-running work.', parameters: { type: 'object', properties: { title: { type: 'string' }, detail: { type: 'string', description: 'Definition of done and constraints' } }, required: ['title'] } } },
  { type: 'function', function: { name: 'goal_list', description: 'List missions and their status/progress.', parameters: { type: 'object', properties: {} } } },
  { type: 'function', function: { name: 'goal_update', description: 'Update a mission: progress percent, status (active|paused|done), and a short note about the latest state. Call this when you make meaningful progress or finish.', parameters: { type: 'object', properties: { id: { type: 'number' }, progress: { type: 'number' }, status: { type: 'string' }, note: { type: 'string' } }, required: ['id'] } } },
  { type: 'function', function: { name: 'remind', description: 'Set a timed reminder. Use at (ISO 8601 with offset) or inMinutes. repeatSec makes it recur at a fixed interval (no weekday/calendar rules). Reminders notify the HUD, voice, and Telegram; they do not start a model turn.', parameters: { type: 'object', properties: { text: { type: 'string', description: 'What to remind the user about' }, at: { type: 'string', description: 'When, as ISO 8601 with offset, or epoch milliseconds' }, inMinutes: { type: 'number', description: 'Alternative to at: minutes from now' }, repeatSec: { type: 'number', description: 'Optional repeat interval in seconds (min 60; 86400 = daily)' } }, required: ['text'] } } },
  { type: 'function', function: { name: 'reminder_list', description: 'List pending reminders with their due times and repeat intervals.', parameters: { type: 'object', properties: {} } } },
  { type: 'function', function: { name: 'reminder_cancel', description: 'Cancel a pending reminder by id.', parameters: { type: 'object', properties: { id: { type: 'number' } }, required: ['id'] } } },
  { type: 'function', function: { name: 'automation', description: 'Create and manage scheduled tasks and webhooks. Schedules run a prompt autonomously at an interval or local time and report the result; webhooks run a prompt when an external service POSTs to their secret URL. Actions: create, list, toggle, delete.', parameters: { type: 'object', properties: { action: { type: 'string', enum: ['create', 'list', 'toggle', 'delete'] }, id: { type: 'number', description: 'Automation id for toggle/delete' }, name: { type: 'string', description: 'Short name' }, prompt: { type: 'string', description: 'Task for Jarvis to do when triggered' }, kind: { type: 'string', enum: ['interval', 'daily', 'weekly', 'once', 'webhook'] }, everyMinutes: { type: 'number', description: 'For interval: minutes between runs' }, time: { type: 'string', description: 'For daily/weekly: local time HH:MM' }, weekdays: { type: 'array', items: { type: 'number' }, description: 'For weekly: 1=Monday … 7=Sunday' }, at: { type: 'string', description: 'For once: ISO date-time with offset, or epoch milliseconds' }, enabled: { type: 'boolean', description: 'For toggle' } }, required: ['action'] } } },
  { type: 'function', function: { name: 'list_skills', description: 'List installed skills and their descriptions.', parameters: { type: 'object', properties: {} } } },
  { type: 'function', function: { name: 'use_skill', description: 'Load the full instructions of a skill before doing the matching kind of work.', parameters: { type: 'object', properties: { name: { type: 'string' } }, required: ['name'] } } },
  { type: 'function', function: { name: 'browser', description: 'Control a real Chrome/Edge window. Actions: open, snapshot, click, type, press, screenshot, close. click accepts an element ref or canvas x/y; press sends one game key (arrows, WASD, Enter, Space, Escape) with optional hold in ms.', parameters: { type: 'object', properties: { action: { type: 'string', enum: ['open', 'snapshot', 'click', 'type', 'press', 'screenshot', 'close'] }, url: { type: 'string', description: 'For open: full http(s) URL' }, ref: { type: 'string', description: 'Element ref from the latest snapshot' }, x: { type: 'number', description: 'For click: viewport x coordinate' }, y: { type: 'number', description: 'For click: viewport y coordinate' }, key: { type: 'string', description: 'For press: ArrowUp, ArrowDown, ArrowLeft, ArrowRight, w/a/s/d, Enter, Space, Escape, Tab or Backspace' }, hold: { type: 'number', description: 'For press: milliseconds to hold (0-5000, default 80)' }, text: { type: 'string', description: 'For type' }, submit: { type: 'boolean', description: 'For type: submit the form or press Enter' } }, required: ['action'] } } },
  { type: 'function', function: { name: 'desktop', description: 'Control the Windows screen, keyboard and mouse for native games and apps. Actions: screenshot, windows, focus, click, drag, key, look, scroll, close. Screenshot returns a workspace path; inspect it with see_image. Start the game in windowed or borderless mode. Synthetic input may not work in elevated windows or games with anti-cheat; approval is required once per session.', parameters: { type: 'object', properties: { action: { type: 'string', enum: ['screenshot', 'windows', 'focus', 'click', 'drag', 'key', 'look', 'scroll', 'close'] }, window: { type: 'string', description: 'For focus: part of the window title or process name, e.g. Minecraft or Skyrim' }, x: { type: 'number', description: 'For click/drag: x coordinate in the screenshot' }, y: { type: 'number', description: 'For click/drag: y coordinate in the screenshot' }, x2: { type: 'number', description: 'For drag: end x coordinate' }, y2: { type: 'number', description: 'For drag: end y coordinate' }, button: { type: 'string', enum: ['left', 'right'], description: 'For click' }, hold: { type: 'number', description: 'For click/key: hold duration in ms (0-10000)' }, double: { type: 'boolean', description: 'For click: double-click' }, key: { type: 'string', description: 'For key: W/A/S/D, arrows, F1-F12, Shift, Control, Alt, Enter, Space, Escape, Tab or Backspace' }, repeat: { type: 'number', description: 'For key: repeat count (1-20)' }, dx: { type: 'number', description: 'For look: relative horizontal mouse movement' }, dy: { type: 'number', description: 'For look: relative vertical mouse movement' }, amount: { type: 'number', description: 'For scroll: wheel notches, negative scrolls down' } }, required: ['action'] } } },
  { type: 'function', function: { name: 'read_document', description: 'Extract text from a workspace document: PDF, DOCX, XLS/XLSX, PPTX, CSV, Markdown, HTML, JSON or plain text. Scanned PDFs may need OCR.', parameters: { type: 'object', properties: { path: pathProp }, required: ['path'] } } },
  { type: 'function', function: { name: 'see_image', description: 'Analyze a workspace image with the configured vision model. Use for screenshots, photos, charts, and reading visible text.', parameters: { type: 'object', properties: { path: pathProp, prompt: { type: 'string', description: 'What to look for' } }, required: ['path'] } } },
  { type: 'function', function: { name: 'see_video', description: 'Analyze a workspace video with the configured model: what is seen, plus a transcript of what is said or heard. MP4, M4V, MOV or WebM, up to 2 minutes. Pass start and duration in seconds to analyze a section of a longer clip.', parameters: { type: 'object', properties: { path: pathProp, prompt: { type: 'string', description: 'What to look for' }, start: { type: 'number', description: 'Seconds into the video to start from' }, duration: { type: 'number', description: 'Seconds to analyze, max 120' }, audio: { type: 'boolean', description: 'Transcribe the audio track as well (default true)' } }, required: ['path'] } } },
  { type: 'function', function: { name: 'git', description: 'Read-only Git inspection in the workspace: status, diff, log, show. Does not commit or push.', parameters: { type: 'object', properties: { action: { type: 'string', enum: ['status', 'diff', 'log', 'show'] }, path: { type: 'string', description: 'Optional path for diff' }, staged: { type: 'boolean' }, max: { type: 'number' }, ref: { type: 'string', description: 'For show, default HEAD' } }, required: ['action'] } } },
  { type: 'function', function: { name: 'http_request', description: 'Send an allowlisted HTTP request for APIs and webhooks. The hostname must be listed in integrations.http.allowedHosts. Use auth="name" to read a bearer token from secrets/http_name.txt.', parameters: { type: 'object', properties: { method: { type: 'string', enum: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD'] }, url: { type: 'string' }, headers: { type: 'object' }, body: { description: 'String or JSON object' }, auth: { type: 'string', description: 'Secret name for a Bearer token' }, timeoutSec: { type: 'number' } }, required: ['url'] } } },
  { type: 'function', function: { name: 'ask_user', description: 'Ask the user a blocking question. It appears in the interface and the paired Telegram chat; the call waits until they answer. Use options for clear choices, or leave them out for a free-text answer. Use this when a required decision or missing detail truly blocks progress.', parameters: { type: 'object', properties: { question: { type: 'string', description: 'The question to ask' }, options: { type: 'array', items: { type: 'string' }, maxItems: 4, description: 'Optional 2-4 short choices' } }, required: ['question'] } } },
  { type: 'function', function: { name: 'send_telegram', description: 'Send the user a Telegram message right now. Use for meaningful updates or when you need a decision.', parameters: { type: 'object', properties: { message: { type: 'string' } }, required: ['message'] } } },
  { type: 'function', function: { name: 'send_telegram_file', description: 'Send a workspace image or document to the paired Telegram chat. Use only when the user asks. JPEG, PNG and WebP images up to 10 MB are sent as photos; other files are sent as documents up to 50 MB.', parameters: { type: 'object', properties: { path: pathProp, caption: { type: 'string', description: 'Optional caption, up to 1024 characters' } }, required: ['path'] } } }
];

// Marker returned by a gated tool when the user has not approved it yet. The
// agent loop turns this into a pending inbox item and keeps the turn moving.
export function isDeferredApproval(value) {
  return Boolean(value && typeof value === 'object' && value.__jarvisDeferredApproval);
}

// Runs the in-code approval flow for a risky call. In an agent turn the call is
// deferred: a pending request is created and the tool returns immediately so the
// model can do other work. Direct callers (tests, selfcheck) still block.
async function gate(ctx, tool, summary, scope = '', scopeLabel = '') {
  if (ctx.preApproved) return null;
  if (ctx.cfg?.safety?.requireApproval === false) return null;
  if (ctx.deferApproval) {
    const pending = ctx.deferApproval({
      tool, summary,
      scope: scope || tool,
      scopeLabel: scopeLabel || tool,
      name: ctx.toolName,
      args: ctx.toolArgs
    });
    if (pending?.id) return { __jarvisDeferredApproval: pending.id, approvalRequestId: pending.requestId || 0 };
    return null;
  }
  await requireApproval(ctx, tool, summary, scope || tool, scopeLabel || tool);
  return null;
}

const MAX_CHECKPOINT_BYTES = 2_000_000;

function checkpointBefore(ctx, cfg, abs) {
  if (!fs.existsSync(abs)) return { before: '', created: true, ok: true };
  const stat = fs.statSync(abs);
  if (stat.size > MAX_CHECKPOINT_BYTES) return { before: '', created: false, ok: false };
  return { before: fs.readFileSync(abs, 'utf8'), created: false, ok: true };
}

function recordCheckpoint(ctx, cfg, abs, tool, before, after, created, ok) {
  const rel = path.relative(ensureWorkspace(cfg), abs).replace(/\\/g, '/');
  const id = ok ? store.addCheckpoint({
    sessionId: ctx.sessionId ?? null, goalId: ctx.goalId ?? null, turnId: ctx.turnId ?? null,
    path: abs, rel, tool, before, after, created
  }) : 0;
  store.addAudit({
    actor: 'agent', sessionId: ctx.sessionId ?? null, goalId: ctx.goalId ?? null,
    action: 'file.' + (tool === 'write_file' ? 'write' : 'edit'), target: rel, status: ok ? 'ok' : 'skipped',
    detail: ok ? 'Saved checkpoint #' + id : 'File too large for a checkpoint (>2 MB)',
    data: { checkpointId: id || null, bytes: Buffer.byteLength(after), created }
  });
  return id;
}

export function undoCheckpoint(id, cfg, ctx = {}) {
  const cp = store.getCheckpoint(Number(id));
  if (!cp) throw new Error('Checkpoint not found');
  if (cp.undone) throw new Error('Checkpoint already undone');
  const abs = resolveSafe(cp.rel, cfg, true);
  if (cp.created) {
    if (fs.existsSync(abs)) {
      if (fs.readFileSync(abs, 'utf8') !== cp.after) throw new Error('File changed since this checkpoint; refusing to delete it');
      fs.unlinkSync(abs);
    }
  } else {
    const current = fs.existsSync(abs) ? fs.readFileSync(abs, 'utf8') : null;
    if (current !== cp.after) throw new Error('File changed since this checkpoint; refusing to overwrite it');
    fs.writeFileSync(abs, cp.before, 'utf8');
  }
  store.markCheckpointUndone(cp.id);
  try {
    store.addAudit({
      actor: 'user', sessionId: ctx.sessionId ?? null, goalId: ctx.goalId ?? null,
      action: 'file.undo', target: cp.rel, status: 'ok',
      detail: 'Restored checkpoint #' + cp.id, data: { checkpointId: cp.id }
    });
  } catch {}
  return { id: cp.id, rel: cp.rel, undone: true };
}

export async function executeTool(name, args, ctx) {
  const cfg = ctx.cfg;
  if (ctx.signal?.aborted) return 'ERROR: Stopped.';
  try {
 if (ctx.mcp && String(name).startsWith('mcp__')) {
 if (!ctx.mcp.info?.(name)) await ctx.mcp.ensure?.(ctx.mcp.nameForTool?.(name), true);
 if (!ctx.mcp.info?.(name)) throw new Error('Unknown tool: ' + name + (ctx.mcp.toolHint?.(name) || ''));
      const info = ctx.mcp.info?.(name) || {};
      if (info.readOnly !== true && MCP_WRITE_RE.test(String(info.tool || name))) {
        const body = JSON.stringify(args || {}).slice(0, 600);
        const label = (info.server || 'mcp') + ' · ' + (info.tool || name);
        const waiting = await gate(ctx, 'mcp · ' + label, 'Run ' + label + '\n\n' + body, 'mcp:' + (info.server || '') + ':' + (info.tool || name), 'MCP · ' + (info.server || name));
        if (waiting) return waiting;
      }
      const out = await ctx.mcp.call(name, args || {});
      return truncate(out);
    }
    switch (name) {
      case 'shell': {
        if (!cfg.safety.allowShell) throw new Error('Shell is disabled in Settings');
        if (!args?.command) throw new Error('command is required');
        const argv = parseCommandLine(args.command);
        const name = commandName(argv[0]);
        const allowed = allowedCommands(cfg);
        if (!allowed.includes(name)) {
          throw new Error('Command "' + name + '" is not allowed. Allowed: ' + (allowed.join(', ') || '(none — add commands in Settings)'));
        }
        if (cfg.safety.approveShell) {
          const waiting = await gate(ctx, 'shell', 'Run: ' + String(args.command).slice(0, 800), 'shell:' + name, 'Shell · ' + name);
          if (waiting) return waiting;
        }
        const timeout = Math.min(900, Number(args.timeoutSec) || cfg.agent.shellTimeoutSec || 120);
        const r = await runShell(argv, timeout, ctx.signal, cfg);
        const parts = [];
        if (r.stdout) parts.push(r.stdout.trimEnd());
        if (r.stderr) parts.push('[stderr]\n' + r.stderr.trimEnd());
        if (r.timedOut) parts.push('[timed out after ' + timeout + 's]');
        if (r.aborted) parts.push('[aborted by user]');
        parts.push('[exit ' + (r.code ?? '?') + ']');
        return truncate(parts.join('\n'));
      }
      case 'read_file': {
        const abs = resolveSafe(args.path, cfg);
        if (!fs.existsSync(abs)) throw new Error('File not found: ' + args.path);
        const stat = fs.statSync(abs);
        if (stat.size > 2_000_000) throw new Error('File too large to read ( >2MB )');
        const lines = fs.readFileSync(abs, 'utf8').split('\n');
        const offset = Math.max(0, (Number(args.offset) || 1) - 1);
        const limit = Math.min(2000, Number(args.limit) || 400);
        const slice = lines.slice(offset, offset + limit);
        return truncate(slice.map((l, i) => String(offset + i + 1).padStart(5) + '  ' + l).join('\n') + (lines.length > offset + limit ? '\n...[more lines: ' + lines.length + ' total]' : ''));
      }
      case 'write_file': {
        const abs = resolveSafe(args.path, cfg, true);
        const snap = checkpointBefore(ctx, cfg, abs);
        const after = String(args.content ?? '');
        fs.mkdirSync(path.dirname(abs), { recursive: true });
        fs.writeFileSync(abs, after, 'utf8');
        const checkpointId = recordCheckpoint(ctx, cfg, abs, 'write_file', snap.before, after, snap.created, snap.ok);
        return 'Wrote ' + Buffer.byteLength(after) + ' bytes to ' + path.relative(ensureWorkspace(cfg), abs) + (checkpointId ? ' (checkpoint #' + checkpointId + ')' : '');
      }
      case 'edit_file': {
        const abs = resolveSafe(args.path, cfg, true);
        if (!fs.existsSync(abs)) throw new Error('File not found: ' + args.path);
        const text = fs.readFileSync(abs, 'utf8');
        const oldStr = String(args.old_string ?? '');
        if (!oldStr) throw new Error('old_string is required');
        const count = text.split(oldStr).length - 1;
        if (count === 0) throw new Error('old_string not found in ' + args.path);
        if (count > 1) throw new Error('old_string appears ' + count + ' times; make it unique');
        const after = text.replace(oldStr, String(args.new_string ?? ''));
        fs.writeFileSync(abs, after, 'utf8');
        const checkpointId = recordCheckpoint(ctx, cfg, abs, 'edit_file', text, after, false, text.length <= MAX_CHECKPOINT_BYTES);
        return 'Edited ' + path.relative(ensureWorkspace(cfg), abs) + (checkpointId ? ' (checkpoint #' + checkpointId + ')' : '');
      }
      case 'list_files': {
        const ws = ensureWorkspace(cfg);
        const files = [];
        walkFiles(ws, files, 2000);
        const re = globToRegExp(args.pattern || '**/*');
        const rel = files.map((f) => path.relative(ws, f).replace(/\\/g, '/')).filter((f) => re.test(f));
        return rel.length ? rel.slice(0, 400).join('\n') + (rel.length > 400 ? '\n...[+ ' + (rel.length - 400) + ' more]' : '') : 'No files matched ' + (args.pattern || '**/*');
      }
      case 'grep': {
        const pattern = String(args.pattern || '');
        if (!pattern) throw new Error('pattern is required');
        let re;
        try { re = new RegExp(pattern, 'i'); } catch (err) { throw new Error('Invalid regex: ' + err.message); }
        const base = args.path ? resolveSafe(args.path, cfg) : ensureWorkspace(cfg);
        const files = [];
        if (fs.existsSync(base) && fs.statSync(base).isFile()) files.push(base);
        else walkFiles(base, files, 4000);
        const include = args.include ? globToRegExp(args.include.includes('/') ? args.include : '**/' + args.include) : null;
        const hits = [];
        for (const file of files) {
          if (hits.length >= 120) break;
          const rel = path.relative(ensureWorkspace(cfg), file).replace(/\\/g, '/');
          if (include && !include.test(rel)) continue;
          let stat;
          try { stat = fs.statSync(file); } catch { continue; }
          if (stat.size > 800_000) continue;
          let text;
          try { text = fs.readFileSync(file, 'utf8'); } catch { continue; }
          if (text.includes('\u0000')) continue;
          const lines = text.split('\n');
          for (let i = 0; i < lines.length && hits.length < 120; i++) {
            if (re.test(lines[i])) hits.push(rel + ':' + (i + 1) + ': ' + lines[i].trim().slice(0, 240));
          }
        }
        return hits.length ? hits.join('\n') : 'No matches for ' + pattern;
      }
      case 'web_fetch': {
        const url = String(args.url || '');
        if (!/^https?:\/\//i.test(url)) throw new Error('A full http(s) URL is required');
        let result = await safeFetchText(url, { signal: ctx.signal, timeoutMs: 30000, headers: FETCH_HEADERS });
        // Wikimedia and some other sites rate-limit a browser UA from a VPN IP.
        if (result.res.status === 429) {
          result = await safeFetchText(url, { signal: ctx.signal, timeoutMs: 30000, headers: { ...FETCH_HEADERS, 'User-Agent': 'Jarvis/1.0 (local research assistant)' } });
        }
        const { res, text } = result;
        const type = res.headers.get('content-type') || '';
        const body = /json|text\/plain|xml/i.test(type) ? text : stripHtml(text);
        return truncate('[HTTP ' + res.status + '] ' + url + '\n\n' + body, 16000);
      }
      case 'web_search': {
        if (!args?.query) throw new Error('query is required');
        return truncate(await webSearch(args.query, ctx.signal), 12000);
      }
      case 'remember': {
        const text = String(args?.text || '').slice(0, 800);
 if (!text.trim()) throw new Error('text is required');
 const tags = new Set(parseTags(args?.tags).map((t) => String(t).trim().toLowerCase()).filter(Boolean).slice(0, 6));
        if (ctx.agent?.turnUntrusted) tags.add('untrusted-source');
 const id = store.addMemory(text, args.kind || 'fact', [...tags].join(','));
        ctx.emit?.('memory', { action: 'added', id });
        return 'Remembered (#' + id + ').';
      }
      case 'recall': {
        const rows = store.searchMemories(args?.query || '', 10);
        if (!rows.length) return 'Nothing in memory matches that.';
        store.touchMemories(rows.map((r) => r.id));
        return rows.map((r) => '#' + r.id + ' [' + r.kind + '] ' + r.text + (r.tags ? ' (' + r.tags + ')' : '')).join('\n');
      }
      case 'goal_create': {
        if (!args?.title) throw new Error('title is required');
        const goal = store.createGoal({ title: String(args.title), detail: String(args.detail || '') });
        ctx.onGoalCreated?.(goal);
        return 'Mission #' + goal.id + ' created and scheduled: ' + goal.title;
      }
      case 'goal_list': {
        const goals = store.listGoals();
        if (!goals.length) return 'No missions yet.';
        return goals.map((g) => '#' + g.id + ' [' + g.status + '] ' + g.progress + '% ' + g.title + (g.note ? '\n    note: ' + g.note : '')).join('\n');
      }
      case 'goal_update': {
        const id = Number(args?.id);
        if (!id) throw new Error('id is required');
        const patch = {};
        if (args.progress != null) patch.progress = Math.max(0, Math.min(100, Number(args.progress)));
        if (args.status) patch.status = String(args.status);
        if (args.note != null) patch.note = String(args.note);
        if (args.status === 'done') { patch.progress = 100; patch.next_wake = 0; }
        const updated = store.updateGoal(id, patch);
        if (!updated) throw new Error('Mission not found: ' + id);
        ctx.emit?.('goal', updated);
        return 'Mission #' + id + ' updated: ' + updated.status + ' ' + updated.progress + '%';
      }
      case 'remind': {
        const text = String(args?.text || '').trim().slice(0, 500);
        if (!text) throw new Error('text is required');
        let dueAt;
        if (args.inMinutes != null) {
          const mins = Number(args.inMinutes);
          if (!Number.isFinite(mins) || mins <= 0) throw new Error('inMinutes must be greater than zero');
          dueAt = Date.now() + Math.round(mins * 60000);
        } else if (args.at != null) {
          const raw = String(args.at).trim();
          const n = Number(raw);
          dueAt = /^\d+$/.test(raw) ? (n < 1e12 ? n * 1000 : n) : Date.parse(raw);
        } else {
          throw new Error('at or inMinutes is required');
        }
        if (!Number.isFinite(dueAt) || dueAt <= Date.now()) throw new Error('Reminder time must be in the future');
        const repeatSec = Math.floor(Number(args.repeatSec) || 0);
        if (repeatSec && (repeatSec < 60 || repeatSec > 31536000)) throw new Error('repeatSec must be 0, or between 60 and 31536000');
        const reminder = store.createReminder({ text, dueAt, repeatSec });
        const when = new Date(dueAt).toLocaleString();
        const repeated = repeatSec ? ' · repeats every ' + repeatLabel(repeatSec) : '';
        ctx.emit?.('reminder', { action: 'created', reminder, text: 'Reminder set for ' + when });
        return 'Reminder #' + reminder.id + ' set for ' + when + repeated + '.';
      }
      case 'reminder_list': {
        const rows = store.listReminders(50);
        if (!rows.length) return 'No pending reminders.';
        return rows.map((r) => '#' + r.id + ' · ' + new Date(r.due_at).toLocaleString() + ' · ' + r.text + (r.repeat_sec ? ' · every ' + repeatLabel(r.repeat_sec) : '')).join('\n');
      }
      case 'reminder_cancel': {
        const id = Number(args?.id);
        if (!Number.isInteger(id) || id <= 0) throw new Error('id is required');
        if (!store.cancelReminder(id)) throw new Error('Pending reminder not found: ' + id);
        ctx.emit?.('reminder', { action: 'cancelled', id, text: 'Reminder #' + id + ' cancelled' });
        return 'Reminder #' + id + ' cancelled.';
      }
      case 'automation': {
        const action = String(args?.action || '').trim();
        if (action === 'list') {
          const rows = store.listAutomations(100);
          if (!rows.length) return 'No automations yet.';
          return rows.map((a) => '#' + a.id + ' [' + (a.enabled ? 'on' : 'paused') + '] ' + a.kind + ' · ' + a.name + ' · ' + describeAutomation(a) +
            (a.kind === 'webhook' ? ' · /hook/' + a.token : '') +
            (a.last_status ? ' · last: ' + a.last_status : '')).join('\n');
        }
        if (action === 'delete') {
          const id = Number(args?.id);
          if (!Number.isInteger(id) || id <= 0) throw new Error('id is required');
          if (!store.deleteAutomation(id)) throw new Error('Automation not found: ' + id);
          ctx.emit?.('automation', { action: 'deleted', id });
          ctx.scheduleWake?.();
          return 'Automation #' + id + ' deleted.';
        }
        if (action === 'toggle') {
          const id = Number(args?.id);
          if (!Number.isInteger(id) || id <= 0) throw new Error('id is required');
          if (typeof args?.enabled !== 'boolean') throw new Error('enabled must be true or false');
          const a = store.updateAutomation(id, { enabled: args.enabled ? 1 : 0 });
          if (!a) throw new Error('Automation not found: ' + id);
          ctx.emit?.('automation', { action: a.enabled ? 'enabled' : 'paused', automation: a });
          ctx.scheduleWake?.();
          return 'Automation #' + id + ' ' + (a.enabled ? 'enabled' : 'paused') + '.';
        }
        if (action !== 'create') throw new Error('action must be create, list, toggle or delete');
        const name = String(args?.name || '').trim().slice(0, 120);
        const prompt = String(args?.prompt || '').trim();
        if (!name) throw new Error('name is required');
        if (!prompt) throw new Error('prompt is required');
        if (prompt.length > 8000) throw new Error('prompt is too long (max 8000 chars)');
        const spec = normaliseAutomationInput(args?.kind, args);
        const token = spec.kind === 'webhook' ? newWebhookToken() : '';
        const auto = store.createAutomation({ name, prompt, ...spec, token });
        ctx.emit?.('automation', { action: 'created', automation: auto });
        ctx.scheduleWake?.();
        return 'Automation #' + auto.id + ' created: ' + auto.kind + ' · ' + name + ' · ' + describeAutomation(auto) +
          (auto.kind === 'webhook' ? '\nWebhook path: /hook/' + auto.token + ' (open the Automation view for a copyable URL; expose it through a tunnel if the sender is remote)' : '');
      }
      case 'list_skills': {
        const skills = listSkills();
        return skills.length ? skills.map((s) => '- ' + s.name + ': ' + s.description).join('\n') : 'No skills installed in skills/. Add <name>/SKILL.md.';
      }
      case 'use_skill': {
        const skill = getSkill(args?.name);
        if (!skill) return 'Skill not found: ' + args?.name + '. Available: ' + listSkills().map((s) => s.name).join(', ');
        return '# Skill: ' + skill.name + '\n\n' + skill.body;
      }
      case 'browser': {
        return truncate(await browserTool(args, cfg));
      }
      case 'desktop': {
        if (process.platform !== 'win32') throw new Error('Desktop control is Windows-only');
        const action = String(args?.action || 'screenshot');
        const waiting = await gate(ctx, 'desktop · ' + action, 'Allow screen capture and keyboard/mouse control?\nAction: ' + action + (args?.window ? '\nWindow: ' + String(args.window).slice(0, 120) : '') + '\n\nThis can operate any visible window, not just the game.', 'desktop:control', 'Desktop · screen and input');
        if (waiting) return waiting;
        return truncate(await desktopTool(args, cfg));
      }
      case 'read_document': {
        const abs = resolveSafe(args.path, cfg);
        if (!fs.existsSync(abs)) throw new Error('File not found: ' + args.path);
        if (fs.statSync(abs).size > 30_000_000) throw new Error('Document is larger than 30 MB');
        return truncate(await readDocument(abs));
      }
      case 'see_image': {
        const abs = resolveSafe(args.path, cfg);
        if (!fs.existsSync(abs)) throw new Error('File not found: ' + args.path);
        return truncate(await seeImage(abs, args.prompt, cfg, ctx.signal));
      }
      case 'see_video': {
        const abs = resolveSafe(args.path, cfg);
        if (!fs.existsSync(abs)) throw new Error('File not found: ' + args.path);
        return truncate(await seeVideo(abs, args.prompt, cfg, ctx.signal, { start: args.start, duration: args.duration, audio: args.audio }));
      }
      case 'git': {
        return truncate(await gitTool(args, cfg));
      }
      case 'http_request': {
        const method = String(args?.method || 'GET').toUpperCase();
        if (method !== 'GET' && method !== 'HEAD') {
          const body = args.body == null ? '' : (typeof args.body === 'string' ? args.body : JSON.stringify(args.body));
          let host = '';
          try { host = new URL(String(args.url || '')).host; } catch {}
          const waiting = await gate(ctx, 'http_request · ' + method, method + ' ' + String(args.url || '') + (body ? '\n\n' + body.slice(0, 800) : ''), 'http:' + (host || method), 'HTTP · ' + (host || method));
          if (waiting) return waiting;
        }
        return truncate(await httpTool(args, cfg));
      }
      case 'ask_user': {
        const question = String(args?.question || '').trim();
        if (!question) throw new Error('question is required');
        const options = Array.isArray(args?.options) ? args.options : [];
        const answer = await askUser(ctx, question, options);
        return 'User answered: ' + answer;
      }
      case 'send_telegram': {
        if (!ctx.telegram) throw new Error('Telegram bridge is not running');
        return await ctx.telegram.send(String(args?.message || ''));
      }
      case 'send_telegram_file': {
        if (!ctx.telegram) throw new Error('Telegram bridge is not running');
        if (!args?.path) throw new Error('path is required');
        const abs = resolveSafe(args.path, cfg);
        if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) throw new Error('File not found: ' + args.path);
        return await ctx.telegram.sendFile(abs, { caption: args.caption });
      }
      default:
        throw new Error('Unknown tool: ' + name);
    }
  } catch (err) {
    if (err.name === 'AbortError') return 'Tool aborted by user.';
    return 'ERROR: ' + err.message;
  }
}
