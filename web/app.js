const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

const state = {
  config: null,
  approvals: [],
  audit: [],
  spend: [],
  spendTotals: null,
  checkpoints: [],
  grants: { session: [], always: [] },
  agent: { mode: 'idle', goals: [], mcp: [], skills: [], telegram: { state: 'off' }, uptime: 0 },
  goals: [],
  automations: [],
  memories: [],
  skills: [],
  mcp: [],
  sessions: [],
  sessionId: null,
  messages: [],
  files: [],
  uploading: 0,
  view: 'chat',
  searchSeq: 0,
  approvalHistory: [],
  deferredApprovals: [],
  streaming: null,
  toolChips: new Map(),
  lastAssistant: '',
  activities: [],
  wake: false,
  speak: true,
  listening: false,
  speaking: false,
  audio: null,
  audioUrl: '',
  ttsWarned: false,
  ttsError: '',
  speechSeq: 0,
  voiceLeader: false,
  lastSpoken: '',
  lastSpokenAt: 0,
  recMode: 'command',
  armedUntil: 0,
  voiceSupported: false,
  voiceStream: null,
  audioCtx: null,
  micSource: null,
  voiceSink: null,
  analyser: null,
  capture: null,
  recorder: null,
  voiceGen: 0,
  starting: false,
  voiceStatus: ''
};

const VIEW_META = {
  chat: ['Command', 'LOCAL COMMAND INTELLIGENCE'],
  inbox: ['Approval inbox', 'DECISIONS WAITING ON YOU'],
  missions: ['Missions', 'AUTONOMOUS GOALS'],
  automation: ['Automation', 'SCHEDULES & WEBHOOKS'],
  memory: ['Memory', 'LONG-TERM CONTEXT'],
  audit: ['Audit & Spend', 'TRACE, COST & UNDO'],
  skills: ['Skills', 'PROCEDURAL KNOWLEDGE'],
  mcp: ['MCP Servers', 'EXTERNAL TOOLS'],
  settings: ['Settings', 'SYSTEM CONFIGURATION']
};

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>\"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '\"': '&quot;', "'": '&#39;' }[c]));
}

