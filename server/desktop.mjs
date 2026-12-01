import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { ensureWorkspace } from './config.mjs';

const HELPER = path.join(path.dirname(fileURLToPath(import.meta.url)), 'desktop-helper.ps1');
const VK = {
  Backspace: 8, Tab: 9, Enter: 13, Escape: 27, Space: 32,
  PageUp: 33, PageDown: 34, End: 35, Home: 36,
  ArrowLeft: 37, ArrowUp: 38, ArrowRight: 39, ArrowDown: 40,
  Insert: 45, Delete: 46, Shift: 16, Control: 17, Ctrl: 17, Alt: 18
};
for (let i = 1; i <= 12; i++) VK['F' + i] = 111 + i;

export function desktopKeySpec(name) {
  const raw = String(name ?? '');
  if (raw === ' ') return { name: 'Space', vk: 32 };
  const key = raw.trim();
  if (VK[key] != null) return { name: key, vk: VK[key] };
  if (/^[a-z]$/i.test(key)) { const letter = key.toUpperCase(); return { name: letter, vk: letter.charCodeAt(0) }; }
  if (/^[0-9]$/.test(key)) return { name: key, vk: key.charCodeAt(0) };
  throw new Error('Unsupported key "' + key + '". Use letters, digits, arrows, F1-F12, Shift, Control, Alt, Enter, Space, Escape, Tab or Backspace.');
}

let helper = null;
let buffer = '';
let seq = 0;
let lastError = '';
const waiters = new Map();
let queue = Promise.resolve();

function failWaiters(message) {
  for (const w of waiters.values()) { clearTimeout(w.timer); w.reject(new Error(message)); }
  waiters.clear();
}

function onLine(line) {
  const text = line.replace(/^\uFEFF/, '').trim();
  if (!text) return;
  let msg;
  try { msg = JSON.parse(text); } catch { lastError = text; return; }
  const w = waiters.get(msg.id);
  if (!w) return;
  clearTimeout(w.timer);
  waiters.delete(msg.id);
  if (msg.ok) w.resolve(msg);
  else w.reject(new Error(msg.error || 'Desktop helper error'));
}

function startHelper() {
  if (helper && helper.exitCode == null) return;
  buffer = '';
  lastError = '';
  const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', HELPER], {
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'pipe']
  });
  helper = child;
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    buffer += chunk;
    let i;
    while ((i = buffer.indexOf('\n')) !== -1) {
      const line = buffer.slice(0, i);
      buffer = buffer.slice(i + 1);
      onLine(line);
    }
  });
  child.stderr.on('data', (chunk) => { lastError = String(chunk).slice(-400); });
  child.on('error', (err) => { lastError = err.message; if (helper === child) helper = null; failWaiters('Desktop helper failed: ' + err.message); });
  child.on('exit', (code) => {
    if (helper === child) helper = null;
    failWaiters('Desktop helper exited' + (code != null ? ' with code ' + code : '') + (lastError ? ': ' + lastError : ''));
  });
  child.stdin.on('error', () => {});
}

function request(action, fields = {}, timeout = 30000) {
  const run = queue.then(() => new Promise((resolve, reject) => {
    try { startHelper(); } catch (err) { reject(err); return; }
    if (!helper) { reject(new Error('Desktop helper did not start')); return; }
    const id = ++seq;
    const timer = setTimeout(() => {
      waiters.delete(id);
      reject(new Error('Desktop action timed out: ' + action));
      try { helper?.kill(); } catch {}
      helper = null;
    }, timeout);
    waiters.set(id, { resolve, reject, timer });
    try { helper.stdin.write(JSON.stringify({ id, action, ...fields }) + '\n', (err) => {
      if (!err) return;
      const w = waiters.get(id);
      if (!w) return;
      clearTimeout(w.timer);
      waiters.delete(id);
      w.reject(err);
    }); } catch (err) {
      clearTimeout(timer);
      waiters.delete(id);
      reject(err);
    }
  }));
  queue = run.catch(() => {});
  return run;
}

