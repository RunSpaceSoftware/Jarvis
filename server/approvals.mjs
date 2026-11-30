// In-code approval and question gate. Risky tool calls and ask_user block here
// until the *user* answers from the interface or the paired Telegram chat.
// The model cannot satisfy this by passing confirm=true: that argument is ignored.
import crypto from 'node:crypto';
import * as store from './store.mjs';

const pending = new Map();
const sessionGrants = new Set();
let seq = 0;
const MAX_SUMMARY = 4000;
const MAX_ANSWER = 4000;
const MAX_OPTIONS = 4;
const GRANTS_KEY = 'approval_scopes';

function alwaysGrants() {
  try {
    const list = JSON.parse(store.kvGet(GRANTS_KEY, '[]'));
    return Array.isArray(list) ? list.map(String) : [];
  } catch { return []; }
}
function grantKey(ctx, scope) {
  return String(ctx?.sessionId ?? 'default') + '|' + String(scope);
}
function granted(ctx, scope) {
  return sessionGrants.has(grantKey(ctx, scope)) || alwaysGrants().includes(String(scope));
}
function rememberGrant(ctx, scope, decision) {
  if (decision === 'session') sessionGrants.add(grantKey(ctx, scope));
  if (decision === 'always') {
    const list = alwaysGrants();
    if (!list.includes(String(scope))) {
      list.push(String(scope));
      store.kvSet(GRANTS_KEY, JSON.stringify(list));
    }
  }
}
export function approvalGrants() {
  return { session: [...sessionGrants], always: alwaysGrants() };
}
export function clearApprovalGrants() {
  sessionGrants.clear();
  store.kvSet(GRANTS_KEY, '[]');
}

function clean(value, max = MAX_SUMMARY) {
  return String(value ?? '').replace(/\0/g, '').trim().slice(0, max);
}

function cleanOptions(value) {
  if (!Array.isArray(value)) return [];
  const out = [];
  for (const raw of value) {
    const text = clean(raw, 60);
    if (text && !out.includes(text)) out.push(text);
    if (out.length >= MAX_OPTIONS) break;
  }
  return out;
}

function publicEntry(entry) {
  return {
    id: entry.id,
    kind: entry.kind,
    tool: entry.tool,
    summary: entry.summary,
    scope: entry.scope,
    scopeLabel: entry.scopeLabel,
    options: entry.options.slice(),
    createdAt: entry.createdAt,
    expiresAt: entry.expiresAt
  };
}

function openRequest(ctx, kind, tool, summary, options = [], scope = '', scopeLabel = '') {
  const id = ++seq;
  const text = clean(summary);
  if (!text) return Promise.reject(new Error(kind === 'question' ? 'question is required' : 'approval summary is required'));
  const timeoutMs = Math.max(30, Number(ctx.cfg?.agent?.approvalTimeoutSec) || 300) * 1000;
  const cleanOpts = cleanOptions(options);
  return new Promise((resolve, reject) => {
    const entry = {
      id,
      kind,
      tool: clean(tool, 120) || (kind === 'question' ? 'question' : 'action'),
      summary: text,
      scope: clean(scope, 300),
      scopeLabel: clean(scopeLabel, 160),
      options: cleanOpts,
      createdAt: Date.now(),
      expiresAt: Date.now() + timeoutMs,
      messageId: 0,
      chatId: '',
      answer: '',
      token: crypto.randomBytes(8).toString('hex'),
      requestKey: crypto.randomBytes(8).toString('hex'),
      finish: null
    };
    const finish = (outcome) => {
      if (!pending.has(id)) return;
      pending.delete(id);
      clearTimeout(entry.timer);
      ctx.signal?.removeEventListener?.('abort', onAbort);
      entry.answer = clean(outcome.answer, MAX_ANSWER);
      const decision = kind === 'question' ? 'answered' : (outcome.decision || (outcome.approved ? 'once' : 'deny'));
      const approved = kind === 'question' ? Boolean(outcome.approved) : decision !== 'deny' && Boolean(outcome.approved);
      const action = kind === 'question' ? 'answered' : (approved ? 'approved' : 'denied');
      if (approved && kind === 'approval' && (decision === 'session' || decision === 'always')) rememberGrant(ctx, entry.scope, decision);
      try { ctx.emit?.('approval', { action, id, kind, decision, scope: entry.scope, scopeLabel: entry.scopeLabel, reason: String(outcome.reason || ''), answer: entry.answer }); } catch {}
      try { Promise.resolve(ctx.telegram?.markRequest?.(entry, outcome.label)).catch(() => {}); } catch {}
      try {
        store.addAudit({
          actor: String(outcome.by || 'user'), sessionId: ctx.sessionId ?? null, goalId: ctx.goalId ?? null,
          action: kind === 'question' ? 'approval.question' : 'approval.' + action,
          target: entry.tool, status: action,
          detail: entry.scopeLabel || entry.tool, data: { id, requestKey: entry.requestKey, decision, scope: entry.scope, reason: String(outcome.reason || '') }
        });
      } catch {}
      if (kind === 'question') {
        if (outcome.approved) resolve(entry.answer);
        else reject(new Error('Question not answered (' + (outcome.reason || 'no answer') + ').'));
      } else if (approved) {
        resolve();
      } else {
        reject(new Error('Not approved (' + (outcome.reason || 'denied') + '). Do not retry this action unless the user asks again.'));
      }
    };
    const onAbort = () => finish({ approved: false, reason: 'the turn was stopped', label: '⏹ Cancelled #' + id });
    entry.finish = finish;
    entry.timer = setTimeout(() => finish({ approved: false, reason: 'timed out waiting for the user', label: '⌛ Timed out #' + id }), timeoutMs);
    pending.set(id, entry);
    ctx.signal?.addEventListener('abort', onAbort, { once: true });
    try { ctx.emit?.('approval', { action: 'requested', id, kind, tool: entry.tool, summary: text, scope: entry.scope, scopeLabel: entry.scopeLabel, options: cleanOpts, expiresAt: entry.expiresAt }); } catch {}
    try {
      store.addAudit({
        actor: 'agent', sessionId: ctx.sessionId ?? null, goalId: ctx.goalId ?? null,
        action: kind === 'question' ? 'approval.question_requested' : 'approval.requested',
        target: entry.tool, status: 'pending', detail: text.slice(0, 500),
        data: { id, requestKey: entry.requestKey, scope: entry.scope, scopeLabel: entry.scopeLabel }
      });
    } catch {}
    if (ctx.signal?.aborted) { finish({ approved: false, reason: 'the turn was stopped', label: '⏹ Cancelled #' + id }); return; }
    if (ctx.telegram?.ready?.()) {
      const onMessageId = (messageId, chatId) => {
        entry.messageId = Number(messageId) || 0;
        entry.chatId = String(chatId || '');
      };
      if (kind === 'approval') {
        const keyboard = { inline_keyboard: [[
          { text: 'Once', callback_data: 'approval:' + id + ':' + entry.token + ':once' },
          { text: 'This session', callback_data: 'approval:' + id + ':' + entry.token + ':session' }
        ], [
          { text: 'Always', callback_data: 'approval:' + id + ':' + entry.token + ':always' },
          { text: 'Deny', callback_data: 'approval:' + id + ':' + entry.token + ':deny' }
        ]] };
        ctx.telegram.send('🔐 Approval needed #' + id + ' — ' + entry.tool + '\n\n' + text + '\n\nOnce = this request, session = this chat until restart, always = saved. (or /approve ' + id + ' /deny ' + id + ')', undefined, { replyMarkup: keyboard, onMessageId }).catch(() => {});
      } else {
        const keyboard = cleanOpts.length ? { inline_keyboard: cleanOpts.map((option, index) => [{
          text: option,
          callback_data: 'ask:' + id + ':' + entry.token + ':' + index
        }]) } : undefined;
        const hint = cleanOpts.length ? 'Tap an option, or reply to this message with your own answer.' : 'Reply to this message with your answer.';
        ctx.telegram.send('❓ Question #' + id + '\n\n' + text + '\n\n' + hint, undefined, { replyMarkup: keyboard, onMessageId }).catch(() => {});
      }
    }
  });
}