function renderMarkdown(text) {
  const parts = String(text ?? '').split('```');
  return parts.map((part, i) => {
    if (i % 2 === 1) {
      const body = part.replace(/^[a-zA-Z0-9_+-]*\n/, '');
      return '<pre><code>' + escapeHtml(body) + '</code></pre>';
    }
    let html = escapeHtml(part);
    html = html.replace(/`([^`\n]+)`/g, '<code>$1</code>');
    html = html.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
    html = html.replace(/\[([^\]]+)\]\((https?:[^)]+)\)/g, '<a href="$2" target="_blank" rel="noreferrer">$1</a>');
    html = html.replace(/(^|[\s(])(https?:\/\/[^\s<]+)/g, '$1<a href="$2" target="_blank" rel="noreferrer">$2</a>');
    html = html.replace(/\n/g, '<br>');
    return html;
  }).join('');
}

async function api(path, opts = {}) {
  const res = await fetch(path, {
    method: opts.method || 'GET',
    headers: opts.body ? { 'Content-Type': 'application/json' } : undefined,
    body: opts.body ? JSON.stringify(opts.body) : undefined
  });
  let data = {};
  try { data = await res.json(); } catch { data = { ok: false, error: 'Invalid response' }; }
  if (!res.ok || data.ok === false) throw new Error(data.error || ('HTTP ' + res.status));
  return data;
}

let toastTimer;
function toast(message, isError = false) {
  const el = $('#toast');
  el.textContent = message;
  el.classList.toggle('error', isError);
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), 4200);
}

function scrollBottom(force = false) {
  const el = $('#messages');
  if (!el) return;
  const near = el.scrollHeight - el.scrollTop - el.clientHeight < 180;
  if (force || near) el.scrollTop = el.scrollHeight;
}

function timeOf(ts) {
  try { return new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }); } catch { return ''; }
}

function whenIn(ts) {
  if (!ts) return '—';
  const diff = Number(ts) - Date.now();
  if (diff <= 0) return 'due now';
  const mins = Math.ceil(diff / 60000);
  if (mins < 60) return 'in ' + mins + 'm';
  return 'in ' + Math.round(mins / 60) + 'h';
}

async function loadBootstrap() {
  const data = await api('/api/bootstrap');
  state.config = data.config;
  state.agent = data.state;
  state.goals = data.state.goals || [];
  state.automations = data.state.automations || [];
  state.memories = data.memories || [];
  state.skills = data.state.skills || [];
  state.mcp = data.state.mcp || [];
  state.approvals = data.state.approvals || [];
  state.sessions = data.sessions || [];
  state.sessionId = data.state.sessionId;
  state.speak = Boolean(data.config.voice?.autoSpeak);
  state.wake = false;
  renderSessions();
  renderMessages(data.messages || []);
  hydrateSettings();
  renderAll();
  seedActivity(data.events || []);
  renderApprovals();
  return data;
}

function renderSessions() {
  const sel = $('#sessionSelect');
  if (!sel) return;
  sel.innerHTML = state.sessions.map((s) => {
    const label = (s.title || 'Thread') + ' · ' + new Date(s.updated_at).toLocaleDateString();
    return '<option value="' + s.id + '"' + (s.id === state.sessionId ? ' selected' : '') + '>' + escapeHtml(label) + '</option>';
  }).join('') || '<option>Thread</option>';
}

let searchTimer;
function openSearch() {
  $('#searchOverlay').hidden = false;
  const input = $('#searchInput');
  input.focus();
  input.select();
  if (!input.value.trim()) renderSearchResults([], '');
}

function closeSearch() {
  $('#searchOverlay').hidden = true;
}

function queueSearch() {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(runSearch, 220);
}

async function runSearch() {
  const q = $('#searchInput').value.trim();
  const seq = ++state.searchSeq;
  if (q.length < 2) { renderSearchResults([], q); return; }
  try {
    const data = await api('/api/search?q=' + encodeURIComponent(q));
    if (seq === state.searchSeq) renderSearchResults(data.results || [], q);
  } catch (err) {
    if (seq === state.searchSeq) $('#searchResults').innerHTML = '<div class="search-empty">' + escapeHtml(err.message) + '</div>';
  }
}

function renderSearchResults(results, query) {
  const el = $('#searchResults');
  if (!query) { el.innerHTML = '<div class="search-empty">Search prompts and replies across every thread.</div>'; return; }
  if (query.length < 2) { el.innerHTML = '<div class="search-empty">Type at least two characters.</div>'; return; }
  if (!results.length) { el.innerHTML = '<div class="search-empty">Nothing matches “' + escapeHtml(query) + '”.</div>'; return; }
  el.innerHTML = results.map((r) => [
    '<button class="search-result" type="button" data-search-session="' + Number(r.session_id) + '" data-search-message="' + Number(r.id) + '">',
    '<div class="search-meta"><span>' + escapeHtml(r.session_title || 'Thread') + ' · ' + (r.role === 'user' ? 'You' : 'Jarvis') + '</span><span>' + shortTime(r.created_at) + '</span></div>',
    '<div class="search-snippet">' + escapeHtml(r.snippet || '') + '</div>',
    '</button>'
  ].join('')).join('');
}

async function openSearchResult(sessionId, messageId) {
  closeSearch();
  await switchSession(sessionId, messageId);
}

function highlightMessage(id) {
  requestAnimationFrame(() => {
    const el = $('.msg[data-message-id="' + Number(id) + '"]');
    const box = $('#messages');
    if (!el || !box) { toast('The matching message is outside the loaded history', true); return; }
    const prev = box.style.scrollBehavior;
    box.style.scrollBehavior = 'auto';
    box.scrollTop += el.getBoundingClientRect().top - box.getBoundingClientRect().top - Math.max(20, (box.clientHeight - el.offsetHeight) / 2);
    box.style.scrollBehavior = prev;
    el.classList.add('highlight');
    setTimeout(() => el.classList.remove('highlight'), 1900);
  });
}

function emptyChatHtml() {
  return [
    '<div class="empty-chat">',
    '  <div class="glyph">J</div>',
    '  <h2>At your service.</h2>',
    '  <p>I can build, research, operate this machine, run missions while you sleep, and report on Telegram. Speak or type — I will act.</p>',
    '  <div class="suggestions">',
    '    <button class="suggestion" data-prompt="Give me a tour of this workspace and tell me what you can do with it.">Tour this workspace</button>',
    '    <button class="suggestion" data-prompt="Research the most useful MCP servers for coding and set up the best one.">Set up an MCP server</button>',
    '    <button class="suggestion" data-prompt="Create a mission to audit this project, fix one real issue, and report back.">Start a mission</button>',
    '    <button class="suggestion" data-prompt="What do you remember about me and my projects?">Recall memory</button>',
    '  </div>',
    '</div>'
  ].join('');
}

function renderMessages(messages) {
  if (deltaRaf) { cancelAnimationFrame(deltaRaf); deltaRaf = 0; }
  deltaBuf = '';
  state.streaming = null;
  const el = $('#messages');
  state.messages = [];
  el.innerHTML = '';
  if (!messages.length) { el.innerHTML = emptyChatHtml(); return; }
  for (const m of messages) appendMessage(m, false);
  scrollBottom(true);
}

function appendMessage(message, animate = true) {
  if (!message || message.hidden) return;
  if (message.role === 'tool') return;
  if (message.role === 'assistant' && !String(message.content || '').trim()) return;
  const el = $('#messages');
  const empty = $('.empty-chat', el);
  if (empty) el.innerHTML = '';
  if (message.id && !state.messages.some((m) => m.id === message.id)) state.messages.push(message);
  const isUser = message.role === 'user';
  const source = message.source === 'telegram' ? ' via telegram' : '';
  const id = Number(message.id) || 0;
  const files = Array.isArray(message.attachments) ? message.attachments : [];
  const fileHtml = files.length ? '<div class="msg-files">' + files.map((f) => '<span class="msg-file" title="' + escapeHtml(f.path || '') + '">📎 ' + escapeHtml(f.name || 'file') + '</span>').join('') + '</div>' : '';
  const action = id ? '<div class="msg-actions"><button class="msg-action" type="button" title="' + (isUser ? 'Edit and resend — removes this message and everything after it' : 'Regenerate — removes this reply and everything after it') + '" ' + (isUser ? 'data-edit-message="' + id + '"' : 'data-regenerate-message="' + id + '"') + '>' + (isUser ? 'Edit' : 'Regenerate') + '</button></div>' : '';
  const wrap = document.createElement('div');
  wrap.className = 'msg ' + (isUser ? 'user' : 'jarvis') + (message.source === 'telegram' ? ' telegram' : '');
  wrap.dataset.messageId = id || '';
  if (!animate) wrap.style.animation = 'none';
  wrap.innerHTML = [
    isUser ? '' : '<div class="avatar">J</div>',
    '<div class="msg-body">',
    '  <div class="msg-meta"><b>' + (isUser ? 'You' : 'Jarvis') + source + '</b><span>' + timeOf(message.created_at) + '</span></div>',
    '  <div class="bubble">' + renderMarkdown(message.content) + '</div>',
    fileHtml,
    action,
    '</div>'
  ].join('');
  el.appendChild(wrap);
  if (animate) scrollBottom();
}

let deltaBuf = '';
let deltaRaf = 0;

function flushDelta() {
 deltaRaf = 0;
 if (!deltaBuf) return;
 const text = deltaBuf;
 deltaBuf = '';
 ensureStream().textContent += text;
 scrollBottom();
}

function ensureStream() {
  if (state.streaming) return state.streaming;
  const el = $('#messages');
  const empty = $('.empty-chat', el);
  if (empty) el.innerHTML = '';
  const wrap = document.createElement('div');
  wrap.className = 'msg jarvis streaming';
  wrap.innerHTML = '<div class="avatar">J</div><div class="msg-body"><div class="msg-meta"><b>Jarvis</b><span>now</span></div><div class="bubble"></div></div>';
  el.appendChild(wrap);
  state.streaming = $('.bubble', wrap);
  scrollBottom();
  return state.streaming;
}

function finalizeStream(content) {
  if (deltaRaf) { cancelAnimationFrame(deltaRaf); deltaRaf = 0; }
  deltaBuf = '';
  if (!state.streaming) return false;
  const bubble = state.streaming;
  const wrap = bubble.closest('.msg');
  if (String(content || '').trim()) bubble.innerHTML = renderMarkdown(content);
  else wrap.remove();
  wrap.classList.remove('streaming');
  state.streaming = null;
  mediaScroll();
  return true;
}

function mediaScroll() { scrollBottom(); }

function addToolChip(event) {
  const el = $('#messages');
  const empty = $('.empty-chat', el);
  if (empty) el.innerHTML = '';
  const chip = document.createElement('div');
  chip.className = 'tool-chip';
  chip.innerHTML = '<span class="gear"></span><b>' + escapeHtml(event.name || 'tool') + '</b><span class="preview">' + escapeHtml(argsPreview(event.args)) + '</span>';
  el.appendChild(chip);
  state.toolChips.set(event.id || String(Date.now() + Math.random()), chip);
  scrollBottom();
}

function argsPreview(args) {
  if (!args || typeof args !== 'object') return '';
  const first = Object.entries(args)[0];
  if (!first) return '';
  const value = typeof first[1] === 'string' ? first[1] : JSON.stringify(first[1]);
  return String(value).replace(/\s+/g, ' ').slice(0, 110);
}

function finishToolChip(event) {
  const chip = state.toolChips.get(event.id);
  if (!chip) return;
  chip.classList.add(event.ok ? 'done' : 'fail');
  const gear = $('.gear', chip);
  if (gear) gear.textContent = event.ok ? '✓' : '✗';
  const preview = $('.preview', chip);
  if (preview) preview.textContent = String(event.preview || '').replace(/\s+/g, ' ').slice(0, 130);
  chip.title = event.preview || '';
  mediaScroll();
}

function seedActivity(events) {
  state.activities = events.slice(-30).map((e) => ({ at: e.created_at, type: e.type, text: e.text || e.type }));
  renderActivity();
}

function pushActivity(type, text) {
  state.activities.push({ at: Date.now(), type, text: String(text || '') });
  if (state.activities.length > 40) state.activities.shift();
  renderActivity();
}

function renderActivity() {
  const el = $('#activity');
  if (!el) return;
  if (!state.activities.length) { el.innerHTML = '<div class="activity-empty">Waiting for events…</div>'; return; }
  el.innerHTML = state.activities.slice(-16).map((a) => {
    const cls = ['error', 'tool', 'goal'].includes(a.type) ? a.type : '';
    return '<div class="activity-item ' + cls + '"><span class="activity-time">' + timeOf(a.at) + '</span><span><b>' + escapeHtml(a.type) + '</b> ' + escapeHtml(a.text) + '</span></div>';
  }).join('');
  el.scrollTop = el.scrollHeight;
}

function renderHud() {
  const a = state.agent || {};
  const busy = a.mode === 'working' || a.running;
  const pill = $('#statusPill');
  pill.classList.toggle('busy', Boolean(busy));
  $('#statusText').textContent = state.listening ? 'Listening' : busy ? 'Working' : 'Standby';
  const orb = $('#orb');
  if (orb) {
    orb.classList.toggle('working', Boolean(busy) && !state.listening && !state.speaking);
    orb.classList.toggle('listening', state.listening);
    orb.classList.toggle('speaking', state.speaking);
  }
  const hudState = $('#hudState');
  if (hudState) hudState.textContent = state.listening ? 'LISTENING' : state.speaking ? 'SPEAKING' : busy ? 'WORKING' : 'STANDBY';
  const hudDetail = $('#hudDetail');
  if (hudDetail) hudDetail.textContent = a.detail || 'All systems nominal';
  const model = state.config?.model?.model || '—';
  $('#telModel').textContent = model;
  $('#telModel').title = model;
  $('#telSkills').textContent = (state.skills || []).length;
  $('#telMcp').textContent = (state.mcp || []).filter((m) => m.state === 'ready').length + '/' + (state.mcp || []).length;
  $('#telQueue').textContent = a.queued || 0;
  $('#telTokens').textContent = (a.tokens || 0).toLocaleString() + (a.cost ? ' · ' + money(a.cost) : '');
  $('#telUptime').textContent = Math.floor((a.uptime || 0) / 60) + 'm';
  const input = $('#input');
  if (input) input.placeholder = busy ? 'Steer Jarvis while it works — it reads this at its next step…' : 'Tell Jarvis what to do…';
  const note = $('#composerNote');
  if (note) {
    const queued = a.queued || 0;
    note.textContent = queued
      ? queued + ' message' + (queued === 1 ? '' : 's') + ' queued — Jarvis sees them between steps'
      : busy ? 'Working — type to steer'
      : state.config && !state.config.model.configured ? 'No model key — add one in Settings' : '';
  }
  const tg = a.telegram || { state: 'off' };
  const tgOn = tg.state === 'polling' || tg.state === 'idle';
  $('#tgDot').classList.toggle('on', tgOn);
  $('#telegramFoot').textContent = tgOn ? (tg.paired ? 'Telegram paired · ' + (tg.bot || '') : 'Telegram online · not paired') : 'Telegram ' + (tg.state || 'offline');
  const active = (state.goals || []).find((g) => g.status === 'active');
  const box = $('#hudMission');
  if (!active) {
    box.className = 'mission-empty';
    box.innerHTML = 'No active mission.<br>Deploy one to let Jarvis work while you are away.';
    $('#missionSignal').style.opacity = '0.25';
  } else {
    box.className = '';
    $('#missionSignal').style.opacity = '1';
    box.innerHTML = [
      '<div class="mission-name">#' + active.id + ' · ' + escapeHtml(active.title) + '</div>',
      '<div class="progress"><i style="width:' + (active.progress || 0) + '%"></i></div>',
      '<div class="mission-foot"><span>' + (active.progress || 0) + '%</span><span id="missionNext">' + whenIn(active.next_wake) + '</span></div>',
      active.note ? '<div class="mission-note">' + escapeHtml(String(active.note).slice(0, 150)) + '</div>' : ''
    ].join('');
  }
}

function renderAll() {
  renderHud();
  renderGoals();
  renderAutomations();
  renderReminders();
  renderMemories();
  renderSkills();
  renderMcp();
  renderSystem();
  updateVoiceUi();
}

function handleEvent(event) {
  switch (event.type) {
    case 'state': {
      state.agent = event;
      state.goals = event.goals || state.goals;
      state.automations = event.automations || state.automations;
      state.skills = event.skills || state.skills;
      state.mcp = event.mcp || state.mcp;
      state.approvals = event.approvals || [];
      state.deferredApprovals = event.deferred || state.deferredApprovals || [];
      renderApprovals();
      renderHud();
      if (state.view === 'missions') { renderGoals(); renderReminders(); }
      if (state.view === 'automation') renderAutomations();
      if (state.view === 'mcp') renderMcp();
      if (state.view === 'skills') renderSkills();
      break;
    }
    case 'conversation':
      if (event.sessionId === state.sessionId) {
        state.streaming = null;
        renderMessages(event.messages || []);
      }
      break;
    case 'message': {
      const m = event.message;
      if (!m || m.hidden || m.role === 'tool') break;
      if (m.role === 'assistant') {
        if (String(m.content || '').trim()) {
          state.lastAssistant = m.content;
          if (!finalizeStream(m.content)) appendMessage(m);
        } else if (m.tool_calls?.length) {
          finalizeStream('');
        }
      } else {
        appendMessage(m);
      }
      break;
    }
    case 'delta':
      if (event.text) {
        deltaBuf += event.text;
        if (!deltaRaf) deltaRaf = requestAnimationFrame(flushDelta);
      }
      break;
    case 'tool_start': addToolChip(event); break;
    case 'tool_end': finishToolChip(event); break;
    case 'spend': {
      const row = {
        ...event,
        prompt_tokens: event.prompt_tokens ?? event.promptTokens ?? 0,
        completion_tokens: event.completion_tokens ?? event.completionTokens ?? 0,
        total_tokens: event.total_tokens ?? event.totalTokens ?? 0,
        goal_id: event.goal_id ?? event.goalId ?? null
      };
      state.spend = [row, ...(state.spend || [])].slice(0, 100);
      if (state.agent) {
        state.agent.tokens = event.turnTokens ?? state.agent.tokens;
        state.agent.cost = event.turnCost ?? state.agent.cost;
      }
      if (state.view === 'audit') { renderSpend(); refreshAudit().catch(() => {}); }
      renderHud();
      break;
    }
    case 'budget':
      toast(event.text || 'Budget stop', true);
      if (state.view === 'audit') refreshAudit().catch(() => {});
      break;
    case 'turn_start': state.lastAssistant = ''; break;
    case 'turn_end':
      finalizeStream('');
      if (state.speak && state.lastAssistant) speak(state.lastAssistant);
      state.lastAssistant = '';
      break;
    case 'reminder': {
      if (event.action === 'fired') {
        toast(event.text);
        pushActivity('goal', event.text);
        if (state.speak) speak(event.text);
        if (event.reminder && !event.reminder.repeat_sec) state.agent.reminders = (state.agent.reminders || []).filter((r) => r.id !== event.reminder.id);
      } else if (event.action === 'created' && event.reminder) {
        toast(event.text);
        const list = (state.agent.reminders || []).filter((r) => r.id !== event.reminder.id);
        list.push(event.reminder);
        list.sort((a, b) => a.due_at - b.due_at);
        state.agent.reminders = list;
      } else if (event.action === 'cancelled') {
        state.agent.reminders = (state.agent.reminders || []).filter((r) => r.id !== event.id);
      }
      renderReminders();
      break;
    }
    case 'automation':
      if (event.action === 'deleted') {
        state.automations = state.automations.filter((a) => a.id !== event.id);
        state.agent.automations = state.automations;
      } else if (event.automation) {
        putAutomation(event.automation);
      }
      if (state.view === 'automation') renderAutomations();
      break;
    case 'goal':
      if (event.id) {
        const idx = state.goals.findIndex((g) => g.id === event.id);
        if (idx >= 0) state.goals[idx] = event; else state.goals.unshift(event);
      } else {
        loadBootstrap().catch(() => {});
      }
      renderGoals();
      renderHud();
      break;
    case 'mcp':
      state.mcp = event.servers || state.mcp;
      state.agent.mcp = state.mcp;
      renderHud();
      renderMcp();
      break;
    case 'telegram':
      state.agent.telegram = event;
      renderHud();
      break;
    case 'log':
      pushActivity(event.level === 'error' ? 'error' : 'tool', event.text);
      if (event.level === 'error') toast(event.text, true);
      break;
    case 'error': toast(event.text || 'Something went wrong', true); break;
    case 'queued':
      $('#composerNote').textContent = event.queued > 1 ? event.queued + ' messages queued' : '';
      break;
    case 'steer':
      toast('Steering applied — Jarvis will adjust at the next step');
      break;
    case 'memory':
      pushActivity('goal', event.action === 'compacted' ? 'Context compacted' : 'Memory updated');
      refreshMemories().catch(() => {});
      break;
    case 'session':
      if (!state.switching && event.id !== state.sessionId) loadBootstrap().catch(() => {});
      break;
    case 'deferred_approval': {
      if (event.action === 'queued') {
        state.deferredApprovals = (state.deferredApprovals || []).filter((d) => d.id !== event.id).concat([{
          id: event.id, requestId: event.requestId, tool: event.tool, summary: event.summary, status: 'pending'
        }]);
        toast('Approval needed: ' + (event.tool || 'action') + ' — Jarvis can keep working; open Inbox');
      } else {
        const row = (state.deferredApprovals || []).find((d) => d.id === event.id);
        if (row) row.status = event.action;
        if (event.action === 'done') toast('Approved action finished: ' + (event.tool || '')); 
        if (event.action === 'error') toast('Approved action failed: ' + (event.tool || ''), true);
      }
      if (state.view === 'inbox') refreshInbox().catch(() => {});
      renderApprovals();
      break;
    }
    case 'approval': {
      if (event.action === 'requested') {
        if (!state.approvals.some((a) => a.id === event.id)) state.approvals.push({
          id: event.id,
          kind: event.kind || 'approval',
          tool: event.tool,
          summary: event.summary,
          scope: event.scope,
          scopeLabel: event.scopeLabel,
          options: event.options || [],
          expiresAt: event.expiresAt,
          deferredId: event.deferredId || 0
        });
        toast((event.kind === 'question' ? 'Jarvis has a question' : 'Approval needed') + (event.tool ? ': ' + event.tool : '') + ' — open Inbox');
      } else {
        state.approvals = state.approvals.filter((a) => a.id !== event.id);
        if (state.view === 'inbox') setTimeout(() => { if (state.view === 'inbox') refreshApprovalHistory().catch(() => {}); }, 150);
      }
      renderApprovals();
      break;
    }
  }
}

function renderApprovals() {
  const el = $('#approvalInbox');
  const list = (state.approvals || []).filter((a) => !a.deferredId);
  const badge = $('#inboxBadge');
  if (badge) {
    badge.hidden = !list.length;
    badge.textContent = String(list.length);
  }
  const deferred = (state.deferredApprovals || []).filter((d) => d.status === 'pending' || d.status === 'approved' || d.status === 'running' || d.status === 'error');
  const count = $('#pendingCount');
  if (count) count.textContent = String(list.length + deferred.length);
  if (badge) {
    badge.hidden = !(list.length + deferred.length);
    badge.textContent = String(list.length + deferred.length);
  }
  if (!el) return;
  const deferredHtml = deferred.map((d) => [
    '<div class="approval deferred" data-id="' + Number(d.id) + '">',
    '<div class="approval-head"><b>Will run after approval</b><span>' + escapeHtml(d.tool || 'action') + '</span></div>',
    '<div class="approval-scope">' + (d.status === 'running' ? 'Running now…' : d.status === 'approved' ? 'Approved — queued to run' : d.status === 'error' ? 'Approved, but the action failed — see the audit trail' : 'Jarvis is working on other steps meanwhile') + '</div>',
    d.summary ? '<div class="approval-body">' + escapeHtml(String(d.summary).slice(0, 4000)) + '</div>' : '',
    d.requestId && d.status === 'pending' ? '<div class="btn-row"><button class="btn primary" type="button" data-approval="approve" data-scope="once">Once</button><button class="btn" type="button" data-approval="approve" data-scope="session">This session</button><button class="btn" type="button" data-approval="approve" data-scope="always">Always</button><button class="btn danger" type="button" data-approval="deny" data-scope="deny">Deny</button></div>' : '',
    '</div>'
  ].join('')).join('');
  if (!list.length && !deferred.length) { el.innerHTML = '<div class="approval-empty">Nothing is waiting. Shell commands, sensitive actions and questions land here.</div>'; return; }
  el.innerHTML = deferredHtml + list.map((a) => {
    const id = Number(a.id);
    const question = a.kind === 'question';
    const options = Array.isArray(a.options) ? a.options : [];
    const actions = question
      ? [
          options.length ? '<div class="approval-options">' + options.map((option, index) => '<button class="btn" type="button" data-answer-option="' + index + '">' + escapeHtml(option) + '</button>').join('') + '</div>' : '',
          '<div class="answer-row"><input class="answer-input" data-answer-input maxlength="2000" placeholder="Type your answer..." autocomplete="off"><button class="btn primary" type="button" data-answer-submit>Send</button></div>'
        ].join('')
      : '<div class="btn-row"><button class="btn primary" type="button" data-approval="approve" data-scope="once">Once</button><button class="btn" type="button" data-approval="approve" data-scope="session">This session</button><button class="btn" type="button" data-approval="approve" data-scope="always">Always</button><button class="btn danger" type="button" data-approval="deny" data-scope="deny">Deny</button></div>';
    return [
      '<div class="approval" data-id="' + id + '">',
      '<div class="approval-head"><b>' + (question ? 'Jarvis asks' : 'Approval needed') + '</b><span>' + escapeHtml(question ? '#' + id : a.tool) + '</span></div>',
      a.scopeLabel ? '<div class="approval-scope">Allow for: ' + escapeHtml(a.scopeLabel) + '</div>' : '',
      '<div class="approval-body">' + escapeHtml(a.summary) + '</div>',
      actions,
      '</div>'
    ].join('');
  }).join('');
}

function approvalHistoryItems(rows) {
  const map = new Map();
  for (const row of rows || []) {
    const id = Number(row.data?.id);
    if (!id) continue;
    const key = row.data?.requestKey || 'legacy:' + id;
    let item = map.get(key);
    if (!item) { item = { id, tool: row.target || 'action', detail: '', at: row.at, status: '', actor: row.actor || '' }; map.set(key, item); }
    if (row.action === 'approval.requested' || row.action === 'approval.question_requested') {
      item.tool = row.target || item.tool;
      item.detail = row.detail || item.detail;
      item.requestedAt = row.at;
    } else {
      item.status = row.action === 'approval.question' ? 'answered' : row.action.replace('approval.', '');
      item.at = row.at;
      item.actor = row.actor || item.actor;
      item.decision = row.data?.decision || '';
      if (!item.detail) item.detail = row.detail || '';
    }
  }
  return [...map.values()].filter((x) => x.status).sort((a, b) => b.at - a.at).slice(0, 80);
}

function renderApprovalHistory() {
  const el = $('#approvalHistory');
  if (!el) return;
  const items = approvalHistoryItems(state.approvalHistory);
  if (!items.length) { el.innerHTML = '<div class="approval-empty">No decisions yet. Resolved approvals stay here after a reload.</div>'; return; }
  el.innerHTML = items.map((x) => [
    '<div class="approval-history-row">',
    '<div class="when" title="' + escapeHtml(shortTime(x.at)) + '">' + shortDay(x.at) + '</div>',
    '<div class="what">#' + Number(x.id) + ' ' + escapeHtml(x.tool) + '<small>' + escapeHtml((x.detail || x.decision || '').slice(0, 180)) + '</small></div>',
    '<div class="who">' + escapeHtml(x.actor || '') + '</div>',
    '<div class="approval-status ' + escapeHtml(x.status) + '">' + escapeHtml(x.status) + '</div>',
    '</div>'
  ].join('')).join('');
}

async function refreshApprovalHistory() {
  const data = await api('/api/approvals/history?limit=150');
  state.approvalHistory = data.history || [];
  renderApprovalHistory();
}

async function refreshInbox() {
  const [pending, history] = await Promise.all([api('/api/approvals'), api('/api/approvals/history?limit=150')]);
  state.approvals = pending.approvals || [];
  state.deferredApprovals = pending.deferred || [];
  state.approvalHistory = history.history || [];
  renderApprovals();
  renderApprovalHistory();
}

async function answerRequest(id, answer) {
  try {
    await api('/api/approvals/' + id + '/answer', { method: 'POST', body: { answer } });
    return true;
  } catch (err) {
    toast(err.message, true);
    return false;
  }
}

document.addEventListener('click', async (e) => {
  const btn = e.target.closest?.('[data-approval]');
  if (btn) {
    const card = btn.closest('.approval');
    const id = Number(card?.dataset.id);
    if (!id) return;
    btn.disabled = true;
    try {
      const deferred = card?.classList.contains('deferred') ? state.deferredApprovals.find((d) => Number(d.id) === id) : null;
      const targetId = deferred?.requestId || id;
      await api('/api/approvals/' + targetId + '/' + btn.dataset.approval, {
        method: 'POST',
        body: btn.dataset.approval === 'approve' ? { scope: btn.dataset.scope || 'once' } : {}
      });
    } catch (err) { btn.disabled = false; toast(err.message, true); }
    return;
  }
  const option = e.target.closest?.('[data-answer-option]');
  if (option) {
    const card = option.closest('.approval');
    const id = Number(card?.dataset.id);
    const request = state.approvals.find((a) => Number(a.id) === id);
    const answer = request?.options?.[Number(option.dataset.answerOption)];
    if (!id || typeof answer !== 'string') return;
    option.disabled = true;
    if (!(await answerRequest(id, answer))) option.disabled = false;
    return;
  }
  const submit = e.target.closest?.('[data-answer-submit]');
  if (submit) {
    const card = submit.closest('.approval');
    const id = Number(card?.dataset.id);
    const input = card?.querySelector('[data-answer-input]');
    const answer = String(input?.value || '').trim();
    if (!id) return;
    if (!answer) { toast('Type an answer first', true); input?.focus(); return; }
    submit.disabled = true;
    if (!(await answerRequest(id, answer))) submit.disabled = false;
  }
});

document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && !$('#searchOverlay')?.hidden) { closeSearch(); return; }
  if (e.key !== 'Enter' || !e.target.matches?.('[data-answer-input]')) return;
  e.preventDefault();
  e.target.closest('.approval')?.querySelector('[data-answer-submit]')?.click();
});

function connectEvents() {
  const es = new EventSource('/api/events');
  es.onmessage = (e) => {
    try { handleEvent(JSON.parse(e.data)); } catch (err) { console.error(err); }
  };
  es.onopen = () => {
    if (state.sseDown) { state.sseDown = false; pushActivity('tool', 'Event stream restored'); }
  };
  es.onerror = () => {
    if (!state.sseDown) { state.sseDown = true; pushActivity('error', 'Event stream lost — retrying'); }
  };
}

function renderGoals() {
  const el = $('#goalList');
  if (!el) return;
  if (!state.goals.length) {
    el.innerHTML = '<div class="empty-state">No missions yet. Deploy one above and Jarvis will start working on its own schedule.</div>';
    return;
  }
  el.innerHTML = state.goals.map((g) => {
    const status = g.status || 'active';
    const label = status === 'active' ? 'RUNNING' : status === 'paused' ? 'PAUSED' : 'DONE';
    return [
      '<div class="goal ' + status + '" data-id="' + g.id + '">',
      '  <div>',
      '    <div class="goal-title"><span class="goal-id">#' + g.id + '</span><h3>' + escapeHtml(g.title) + '</h3><span class="tag ' + (status === 'active' ? '' : status === 'paused' ? 'warn' : '') + '">' + label + '</span></div>',
      g.detail ? '    <p class="goal-detail">' + escapeHtml(String(g.detail).slice(0, 280)) + '</p>' : '',
      '    <div class="progress"><i style="width:' + (g.progress || 0) + '%"></i></div>',
      '    <div class="goal-meta"><span>' + (g.progress || 0) + '%</span><span>' + (g.iterations || 0) + ' wake-ups</span><span>next ' + whenIn(g.next_wake) + '</span><span>updated ' + timeOf(g.updated_at) + '</span></div>',
      g.note ? '    <p class="goal-note">' + escapeHtml(String(g.note).slice(0, 240)) + '</p>' : '',
      '  </div>',
      '  <div class="goal-actions">',
      status === 'active' ? '    <button class="mini" data-act="pause" data-id="' + g.id + '">pause</button>' : '',
      status !== 'active' && status !== 'done' ? '    <button class="mini" data-act="resume" data-id="' + g.id + '">resume</button>' : '',
      status !== 'done' ? '    <button class="mini" data-act="done" data-id="' + g.id + '">complete</button>' : '',
      '    <button class="mini" data-act="delete" data-id="' + g.id + '">delete</button>',
      '  </div>',
      '</div>'
    ].filter(Boolean).join('');
  }).join('');
}

function repeatEvery(sec) {
  const days = sec / 86400;
  const hours = sec / 3600;
  if (days >= 1) return 'every ' + (Number.isInteger(days) ? days : days.toFixed(1)) + 'd';
  if (hours >= 1) return 'every ' + (Number.isInteger(hours) ? hours : hours.toFixed(1)) + 'h';
  return 'every ' + Math.round(sec / 60) + 'm';
}

function renderReminders() {
  const el = $('#reminderList');
  if (!el) return;
  const rows = state.agent?.reminders || [];
  $('#reminderCount').textContent = rows.length;
  if (!rows.length) {
    el.innerHTML = '<div class="empty-state">No reminders. Ask Jarvis to set one in chat.</div>';
    return;
  }
  el.innerHTML = rows.map((r) => {
    const when = new Date(r.due_at).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
    return [
      '<div class="goal reminder" data-id="' + r.id + '">',
      '  <div>',
      '    <div class="goal-title"><span class="goal-id">#' + r.id + '</span><h3>' + escapeHtml(r.text) + '</h3><span class="tag">' + whenIn(r.due_at) + '</span></div>',
      '    <div class="goal-meta"><span>' + when + '</span>' + (r.repeat_sec ? '<span>' + repeatEvery(r.repeat_sec) + '</span>' : '') + '</div>',
      '  </div>',
      '  <div class="goal-actions"><button class="mini" data-reminder-cancel="' + r.id + '">cancel</button></div>',
      '</div>'
    ].join('');
  }).join('');
}

function automationSchedule(a) {
  if (a.kind === 'webhook') return 'on POST';
  if (a.kind === 'once') return a.enabled ? 'once · ' + new Date(a.next_run || 0).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : 'once · fired';
  if (a.kind === 'interval') return repeatEvery(a.every_sec || 0);
  if (a.kind === 'daily') return 'daily at ' + a.at_time;
  const names = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
  const days = String(a.weekdays || '').split(',').map(Number).filter(Boolean);
  return days.map((d) => names[d - 1]).filter(Boolean).join(', ') + ' at ' + a.at_time;
}

function putAutomation(a) {
  if (!a?.id) return;
  const idx = state.automations.findIndex((row) => row.id === a.id);
  if (idx >= 0) state.automations[idx] = a; else state.automations.unshift(a);
  state.agent.automations = state.automations;
}

function renderAutomations() {
  const el = $('#automationList');
  if (!el) return;
  const rows = state.automations || [];
  if (!rows.length) {
    el.innerHTML = '<div class="empty-state">No schedules or webhooks yet. Create one above, or ask Jarvis in chat.</div>';
    return;
  }
  el.innerHTML = rows.map((a) => {
    const on = Boolean(a.enabled);
    const when = !on ? 'paused' : a.kind === 'webhook' ? 'on POST' : 'next ' + whenIn(a.next_run);
    const last = a.last_run ? new Date(a.last_run).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : 'never';
    const url = a.kind === 'webhook' ? location.origin + (a.webhookPath || '/hook/' + a.token) : '';
    return [
      '<div class="goal" data-id="' + a.id + '">',
      '  <div>',
      '    <div class="goal-title"><span class="goal-id">#' + a.id + '</span><h3>' + escapeHtml(a.name) + '</h3><span class="tag ' + (on ? '' : 'warn') + '">' + (on ? 'ON' : 'PAUSED') + '</span><span class="tag">' + escapeHtml(a.kind) + '</span></div>',
      '    <p class="goal-detail">' + escapeHtml(automationSchedule(a)) + ' · last ' + last + (a.last_status ? ' · ' + escapeHtml(a.last_status) : '') + '</p>',
      a.prompt ? '    <p class="auto-prompt">' + escapeHtml(String(a.prompt).slice(0, 260)) + '</p>' : '',
      url ? '    <div class="auto-url"><code>' + escapeHtml(url) + '</code><button class="mini" data-copy-url="' + escapeHtml(url) + '">copy</button></div>' : '',
      '  </div>',
      '  <div class="goal-actions">',
      '    <span class="goal-meta">' + when + '</span>',
      '    <button class="mini" data-auto-toggle="' + a.id + '">' + (on ? 'pause' : 'resume') + '</button>',
      '    <button class="mini" data-auto-delete="' + a.id + '">delete</button>',
      '  </div>',
      '</div>'
    ].filter(Boolean).join('');
  }).join('');
}

function syncAutomationFields() {
  const kind = $('#autoKind')?.value;
  if (!kind) return;
  $('#autoEveryRow').hidden = kind !== 'interval';
  $('#autoClockRow').hidden = kind !== 'daily' && kind !== 'weekly';
  $('#autoDaysRow').hidden = kind !== 'weekly';
  $('#autoOnceRow').hidden = kind !== 'once';
}

async function refreshAutomations() {
  const data = await api('/api/automations');
  state.automations = data.automations || [];
  state.agent.automations = state.automations;
  renderAutomations();
}

async function createAutomation() {
  const name = $('#autoName').value.trim();
  const prompt = $('#autoPrompt').value.trim();
  const kind = $('#autoKind').value;
  if (!name) return toast('Give the automation a name', true);
  if (!prompt) return toast('Describe the task', true);
  const body = { name, prompt, kind };
  if (kind === 'interval') {
    body.everyMinutes = Number($('#autoEvery').value);
  } else if (kind === 'daily' || kind === 'weekly') {
    body.time = $('#autoTime').value;
    if (kind === 'weekly') {
      body.weekdays = $$('#autoDaysRow input:checked').map((el) => Number(el.value));
      if (!body.weekdays.length) return toast('Choose at least one day', true);
    }
  } else if (kind === 'once') {
    const value = $('#autoOnce').value;
    if (!value) return toast('Choose a date and time', true);
    const at = new Date(value);
    if (Number.isNaN(at.getTime())) return toast('That date is not valid', true);
    body.at = at.toISOString();
  }
  const btn = $('#autoCreate');
  btn.disabled = true;
  try {
    const data = await api('/api/automations', { method: 'POST', body });
    putAutomation(data.automation);
    renderAutomations();
    $('#autoName').value = '';
    $('#autoPrompt').value = '';
    $('#autoOnce').value = '';
    toast(kind === 'webhook' ? 'Webhook created — copy its URL from the list' : 'Automation created');
  } catch (err) {
    toast(err.message, true);
  } finally {
    btn.disabled = false;
  }
}

async function automationAction(action, id) {
  const a = state.automations.find((row) => row.id === id);
  if (!a) return;
  try {
    if (action === 'delete') {
      if (!window.confirm('Delete automation #' + id + '?')) return;
      await api('/api/automations/' + id, { method: 'DELETE' });
      state.automations = state.automations.filter((row) => row.id !== id);
      state.agent.automations = state.automations;
      renderAutomations();
      toast('Automation deleted');
      return;
    }
    const data = await api('/api/automations/' + id, { method: 'PATCH', body: { enabled: !a.enabled } });
    putAutomation(data.automation);
    renderAutomations();
    toast(data.automation.enabled ? 'Automation resumed' : 'Automation paused');
  } catch (err) {
    toast(err.message, true);
  }
}

function renderMemories() {
  const el = $('#memoryList');
  if (!el) return;
  const q = ($('#memorySearch')?.value || '').toLowerCase().trim();
  const rows = state.memories.filter((m) => !q || (m.text + ' ' + (m.tags || '')).toLowerCase().includes(q));
  $('#memoryCount').textContent = state.memories.length;
  if (!rows.length) { el.innerHTML = '<div class="empty-state">' + (q ? 'Nothing matches that search.' : 'No memories yet. Jarvis stores durable facts as it works, or add one above.') + '</div>'; return; }
  el.innerHTML = rows.map((m) => [
    '<div class="memory-item">',
    '  <span class="memory-kind">' + escapeHtml(m.kind) + '</span>',
    '  <span class="memory-text">' + escapeHtml(m.text) + (m.tags ? '<span class="memory-tags">' + escapeHtml(m.tags) + '</span>' : '') + '</span>',
    '  <button class="text-btn" data-memory="' + m.id + '" title="Forget">forget</button>',
    '</div>'
  ].join('')).join('');
}

async function refreshMemories() {
  const data = await api('/api/memories');
  state.memories = data.memories || [];
  renderMemories();
}

function renderSkills() {
  const el = $('#skillList');
  if (!el) return;
  if (!state.skills.length) { el.innerHTML = '<div class="empty-state">No skills installed. Create skills/&lt;name&gt;/SKILL.md and press reload.</div>'; return; }
  el.innerHTML = state.skills.map((s) => [
    '<div class="skill-card" data-skill="' + escapeHtml(s.name) + '">',
    '  <h3>' + escapeHtml(s.name) + '</h3>',
    '  <p>' + escapeHtml(s.description || 'No description') + '</p>',
    '  <div class="skill-body"><pre class="skill-code">Loading…</pre></div>',
    '</div>'
  ].join('')).join('');
}

function renderMcp() {
  const el = $('#mcpList');
  if (!el) return;
  const conf = state.config?.mcpServers || {};
  if (!state.mcp.length) {
    el.innerHTML = '<div class="empty-state">No MCP servers configured. Add one above to give Jarvis new tools.</div>';
    return;
  }
  el.innerHTML = state.mcp.map((s) => {
    const c = conf[s.name] || {};
    const detail = c.url ? c.url : [c.command, ...(c.args || [])].filter(Boolean).join(' ');
    const tools = s.tools ? s.tools + ' tools' : (s.state === 'ready' ? 'connected' : s.state);
    return [
      '<div class="mcp-row">',
      '  <span class="state ' + escapeHtml(s.state) + '"></span>',
      '  <div><div class="mcp-name">' + escapeHtml(s.name) + '</div><div class="mcp-meta">' + escapeHtml(String(detail).slice(0, 110)) + (s.error ? ' · ' + escapeHtml(s.error) : '') + '</div></div>',
      '  <span class="spacer"></span>',
      '  <span class="mcp-tools">' + escapeHtml(tools) + '</span>',
      '  <button class="mini" data-mcp-restart="' + escapeHtml(s.name) + '">restart</button>',
      '  <button class="mini" data-mcp-remove="' + escapeHtml(s.name) + '">remove</button>',
      '</div>'
    ].join('');
  }).join('');
}

function renderSystem() {
  const c = state.config;
  if (!c) return;
  $('#sysWorkspace').textContent = c.paths?.workspace || '—';
  $('#sysConfig').textContent = c.paths?.configFile || '—';
  $('#sysCommands').textContent = (c.safety.allowedCommands || []).length;
  $('#sysMcp').textContent = (state.mcp || []).length;
  $('#sysSkills').textContent = (state.skills || []).length;
}

function money(value) {
  const n = Number(value) || 0;
  return '$' + n.toFixed(n > 0 && n < 0.01 ? 6 : 4);
}

function shortTime(ts) {
  try { return new Date(ts).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }); }
  catch { return '—'; }
}

function shortDay(ts) {
  try { return new Date(ts).toLocaleDateString([], { month: 'short', day: 'numeric' }); }
  catch { return '—'; }
}

function renderSpendStats() {
  const el = $('#spendStats');
  if (!el) return;
  const totals = state.spendTotals || { calls: 0, tokens: 0, cost: 0, promptTokens: 0, completionTokens: 0 };
  const a = state.config?.agent || {};
  const budgetBits = [];
  if (Number(a.turnTokenBudget) > 0) budgetBits.push('turn ' + Number(a.turnTokenBudget).toLocaleString() + ' tok');
  if (Number(a.missionTokenBudget) > 0) budgetBits.push('mission ' + Number(a.missionTokenBudget).toLocaleString() + ' tok');
  if (Number(a.turnCostBudget) > 0) budgetBits.push('turn ' + money(a.turnCostBudget));
  if (Number(a.missionCostBudget) > 0) budgetBits.push('mission ' + money(a.missionCostBudget));
  el.innerHTML = [
    '<div class="audit-stat"><span>Calls</span><b>' + Number(totals.calls || 0).toLocaleString() + '</b><small>model requests</small></div>',
    '<div class="audit-stat"><span>Tokens</span><b>' + Number(totals.tokens || 0).toLocaleString() + '</b><small>' + Number(totals.promptTokens || 0).toLocaleString() + ' in · ' + Number(totals.completionTokens || 0).toLocaleString() + ' out</small></div>',
    '<div class="audit-stat"><span>Estimated cost</span><b>' + money(totals.cost) + '</b><small>using configured prices</small></div>',
    '<div class="audit-stat"><span>Budgets</span><b>' + (budgetBits.length ? 'on' : 'off') + '</b><small>' + escapeHtml(budgetBits.join(' · ') || 'No hard stop') + '</small></div>'
  ].join('');
}

function renderSpend() {
  const el = $('#spendList');
  if (!el) return;
  const rows = state.spend || [];
  $('#spendCount').textContent = String(rows.length);
  el.innerHTML = rows.length ? rows.map((r) => {
    const bits = [];
    if (Number(r.prompt_tokens)) bits.push(Number(r.prompt_tokens).toLocaleString() + ' in');
    if (Number(r.completion_tokens)) bits.push(Number(r.completion_tokens).toLocaleString() + ' out');
    return [
      '<div class="audit-row">',
      '<span class="when">' + escapeHtml(shortTime(r.at)) + '</span>',
      '<span class="kind">' + escapeHtml(r.model || 'model') + '</span>',
      '<span class="what">' + escapeHtml(r.note || 'model call') + (bits.length ? ' <small>' + escapeHtml(bits.join(' · ')) + '</small>' : '') + (r.goal_id ? ' <small>mission #' + Number(r.goal_id) + '</small>' : '') + '</span>',
      '<span class="amount">' + Number(r.total_tokens || 0).toLocaleString() + ' tok<br>' + money(r.cost) + '</span>',
      '</div>'
    ].join('');
  }).join('') : '<div class="audit-empty">No model spend recorded yet.</div>';
}

function renderAuditList() {
  const el = $('#auditList');
  if (!el) return;
  const rows = state.audit || [];
  $('#auditCount').textContent = String(rows.length);
  el.innerHTML = rows.length ? rows.map((a) => {
    const detail = String(a.detail || '').replace(/\s+/g, ' ').trim();
    return [
      '<div class="audit-row">',
      '<span class="when">' + escapeHtml(shortTime(a.at)) + '</span>',
      '<span class="kind">' + escapeHtml(a.action || 'event') + '</span>',
      '<span class="what">' + escapeHtml(a.target || '—') + (detail ? ' <small>' + escapeHtml(detail.slice(0, 150)) + '</small>' : '') + '</span>',
      '<span class="amount">' + escapeHtml(a.status || 'ok') + '</span>',
      '</div>'
    ].join('');
  }).join('') : '<div class="audit-empty">No audit records yet.</div>';
}

function renderCheckpoints() {
  const el = $('#checkpointList');
  if (!el) return;
  const rows = state.checkpoints || [];
  $('#checkpointCount').textContent = String(rows.length);
  el.innerHTML = rows.length ? rows.map((c) => [
    '<div class="checkpoint" data-cp="' + Number(c.id) + '">',
    '<div class="checkpoint-head"><b>' + escapeHtml(c.rel || c.path) + '</b><div class="checkpoint-actions">',
    c.undone ? '<span class="tag">undone</span>' : '<button class="mini" type="button" data-cp-diff="' + Number(c.id) + '">Diff</button><button class="mini" type="button" data-cp-undo="' + Number(c.id) + '">Undo</button>',
    '</div></div>',
    '<div class="checkpoint-meta">#' + Number(c.id) + ' · ' + escapeHtml(c.tool) + ' · ' + escapeHtml(shortTime(c.at)) + (c.created ? ' · created' : '') + '</div>',
    '</div>'
  ].join('')).join('') : '<div class="audit-empty">No file checkpoints yet. Jarvis snapshots files before write_file and edit_file.</div>';
}

function diffHtml(diff) {
  const lines = ['<span class="ctx">@@ line ' + Number(diff.startLine || 1) + ' @@</span>'];
  for (const line of diff.removed || []) lines.push('<span class="del">- ' + escapeHtml(line) + '</span>');
  for (const line of diff.added || []) lines.push('<span class="add">+ ' + escapeHtml(line) + '</span>');
  if (diff.truncated) lines.push('<span class="ctx">… diff truncated</span>');
  return '<pre class="diff">' + lines.join('') + '</pre>';
}

async function refreshAudit() {
  const [audit, spend, checkpoints] = await Promise.all([
    api('/api/audit?limit=250'),
    api('/api/spend?limit=100'),
    api('/api/checkpoints')
  ]);
  state.audit = audit.audit || [];
  state.spend = spend.spend || [];
  state.spendTotals = spend.totals || null;
  state.checkpoints = checkpoints.checkpoints || [];
  renderSpendStats();
  renderSpend();
  renderAuditList();
  renderCheckpoints();
  refreshGrants().catch(() => {});
}

async function refreshGrants() {
  try {
    const data = await api('/api/approvals/grants');
    state.grants = { session: data.session || [], always: data.always || [] };
    const el = $('#grantCount');
    if (el) el.textContent = String(state.grants.session.length + state.grants.always.length);
  } catch {}
}

async function showCheckpointDiff(id) {
  const card = $('.checkpoint[data-cp="' + Number(id) + '"]');
  if (!card) return;
  const existing = card.querySelector('.diff');
  if (existing) { existing.remove(); return; }
  try {
    const data = await api('/api/checkpoints/' + Number(id));
    card.insertAdjacentHTML('beforeend', diffHtml(data.checkpoint.diff || {}));
  } catch (err) { toast(err.message, true); }
}

async function undoCheckpointFromUi(id) {
  if (!window.confirm('Restore this file to its state before checkpoint #' + Number(id) + '?')) return;
  try {
    const data = await api('/api/checkpoints/' + Number(id) + '/undo', { method: 'POST' });
    toast('Restored ' + (data.rel || 'file'));
    await refreshAudit();
  } catch (err) { toast(err.message, true); }
}

function downloadUrl(url) {
  const a = document.createElement('a');
  a.href = url;
  a.download = '';
  document.body.appendChild(a);
  a.click();
  a.remove();
}

function hydrateSettings() {
  const c = state.config;
  if (!c) return;
  const val = (sel, v) => { const el = $(sel); if (el) el.value = v ?? ''; };
  val('#cfgBaseUrl', c.model.baseUrl);
  val('#cfgModel', c.model.model);
  val('#cfgTemp', c.model.temperature);
  val('#cfgMaxTokens', c.model.maxTokens);
  val('#cfgContext', c.model.contextMessages);
  val('#cfgCompact', c.model.compactAfter);
  val('#cfgInterval', c.agent.autonomyIntervalSec);
  val('#cfgSteps', c.agent.maxStepsPerTurn);
  val('#cfgMaxRuns', c.agent.maxGoalRuns);
  val('#cfgTurnTokens', c.agent.turnTokenBudget || 0);
  val('#cfgMissionTokens', c.agent.missionTokenBudget || 0);
  val('#cfgTurnCost', c.agent.turnCostBudget || 0);
  val('#cfgMissionCost', c.agent.missionCostBudget || 0);
  val('#cfgInputPrice', c.model.inputPricePerMTok || 0);
  val('#cfgOutputPrice', c.model.outputPricePerMTok || 0);
  val('#cfgUser', c.user);
  val('#cfgWorkspace', c.safety.workspace);
  val('#cfgAllowed', (c.safety.allowedCommands || []).join('\n'));
  val('#cfgTgMinutes', c.telegram.updateMinutes);
  val('#cfgWakeWord', c.voice.wakeWord);
  const sttEngine = String(c.voice.transcribeEngine || 'api').toLowerCase();
  val('#cfgSttEngine', sttEngine === 'local' ? 'local' : 'api');
  val('#cfgSttModel', c.voice.transcribeModel || 'gpt-4o-mini-transcribe');
  val('#cfgSttBase', c.voice.transcribeBaseUrl || 'https://api.openai.com/v1');
  val('#cfgLocalModel', c.voice.localModel || 'base.en');
  val('#cfgSttLang', c.voice.language || 'en');
  $('#cfgAutopilot').checked = Boolean(c.agent.autopilot);
  $('#cfgShell').checked = Boolean(c.safety.allowShell);
  $('#cfgApproveShell').checked = Boolean(c.safety.approveShell);
  $('#cfgRequireApproval').checked = Boolean(c.safety.requireApproval);
  $('#cfgTgEnabled').checked = Boolean(c.telegram.enabled);
  $('#cfgTgVoice').checked = Boolean(c.telegram.voiceReplies);
  $('#cfgAutoSpeak').checked = Boolean(c.voice.autoSpeak);
  $('#speakToggle').checked = state.speak;
  $('#wakeWord').textContent = c.voice.wakeWord || 'jarvis';
  loadVoices();
  $('#keyPath').textContent = c.paths?.keyFile || 'secrets/model_key.txt';
  $('#keyStatus').textContent = c.secrets.modelKey ? 'stored' : 'missing';
  $('#keyStatus').className = 'tag ' + (c.secrets.modelKey ? '' : 'warn');
  const sttKey = $('#sttKeyStatus');
  if (sttKey) {
    if (sttEngine === 'local') {
      sttKey.textContent = 'not needed';
      sttKey.className = 'tag';
    } else {
      const sttBase = String(c.voice.transcribeBaseUrl || 'https://api.openai.com/v1').replace(/\/+$/, '');
      const chatBase = String(c.model.baseUrl || '').replace(/\/+$/, '');
      const sttState = c.secrets.transcribeKey ? 'stored'
        : (sttBase === chatBase && c.secrets.modelKey ? 'chat key' : (localSttBase(sttBase) ? 'not needed' : 'missing'));
      sttKey.textContent = sttState;
      sttKey.className = 'tag ' + (sttState === 'missing' ? 'warn' : '');
    }
  }
  $('#modelConfigured').textContent = c.model.configured ? 'ready' : 'no key';
  $('#modelConfigured').className = 'tag ' + (c.model.configured ? '' : 'warn');
  const tg = state.agent.telegram || {};
  $('#tgState').textContent = tg.state || 'offline';
  $('#tgState').className = 'tag ' + (tg.state === 'polling' || tg.state === 'idle' ? '' : 'warn');
  $('#tgPairCode').value = tg.pairCode || '—';
  $('#tgPairHint').innerHTML = tg.paired ? 'Paired with chat ' + escapeHtml(tg.chatId || '') + '. Reply on Telegram any time to steer.' : 'On your phone, open the bot and send <code>/pair ' + escapeHtml(tg.pairCode || '______') + '</code>';
  $('#composerNote').textContent = c.model.configured ? '' : 'No model key — add one in Settings';
  refreshGrants().catch(() => {});
  renderSystem();
}

async function saveSettings() {
  const fallback = state.config || { model: {}, agent: {}, telegram: {} };
  const num = (sel, def, min = 0) => {
    const n = Number($(sel).value);
    return Number.isFinite(n) && n >= min ? n : def;
  };
  const baseUrl = $('#cfgBaseUrl').value.trim();
  const modelName = $('#cfgModel').value.trim();
  const workspace = $('#cfgWorkspace').value.trim();
  if (!baseUrl || !modelName || !workspace) return toast('Base URL, model name and workspace are required', true);
  const patch = {
    user: $('#cfgUser').value.trim() || 'Sir',
    model: {
      baseUrl,
      model: modelName,
      temperature: Math.max(0, Math.min(2, num('#cfgTemp', fallback.model.temperature ?? 0.6))),
      maxTokens: num('#cfgMaxTokens', fallback.model.maxTokens ?? 4096, 64),
      contextMessages: num('#cfgContext', fallback.model.contextMessages ?? 40, 6),
      compactAfter: num('#cfgCompact', fallback.model.compactAfter ?? 60, 20),
      inputPricePerMTok: num('#cfgInputPrice', fallback.model.inputPricePerMTok ?? 0, 0),
      outputPricePerMTok: num('#cfgOutputPrice', fallback.model.outputPricePerMTok ?? 0, 0)
    },
    agent: {
      autopilot: $('#cfgAutopilot').checked,
      autonomyIntervalSec: num('#cfgInterval', fallback.agent.autonomyIntervalSec ?? 180, 30),
      maxStepsPerTurn: num('#cfgSteps', fallback.agent.maxStepsPerTurn ?? 30, 1),
      maxGoalRuns: num('#cfgMaxRuns', fallback.agent.maxGoalRuns ?? 200, 1),
      turnTokenBudget: num('#cfgTurnTokens', fallback.agent.turnTokenBudget ?? 0, 0),
      missionTokenBudget: num('#cfgMissionTokens', fallback.agent.missionTokenBudget ?? 0, 0),
      turnCostBudget: num('#cfgTurnCost', fallback.agent.turnCostBudget ?? 0, 0),
      missionCostBudget: num('#cfgMissionCost', fallback.agent.missionCostBudget ?? 0, 0)
    },
    telegram: { enabled: $('#cfgTgEnabled').checked, updateMinutes: num('#cfgTgMinutes', fallback.telegram.updateMinutes ?? 3, 0), voiceReplies: $('#cfgTgVoice').checked },
    voice: { wakeWord: $('#cfgWakeWord').value.trim() || 'jarvis', autoSpeak: $('#cfgAutoSpeak').checked, name: $('#cfgVoice').value, transcribeEngine: $('#cfgSttEngine').value, transcribeModel: $('#cfgSttModel').value.trim() || 'gpt-4o-mini-transcribe', transcribeBaseUrl: $('#cfgSttBase').value.trim() || 'https://api.openai.com/v1', localModel: $('#cfgLocalModel').value.trim() || 'base.en', language: $('#cfgSttLang').value.trim() || 'en' },
    safety: {
      workspace,
      allowShell: $('#cfgShell').checked,
      approveShell: $('#cfgApproveShell').checked,
      requireApproval: $('#cfgRequireApproval').checked,
      allowedCommands: $('#cfgAllowed').value.split(/[\s,]+/).map((s) => s.trim()).filter(Boolean)
    }
  };
  try {
    const res = await api('/api/config', { method: 'POST', body: patch });
    state.config = res.config;
    state.speak = Boolean(res.config.voice.autoSpeak);
    state.ttsWarned = false;
    state.ttsError = '';
    hydrateSettings();
    renderHud();
    toast('Settings saved');
    $('#saveHint').textContent = 'saved ' + new Date().toLocaleTimeString();
  } catch (err) { toast(err.message, true); }
}

async function saveModelKey() {
  const value = $('#secretModelKey').value.trim();
  if (!value) return toast('Paste a key first, or drop one at ' + (state.config?.paths?.keyFile || 'secrets/model_key.txt'), true);
  try {
    const res = await api('/api/secrets', { method: 'POST', body: { modelKey: value } });
    state.config = res.config;
    $('#secretModelKey').value = '';
    hydrateSettings();
    toast('Model key saved');
  } catch (err) { toast(err.message, true); }
}

async function saveTranscribeKey() {
  const value = $('#secretTranscribeKey').value.trim();
  if (!value) return toast('Paste a transcription key first', true);
  try {
    const res = await api('/api/secrets', { method: 'POST', body: { transcribeKey: value } });
    state.config = res.config;
    $('#secretTranscribeKey').value = '';
    hydrateSettings();
    toast('Transcription key saved');
  } catch (err) { toast(err.message, true); }
}

async function saveTelegram() {
  const token = $('#secretTelegram').value.trim();
  try {
    await api('/api/config', { method: 'POST', body: { telegram: { enabled: $('#cfgTgEnabled').checked, updateMinutes: Number($('#cfgTgMinutes').value), voiceReplies: $('#cfgTgVoice').checked } } });
    if (token) {
      const res = await api('/api/secrets', { method: 'POST', body: { telegramToken: token } });
      state.config = res.config;
      $('#secretTelegram').value = '';
    }
    const boot = await api('/api/bootstrap');
    state.config = boot.config;
    state.agent = boot.state;
    hydrateSettings();
    renderHud();
    toast(token ? 'Telegram token saved — connecting' : 'Telegram settings saved');
  } catch (err) { toast(err.message, true); }
}

async function refreshMcp() {
  try {
    const data = await api('/api/mcp');
    state.mcp = data.servers || [];
    renderMcp();
    renderHud();
  } catch (err) { toast(err.message, true); }
}

function setVoiceState(text) {
  state.voiceStatus = String(text || '');
  const el = $('#voiceState');
  if (el) el.textContent = state.voiceStatus;
}

function updateVoiceUi() {
  const mic = $('#micBtn');
  const rail = $('#railVoice');
  if (!mic) return;
  mic.disabled = !state.voiceSupported;
  mic.title = state.voiceSupported ? (state.listening ? 'Stop listening' : 'Push to talk') : 'Voice input needs microphone recording support';
  mic.classList.toggle('live', state.listening && state.recMode === 'command');
  if (rail) rail.classList.toggle('live', state.listening);
  const wakeToggle = $('#wakeToggle');
  if (wakeToggle) wakeToggle.checked = state.wake;
  const speakToggle = $('#speakToggle');
  if (speakToggle) speakToggle.checked = state.speak;
  const word = state.config?.voice?.wakeWord || 'jarvis';
  const wakeWord = $('#wakeWord');
  if (wakeWord) wakeWord.textContent = word;
  setVoiceState(state.voiceStatus);
}

function initVoice() {
  state.voiceSupported = Boolean(navigator.mediaDevices?.getUserMedia && window.MediaRecorder && (window.AudioContext || window.webkitAudioContext));
  updateVoiceUi();
}

function claimVoiceLeader() {
  // Several Jarvis tabs receive the same turn_end; only one should speak.
  if (!navigator.locks?.request) { state.voiceLeader = true; return; }
  try {
    navigator.locks.request('jarvis-voice-leader', { mode: 'exclusive' }, async () => {
      state.voiceLeader = true;
      await new Promise(() => {}); // held until this tab closes
    }).catch(() => { state.voiceLeader = true; });
  } catch {
    state.voiceLeader = true;
  }
}

function localSttBase(base) {
  return /^https?:\/\/(localhost|127\.\d+\.\d+\.\d+|0\.0\.0\.0|\[::1\])(:\d+)?(\/|$)/i.test(String(base || ''));
}

function transcriptionReady() {
  if (String(state.config?.voice?.transcribeEngine || 'api').toLowerCase() === 'local') return true;
  const base = String(state.config?.voice?.transcribeBaseUrl || 'https://api.openai.com/v1').replace(/\/+$/, '');
  const chat = String(state.config?.model?.baseUrl || '').replace(/\/+$/, '');
  if (state.config?.secrets?.transcribeKey) return true;
  if (base === chat && state.config?.secrets?.modelKey) return true;
  return localSttBase(base);
}

function audioMime() {
  const M = window.MediaRecorder;
  if (!M?.isTypeSupported) return '';
  return ['audio/webm;codecs=opus', 'audio/webm', 'audio/ogg;codecs=opus', 'audio/mp4'].find((t) => M.isTypeSupported(t)) || '';
}

async function ensureMic() {
  if (state.voiceStream?.active && state.analyser) return;
  releaseMic();
  if (!navigator.mediaDevices?.getUserMedia) throw new Error('This browser cannot record audio.');
  const stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true }, video: false });
  const Ctx = window.AudioContext || window.webkitAudioContext;
  if (!Ctx) { stream.getTracks().forEach((t) => t.stop()); throw new Error('This browser cannot analyse audio.'); }
  const ctx = state.audioCtx && state.audioCtx.state !== 'closed' ? state.audioCtx : new Ctx();
  state.audioCtx = ctx;
  if (ctx.state === 'suspended') await ctx.resume();
  const source = ctx.createMediaStreamSource(stream);
  const analyser = ctx.createAnalyser();
  analyser.fftSize = 1024;
  analyser.smoothingTimeConstant = 0.35;
  const sink = ctx.createGain();
  sink.gain.value = 0;
  source.connect(analyser);
  source.connect(sink);
  sink.connect(ctx.destination);
  state.voiceStream = stream;
  state.micSource = source;
  state.voiceSink = sink;
  state.analyser = analyser;
}

function releaseMic() {
  const capture = state.capture;
  state.capture = null;
  try { capture?.stop('cancelled'); } catch {}
  try { state.voiceStream?.getTracks().forEach((t) => t.stop()); } catch {}
  try { state.micSource?.disconnect(); } catch {}
  try { state.voiceSink?.disconnect(); } catch {}
  state.voiceStream = null;
  state.micSource = null;
  state.voiceSink = null;
  state.analyser = null;
  state.recorder = null;
}

function recordUtterance(mode) {
  const analyser = state.analyser;
  const stream = state.voiceStream;
  if (!analyser || !stream) return Promise.resolve({ reason: 'error', error: new Error('Microphone is not ready') });
  const mime = audioMime();
  return new Promise((resolve) => {
    let rec;
    try { rec = mime ? new MediaRecorder(stream, { mimeType: mime }) : new MediaRecorder(stream); }
    catch (err) { resolve({ reason: 'error', error: err }); return; }
    const chunks = [];
    const sample = new Float32Array(analyser.fftSize);
    let settled = false;
    let stopping = false;
    let reason = '';
    let heard = false;
    let hits = 0;
    let speechAt = 0;
    let quietAt = 0;
    let raf = 0;
    let guard = 0;
    const started = performance.now();
    const api = { stop: (why = 'cancelled') => stop(why) };
    function finalize() {
      if (settled) return;
      settled = true;
      cancelAnimationFrame(raf);
      clearTimeout(guard);
      if (state.capture === api) state.capture = null;
      if (state.recorder === rec) state.recorder = null;
      resolve({ blob: new Blob(chunks, { type: rec.mimeType || mime || 'audio/webm' }), heard, reason });
    }
    function stop(why = 'cancelled') {
      if (settled || stopping) return;
      stopping = true;
      reason = why;
      cancelAnimationFrame(raf);
      clearTimeout(guard);
      if (rec.state === 'inactive') finalize();
      else {
        try { rec.stop(); } catch { finalize(); }
        setTimeout(() => { if (!settled) finalize(); }, 1200);
      }
    }
    state.capture = api;
    state.recorder = rec;
    rec.ondataavailable = (event) => { if (event.data?.size) chunks.push(event.data); };
    rec.onstop = finalize;
    rec.onerror = () => stop('error');
    try { rec.start(200); }
    catch (err) {
      if (state.capture === api) state.capture = null;
      if (state.recorder === rec) state.recorder = null;
      resolve({ reason: 'error', error: err });
      return;
    }
    function tick() {
      if (settled || stopping) return;
      if (state.speaking) { stop('speaking'); return; }
      analyser.getFloatTimeDomainData(sample);
      let sum = 0;
      for (let i = 0; i < sample.length; i++) sum += sample[i] * sample[i];
      const level = Math.sqrt(sum / sample.length);
      const now = performance.now();
      if (level > 0.015) {
        hits++;
        if (hits >= 3) {
          if (!heard) { heard = true; speechAt = now; }
          quietAt = 0;
        }
      } else {
        hits = 0;
        if (heard) {
          if (!quietAt) quietAt = now;
          if (now - quietAt >= 1100 && now - speechAt >= 350) { stop('silence'); return; }
        }
      }
      if (now - started >= 20000) { stop('timeout'); return; }
      if (!heard && now - started >= (mode === 'wake' ? 10000 : 9000)) { stop('no-speech'); return; }
      raf = requestAnimationFrame(tick);
    }
    guard = setTimeout(() => stop('timeout'), 22500);
    raf = requestAnimationFrame(tick);
  });
}

async function transcribeClip(blob) {
  const local = String(state.config?.voice?.transcribeEngine || 'api').toLowerCase() === 'local';
  const res = await fetch('/api/transcribe', {
    method: 'POST',
    headers: { 'Content-Type': blob.type || 'audio/webm' },
    body: blob,
    signal: AbortSignal.timeout?.(local ? 305000 : 95000)
  });
  let data = {};
  try { data = await res.json(); } catch {}
  if (!res.ok || data.ok === false) throw new Error(data.error || ('Transcription failed (HTTP ' + res.status + ')'));
  return String(data.text || '').trim();
}

async function startCommandCapture() {
  const gen = ++state.voiceGen;
  state.starting = true;
  try {
    await ensureMic();
    state.starting = false;
    if (gen !== state.voiceGen) { releaseMic(); return; }
    if (state.speaking) stopSpeech();
    state.wake = false;
    state.recMode = 'command';
    state.listening = true;
    setVoiceState('Listening…');
    updateVoiceUi();
    renderHud();
    const result = await recordUtterance('command');
    if (gen !== state.voiceGen) return;
    state.listening = false;
    releaseMic();
    updateVoiceUi();
    renderHud();
    if (result.reason === 'cancelled' || result.reason === 'speaking') return;
    if (result.reason === 'error') { toast('Voice input: ' + (result.error?.message || 'Microphone failed'), true); return; }
    if (!result.heard || !result.blob?.size) { toast('No speech detected', true); return; }
    setVoiceState('Transcribing…');
    const text = await transcribeClip(result.blob);
    if (gen !== state.voiceGen) return;
    if (!text) { toast('No speech recognized', true); return; }
    setVoiceState('“' + text.slice(0, 70) + '”');
    await sendMessage(text);
  } catch (err) {
    state.starting = false;
    if (gen === state.voiceGen) toast('Voice input: ' + err.message, true);
  } finally {
    state.starting = false;
    if (gen === state.voiceGen) {
      state.listening = false;
      state.recMode = null;
      releaseMic();
      setVoiceState('');
      updateVoiceUi();
      renderHud();
    }
  }
}

async function startWake() {
  const gen = ++state.voiceGen;
  state.starting = true;
  try {
    await ensureMic();
    state.starting = false;
    if (gen !== state.voiceGen || !state.wake) { if (gen !== state.voiceGen) releaseMic(); return; }
    state.recMode = 'wake';
    state.listening = true;
    setVoiceState('Wake word armed');
    updateVoiceUi();
    renderHud();
    while (state.wake && gen === state.voiceGen) {
      while (state.speaking && state.wake && gen === state.voiceGen) await new Promise((r) => setTimeout(r, 150));
      if (!state.wake || gen !== state.voiceGen) break;
      const result = await recordUtterance('wake');
      if (!state.wake || gen !== state.voiceGen || result.reason === 'cancelled') break;
      if (result.reason === 'error') {
        if (gen === state.voiceGen) { state.wake = false; toast('Voice input: ' + (result.error?.message || 'Microphone failed'), true); }
        break;
      }
      if (result.reason === 'speaking') continue;
      if (!result.heard || !result.blob?.size) { await new Promise((r) => setTimeout(r, 100)); continue; }
      setVoiceState('Transcribing…');
      let text;
      try { text = await transcribeClip(result.blob); }
      catch (err) {
        if (gen === state.voiceGen) { state.wake = false; toast('Voice input stopped: ' + err.message, true); }
        break;
      }
      if (!state.wake || gen !== state.voiceGen) break;
      if (!text) { setVoiceState('Wake word armed'); continue; }
      setVoiceState('“' + text.slice(0, 70) + '”');
      handleWakePhrase(text);
      await new Promise((r) => setTimeout(r, 250));
      if (state.wake && gen === state.voiceGen && Date.now() >= state.armedUntil) setVoiceState('Wake word armed');
    }
  } catch (err) {
    state.starting = false;
    if (gen === state.voiceGen) { state.wake = false; toast('Voice input: ' + err.message, true); }
  } finally {
    state.starting = false;
    if (gen === state.voiceGen) {
      state.listening = false;
      state.recMode = null;
      releaseMic();
      setVoiceState('');
      updateVoiceUi();
      renderHud();
    }
  }
}

function stopVoice() {
  state.voiceGen++;
  state.wake = false;
  state.listening = false;
  state.recMode = null;
  state.armedUntil = 0;
  const capture = state.capture;
  state.capture = null;
  try { capture?.stop('cancelled'); } catch {}
  releaseMic();
  setVoiceState('');
  updateVoiceUi();
  renderHud();
}

function handleWakePhrase(text) {
  const word = (state.config?.voice?.wakeWord || 'jarvis').toLowerCase();
  const lower = text.toLowerCase();
  const idx = lower.indexOf(word);
  if (idx >= 0) {
    const command = text.slice(idx + word.length).replace(/^[\s,.:;!?-]+/, '').trim();
    if (command) { beep(1040); sendMessage(command); }
    else {
      state.armedUntil = Date.now() + 9000;
      beep(880);
      speak('Yes?');
      setVoiceState('Listening…');
    }
    return;
  }
  if (Date.now() < state.armedUntil) {
    state.armedUntil = 0;
    sendMessage(text);
  }
}

let audioCtx;
function beep(freq = 880) {
  try {
    const Ctx = window.AudioContext || window.webkitAudioContext;
    if (!Ctx) return;
    audioCtx = audioCtx || new Ctx();
    const osc = audioCtx.createOscillator();
    const gain = audioCtx.createGain();
    const now = audioCtx.currentTime;
    osc.type = 'sine';
    osc.frequency.value = freq;
    gain.gain.setValueAtTime(0.0001, now);
    gain.gain.exponentialRampToValueAtTime(0.06, now + 0.02);
    gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.28);
    osc.connect(gain).connect(audioCtx.destination);
    osc.start(now);
    osc.stop(now + 0.3);
  } catch {}
}

function voiceScore(v) {
  const name = String(v.name || '');
  let score = 0;
  if (/ryan/i.test(name)) score += 120;
  if (/guy|andrew|brian|george|daniel|arthur|male/i.test(name)) score += 40;
  if (/aria|jenny|sonia|libby|emma|female/i.test(name)) score += 20;
  if (/natural|neural|online/i.test(name)) score += 80;
  if (/^en[-_]GB/i.test(v.lang)) score += 20;
  if (/google uk english male/i.test(name)) score += 100;
  if (/google us english/i.test(name)) score += 70;
  if (/mark/i.test(name)) score += 20;
  if (/david|zira/i.test(name)) score += 5;
  if (/desktop|legacy|compact/i.test(name)) score -= 25;
  return score;
}

function englishVoices() {
  if (!('speechSynthesis' in window)) return [];
  return window.speechSynthesis.getVoices().filter((v) => /^en([-_]|$)/i.test(v.lang));
}

function pickVoice(voices, wanted) {
  if (wanted) {
    const exact = voices.find((v) => v.name === wanted);
    if (exact) return exact;
  }
  return voices.slice().sort((a, b) => voiceScore(b) - voiceScore(a))[0] || null;
}

const EDGE_VOICES = [
  ['en-GB-RyanNeural', 'Ryan — British male'],
  ['en-GB-SoniaNeural', 'Sonia — British female'],
  ['en-GB-LibbyNeural', 'Libby — British female'],
  ['en-US-GuyNeural', 'Guy — American male'],
  ['en-US-AndrewNeural', 'Andrew — American male'],
  ['en-US-AriaNeural', 'Aria — American female']
];

function isEdgeVoice(name) {
  return /^[a-z]{2}-[A-Z]{2}-[A-Za-z0-9]+Neural$/.test(String(name || ''));
}

function loadVoices() {
  const select = $('#cfgVoice');
  if (!select) return;
  const voices = englishVoices().sort((a, b) => a.name.localeCompare(b.name));
  const current = state.config?.voice?.name || '';
  const neural = EDGE_VOICES.map(([id, label]) =>
    '<option value="' + escapeHtml(id) + '">' + escapeHtml(label) + '</option>'
  ).join('');
  const browser = voices.map((v) =>
    '<option value="' + escapeHtml(v.name) + '">' + escapeHtml(v.name) + ' (' + escapeHtml(v.lang) + ')</option>'
  ).join('');
  select.innerHTML = '<option value="">Auto — neural Ryan, then browser fallback</option>' +
    '<optgroup label="Neural (edge-tts)">' + neural + '</optgroup>' +
    (browser ? '<optgroup label="Browser">' + browser + '</optgroup>' : '');
  select.value = [...select.options].some((o) => o.value === current) ? current : '';
}

function cleanSpeech(text) {
  let out = String(text || '');
  out = out.replace(/```[\s\S]*?```/g, ' ');
  out = out.replace(/~~~[\s\S]*?~~~/g, ' ');
  out = out.replace(/```[\s\S]*$/g, ' ');
  out = out.replace(/~~~[\s\S]*$/g, ' ');
  out = out.replace(/`[^`\n]*`/g, ' ');
  out = out.replace(/^\s*\|.*\|\s*$/gm, ' ');
  out = out.replace(/^\s*(?:\$|PS>|npm|npx|pnpm|yarn|node|git|python|pip|cd|mkdir|curl|const|let|var|function|SELECT|INSERT|UPDATE|DELETE|CREATE|ALTER|DROP)\b.*$/gm, ' ');
  out = out.replace(/^(?: {4}|\t).*$/gm, ' ');
  out = out.replace(/\[([^\]]+)\]\([^)]+\)/g, '$1');
  out = out.replace(/https?:\/\/\S+/g, ' ');
  out = out.replace(/<(code|pre|script|style)\b[^>]*>[\s\S]*?<\/\1>/gi, ' ');
  out = out.replace(/<[^>]+>/g, ' ');
  out = out.replace(/^\s*(?:[-+*]|\d+[.)])\s+/gm, ' ');
  out = out.replace(/[#>*_~`|]/g, ' ');
  out = out.replace(/\s+([.,!?;:])/g, '$1');
  out = out.replace(/\s+/g, ' ').trim();
  if (out.length > 900) {
    const cut = out.slice(0, 900);
    const stop = Math.max(cut.lastIndexOf('. '), cut.lastIndexOf('! '), cut.lastIndexOf('? '));
    out = (stop > 300 ? cut.slice(0, stop + 1) : cut).trim();
  }
  return out;
}

