import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR, ensureDirs } from './config.mjs';

ensureDirs();
const DB_PATH = path.join(DATA_DIR, 'jarvis.db');
let db;
function openDb() {
  db = new DatabaseSync(DB_PATH);
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec(`
CREATE TABLE IF NOT EXISTS sessions (id INTEGER PRIMARY KEY, title TEXT, created_at INTEGER, updated_at INTEGER);
CREATE TABLE IF NOT EXISTS messages (id INTEGER PRIMARY KEY, session_id INTEGER, role TEXT, content TEXT, tool_calls TEXT, tool_call_id TEXT, name TEXT, created_at INTEGER, hidden INTEGER DEFAULT 0, attachments TEXT);
CREATE TABLE IF NOT EXISTS summaries (session_id INTEGER PRIMARY KEY, content TEXT, through_id INTEGER, updated_at INTEGER);
CREATE TABLE IF NOT EXISTS memories (id INTEGER PRIMARY KEY, kind TEXT, text TEXT, tags TEXT, created_at INTEGER, last_used INTEGER, uses INTEGER DEFAULT 0);
CREATE TABLE IF NOT EXISTS goals (id INTEGER PRIMARY KEY, title TEXT, detail TEXT, status TEXT, progress INTEGER DEFAULT 0, note TEXT, created_at INTEGER, updated_at INTEGER, next_wake INTEGER, iterations INTEGER DEFAULT 0, last_update INTEGER);
CREATE TABLE IF NOT EXISTS runs (id INTEGER PRIMARY KEY, goal_id INTEGER, started_at INTEGER, ended_at INTEGER, status TEXT, summary TEXT, steps INTEGER DEFAULT 0);
CREATE TABLE IF NOT EXISTS reminders (id INTEGER PRIMARY KEY, text TEXT NOT NULL, due_at INTEGER NOT NULL, repeat_sec INTEGER DEFAULT 0, status TEXT DEFAULT 'pending', created_at INTEGER, fired_at INTEGER);
CREATE TABLE IF NOT EXISTS automations (id INTEGER PRIMARY KEY, name TEXT NOT NULL, prompt TEXT NOT NULL, kind TEXT NOT NULL, every_sec INTEGER DEFAULT 0, at_time TEXT DEFAULT '', weekdays TEXT DEFAULT '', next_run INTEGER DEFAULT 0, last_run INTEGER DEFAULT 0, last_status TEXT DEFAULT '', last_result TEXT DEFAULT '', enabled INTEGER DEFAULT 1, token TEXT DEFAULT '', created_at INTEGER);
CREATE TABLE IF NOT EXISTS events (id INTEGER PRIMARY KEY, type TEXT, text TEXT, data TEXT, created_at INTEGER);
CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT);
CREATE TABLE IF NOT EXISTS audit (id INTEGER PRIMARY KEY, at INTEGER, actor TEXT, session_id INTEGER, goal_id INTEGER, action TEXT, target TEXT, status TEXT, detail TEXT, data TEXT);
CREATE TABLE IF NOT EXISTS spend (id INTEGER PRIMARY KEY, at INTEGER, session_id INTEGER, goal_id INTEGER, turn_id INTEGER, model TEXT, prompt_tokens INTEGER, completion_tokens INTEGER, total_tokens INTEGER, cost REAL, note TEXT);
CREATE TABLE IF NOT EXISTS checkpoints (id INTEGER PRIMARY KEY, at INTEGER, session_id INTEGER, goal_id INTEGER, turn_id INTEGER, path TEXT, rel TEXT, tool TEXT, before TEXT, after TEXT, created INTEGER DEFAULT 0, undone INTEGER DEFAULT 0);
CREATE TABLE IF NOT EXISTS deferred_approvals (id INTEGER PRIMARY KEY, session_id INTEGER, tool TEXT, summary TEXT DEFAULT '', scope TEXT DEFAULT '', scope_label TEXT DEFAULT '', args TEXT, status TEXT DEFAULT 'pending', result TEXT DEFAULT '', created_at INTEGER, updated_at INTEGER);
`);
  try { db.exec('ALTER TABLE messages ADD COLUMN hidden INTEGER DEFAULT 0'); } catch {}
  try { db.exec('ALTER TABLE messages ADD COLUMN attachments TEXT'); } catch {}
  try { db.exec("ALTER TABLE deferred_approvals ADD COLUMN summary TEXT DEFAULT ''"); } catch {}
  try { db.exec("ALTER TABLE deferred_approvals ADD COLUMN scope TEXT DEFAULT ''"); } catch {}
  try { db.exec("ALTER TABLE deferred_approvals ADD COLUMN scope_label TEXT DEFAULT ''"); } catch {}
  db.exec('CREATE INDEX IF NOT EXISTS idx_messages_session ON messages(session_id, id);');
  db.exec('CREATE INDEX IF NOT EXISTS idx_reminders_due ON reminders(status, due_at);');
  db.exec('CREATE INDEX IF NOT EXISTS idx_automations_due ON automations(enabled, next_run);');
  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_automations_token ON automations(token) WHERE token != \'\';');
  db.exec('CREATE INDEX IF NOT EXISTS idx_audit_at ON audit(at);');
  db.exec('CREATE INDEX IF NOT EXISTS idx_spend_goal ON spend(goal_id, id);');
  db.exec('CREATE INDEX IF NOT EXISTS idx_checkpoints_at ON checkpoints(at);');
  archiveOld();
}
openDb();