export function listApprovals() {
  return [...pending.values()].map(publicEntry);
}

export function getPending(id) {
  const entry = pending.get(Number(id));
  return entry ? { ...publicEntry(entry), token: entry.token } : null;
}

export function pendingQuestionForMessage(chatId, messageId) {
  const chat = String(chatId || '');
  const message = Number(messageId) || 0;
  if (!message) return null;
  for (const entry of pending.values()) {
    if (entry.kind === 'question' && entry.messageId === message && entry.chatId === chat) return { id: entry.id };
  }
  return null;
}

export function resolveApproval(id, decision, by = 'user') {
  const entry = pending.get(Number(id));
  if (!entry || entry.kind !== 'approval') return false;
  if (typeof decision === 'boolean') decision = decision ? 'once' : 'deny';
  const mode = ['once', 'session', 'always', 'deny'].includes(String(decision)) ? String(decision) : 'deny';
  const approved = mode !== 'deny';
  entry.finish?.({
    approved,
    decision: mode,
    by,
    reason: approved ? 'approved ' + mode + ' by ' + by : 'denied by ' + by,
    label: (approved ? '✅ Approved #' : '🚫 Denied #') + entry.id
  });
  return true;
}

export function answerQuestion(id, answer, by = 'user') {
  const entry = pending.get(Number(id));
  if (!entry || entry.kind !== 'question') return false;
  const text = clean(answer, MAX_ANSWER);
  if (!text) return false;
  entry.finish?.({ approved: true, answer: text, reason: 'answered by ' + by, label: '✅ Answered #' + entry.id });
  return true;
}

export function denyAll(reason = 'cancelled') {
  for (const entry of [...pending.values()]) {
    entry.finish?.({ approved: false, reason, label: '⏹ Cancelled #' + entry.id });
  }
}

// ctx: { cfg, signal, emit, telegram, sessionId, goalId }. scope is the standing grant key.
export function requireApproval(ctx, tool, summary, scope = '', scopeLabel = '') {
  if (ctx.cfg?.safety?.requireApproval === false) return Promise.resolve();
  const key = String(scope || tool);
  const label = String(scopeLabel || tool);
  if (granted(ctx, key)) {
    try {
      store.addAudit({ actor: 'system', sessionId: ctx.sessionId ?? null, goalId: ctx.goalId ?? null, action: 'approval.granted', target: tool, status: 'auto', detail: label, data: { scope: key } });
    } catch {}
    return Promise.resolve();
  }
  return openRequest(ctx, 'approval', tool, summary, [], key, label).then(() => undefined);
}

// ctx: { cfg, signal, emit, telegram }. Resolves with the user's answer, throws on timeout / abort.
export function askUser(ctx, question, options = []) {
  return openRequest(ctx, 'question', 'question', question, options);
}