function stopSpeech() {
  state.speechSeq++;
  if (state.audio) {
    const audio = state.audio;
    try { audio.pause(); } catch {}
    audio.onended = null;
    audio.onerror = null;
    try { audio.removeAttribute('src'); audio.load(); } catch {}
    state.audio = null;
  }
  state.audioUrl = '';
  try { if ('speechSynthesis' in window) window.speechSynthesis.cancel(); } catch {}
  state.speaking = false;
  updateVoiceUi();
  renderHud();
}

function speakBrowser(text, wanted) {
  if (!('speechSynthesis' in window)) return;
  try {
    const utter = new SpeechSynthesisUtterance(text);
    const preferred = pickVoice(englishVoices(), wanted);
    if (preferred) {
      utter.voice = preferred;
      utter.lang = preferred.lang;
    }
    utter.rate = 0.98;
    utter.pitch = 0.9;
    utter.onstart = () => { state.speaking = true; updateVoiceUi(); renderHud(); };
    utter.onend = () => { state.speaking = false; updateVoiceUi(); renderHud(); };
    utter.onerror = () => { state.speaking = false; updateVoiceUi(); renderHud(); };
    state.speaking = true;
    updateVoiceUi();
    renderHud();
    window.speechSynthesis.speak(utter);
  } catch {}
}