export function now() { return Date.now(); }
const J = (v) => (v == null ? null : JSON.stringify(v));
const P = (v) => { try { return v == null ? null : JSON.parse(v); } catch { return null; } };

export function kvGet(key, fallback = null) {
  const row = db.prepare('SELECT value FROM kv WHERE key = ?').get(key);
  return row ? row.value : fallback;
}
export function kvSet(key, value) {
  db.prepare('INSERT INTO kv(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, String(value));
}

export function listSessions() {
  return db.prepare('SELECT id, title, created_at, updated_at FROM sessions ORDER BY updated_at DESC LIMIT 30').all();
}
export function createSession(title = 'New thread') {
  const t = now();
  const info = db.prepare('INSERT INTO sessions(title, created_at, updated_at) VALUES(?, ?, ?)').run(title, t, t);
  const id = Number(info.lastInsertRowid);
  kvSet('session_id', id);
  return id;
}
export function activeSession() {
  let id = Number(kvGet('session_id', 0));
  const exists = id && db.prepare('SELECT id FROM sessions WHERE id = ?').get(id);
  if (!exists) {
    const last = db.prepare('SELECT id FROM sessions ORDER BY updated_at DESC LIMIT 1').get();
    id = last ? last.id : createSession('First contact');
    kvSet('session_id', id);
  }
  return id;
}
export function setActiveSession(id) {
  kvSet('session_id', id);
}
const messageRow = (r) => ({
  id: r.id, session_id: r.session_id, role: r.role, content: r.content, tool_calls: P(r.tool_calls),
  tool_call_id: r.tool_call_id, name: r.name, created_at: r.created_at, hidden: r.hidden,
  attachments: P(r.attachments) || []
});

export function addMessage(sessionId, msg) {
  const t = now();
  const info = db.prepare('INSERT INTO messages(session_id, role, content, tool_calls, tool_call_id, name, created_at, hidden, attachments) VALUES(?,?,?,?,?,?,?,?,?)')
    .run(sessionId, msg.role, msg.content ?? '', J(msg.tool_calls), msg.tool_call_id ?? null, msg.name ?? null, t, msg.hidden ? 1 : 0, J(msg.attachments));
  db.prepare('UPDATE sessions SET updated_at = ? WHERE id = ?').run(t, sessionId);
  return { id: Number(info.lastInsertRowid), ...msg, created_at: t };
}

export function listMessages(sessionId, limit = 100) {
  const rows = db.prepare('SELECT * FROM messages WHERE session_id = ? ORDER BY id DESC LIMIT ?').all(sessionId, limit);
  return rows.reverse().map(messageRow);
}

export function getMessage(id) {
  const row = db.prepare('SELECT * FROM messages WHERE id = ?').get(Number(id));
  return row ? messageRow(row) : null;
}

export function previousUserMessage(sessionId, id) {
  const row = db.prepare("SELECT * FROM messages WHERE session_id = ? AND id < ? AND role = 'user' AND hidden = 0 ORDER BY id DESC LIMIT 1").get(sessionId, Number(id));
  return row ? messageRow(row) : null;
}

export function deleteMessagesFrom(sessionId, id) {
  return db.prepare('DELETE FROM messages WHERE session_id = ? AND id >= ?').run(sessionId, Number(id)).changes;
}

export function clearSummaryFrom(sessionId, id) {
  db.prepare('DELETE FROM summaries WHERE session_id = ? AND through_id >= ?').run(sessionId, Number(id));
}

function searchSnippet(content, terms) {
  const text = String(content || '');
  const lower = text.toLowerCase();
  let at = -1;
  for (const term of terms) { const i = lower.indexOf(term); if (i >= 0 && (at < 0 || i < at)) at = i; }
  if (at < 0) at = 0;
  const start = Math.max(0, at - 70);
  const end = Math.min(text.length, start + 240);
  return (start ? '…' : '') + text.slice(start, end).replace(/\s+/g, ' ').trim() + (end < text.length ? '…' : '');
}

export function searchMessages(query, limit = 40) {
  const q = String(query || '').replace(/\0/g, '').trim().slice(0, 200);
  if (q.length < 2) return [];
  const words = [...new Set(q.toLowerCase().match(/[a-z0-9]{2,}/g) || [])].slice(0, 6);
  const terms = words.length ? words : [q.toLowerCase()];
  const where = terms.map(() => "lower(m.content) LIKE ? ESCAPE '\\'").join(' OR ');
  const params = terms.map((w) => '%' + w.replace(/[\\%_]/g, '\\$&') + '%');
  const rows = db.prepare("SELECT m.id, m.session_id, m.role, m.content, m.created_at, s.title AS session_title FROM messages m JOIN sessions s ON s.id = m.session_id WHERE m.hidden = 0 AND m.role IN ('user', 'assistant') AND m.content <> '' AND (" + where + ') ORDER BY m.id DESC LIMIT ?')
    .all(...params, Math.min(100, Math.max(1, Number(limit) || 40)));
  return rows.map((r) => ({ ...r, snippet: searchSnippet(r.content, terms) }));
}

export function countMessagesSince(sessionId, id = 0) {
  return db.prepare('SELECT COUNT(*) AS c FROM messages WHERE session_id = ? AND id > ?').get(sessionId, id).c;
}
export function messagesAfter(sessionId, id, limit = 500) {
  return db.prepare('SELECT * FROM messages WHERE session_id = ? AND id > ? ORDER BY id ASC LIMIT ?').all(sessionId, id, limit).map(messageRow);
}
export function messagesAround(sessionId, id, radius = 40) {
  const n = Math.min(100, Math.max(5, Number(radius) || 40));
  const before = db.prepare("SELECT * FROM messages WHERE session_id = ? AND id <= ? AND hidden = 0 AND role != 'tool' ORDER BY id DESC LIMIT ?").all(sessionId, Number(id), n + 1).reverse();
  const after = db.prepare("SELECT * FROM messages WHERE session_id = ? AND id > ? AND hidden = 0 AND role != 'tool' ORDER BY id ASC LIMIT ?").all(sessionId, Number(id), n);
  return [...before, ...after].map(messageRow);
}

export function getSummary(sessionId) {
  return db.prepare('SELECT * FROM summaries WHERE session_id = ?').get(sessionId) || null;
}
export function setSummary(sessionId, content, throughId) {
  db.prepare('INSERT INTO summaries(session_id, content, through_id, updated_at) VALUES(?,?,?,?) ON CONFLICT(session_id) DO UPDATE SET content = excluded.content, through_id = excluded.through_id, updated_at = excluded.updated_at')
    .run(sessionId, content, throughId, now());
}

export function addMemory(text, kind = 'fact', tags = '') {
  const t = now();
  const info = db.prepare('INSERT INTO memories(kind, text, tags, created_at, last_used, uses) VALUES(?,?,?,?,?,0)').run(kind, text, tags, t, t);
  return Number(info.lastInsertRowid);
}
export function searchMemories(query, limit = 8) {
  const words = String(query || '').toLowerCase().match(/[a-z0-9]{3,}/g) || [];
  const uniq = [...new Set(words)].slice(0, 8);
  let rows;
  if (!uniq.length) {
    rows = db.prepare('SELECT * FROM memories ORDER BY last_used DESC LIMIT ?').all(limit);
  } else {
    const where = uniq.map(() => '(lower(text) LIKE ? OR lower(tags) LIKE ?)').join(' OR ');
    const params = uniq.flatMap((w) => ['%' + w + '%', '%' + w + '%']);
    rows = db.prepare('SELECT * FROM memories WHERE ' + where + ' ORDER BY uses DESC, last_used DESC LIMIT ?').all(...params, limit);
  }
  return rows;
}
export function listMemories(limit = 200) {
  return db.prepare('SELECT * FROM memories ORDER BY created_at DESC LIMIT ?').all(limit);
}
export function touchMemories(ids) {
  if (!ids.length) return;
  const stmt = db.prepare('UPDATE memories SET last_used = ?, uses = uses + 1 WHERE id = ?');
  for (const id of ids) stmt.run(now(), id);
}
export function deleteMemory(id) {
  db.prepare('DELETE FROM memories WHERE id = ?').run(id);
}

export function createGoal({ title, detail = '', status = 'active' }) {
  const t = now();
  const info = db.prepare('INSERT INTO goals(title, detail, status, progress, note, created_at, updated_at, next_wake, iterations, last_update) VALUES(?,?,?,?,?,?,?,?,?,?)')
    .run(title, detail, status, 0, '', t, t, t, 0, 0);
  return getGoal(Number(info.lastInsertRowid));
}
export function getGoal(id) {
  return db.prepare('SELECT * FROM goals WHERE id = ?').get(id) || null;
}
export function listGoals(limit = 50) {
  return db.prepare('SELECT * FROM goals ORDER BY CASE status WHEN \'active\' THEN 0 ELSE 1 END, updated_at DESC LIMIT ?').all(limit);
}
export function updateGoal(id, patch) {
  const g = getGoal(id);
  if (!g) return null;
  const next = { ...g, ...patch, updated_at: now() };
  db.prepare('UPDATE goals SET title = ?, detail = ?, status = ?, progress = ?, note = ?, updated_at = ?, next_wake = ?, iterations = ?, last_update = ? WHERE id = ?')
    .run(next.title, next.detail, next.status, next.progress ?? 0, next.note ?? '', next.updated_at, next.next_wake ?? 0, next.iterations ?? 0, next.last_update ?? 0, id);
  return getGoal(id);
}
export function deleteGoal(id) {
  db.prepare('DELETE FROM runs WHERE goal_id = ?').run(id);
  db.prepare('DELETE FROM goals WHERE id = ?').run(id);
}

export function nextDueGoal(at = now()) {
  return db.prepare("SELECT * FROM goals WHERE status = 'active' AND (next_wake IS NULL OR next_wake <= ?) ORDER BY next_wake ASC LIMIT 1").get(at) || null;
}
export function nextWakeTime() {
  const goal = db.prepare("SELECT MIN(next_wake) AS t FROM goals WHERE status = 'active'").get()?.t;
  const automation = nextAutomationTime();
  const times = [goal, automation].filter((t) => Number.isFinite(t) && t > 0);
  return times.length ? Math.min(...times) : null;
}

export function createReminder({ text, dueAt, repeatSec = 0 }) {
  const t = now();
  const info = db.prepare('INSERT INTO reminders(text, due_at, repeat_sec, status, created_at) VALUES(?,?,?,?,?)')
    .run(text, Number(dueAt), Math.max(0, Math.floor(Number(repeatSec) || 0)), 'pending', t);
  return getReminder(Number(info.lastInsertRowid));
}
export function getReminder(id) {
  return db.prepare('SELECT * FROM reminders WHERE id = ?').get(id) || null;
}
export function listReminders(limit = 20) {
  return db.prepare("SELECT * FROM reminders WHERE status = 'pending' ORDER BY due_at ASC LIMIT ?").all(limit);
}
export function dueReminders(at = now()) {
  return db.prepare("SELECT * FROM reminders WHERE status = 'pending' AND due_at <= ? ORDER BY due_at ASC").all(at);
}
export function fireReminder(id, at = now()) {
  const reminder = getReminder(id);
  if (!reminder || reminder.status !== 'pending') return null;
  if (reminder.repeat_sec > 0) {
    const missed = Math.floor((at - reminder.due_at) / reminder.repeat_sec) + 1;
    db.prepare('UPDATE reminders SET due_at = ?, fired_at = ? WHERE id = ?')
      .run(reminder.due_at + missed * reminder.repeat_sec, at, id);
  } else {
    db.prepare("UPDATE reminders SET status = 'done', fired_at = ? WHERE id = ?").run(at, id);
  }
  return reminder;
}
export function cancelReminder(id) {
  return db.prepare("UPDATE reminders SET status = 'cancelled' WHERE id = ? AND status = 'pending'").run(id).changes > 0;
}
export function deleteReminder(id) {
  db.prepare('DELETE FROM reminders WHERE id = ?').run(id);
}

export function createAutomation(input = {}) {
  const { name, prompt, kind, token = '' } = input;
  const everySec = input.everySec ?? input.every_sec;
  const atTime = input.atTime ?? input.at_time;
  const nextRun = input.nextRun ?? input.next_run;
  const t = now();
  const info = db.prepare('INSERT INTO automations(name, prompt, kind, every_sec, at_time, weekdays, next_run, last_run, last_status, last_result, enabled, token, created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)')
    .run(String(name), String(prompt), String(kind), Math.max(0, Math.floor(Number(everySec) || 0)), String(atTime || ''), String(input.weekdays || ''), Number(nextRun) || 0, 0, '', '', 1, String(token || ''), t);
  return getAutomation(Number(info.lastInsertRowid));
}
export function getAutomation(id) {
  return db.prepare('SELECT * FROM automations WHERE id = ?').get(id) || null;
}
export function listAutomations(limit = 50) {
  return db.prepare('SELECT * FROM automations ORDER BY id DESC LIMIT ?').all(limit);
}
export function getWebhookByToken(token) {
  return db.prepare("SELECT * FROM automations WHERE kind = 'webhook' AND token = ?").get(String(token || '')) || null;
}
export function updateAutomation(id, patch) {
  const a = getAutomation(id);
  if (!a) return null;
  const next = { ...a, ...patch };
  db.prepare('UPDATE automations SET name = ?, prompt = ?, kind = ?, every_sec = ?, at_time = ?, weekdays = ?, next_run = ?, last_run = ?, last_status = ?, last_result = ?, enabled = ?, token = ? WHERE id = ?')
    .run(next.name, next.prompt, next.kind, next.every_sec ?? 0, next.at_time ?? '', next.weekdays ?? '', next.next_run ?? 0, next.last_run ?? 0, next.last_status ?? '', next.last_result ?? '', next.enabled ? 1 : 0, next.token ?? '', id);
  return getAutomation(id);
}
export function deleteAutomation(id) {
  return db.prepare('DELETE FROM automations WHERE id = ?').run(id).changes > 0;
}
export function dueAutomations(at = now(), limit = 10) {
  return db.prepare("SELECT * FROM automations WHERE enabled = 1 AND kind != 'webhook' AND next_run > 0 AND next_run <= ? ORDER BY next_run ASC LIMIT ?").all(at, limit);
}
export function nextAutomationTime() {
  const row = db.prepare("SELECT MIN(next_run) AS t FROM automations WHERE enabled = 1 AND kind != 'webhook' AND next_run > 0").get();
  return row?.t ?? null;
}

export function startRun(goalId) {
  const info = db.prepare('INSERT INTO runs(goal_id, started_at, status, steps) VALUES(?,?,?,0)').run(goalId, now(), 'running');
  return Number(info.lastInsertRowid);
}
export function finishRun(id, status, summary, steps) {
  db.prepare('UPDATE runs SET ended_at = ?, status = ?, summary = ?, steps = ? WHERE id = ?').run(now(), status, summary || '', steps || 0, id);
}
export function listRuns(goalId = null, limit = 20) {
  if (goalId) return db.prepare('SELECT * FROM runs WHERE goal_id = ? ORDER BY id DESC LIMIT ?').all(goalId, limit);
  return db.prepare('SELECT * FROM runs ORDER BY id DESC LIMIT ?').all(limit);
}

export function addEvent(type, text = '', data = null) {
  const t = now();
  const info = db.prepare('INSERT INTO events(type, text, data, created_at) VALUES(?,?,?,?)').run(type, text, J(data), t);
  db.prepare('DELETE FROM events WHERE id < (SELECT MAX(id) FROM events) - 800').run();
  return { id: Number(info.lastInsertRowid), type, text, data, created_at: t };
}
export function listEvents(limit = 100) {
  return db.prepare('SELECT * FROM events ORDER BY id DESC LIMIT ?').all(limit).reverse().map((e) => ({ ...e, data: P(e.data) }));
}

export function addAudit(entry = {}) {
  const info = db.prepare('INSERT INTO audit(at, actor, session_id, goal_id, action, target, status, detail, data) VALUES(?,?,?,?,?,?,?,?,?)')
    .run(Number(entry.at) || now(), String(entry.actor || 'agent').slice(0, 40), entry.sessionId ?? null, entry.goalId ?? null,
      String(entry.action || 'action').slice(0, 120), String(entry.target || '').slice(0, 500), String(entry.status || 'ok').slice(0, 40),
      String(entry.detail || '').slice(0, 2000), J(entry.data));
  db.prepare('DELETE FROM audit WHERE id < (SELECT MAX(id) FROM audit) - 5000').run();
  return Number(info.lastInsertRowid);
}
export function listAudit(limit = 200) {
  return db.prepare('SELECT * FROM audit ORDER BY id DESC LIMIT ?').all(Math.min(1000, Math.max(1, Number(limit) || 200))).map((r) => ({ ...r, data: P(r.data) }));
}
export function listApprovalHistory(limit = 100) {
  return db.prepare("SELECT * FROM audit WHERE action IN ('approval.requested','approval.approved','approval.denied','approval.question_requested','approval.question') ORDER BY id DESC LIMIT ?")
    .all(Math.min(500, Math.max(1, Number(limit) || 100))).map((r) => ({ ...r, data: P(r.data) }));
}

export function addSpend(entry = {}) {
  const prompt = Math.max(0, Math.round(Number(entry.promptTokens) || 0));
  const completion = Math.max(0, Math.round(Number(entry.completionTokens) || 0));
  const total = Math.max(prompt + completion, Math.round(Number(entry.totalTokens) || 0));
  const cost = Math.max(0, Number(entry.cost) || 0);
  const info = db.prepare('INSERT INTO spend(at, session_id, goal_id, turn_id, model, prompt_tokens, completion_tokens, total_tokens, cost, note) VALUES(?,?,?,?,?,?,?,?,?,?)')
    .run(Number(entry.at) || now(), entry.sessionId ?? null, entry.goalId ?? null, entry.turnId ?? null, String(entry.model || '').slice(0, 180), prompt, completion, total, cost, String(entry.note || '').slice(0, 300));
  db.prepare('DELETE FROM spend WHERE id < (SELECT MAX(id) FROM spend) - 5000').run();
  return { id: Number(info.lastInsertRowid), promptTokens: prompt, completionTokens: completion, totalTokens: total, cost };
}
export function listSpend(limit = 100, goalId = null) {
  const n = Math.min(1000, Math.max(1, Number(limit) || 100));
  if (goalId) return db.prepare('SELECT * FROM spend WHERE goal_id = ? ORDER BY id DESC LIMIT ?').all(goalId, n);
  return db.prepare('SELECT * FROM spend ORDER BY id DESC LIMIT ?').all(n);
}
export function spendTotals(goalId = null) {
  const row = goalId
    ? db.prepare('SELECT COUNT(*) AS calls, COALESCE(SUM(prompt_tokens),0) AS prompt, COALESCE(SUM(completion_tokens),0) AS completion, COALESCE(SUM(total_tokens),0) AS tokens, COALESCE(SUM(cost),0) AS cost FROM spend WHERE goal_id = ?').get(goalId)
    : db.prepare('SELECT COUNT(*) AS calls, COALESCE(SUM(prompt_tokens),0) AS prompt, COALESCE(SUM(completion_tokens),0) AS completion, COALESCE(SUM(total_tokens),0) AS tokens, COALESCE(SUM(cost),0) AS cost FROM spend').get();
  return { calls: row.calls, promptTokens: row.prompt, completionTokens: row.completion, tokens: row.tokens, cost: row.cost };
}
export function addCheckpoint(entry = {}) {
  const info = db.prepare('INSERT INTO checkpoints(at, session_id, goal_id, turn_id, path, rel, tool, before, after, created, undone) VALUES(?,?,?,?,?,?,?,?,?,?,0)')
    .run(now(), entry.sessionId ?? null, entry.goalId ?? null, entry.turnId ?? null, String(entry.path || ''), String(entry.rel || ''),
      String(entry.tool || 'write_file'), String(entry.before ?? ''), String(entry.after ?? ''), entry.created ? 1 : 0);
  return Number(info.lastInsertRowid);
}
function deferredRow(r) {
  if (!r) return null;
  return { ...r, args: P(r.args) || {} };
}
export function addDeferredApproval({ sessionId = null, tool, summary = '', scope = '', scopeLabel = '', args }) {
  const t = now();
  const info = db.prepare('INSERT INTO deferred_approvals(session_id, tool, summary, scope, scope_label, args, status, result, created_at, updated_at) VALUES(?,?,?,?,?,?,?,?,?,?)')
    .run(sessionId, String(tool), String(summary || '').slice(0, 4000), String(scope || ''), String(scopeLabel || ''), J(args || {}), 'pending', '', t, t);
  return getDeferredApproval(Number(info.lastInsertRowid));
}
export function getDeferredApproval(id) {
  return deferredRow(db.prepare('SELECT * FROM deferred_approvals WHERE id = ?').get(Number(id)));
}
export function listDeferredApprovals(sessionId, statuses = ['pending', 'approved', 'running']) {
  const list = Array.isArray(statuses) && statuses.length ? statuses : ['pending', 'approved', 'running'];
  const marks = list.map(() => '?').join(',');
  return db.prepare('SELECT * FROM deferred_approvals WHERE session_id = ? AND status IN (' + marks + ') ORDER BY id ASC')
    .all(sessionId, ...list).map(deferredRow);
}
export function updateDeferredApproval(id, patch = {}) {
  const row = getDeferredApproval(id);
  if (!row) return null;
  const next = { ...row, ...patch, updated_at: now() };
  db.prepare('UPDATE deferred_approvals SET status = ?, result = ?, updated_at = ? WHERE id = ?')
    .run(String(next.status || 'pending'), String(next.result ?? ''), next.updated_at, Number(id));
  return getDeferredApproval(id);
}
export function deleteDeferredApproval(id) {
  db.prepare('DELETE FROM deferred_approvals WHERE id = ?').run(Number(id));
}
export function listCheckpoints(limit = 50) {
  return db.prepare('SELECT id, at, session_id, goal_id, turn_id, rel, path, tool, created, undone, length(before) AS before_bytes, length(after) AS after_bytes FROM checkpoints ORDER BY id DESC LIMIT ?')
    .all(Math.min(500, Math.max(1, Number(limit) || 50)));
}
export function getCheckpoint(id) {
  return db.prepare('SELECT * FROM checkpoints WHERE id = ?').get(Number(id)) || null;
}
export function markCheckpointUndone(id) {
  return db.prepare('UPDATE checkpoints SET undone = 1 WHERE id = ?').run(Number(id)).changes > 0;
}

export function exportData() {
  const table = (name, order = 'id') => db.prepare('SELECT * FROM ' + name + ' ORDER BY ' + order + ' ASC').all();
  return {
    exportedAt: new Date().toISOString(),
    sessions: table('sessions'),
    messages: table('messages'),
    summaries: table('summaries', 'session_id'),
    memories: table('memories'),
    goals: table('goals'),
    runs: table('runs'),
    reminders: table('reminders'),
    automations: table('automations')
  };
}

export function backupDatabase(dest) {
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.rmSync(dest, { force: true });
  db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
  try {
    db.exec("VACUUM INTO '" + String(dest).replace(/'/g, "''") + "'");
  } catch {
    fs.copyFileSync(DB_PATH, dest);
  }
  return dest;
}

export function restoreDatabase(file) {
  const raw = fs.readFileSync(file);
  if (raw.length < 100 || raw.subarray(0, 16).toString('latin1') !== 'SQLite format 3\u0000') throw new Error('Not a SQLite database');
  const tmp = DB_PATH + '.restore-' + process.pid + '-' + Date.now();
  fs.writeFileSync(tmp, raw);
  let test;
  try {
    test = new DatabaseSync(tmp);
    const integrity = test.prepare('PRAGMA integrity_check').all();
    if (!integrity.length || String(Object.values(integrity[0])[0]).toLowerCase() !== 'ok') throw new Error('Database integrity check failed');
    const names = new Set(test.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((r) => r.name));
    for (const required of ['sessions', 'messages', 'goals', 'kv']) if (!names.has(required)) throw new Error('Backup is missing table: ' + required);
  } finally {
    try { test?.close(); } catch {}
  }
  const safety = DB_PATH + '.before-restore-' + Date.now();
  db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
  db.close();
  try { fs.copyFileSync(DB_PATH, safety); } catch {}
  try {
    fs.copyFileSync(tmp, DB_PATH);
    for (const side of ['-wal', '-shm']) { try { fs.rmSync(DB_PATH + side, { force: true }); } catch {} }
    openDb();
  } catch (err) {
    try { fs.copyFileSync(safety, DB_PATH); openDb(); } catch {}
    throw err;
  } finally {
    try { fs.rmSync(tmp, { force: true }); } catch {}
  }
  return { safety };
}

export function stats() {
  return {
    messages: db.prepare('SELECT COUNT(*) AS c FROM messages').get().c,
    memories: db.prepare('SELECT COUNT(*) AS c FROM memories').get().c,
    goals: db.prepare('SELECT COUNT(*) AS c FROM goals').get().c,
    runs: db.prepare('SELECT COUNT(*) AS c FROM runs').get().c,
    audit: db.prepare('SELECT COUNT(*) AS c FROM audit').get().c,
    spend: db.prepare('SELECT COUNT(*) AS c FROM spend').get().c,
    checkpoints: db.prepare('SELECT COUNT(*) AS c FROM checkpoints').get().c,
    dbBytes: fs.existsSync(DB_PATH) ? fs.statSync(DB_PATH).size : 0
  };
}

function archiveOld() {
  const cutoff = now() - 1000 * 60 * 60 * 24 * 120;
  db.prepare('DELETE FROM messages WHERE created_at < ? AND session_id NOT IN (SELECT id FROM sessions ORDER BY updated_at DESC LIMIT 10)').run(cutoff);
}