export async function closeDesktop() {
  const child = helper;
  helper = null;
  if (!child) return;
  try { child.stdin.write(JSON.stringify({ id: ++seq, action: 'close' }) + '\n'); } catch {}
  await new Promise((r) => setTimeout(r, 150));
  try { child.stdin.end(); child.kill(); } catch {}
}

export async function desktopTool(args = {}, cfg) {
  const action = String(args.action || 'screenshot');
  if (action === 'screenshot') {
    const dir = ensureWorkspace(cfg);
    const name = 'desktop-' + new Date().toISOString().replace(/[:.]/g, '-') + '.png';
    const r = await request('screenshot', { path: path.join(dir, name) }, 20000);
    return 'Screenshot saved in the workspace: ' + name + ' (' + r.width + 'x' + r.height + ', screen origin ' + r.x + ',' + r.y + '). Use see_image with path "' + name + '".';
  }
  if (action === 'windows') {
    const r = await request('windows', {}, 10000);
    const list = Array.isArray(r.windows) ? r.windows : (r.windows ? [r.windows] : []);
    return list.length ? list.map((w) => 'PID ' + w.pid + ' · ' + w.process + ' · ' + w.title).join('\n') : 'No visible windows.';
  }
  if (action === 'focus') {
    if (!args.window) throw new Error('window is required');
    const r = await request('focus', { window: String(args.window) }, 10000);
    return 'Focused "' + r.title + '" (' + r.process + ', PID ' + r.pid + ').';
  }
  if (action === 'click') {
    const x = Number(args.x), y = Number(args.y);
    if (!Number.isFinite(x) || !Number.isFinite(y) || x < 0 || y < 0) throw new Error('x and y must be non-negative screen coordinates');
    const hold = Math.max(0, Math.min(10000, Number(args.hold) || 0));
    await request('click', { x: Math.round(x), y: Math.round(y), button: args.button === 'right' ? 'right' : 'left', hold, double: Boolean(args.double) }, 35000);
    return 'Clicked ' + (args.button === 'right' ? 'right' : 'left') + ' at ' + Math.round(x) + ',' + Math.round(y) + (args.double ? ' (double)' : '') + '.';
  }
  if (action === 'drag') {
    const x = Number(args.x), y = Number(args.y), x2 = Number(args.x2), y2 = Number(args.y2);
    if (![x, y, x2, y2].every((v) => Number.isFinite(v) && v >= 0)) throw new Error('x, y, x2 and y2 must be non-negative screen coordinates');
    await request('drag', { x: Math.round(x), y: Math.round(y), x2: Math.round(x2), y2: Math.round(y2), button: args.button === 'right' ? 'right' : 'left' }, 30000);
    return 'Dragged ' + (args.button === 'right' ? 'right' : 'left') + ' from ' + Math.round(x) + ',' + Math.round(y) + ' to ' + Math.round(x2) + ',' + Math.round(y2) + '.';
  }
  if (action === 'key') {
    const k = desktopKeySpec(args.key);
    const hold = Math.max(0, Math.min(10000, Number(args.hold) || 0));
    const repeat = Math.max(1, Math.min(20, Number(args.repeat) || 1));
    await request('key', { vk: k.vk, hold, repeat }, hold * repeat + 20000);
    return 'Pressed ' + k.name + (hold ? ' for ' + hold + 'ms' : '') + (repeat > 1 ? ' ×' + repeat : '') + '.';
  }
  if (action === 'look') {
    const dx = Number(args.dx), dy = Number(args.dy);
    if (!Number.isFinite(dx) || !Number.isFinite(dy)) throw new Error('dx and dy are required');
    await request('look', { dx: Math.round(dx), dy: Math.round(dy) }, 10000);
    return 'Moved the mouse by ' + Math.round(dx) + ',' + Math.round(dy) + '.';
  }
  if (action === 'scroll') {
    const amount = Math.max(-20, Math.min(20, Math.round(Number(args.amount) || 0)));
    await request('scroll', { amount }, 10000);
    return 'Scrolled ' + amount + '.';
  }
  if (action === 'close') { await closeDesktop(); return 'Desktop helper stopped.'; }
  throw new Error('Unknown desktop action: ' + action);
}