async function speakNeural(text, voice, seq) {
  state.speaking = true;
  updateVoiceUi();
  renderHud();
  const url = '/api/tts?voice=' + encodeURIComponent(voice) + '&text=' + encodeURIComponent(text);
  const audio = new Audio(url);
  state.audio = audio;
  state.audioUrl = url;
  const clear = () => {
    if (state.audio !== audio) return;
    state.audio = null;
    state.audioUrl = '';
    state.speaking = false;
    updateVoiceUi();
    renderHud();
  };
  audio.onended = clear;
  audio.onerror = () => {
    if (state.audio !== audio) return;
    state.ttsError = 'audio stream failed';
    clear();
  };
  try {
    await audio.play();
    if (seq !== state.speechSeq) {
      try { audio.pause(); } catch {}
      clear();
      return true;
    }
    state.ttsWarned = false;
    state.ttsError = '';
    return true;
  } catch (err) {
    if (seq !== state.speechSeq) return true;
    state.ttsError = err.message || 'neural voice failed';
    try { audio.pause(); } catch {}
    clear();
    return false;
  }
}

function speak(text, voiceOverride) {
  if (!state.voiceLeader) return;
  const plain = cleanSpeech(text);
  if (!plain) return;
  const now = Date.now();
  if (plain === state.lastSpoken && now - state.lastSpokenAt < 1500) return;
  state.lastSpoken = plain;
  state.lastSpokenAt = now;
  stopSpeech();
  const seq = state.speechSeq;
  const wanted = voiceOverride != null ? String(voiceOverride) : (state.config?.voice?.name || '');
  const neural = isEdgeVoice(wanted);
  if (!wanted || neural) {
    const voice = neural ? wanted : 'en-GB-RyanNeural';
    speakNeural(plain, voice, seq).then((ok) => {
      if (ok || seq !== state.speechSeq) return;
      if (neural) {
        if (!state.ttsWarned) {
          state.ttsWarned = true;
          toast('Neural voice failed: ' + (state.ttsError || 'check edge-tts'), true);
        }
        return;
      }
      if (!state.ttsWarned) {
        state.ttsWarned = true;
        toast('Neural voice unavailable — using the browser voice. ' + (state.ttsError || ''), true);
      }
      speakBrowser(plain, '');
    });
    return;
  }
  speakBrowser(plain, wanted);
}

async function setSpeak(on) {
  state.speak = Boolean(on);
  updateVoiceUi();
  if (!state.speak) stopSpeech();
  try {
    const res = await api('/api/config', { method: 'POST', body: { voice: { autoSpeak: state.speak } } });
    state.config = res.config;
  } catch {}
}

const MAX_UPLOAD = 25 * 1024 * 1024;
const MAX_VIDEO_UPLOAD = 60 * 1024 * 1024;
const VIDEO_EXT = /\.(mp4|m4v|mov|webm)$/i;
const MAX_FILES = 8;

function fileSize(bytes) {
  const n = Number(bytes) || 0;
  if (n < 1024) return n + ' B';
  if (n < 1024 * 1024) return Math.round(n / 1024) + ' KB';
  return (n / (1024 * 1024)).toFixed(1) + ' MB';
}

function renderAttachments() {
  const el = $('#attachmentTray');
  const files = state.files || [];
  el.hidden = !files.length;
  el.innerHTML = files.map((f) => [
    '<span class="attachment-chip">',
    '<span class="name" title="' + escapeHtml(f.path) + '">' + escapeHtml(f.name) + '</span>',
    '<span class="size">' + fileSize(f.size) + '</span>',
    '<button type="button" data-remove-file="' + escapeHtml(f.path) + '" aria-label="Remove ' + escapeHtml(f.name) + '">×</button>',
    '</span>'
  ].join('')).join('');
}

async function addFiles(fileList) {
  const picked = [...(fileList || [])];
  if (!picked.length) return;
  const files = picked.slice(0, Math.max(0, MAX_FILES - state.files.length));
  if (!files.length) return toast('Up to ' + MAX_FILES + ' files per message', true);
  if (files.length < picked.length) toast('Only ' + MAX_FILES + ' files can be attached', true);
  state.uploading += files.length;
  let added = 0;
  try {
    for (const file of files) {
      try {
        const limit = VIDEO_EXT.test(file.name) ? MAX_VIDEO_UPLOAD : MAX_UPLOAD;
        if (file.size > limit) throw new Error(file.name + ' is larger than ' + Math.round(limit / (1024 * 1024)) + ' MB');
        const type = file.type || 'application/octet-stream';
        const res = await fetch('/api/upload?name=' + encodeURIComponent(file.name), { method: 'POST', headers: { 'Content-Type': type }, body: file });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || data.ok === false) throw new Error(data.error || ('Upload failed: ' + res.status));
        state.files.push(data.file);
        added++;
      } catch (err) { toast(err.message, true); }
    }
  } finally {
    state.uploading -= files.length;
    renderAttachments();
  }
  if (added) toast(added + ' file' + (added === 1 ? '' : 's') + ' attached');
}

async function sendMessage(text) {
  const clean = String(text || '').trim();
  const files = [...state.files];
  if (state.uploading) return toast('Wait for the upload to finish', true);
  if (!clean && !files.length) return;
  const input = $('#input');
  input.value = '';
  autoGrow();
  $('#composerNote').textContent = '';
  try {
    await api('/api/chat', { method: 'POST', body: { text: clean || 'Review the attached files.', attachments: files } });
    state.files = [];
    renderAttachments();
    renderHud();
  } catch (err) {
    input.value = clean;
    autoGrow();
    toast(err.message, true);
  }
}

function beginMessageEdit(id) {
  const message = state.messages.find((m) => m.id === id);
  const wrap = $('.msg[data-message-id="' + id + '"]');
  const bubble = wrap?.querySelector('.bubble');
  if (!message || !bubble) return;
  const editor = document.createElement('div');
  editor.className = 'msg-edit';
  editor.innerHTML = '<textarea aria-label="Edit message"></textarea><div class="msg-edit-actions"><button class="btn ghost" type="button" data-edit-cancel>Cancel</button><button class="btn primary" type="button" data-edit-save>Save &amp; send</button></div>';
  const ta = editor.querySelector('textarea');
  ta.value = message.content || '';
  bubble.style.display = 'none';
  bubble.after(editor);
  ta.focus();
  ta.setSelectionRange(ta.value.length, ta.value.length);
  editor.querySelector('[data-edit-cancel]').addEventListener('click', () => { editor.remove(); bubble.style.display = ''; });
  const save = editor.querySelector('[data-edit-save]');
  const submit = async () => {
    const text = ta.value.trim();
    if (!text) return toast('Message cannot be empty', true);
    save.disabled = true;
    try {
      const res = await api('/api/messages/' + id + '/edit', { method: 'POST', body: { text } });
      state.streaming = null;
      renderMessages(res.messages || []);
      renderHud();
    } catch (err) { save.disabled = false; toast(err.message, true); }
  };
  save.addEventListener('click', submit);
  ta.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') { editor.remove(); bubble.style.display = ''; }
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); submit(); }
  });
}

async function regenerateMessage(id) {
  const btn = $('[data-regenerate-message="' + id + '"]');
  if (!btn) return;
  if (btn.dataset.armed !== String(id)) {
    btn.dataset.armed = String(id);
    btn.textContent = 'Confirm regenerate?';
    btn.classList.add('armed');
    setTimeout(() => {
      if (btn.isConnected && btn.dataset.armed === String(id)) {
        delete btn.dataset.armed;
        btn.textContent = 'Regenerate';
        btn.classList.remove('armed');
      }
    }, 3500);
    return;
  }
  btn.disabled = true;
  try {
    const res = await api('/api/messages/' + id + '/regenerate', { method: 'POST' });
    state.streaming = null;
    renderMessages(res.messages || []);
    renderHud();
  } catch (err) {
    btn.disabled = false;
    btn.textContent = 'Regenerate';
    delete btn.dataset.armed;
    btn.classList.remove('armed');
    toast(err.message, true);
  }
}

function autoGrow() {
  const input = $('#input');
  input.style.height = '0px';
  input.style.height = Math.min(input.scrollHeight, 190) + 'px';
}

function setView(view) {
  state.view = view;
  $$('.nav-btn').forEach((b) => b.classList.toggle('active', b.dataset.view === view));
  $$('.view').forEach((v) => v.classList.toggle('active', v.id === 'view-' + view));
  const meta = VIEW_META[view] || VIEW_META.chat;
  $('#viewTitle').textContent = meta[0];
  $('#viewEyebrow').textContent = meta[1];
  if (view === 'missions') {
    api('/api/goals').then((data) => { state.goals = data.goals || state.goals; renderGoals(); }).catch(() => {});
  }
  if (view === 'inbox') refreshInbox().catch((err) => toast(err.message, true));
  if (view === 'automation') {
    syncAutomationFields();
    refreshAutomations().catch((err) => toast(err.message, true));
  }
  if (view === 'memory') refreshMemories().catch((err) => toast(err.message, true));
  if (view === 'audit') refreshAudit().catch((err) => toast(err.message, true));
  if (view === 'skills') {
    api('/api/skills').then((data) => { state.skills = data.skills || []; renderSkills(); }).catch(() => {});
  }
  if (view === 'mcp') refreshMcp();
  if (view === 'settings') hydrateSettings();
  if (view === 'chat') setTimeout(() => $('#input').focus(), 30);
}

async function switchSession(id, anchor = 0) {
  const previous = state.sessionId;
  state.sessionId = Number(id);
  state.switching = true;
  try {
    const res = await api('/api/session/switch', { method: 'POST', body: { id: Number(id), anchor: Number(anchor) || undefined } });
    state.sessionId = res.id;
    state.streaming = null;
    state.toolChips.clear();
    renderMessages(res.messages || []);
    renderSessions();
    if (anchor) highlightMessage(anchor);
  } catch (err) { state.sessionId = previous; renderSessions(); toast(err.message, true); }
  finally { state.switching = false; }
}

async function newThread() {
  try {
    const res = await api('/api/session/new', { method: 'POST', body: { title: 'New thread' } });
    state.sessionId = res.id;
    state.streaming = null;
    state.toolChips.clear();
    renderMessages([]);
    const boot = await api('/api/bootstrap');
    state.sessions = boot.sessions || state.sessions;
    renderSessions();
    toast('New thread started');
  } catch (err) { toast(err.message, true); }
}

async function goalAction(action, id) {
  try {
    if (action === 'delete') {
      if (!window.confirm('Delete mission #' + id + '?')) return;
      await api('/api/goals/' + id, { method: 'DELETE' });
      state.goals = state.goals.filter((g) => g.id !== id);
    } else {
      const status = action === 'pause' ? 'paused' : action === 'resume' ? 'active' : 'done';
      const res = await api('/api/goals/' + id, { method: 'PATCH', body: { status } });
      const idx = state.goals.findIndex((g) => g.id === id);
      if (idx >= 0) state.goals[idx] = res.goal;
    }
    renderGoals();
    renderHud();
  } catch (err) { toast(err.message, true); }
}

async function addMcpServer() {
  const name = $('#mcpName').value.trim();
  const command = $('#mcpCommand').value.trim();
  const args = $('#mcpArgs').value.trim();
  const url = $('#mcpUrl').value.trim();
  if (!name) return toast('Give the server a name first', true);
  if (!command && !url) return toast('A command or URL is required', true);
  try {
    const res = await api('/api/mcp', { method: 'POST', body: { name, command, args, url } });
    state.mcp = res.servers || state.mcp;
    if (state.config) {
      state.config.mcpServers = state.config.mcpServers || {};
      state.config.mcpServers[name] = url ? { url, enabled: true } : { command, args: args ? args.split(/\s+/) : [], enabled: true };
    }
    $('#mcpName').value = '';
    $('#mcpCommand').value = '';
    $('#mcpArgs').value = '';
    $('#mcpUrl').value = '';
    renderMcp();
    renderHud();
    toast('MCP server connected');
  } catch (err) {
    toast(err.message, true);
    refreshMcp();
  }
}

async function micClick() {
  if (!state.voiceSupported) return toast('Voice input needs microphone recording support', true);
  if (!transcriptionReady()) return toast('Add a transcription key in Settings → Transcription Key', true);
  if (state.starting) { stopVoice(); return; }
  if (state.recMode === 'wake' && state.listening) {
    stopVoice();
    await startCommandCapture();
    return;
  }
  if (state.listening) { stopVoice(); return; }
  if (state.wake) stopVoice();
  await startCommandCapture();
}

function toggleWake(on) {
  if (on && !state.voiceSupported) {
    $('#wakeToggle').checked = false;
    return toast('Voice input needs microphone recording support', true);
  }
  if (on && !transcriptionReady()) {
    $('#wakeToggle').checked = false;
    return toast('Add a transcription key in Settings → Transcription Key', true);
  }
  if (on && state.starting) { stopVoice(); return; }
  if (!on) { stopVoice(); return; }
  stopVoice();
  state.wake = true;
  beep(880);
  startWake();
  toast('Wake word armed. Say “' + (state.config?.voice?.wakeWord || 'jarvis') + '” followed by a command.');
}

async function createGoal() {
  const title = $('#goalTitle').value.trim();
  const detail = $('#goalDetail').value.trim();
  if (!title) return toast('Give the mission a title', true);
  try {
    const res = await api('/api/goals', { method: 'POST', body: { title, detail } });
    if (!state.goals.some((g) => g.id === res.goal.id)) state.goals.unshift(res.goal);
    $('#goalTitle').value = '';
    $('#goalDetail').value = '';
    renderGoals();
    renderHud();
    toast('Mission deployed');
  } catch (err) { toast(err.message, true); }
}

async function addMemory() {
  const text = $('#memoryText').value.trim();
  if (!text) return toast('Nothing to remember yet', true);
  try {
    await api('/api/memories', { method: 'POST', body: { text, kind: $('#memoryKind').value, tags: $('#memoryTags').value.trim() } });
    $('#memoryText').value = '';
    $('#memoryTags').value = '';
    await refreshMemories();
    toast('Remembered');
  } catch (err) { toast(err.message, true); }
}

async function deleteMemory(id) {
  try {
    await api('/api/memories/' + id, { method: 'DELETE' });
    state.memories = state.memories.filter((m) => m.id !== id);
    renderMemories();
  } catch (err) { toast(err.message, true); }
}

async function reloadSkills() {
  try {
    const res = await api('/api/skills/reload', { method: 'POST' });
    state.skills = res.skills || [];
    renderSkills();
    renderHud();
    toast('Skills reloaded');
  } catch (err) { toast(err.message, true); }
}

async function toggleSkill(card) {
  if (!card) return;
  card.classList.toggle('open');
  if (!card.classList.contains('open')) return;
  const code = $('.skill-code', card);
  if (code.dataset.loaded) return;
  try {
    const res = await api('/api/skills/' + encodeURIComponent(card.dataset.skill));
    code.textContent = res.skill.body || '(empty skill)';
    code.dataset.loaded = '1';
  } catch (err) {
    code.textContent = err.message;
  }
}

async function handleMcpRow(button) {
  const restart = button.dataset.mcpRestart;
  const remove = button.dataset.mcpRemove;
  try {
    if (restart) {
      const res = await api('/api/mcp/' + encodeURIComponent(restart) + '/restart', { method: 'POST' });
      state.mcp = res.servers || state.mcp;
      toast('Restarted ' + restart);
    } else if (remove) {
      if (!window.confirm('Remove MCP server ' + remove + '?')) return;
      const res = await api('/api/mcp/' + encodeURIComponent(remove), { method: 'DELETE' });
      state.mcp = res.servers || [];
      if (state.config?.mcpServers) delete state.config.mcpServers[remove];
      toast('Removed ' + remove);
    }
    renderMcp();
    renderHud();
  } catch (err) {
    toast(err.message, true);
    refreshMcp();
  }
}

function bindEvents() {
  $$('.nav-btn').forEach((b) => b.addEventListener('click', () => setView(b.dataset.view)));
  $('#sessionSelect').addEventListener('change', (e) => switchSession(e.target.value));
  $('#newThread').addEventListener('click', newThread);
  $('#sendBtn').addEventListener('click', () => sendMessage($('#input').value));
  $('#attachBtn').addEventListener('click', () => $('#fileInput').click());
  $('#fileInput').addEventListener('change', (e) => {
    addFiles(e.target.files).catch((err) => toast(err.message, true));
    e.target.value = '';
  });
  $('#attachmentTray').addEventListener('click', (e) => {
    const b = e.target.closest('[data-remove-file]');
    if (!b) return;
    state.files = state.files.filter((f) => f.path !== b.dataset.removeFile);
    renderAttachments();
  });
  $('#openSearch').addEventListener('click', openSearch);
  $('#closeSearch').addEventListener('click', closeSearch);
  $('#searchInput').addEventListener('input', queueSearch);
  $('#searchOverlay').addEventListener('click', (e) => { if (e.target.id === 'searchOverlay') closeSearch(); });
  $('#searchResults').addEventListener('click', (e) => {
    const hit = e.target.closest('[data-search-session]');
    if (!hit) return;
    openSearchResult(Number(hit.dataset.searchSession), Number(hit.dataset.searchMessage)).catch((err) => toast(err.message, true));
  });
  $('#refreshInbox').addEventListener('click', () => refreshInbox().catch((err) => toast(err.message, true)));
  let dragDepth = 0;
  const hideDrop = () => { dragDepth = 0; $('#dropOverlay').hidden = true; };
  document.addEventListener('dragenter', (e) => {
    if (state.view !== 'chat' || ![...(e.dataTransfer?.types || [])].includes('Files')) return;
    dragDepth++;
    $('#dropOverlay').hidden = false;
  });
  document.addEventListener('dragleave', (e) => {
    if (![...(e.dataTransfer?.types || [])].includes('Files')) return;
    dragDepth = Math.max(0, dragDepth - 1);
    if (!dragDepth) $('#dropOverlay').hidden = true;
  });
  document.addEventListener('dragover', (e) => { if ([...(e.dataTransfer?.types || [])].includes('Files')) e.preventDefault(); });
  document.addEventListener('drop', (e) => {
    if (![...(e.dataTransfer?.types || [])].includes('Files')) return;
    e.preventDefault();
    hideDrop();
    if (state.view === 'chat') addFiles(e.dataTransfer.files).catch((err) => toast(err.message, true));
  });
  window.addEventListener('blur', hideDrop);
  $('#input').addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      sendMessage($('#input').value);
    }
  });
  $('#input').addEventListener('input', autoGrow);
  $('#stopBtn').addEventListener('click', async () => {
    try { await api('/api/stop', { method: 'POST' }); toast('Stopped'); } catch (err) { toast(err.message, true); }
  });
  $('#micBtn').addEventListener('click', micClick);
  $('#railVoice').addEventListener('click', micClick);
  $('#wakeToggle').addEventListener('change', (e) => toggleWake(e.target.checked));
  $('#speakToggle').addEventListener('change', (e) => setSpeak(e.target.checked));
  $('#voicePreview').addEventListener('click', () => {
    state.ttsWarned = false;
    state.ttsError = '';
    speak('Good evening. I am Jarvis. All systems are ready.', $('#cfgVoice').value);
  });
  if ('speechSynthesis' in window) speechSynthesis.onvoiceschanged = loadVoices;
  $('#messages').addEventListener('click', (e) => {
    const s = e.target.closest('.suggestion');
    if (s) { sendMessage(s.dataset.prompt); return; }
    const edit = e.target.closest('[data-edit-message]');
    if (edit) { beginMessageEdit(Number(edit.dataset.editMessage)); return; }
    const regen = e.target.closest('[data-regenerate-message]');
    if (regen) { regenerateMessage(Number(regen.dataset.regenerateMessage)); }
  });
  $('#clearActivity').addEventListener('click', () => { state.activities = []; renderActivity(); });
  $('#goalCreate').addEventListener('click', createGoal);
  $('#refreshMissions').addEventListener('click', () => {
    api('/api/goals').then((data) => { state.goals = data.goals || []; renderGoals(); }).catch((err) => toast(err.message, true));
  });
  $('#goalList').addEventListener('click', (e) => {
    const b = e.target.closest('[data-act]');
    if (b) goalAction(b.dataset.act, Number(b.dataset.id));
  });
  $('#reminderList').addEventListener('click', async (e) => {
    const b = e.target.closest('[data-reminder-cancel]');
    if (!b) return;
    const id = Number(b.dataset.reminderCancel);
    try {
      await api('/api/reminders/' + id, { method: 'DELETE' });
      state.agent.reminders = (state.agent.reminders || []).filter((r) => r.id !== id);
      renderReminders();
      toast('Reminder cancelled');
    } catch (err) { toast(err.message, true); }
  });
  $('#autoKind').addEventListener('change', syncAutomationFields);
  $('#autoCreate').addEventListener('click', createAutomation);
  $('#refreshAutomations').addEventListener('click', () => refreshAutomations().catch((err) => toast(err.message, true)));
  $('#automationList').addEventListener('click', async (e) => {
    const copy = e.target.closest('[data-copy-url]');
    if (copy) {
      try { await navigator.clipboard.writeText(copy.dataset.copyUrl); toast('Webhook URL copied'); }
      catch { toast('Could not copy — select the URL manually', true); }
      return;
    }
    const toggle = e.target.closest('[data-auto-toggle]');
    if (toggle) return automationAction('toggle', Number(toggle.dataset.autoToggle));
    const del = e.target.closest('[data-auto-delete]');
    if (del) return automationAction('delete', Number(del.dataset.autoDelete));
  });
  $('#memoryAdd').addEventListener('click', addMemory);
  $('#memorySearch').addEventListener('input', renderMemories);
  $('#refreshMemory').addEventListener('click', () => refreshMemories().catch((err) => toast(err.message, true)));
  $('#memoryList').addEventListener('click', (e) => {
    const b = e.target.closest('[data-memory]');
    if (b) deleteMemory(Number(b.dataset.memory));
  });
  $('#reloadSkills').addEventListener('click', reloadSkills);
  $('#skillList').addEventListener('click', (e) => toggleSkill(e.target.closest('.skill-card')));
  $('#mcpAdd').addEventListener('click', addMcpServer);
  $('#refreshMcp').addEventListener('click', refreshMcp);
  $('#mcpList').addEventListener('click', (e) => {
    const b = e.target.closest('[data-mcp-restart], [data-mcp-remove]');
    if (b) handleMcpRow(b);
  });
  $('#refreshAudit').addEventListener('click', () => refreshAudit().catch((err) => toast(err.message, true)));
  $('#checkpointList').addEventListener('click', (e) => {
    const diff = e.target.closest('[data-cp-diff]');
    if (diff) return showCheckpointDiff(Number(diff.dataset.cpDiff));
    const undo = e.target.closest('[data-cp-undo]');
    if (undo) return undoCheckpointFromUi(Number(undo.dataset.cpUndo));
  });
  $('#backupBtn').addEventListener('click', () => downloadUrl('/api/backup'));
  $('#exportBtn').addEventListener('click', () => downloadUrl('/api/export'));
  $('#restoreBtn').addEventListener('click', async () => {
    const file = $('#restoreFile').files?.[0];
    if (!file) return toast('Choose a .db backup first', true);
    if (!window.confirm('Replace the current database with ' + file.name + '? A safety copy is kept.')) return;
    try {
      const res = await fetch('/api/restore', { method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: file });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || data.ok === false) throw new Error(data.error || 'Restore failed');
      toast('Restored. Reloading…');
      setTimeout(() => window.location.reload(), 700);
    } catch (err) { toast(err.message, true); }
  });
  $('#clearGrants').addEventListener('click', async () => {
    if (!window.confirm('Forget every session and always-allow approval?')) return;
    try {
      const data = await api('/api/approvals/grants', { method: 'DELETE' });
      state.grants = { session: data.session || [], always: data.always || [] };
      $('#grantCount').textContent = '0';
      toast('Remembered approvals cleared');
    } catch (err) { toast(err.message, true); }
  });
  $('#saveConfig').addEventListener('click', saveSettings);
  $('#saveModelKey').addEventListener('click', saveModelKey);
  $('#saveTranscribeKey').addEventListener('click', saveTranscribeKey);
  $('#saveTelegram').addEventListener('click', saveTelegram);
  $('#telegramTest').addEventListener('click', async () => {
    try { await api('/api/telegram/test', { method: 'POST' }); toast('Test message sent'); }
    catch (err) { toast(err.message, true); }
  });
  document.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
      e.preventDefault();
      openSearch();
    }
  });
}

async function init() {
  bindEvents();
  syncAutomationFields();
  initVoice();
  claimVoiceLeader();
  try {
    await loadBootstrap();
  } catch (err) {
    toast('Cannot reach Jarvis: ' + err.message, true);
    $('#messages').innerHTML = '<div class="empty-chat"><div class="glyph">!</div><h2>Backend unreachable</h2><p>' + escapeHtml(err.message) + '</p><p>Start the server with <code>node server/index.mjs</code>.</p></div>';
  }
  connectEvents();
  setView('chat');
  autoGrow();
  setInterval(() => {
    const g = state.goals.find((x) => x.status === 'active');
    const next = $('#missionNext');
    if (g && next) next.textContent = whenIn(g.next_wake);
  }, 15000);
}

init();
