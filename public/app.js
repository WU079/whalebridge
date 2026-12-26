import {teamViews} from './teams.js';
import {dshCard,dshLink} from './dsh.js';
import {deliveryViews} from './delivery.js';
import {workspaceViews} from './workspace.js';
import * as sharing from './sharing.js';
import { icon } from './icons.js';
import { STRINGS, ACTOR_TEXT } from './i18n.js';
import { escapeHtml, renderMarkdown } from './markdown.js';

/* ==========================================================================
   WhaleBridge · local collaboration cockpit (vanilla ES modules, no build step)
   ========================================================================== */

const appEl = document.getElementById('app');
const drawerRoot = document.getElementById('drawer-root');
const modalRoot = document.getElementById('modal-root');
const toastRoot = document.getElementById('toast-root');

const TASK_ORDER = ['backlog', 'ready', 'in_progress', 'review', 'done'];
const PROJECT_COLORS = ['#59d6e6', '#78a9ff', '#be9bff', '#63dfa7', '#ffbd73', '#ff8195'];
const TOKEN_KEY = 'whalebridge_key';
const LANG_KEY = 'whalebridge_lang';
const THEME_KEY = 'whalebridge_theme';

const state = {
  token: null,
  lang: 'zh',
  theme: 'dark',
  bootMode: null, // 'login' | 'fatal' | 'app'
  loginError: '',
  fatalMsg: '',
  me: null,
  workspace: null,
  actors: [],
  agents: [],
  projects: [],
  workflows: [],
  runtimes: [],
  toolCount: 0,
  paths: null,
  counts: null,
  stats: null,
  wake: null,
  overview: null,
  tasks: [],
  runs: [],
  tools: [],
  channels: [],
  view: 'overview',
  params: {},
  viewSeq: 0,
  viewHtml: null,
  overlay: null,
  overlayDetail: null,
  overlayRun: null,
  overlayHtml: null,
  overlayKey: null,
  overlaySeq: 0,
  overlayAppliedSeq: 0,
  modalOpen: false,
  live: false,
  sse: null,
  pendingEvents: [],
  syncTimer: null,
  toastSeen: new Set(),
  board: { project: 'all', q: '', assignee: 'all' },
  chat: { channel: 'lobby', messages: [], drafts: {}, replies: {} },
  runsFilter: 'all',
  draggingTask: null,
};

/* ---------- language / labels ---------- */

function locale() { return state.lang === 'zh' ? 'zh-CN' : 'en-US'; }

function t(key, params) {
  let s = STRINGS[state.lang]?.[key] ?? STRINGS.zh[key] ?? key;
  if (params) for (const [k, v] of Object.entries(params)) s = s.split(`{${k}}`).join(String(v));
  return s;
}

function localizedActor(a) {
  if (!a) return null;
  const tx = ACTOR_TEXT[a.id]?.[state.lang];
  return tx ? { ...a, role: tx.role, description: tx.description, capabilities: tx.capabilities } : a;
}

function actorById(id) {
  if (!id) return null;
  const found = state.actors.find((a) => a.id === id);
  if (found) return localizedActor(found);
  return localizedActor({ id, name: id, handle: '@' + id, kind: 'agent', color: '#8fa8c2', glyph: String(id).slice(0, 1).toUpperCase() });
}

function runtimeById(id) { return (state.runtimes || []).find((r) => r.id === (id || '')) || null; }
function agentRuntimeId(a) { return a?.runtime || a?.id || ''; }

function sortAgents(list) {
  const order = (state.runtimes || []).map((r) => r.id);
  return [...list].sort((a, b) => {
    const ia = order.indexOf(agentRuntimeId(a)); const ib = order.indexOf(agentRuntimeId(b));
    return (ia === -1 ? 99 : ia) - (ib === -1 ? 99 : ib) || String(a.name).localeCompare(String(b.name));
  });
}

function agentList({ includeDisabled = false } = {}) {
  return sortAgents(state.actors.filter((a) => a.kind === 'agent' && (includeDisabled || a.enabled !== false))).map(localizedActor);
}

function actorHandles() {
  const list = state.actors.flatMap(a => [...new Set([a.handle, '@'+a.name, '@'+a.id])].map(handle => ({handle, human:a.kind === 'human'})));
  return list.length ? list : undefined;
}

function taskStatusLabel(s) { return t('taskStatus.' + s); }
function runStatusLabel(s) { return t('runStatus.' + s); }
function priorityLabel(p) { return t('priority.' + p); }
function stepStatusLabel(s) { return t('stepStatus.' + s); }

function stepName(step) {
  if (['implement', 'review', 'human_gate'].includes(step.key)) {
    const m = /(\d+)/.exec(step.name || '');
    if (m && step.key === 'implement') return t('step.implementRound', { n: m[1] });
    if (m && step.key === 'review') return t('step.reviewRound', { n: m[1] });
    return t('step.' + step.key);
  }
  return step.name;
}

function workflowName(run) {
  const id = run?.workflowId || run?.id;
  if (id && ['standard', 'direct'].includes(id)) return t(`workflow.${id}.name`);
  return run?.workflowName || run?.name || '';
}

function workflowDesc(wf) {
  if (wf?.id && ['standard', 'direct'].includes(wf.id)) return t(`workflow.${wf.id}.desc`);
  return wf?.description || '';
}

function workflowStepName(step) {
  if (['implement', 'review', 'human_gate'].includes(step.key)) return t('step.' + step.key);
  return step.name;
}

/* ---------- formatting ---------- */

function hexToRgba(hex, alpha = 1) {
  let h = String(hex || '').replace('#', '');
  if (h.length === 3) h = h.split('').map((c) => c + c).join('');
  if (!/^[0-9a-fA-F]{6}$/.test(h)) return `rgba(120,170,220,${alpha})`;
  const n = parseInt(h, 16);
  return `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${alpha})`;
}

function pad2(n) { return String(n).padStart(2, '0'); }
function localDayKey(d) { return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`; }

function timeAgo(iso) {
  if (!iso) return '';
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) return '';
  const diff = Math.max(0, Date.now() - ms);
  if (diff < 45000) return t('time.justNow');
  if (diff < 3600000) return t('time.minutesAgo', { n: Math.max(1, Math.floor(diff / 60000)) });
  if (diff < 86400000) return t('time.hoursAgo', { n: Math.floor(diff / 3600000) });
  if (diff < 7 * 86400000) return t('time.daysAgo', { n: Math.floor(diff / 86400000) });
  return fmtDateShort(iso);
}

function fmtTime(iso) {
  if (!iso) return '';
  try { return new Intl.DateTimeFormat(locale(), { hour: '2-digit', minute: '2-digit', hour12: false }).format(new Date(iso)); } catch { return ''; }
}

function fmtDateTime(iso) {
  if (!iso) return '';
  try {
    const d = new Date(iso); const now = new Date();
    const opts = { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false };
    if (d.getFullYear() !== now.getFullYear()) opts.year = 'numeric';
    return new Intl.DateTimeFormat(locale(), opts).format(d);
  } catch { return ''; }
}

function fmtDateShort(value) {
  if (!value) return '';
  try { return new Intl.DateTimeFormat(locale(), { month: 'short', day: 'numeric' }).format(new Date(value)); } catch { return ''; }
}

function fmtFullDate(iso) {
  if (!iso) return '';
  try { return new Intl.DateTimeFormat(locale(), { year: 'numeric', month: 'short', day: 'numeric' }).format(new Date(iso)); } catch { return ''; }
}

function fmtDuration(ms) {
  if (ms === null || ms === undefined) return '—';
  const s = Math.max(0, Math.round(ms / 1000));
  if (state.lang === 'zh') {
    if (s < 60) return `${Math.max(1, s)} 秒`;
    const m = Math.floor(s / 60); const r = s % 60;
    if (m < 60) return r ? `${m} 分 ${r} 秒` : `${m} 分`;
    const h = Math.floor(m / 60); const rm = m % 60;
    return rm ? `${h} 小时 ${rm} 分` : `${h} 小时`;
  }
  if (s < 60) return `${Math.max(1, s)}s`;
  const m = Math.floor(s / 60); const r = s % 60;
  if (m < 60) return r ? `${m}m ${r}s` : `${m}m`;
  const h = Math.floor(m / 60); const rm = m % 60;
  return rm ? `${h}h ${rm}m` : `${h}h`;
}

function dueLabel(due) {
  if (!due) return '';
  const today = new Date();
  const tomorrow = new Date(today.getFullYear(), today.getMonth(), today.getDate() + 1);
  const yesterday = new Date(today.getFullYear(), today.getMonth(), today.getDate() - 1);
  if (due === localDayKey(today)) return t('time.today');
  if (due === localDayKey(tomorrow)) return t('time.tomorrow');
  if (due === localDayKey(yesterday)) return t('time.yesterday');
  return fmtDateShort(due + 'T00:00:00');
}

function chatDayLabel(iso) {
  const d = new Date(iso);
  if (localDayKey(d) === localDayKey(new Date())) return t('time.today');
  try { return new Intl.DateTimeFormat(locale(), { weekday: 'short', month: 'short', day: 'numeric' }).format(d); } catch { return ''; }
}

function greeting(name) {
  const h = new Date().getHours();
  if (h < 12) return t('ov.greetMorning', { name });
  if (h < 18) return t('ov.greetAfternoon', { name });
  return t('ov.greetEvening', { name });
}

function truncateText(value, max = 60) {
  const s = String(value ?? '').replace(/\s+/g, ' ').trim();
  return s.length > max ? s.slice(0, max - 1) + '…' : s;
}

/* ---------- shared UI atoms ---------- */

function avatar(actor, size = 'md', { dot = false } = {}) {
  if (!actor) return `<span class="avatar avatar-${size} avatar-empty">–</span>`;
  const color = /^#[0-9a-fA-F]{3,8}$/.test(actor.color || '') ? actor.color : '#8fa8c2';
  const glyph = actor.glyph || actor.name?.slice(0, 1) || '?';
  return `<span class="avatar avatar-${size}" style="--av-color:${escapeHtml(color)};--av-bg:${hexToRgba(color, 0.15)};--av-border:${hexToRgba(color, 0.3)}" title="${escapeHtml(actor.name || '')}">${state.avatars?.[actor.id] ? `<img alt="" src="${escapeHtml(state.avatars[actor.id])}">` : escapeHtml(glyph)}${dot ? `<span class="presence ${actor.online ? '' : 'off'}"></span>` : ''}</span>`;
}

function pillTask(status) {
  return `<span class="pill st-${escapeHtml(status)}"><i></i>${escapeHtml(taskStatusLabel(status))}</span>`;
}

function pillRun(status) {
  return `<span class="pill run-${escapeHtml(status)}"><i></i>${escapeHtml(runStatusLabel(status))}</span>`;
}

function priorityBadge(p) {
  return `<span class="priority priority-${escapeHtml(p)}"><i></i>${escapeHtml(priorityLabel(p))}</span>`;
}

function chip(text, cls = '') {
  return `<span class="${cls || 'cap-chip'}">${escapeHtml(text)}</span>`;
}

function statePillForAgent(a) {
  if (state.agentJobs?.some(j => j.id === a.id)) return `<span class="agent-state online"><i></i>${jobLabel(a)}</span>`;
  if (a.online) return `<span class="agent-state online"><i></i>${escapeHtml(t('agentState.online'))}</span>`;
  if (a.integration?.configured) return `<span class="agent-state ready"><i></i>${escapeHtml(t('agentState.configured'))}</span>`;
  return `<span class="agent-state"><i></i>${escapeHtml(t('agentState.waiting'))}</span>`;
}

function agentOptions(selected, { includeNone = false, noneLabel = '', excludeId = null } = {}) {
  const opts = [];
  if (includeNone) opts.push(`<option value="" ${!selected ? 'selected' : ''}>${escapeHtml(noneLabel || t('taskModal.unassigned'))}</option>`);
  for (const a of agentList()) {
    if (excludeId && a.id === excludeId) continue;
    opts.push(`<option value="${escapeHtml(a.id)}" ${a.id === selected ? 'selected' : ''}>${escapeHtml(a.name)} · ${escapeHtml(a.handle)}</option>`);
  }
  return opts.join('');
}

function projectOptions(selected, { activeOnly = true } = {}) {
  const list = state.projects.filter((p) => !activeOnly || p.status === 'active');
  return list.map((p) => `<option value="${escapeHtml(p.id)}" ${p.id === selected ? 'selected' : ''}>${escapeHtml(p.key)} · ${escapeHtml(p.name)}</option>`).join('');
}

function priorityOptions(selected) {
  return ['low', 'medium', 'high', 'urgent'].map((p) => `<option value="${p}" ${p === selected ? 'selected' : ''}>${escapeHtml(priorityLabel(p))}</option>`).join('');
}

function taskActionBtn(taskId, action, label, cls = 'btn btn-soft btn-sm', ic = '') {
  return `<button type="button" class="${cls}" data-action="task-action" data-task-id="${escapeHtml(taskId)}" data-task-action="${escapeHtml(action)}">${ic ? icon(ic, 15) : ''}${escapeHtml(label)}</button>`;
}

/* ---------- toast / clipboard / api ---------- */

function toast(message, type = 'info') {
  if (!toastRoot) return;
  const el = document.createElement('div');
  el.className = `toast ${type}`;
  const ic = type === 'success' ? 'check' : type === 'error' ? 'alert' : 'info';
  el.innerHTML = `${icon(ic, 15)}<span>${escapeHtml(message)}</span>`;
  while (toastRoot.children.length >= 3) toastRoot.firstElementChild.remove();
  toastRoot.appendChild(el);
  setTimeout(() => { el.classList.add('out'); setTimeout(() => el.remove(), 220); }, 3800);
}

async function copyText(text) {
  try {
    if (navigator.clipboard?.writeText) { await navigator.clipboard.writeText(text); return true; }
  } catch { /* fall through */ }
  try {
    const ta = document.createElement('textarea');
    ta.value = text; ta.style.position = 'fixed'; ta.style.opacity = '0';
    document.body.appendChild(ta); ta.select(); document.execCommand('copy'); ta.remove();
    return true;
  } catch { return false; }
}

function setToken(token) {
  state.token = token;
  try { if (token) localStorage.setItem(TOKEN_KEY, token); else localStorage.removeItem(TOKEN_KEY); } catch { /* ignore */ }
}

async function api(path, { method = 'GET', body, headers = {} } = {}) {
  const opts = { method, headers: { authorization: `Bearer ${state.token}`, ...headers } };
  if (body !== undefined) { opts.headers['content-type'] = 'application/json'; opts.body = JSON.stringify(body); }
  let res;
  try { res = await fetch(path, opts); }
  catch { const err = new Error('Network error'); err.network = true; throw err; }
  let data = null;
  try { data = await res.json(); } catch { /* ignore */ }
  if (!res.ok) {
    const err = new Error(data?.error?.message || `HTTP ${res.status}`);
    err.status = res.status; err.code = data?.error?.code;
    throw err;
  }
  return data;
}

/* ---------- modal infrastructure ---------- */

function updateBodyLock() {
  document.body.classList.toggle('modal-open', Boolean(state.overlay) || modalRoot.children.length > 0);
}

function openModal({ title, subtitle = '', width = '560px', body = '', footer = '' }) {
  modalRoot.innerHTML = `<div class="modal-layer"><div class="modal-scrim" data-action="close-modal"></div><section class="modal" role="dialog" aria-modal="true" style="--modal-w:${width}"><div class="modal-head"><div><h3>${escapeHtml(title)}</h3>${subtitle ? `<p>${escapeHtml(subtitle)}</p>` : ''}</div><button type="button" class="btn btn-icon btn-ghost modal-x" data-action="close-modal" aria-label="${escapeHtml(t('common.close'))}">${icon('close', 18)}</button></div><form id="modal-form" novalidate><div class="modal-body">${body}</div><div class="modal-foot">${footer}</div></form></section></div>`;
  state.modalOpen = true;
  updateBodyLock();
  const first = modalRoot.querySelector('input:not([type=hidden]):not([type=date]), textarea, select');
  if (first) setTimeout(() => { try { first.focus(); } catch { /* ignore */ } }, 30);
  return modalRoot.querySelector('.modal');
}

function closeModal() {
  modalRoot.innerHTML = '';
  state.modalOpen = false;
  updateBodyLock();
}

function wireModalForm(form, handler) {
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (form.dataset.busy === '1') return;
    form.dataset.busy = '1';
    const submit = form.querySelector('button[type="submit"]');
    if (submit) submit.disabled = true;
    const errEl = form.querySelector('.form-error');
    if (errEl) errEl.textContent = '';
    try { await handler(form); }
    catch (err) {
      if (errEl) errEl.textContent = err.message || String(err);
      else toast(t('toast.actionFailed', { msg: err.message || String(err) }), 'error');
    } finally {
      form.dataset.busy = '0';
      if (submit) submit.disabled = false;
    }
  });
}

function readField(id) {
  const el = document.getElementById(id);
  return el ? el.value : '';
}

/* ---------- channel helpers ---------- */

function channelDisplayTitle(channel) {
  if (channel === 'lobby') return t('chat.lobbyTitle');
  if (channel.startsWith('project:')) {
    const p = state.projects.find((x) => x.id === channel.slice(8));
    return p ? p.name : channel;
  }
  if (channel.startsWith('task:')) return channel.slice(5);
  return channel;
}

function channelDisplayDesc(c) {
  if (c.kind === 'lobby') return t('chat.lobbyDesc');
  return c.description || '';
}

function channelSnippet(c) {
  const m = c.lastMessage;
  if (!m) return truncateText(channelDisplayDesc(c), 48) || '—';
  const who = m.author?.name || '';
  return `${who}${state.lang === 'zh' ? '：' : ': '}${truncateText(m.body, 44)}`;
}

/* ---------- markdown / thread / composer atoms ---------- */

function renderMD(text) { return renderMarkdown(text, actorHandles()); }

function threadMessageHTML(m) {
  if (m.kind === 'system') {
    return `<div class="sys-line">${icon('sparkles', 12)}<div class="msg-text">${renderMD(m.body)}</div></div>`;
  }
  const a = localizedActor(m.author) || { id: m.authorId, name: m.authorId, color: '#8fa8c2', glyph: '?', kind: 'agent' };
  const isHuman = a.kind === 'human';
  return `<div class="thread-msg ${isHuman ? 'human' : 'agent'}">${avatar(a, 'sm')}<div class="thread-msg-body"><div class="thread-msg-head"><span class="thread-author">${escapeHtml(a.name)}</span><span class="role-chip ${isHuman ? 'human' : 'agent'}">${escapeHtml(isHuman ? t('role.human') : t('role.agent'))}</span><span class="thread-time">${escapeHtml(fmtDateTime(m.createdAt))}</span></div>${quoteHTML(m.replyTo)}${renderMD(m.body)}${sharing.filesHTML(m)}</div></div>`;
}

function chatMessageHTML(m) {
  if (m.kind === 'system') {
    return `<div class="chat-sys"><div class="sys-text">${icon('sparkles', 12)}<div>${renderMD(m.body)}</div></div></div>`;
  }
  const a = localizedActor(m.author) || { id: m.authorId, name: m.authorId, color: '#8fa8c2', glyph: '?', kind: 'agent' };
  const isHuman = a.kind === 'human';
  return `<div class="chat-msg">${avatar(a, 'md')}<div class="chat-msg-main"><div class="chat-msg-head"><span class="author">${escapeHtml(a.name)}</span><span class="role-chip ${isHuman ? 'human' : 'agent'}">${escapeHtml(isHuman ? t('role.human') : t('role.agent'))}</span><span class="chat-msg-time">${escapeHtml(fmtTime(m.createdAt))}</span><button type="button" class="reply-link" data-action="reply" data-id="${m.id}">${ui("回复","Reply")}</button></div>${quoteHTML(m.replyTo)}<div class="chat-msg-body">${renderMD(m.body)}${sharing.filesHTML(m)}</div></div></div>`;
}

function chatMessagesHTML(messages) {
  let html = '';
  let lastDay = '';
  for (const m of messages) {
    const day = localDayKey(new Date(m.createdAt));
    if (day !== lastDay) { html += `<div class="chat-day">${escapeHtml(chatDayLabel(m.createdAt))}</div>`; lastDay = day; }
    html += chatMessageHTML(m);
  }
  return html;
}

function composerHTML({ inputId, placeholder, sendAction, draft = '' }) {
  const mentions = agentList().map((a) => `<button type="button" class="mention-btn" data-action="insert-mention" data-target="${inputId}" data-mention="@${escapeHtml(a.name)}">@${escapeHtml(a.name)}</button>`).join('');
  return `<div class="composer"><div class="selected-files">${sharing.selectionHTML(fileKey(inputId))}</div><textarea id="${inputId}" rows="2" data-send="${sendAction}" placeholder="${escapeHtml(placeholder)}">${escapeHtml(draft)}</textarea><div class="composer-foot"><div class="composer-tools">${sharing.pickerHTML(inputId)}${mentions}</div><div style="display:flex;align-items:center;gap:6px"><span class="composer-hint">Enter ↵</span><button type="button" class="btn btn-primary btn-sm" data-action="${sendAction}">${icon('send', 13)}${escapeHtml(t('common.send'))}</button></div></div></div>`;
}

/* ---------- run / step rendering ---------- */

function stepHTML(step) {
  const who = step.assignee || (step.kind === 'human' ? actorById('human') : null);
  const dot = step.status === 'done' ? icon('check', 11) : step.status === 'cancelled' ? icon('close', 10) : '';
  const verdict = step.verdict ? `<span class="verdict-pill verdict-${escapeHtml(step.verdict)}">${escapeHtml(t('verdict.' + step.verdict))}</span>` : '';
  return `<div class="run-step ${escapeHtml(step.status)}"><div class="step-rail"><span class="step-dot">${dot}</span><span class="step-line"></span></div><div class="step-main"><div class="step-top"><span class="step-name">${escapeHtml(stepName(step))}</span>${who ? `<span class="step-who">${avatar(who, 'xs')}${escapeHtml(who.name)}</span>` : ''}${verdict}<span class="step-state">${escapeHtml(stepStatusLabel(step.status))}</span></div>${step.summary ? `<div class="step-summary">${renderMD(step.summary)}</div>` : ''}</div></div>`;
}

function runPanelHTML(run, { compact = true } = {}) {
  const tokens = run.metered || run.tokensTotal > 0 ? t('run.tokenValue', { n: run.tokensTotal }) : t('run.noTokens');
  return `<div class="run-panel"><div class="run-head"><div class="run-title">${icon('flow', 15)}<span class="run-id">${escapeHtml(run.id)}</span><span>${escapeHtml(workflowName(run))}</span></div><div style="display:flex;align-items:center;gap:6px">${pillRun(run.status)}${!compact ? `<button type="button" class="icon-btn-soft" data-action="open-run" data-run-id="${escapeHtml(run.id)}" title="${escapeHtml(t('run.viewFull'))}">${icon('arrowUpRight', 14)}</button>` : ''}</div></div>${run.team?`<div class="run-meta">${ui('派活模板','Dispatched with')} · ${escapeHtml(run.team.name)} · v${escapeHtml(run.team.revision)}</div>`:''}${delivery.runInfo(run)}<div class="run-steps">${run.steps.map(stepHTML).join('')}</div><div class="run-meta" style="display:flex;justify-content:space-between;gap:8px;flex-wrap:wrap"><span>${escapeHtml(t('run.started'))} ${escapeHtml(fmtDateTime(run.startedAt || run.createdAt))}</span><span>${escapeHtml(tokens)}</span></div>${compact ? `<div><button type="button" class="text-link" data-action="open-run" data-run-id="${escapeHtml(run.id)}">${escapeHtml(t('run.viewFull'))} ${icon('chevronRight', 13)}</button></div>` : ''}</div>`;
}

/* ---------- task drawer ---------- */

function taskActionRowHTML(task) {
  const run = task.activeRun;
  const awaiting = task.status === 'review' && run?.status === 'awaiting_human';
  const parts = [];
  if (task.status === 'backlog') {
    parts.push(taskActionBtn(task.id, 'ready', t('drawer.action.ready'), 'btn btn-primary btn-sm', 'arrowRight'));
    parts.push(`<span class="drawer-actions-hint">${icon('info', 14)}${escapeHtml(t('drawer.note.backlog'))}</span>`);
  } else if (task.status === 'ready') {
    if(!task.blockers.length) parts.push(taskActionBtn(task.id, 'dispatch', t('drawer.action.dispatch'), 'btn btn-primary btn-sm', 'send'));
    parts.push(taskActionBtn(task.id, 'backlog', t('drawer.action.backlog'), 'btn btn-ghost btn-sm', 'arrowLeft'));
    parts.push(`<span class="drawer-actions-hint">${icon('info', 14)}${escapeHtml(task.blockers.length?ui('等待前置任务完成','Waiting for dependencies'):t('drawer.note.ready'))}</span>`);
  } else if (task.status === 'in_progress') {
    const who = run?.currentStep?.assignee || task.assignee;
    parts.push(`<span class="drawer-actions-hint">${icon('activity', 14)}${escapeHtml(t('drawer.note.implementing', { name: who?.name || '—' }))}</span>`);
    parts.push(taskActionBtn(task.id, 'cancel', t('drawer.action.cancel'), 'btn btn-ghost btn-sm', 'close'));
  } else if (task.status === 'review') {
    if (awaiting) {
      if(!task.blockers.length) parts.push(taskActionBtn(task.id, 'approve', t('drawer.action.approve'), 'btn btn-primary btn-sm', 'check'));
      parts.push(taskActionBtn(task.id, 'request_changes', t('drawer.action.changes'), 'btn btn-amber btn-sm', 'reopen'));
      parts.push('<span class="spacer"></span>');
      parts.push(taskActionBtn(task.id, 'cancel', t('drawer.action.cancel'), 'btn btn-ghost btn-sm', 'close'));
    } else {
      const who = run?.currentStep?.assignee || task.reviewer;
      parts.push(`<span class="drawer-actions-hint">${icon('clock', 14)}${escapeHtml(t('drawer.note.reviewRunning', { name: who?.name || '—' }))}</span>`);
      parts.push(taskActionBtn(task.id, 'cancel', t('drawer.action.cancel'), 'btn btn-ghost btn-sm', 'close'));
    }
  } else if (task.status === 'done') {
    parts.push(taskActionBtn(task.id, 'reopen', t('drawer.action.reopen'), 'btn btn-soft btn-sm', 'reopen'));
    parts.push(`<span class="drawer-actions-hint">${icon('check', 14)}${escapeHtml(t('drawer.note.done'))}</span>`);
  }
  return `<div class="drawer-actions">${parts.join('')}</div>`;
}

function actionLabel(next) {
  const labels={
    plan:ui('整理需求','Plan'),dispatch:ui('等待派活','Dispatch'),implement:ui('实施','Implement'),
    review:ui('同行评审','Review'),human_gate:ui('等待验收','Approve'),done:ui('已完成','Done'),
    missingReviewer:ui('缺少评审人，请撤回后重派','Reviewer missing, cancel and redispatch'),
    checkRun:ui('步骤异常，请检查运行','Check workflow')
  };
  return [next.round?ui('第 '+next.round+' 轮','Round '+next.round):'',actorById(next.owner)?.name,labels[next.action]].filter(Boolean).join(' · ');
}

function fileWarnings(next) {
  return (next.files||[]).map(f=>{
    const warning=f.state==='conflict'?ui('暂停编辑，先协调','Coordinate before editing')+' · '+actorById(f.holder).name:
      f.state==='expired'?ui('占用已过期，编辑前重新登记','Expired, reclaim before editing'):
      ui('占用即将到期，请续期','Renew soon')+' · '+fmtDateTime(new Date(f.expiresAt).toISOString());
    return `<div class="relay-status">${escapeHtml(f.path+' · '+warning)}</div>`;
  }).join('');
}

function handoffCard({task,history=[]}) {
  const latest=history.find(s=>s.kind==='implement');
  const returned=history.find(s=>s.verdict==='changes');
  const source=s=>escapeHtml([s.runId,ui('第 '+s.round+' 轮','Round '+s.round),actorById(s.by)?.name,fmtDateTime(s.at)].join(' · '));
  const row=(label,value)=>`<div><dt>${label}</dt><dd>${escapeHtml(value||ui('未记录','Unknown'))}</dd></div>`;
  const entry=s=>{
    const d=s.delivery||{};
    const label=s.kind==='implement'?ui('交付','Delivery'):s.verdict==='changes'?ui('退回原因','Returned'):ui('通过','Passed');
    return `<small>${source(s)}</small><dl>${row(label,s.summary)}
      ${s.kind==='implement'?row(ui('实际改动','Changes'),d.changes)+row(ui('验证与证据','Verification'),d.verification)+
      row(ui('遗留问题','Open issues'),d.openIssues)+row(ui('建议下一步','Next steps'),d.nextSteps)+
      (d.handoff?row(ui('补充说明','Notes'),d.handoff):''):''}</dl>`;
  };
  const featured=history.filter(s=>s===latest||s===returned||s===history[0]);
  const older=history.filter(s=>!featured.includes(s));
  return `<section class="detail-section relay"><h3>${icon('flow',15)}${ui('任务交接','Handoff')}</h3>
    <strong>${escapeHtml(actionLabel(task.next))}</strong>${fileWarnings(task.next)}
    ${featured.map(entry).join('')}
    ${older.length?`<details><summary>${ui('更早记录','Earlier entries')} · ${older.length}</summary>${older.map(entry).join('')}</details>`:''}
  </section>`;
}

function taskDrawerHTML(detail) {
  const { task, messages, runs } = detail;
  const run = task.activeRun || runs[0] || null;
  const creator = actorById(task.createdBy);
  const awaiting = task.status === 'review' && task.activeRun?.status === 'awaiting_human';
  const reviewing = task.status === 'review' && task.activeRun?.status === 'running';
  const assignee = localizedActor(task.assignee);
  const reviewer = localizedActor(task.reviewer);
  const banner = awaiting ? `<div class="attention-banner">${icon('alert', 16)}<div><strong>${escapeHtml(t('drawer.action.approve'))}</strong> · ${escapeHtml(t('drawer.banner.awaiting'))}</div></div>`
    : reviewing ? `<div class="attention-banner info">${icon('clock', 16)}<div>${escapeHtml(t('drawer.banner.reviewing'))}</div></div>`
    : task.status === 'done' ? `<div class="attention-banner info">${icon('check', 16)}<div>${escapeHtml(t('drawer.banner.done'))}</div></div>` : '';
  const desc = task.description?.trim() ? renderMD(task.description) : `<p class="detail-empty">${escapeHtml(t('drawer.emptyDesc'))}</p>`;
  const acc = task.acceptance?.trim() ? renderMD(task.acceptance) : `<p class="detail-empty">${escapeHtml(t('drawer.emptyAcceptance'))}</p>`;
  const thread = messages.length ? messages.map(threadMessageHTML).join('') : `<p class="detail-empty">${escapeHtml(t('drawer.noComments'))}</p>`;
  return `<div class="overlay-layer"><div class="drawer-scrim" data-action="close-overlay"></div><aside class="drawer" role="dialog" aria-modal="true" aria-label="${escapeHtml(task.title)}">
    <header class="drawer-head"><div class="drawer-topline"><span class="task-key">${escapeHtml(task.id)}</span>${pillTask(task.status)}${priorityBadge(task.priority)}<button type="button" class="btn btn-icon btn-ghost drawer-close" data-action="close-overlay" aria-label="${escapeHtml(t('common.close'))}">${icon('close', 18)}</button></div><h2 class="drawer-title">${escapeHtml(task.title)}</h2><div class="drawer-sub"><span>${escapeHtml(task.project?.name || '')}</span><span>·</span><span>${escapeHtml(t('drawer.createdBy', { name: creator?.name || task.createdBy }))}</span><span>·</span><span>${escapeHtml(fmtDateTime(task.createdAt))}</span></div></header>
    ${taskActionRowHTML(task)}
    <div class="drawer-scroll" id="drawer-scroll"><div class="drawer-body">
      <div class="drawer-main">
        ${banner}
        ${delivery.plan(task)}
        ${handoffCard(detail)}
        ${dshCard(detail.task,ui)}
        <section class="detail-section"><h3>${icon('fileText', 15)}${escapeHtml(t('drawer.description'))}</h3>${desc}</section>
        <section class="detail-section"><h3>${icon('shield', 15)}${escapeHtml(t('drawer.acceptance'))}</h3>${acc}</section>
        ${run ? `<section class="detail-section"><h3>${icon('flow', 15)}${escapeHtml(t('drawer.run'))}</h3>${runPanelHTML(run, { compact: true })}</section>` : ''}
        <section class="detail-section">
          <div class="thread-head"><div class="thread-title">${icon('comment', 15)}${escapeHtml(t('drawer.thread'))}<span class="count">${messages.length}</span></div></div>
          <div class="thread" id="task-thread">${thread}</div>
          ${composerHTML({ inputId: 'task-composer-input', placeholder: t('drawer.composerPlaceholder'), sendAction: 'send-task-comment' })}
        </section>
      </div>
      <aside class="side-card">
        <div class="meta-block"><span class="meta-label">${escapeHtml(t('drawer.meta.assignee'))}</span><span class="meta-value">${assignee ? `${avatar(assignee, 'sm')}<span>${escapeHtml(assignee.name)}</span>` : `<span class="sub">${escapeHtml(t('drawer.unassigned'))}</span>`}</span></div>
        <div class="meta-block"><span class="meta-label">${escapeHtml(t('drawer.meta.reviewer'))}</span><span class="meta-value">${reviewer ? `${avatar(reviewer, 'sm')}<span>${escapeHtml(reviewer.name)}</span>` : `<span class="sub">${escapeHtml(t('drawer.none'))}</span>`}</span></div>
        <div class="meta-block"><span class="meta-label">${escapeHtml(t('drawer.meta.progress'))}</span><div class="work-progress"><div class="progress ${task.status === 'done' ? 'mint' : ''}"><i style="width:${Number(task.progress) || 0}%"></i></div><span class="work-pct">${Number(task.progress) || 0}%</span></div></div>
        <div class="meta-block"><span class="meta-label">${escapeHtml(t('drawer.meta.due'))}</span><span class="meta-value">${task.dueDate ? escapeHtml(dueLabel(task.dueDate)) : `<span class="sub">${escapeHtml(t('drawer.noDue'))}</span>`}</span></div>
        <div class="meta-block"><span class="meta-label">${escapeHtml(t('drawer.meta.labels'))}</span><div class="task-labels" style="margin:0">${task.labels?.length ? task.labels.map((l) => `<span class="label-chip">${escapeHtml(l)}</span>`).join('') : `<span class="sub" style="color:var(--text-3);font-size:11px">${escapeHtml(t('drawer.noLabels'))}</span>`}</div></div>
        <div class="meta-block"><span class="meta-label">${escapeHtml(t('drawer.meta.project'))}</span><span class="meta-value"><span>${escapeHtml(task.project?.key || '')} · ${escapeHtml(task.project?.name || '')}</span></span></div>
        <div class="meta-block"><span class="meta-label">${escapeHtml(t('drawer.meta.created'))}</span><span class="meta-value"><span>${escapeHtml(fmtFullDate(task.createdAt))}</span></span></div>
        <div class="meta-actions"><button type="button" class="meta-action" data-action="edit-task" data-task-id="${escapeHtml(task.id)}">${icon('edit', 13)}${escapeHtml(t('drawer.edit'))}</button><button type="button" class="meta-action" data-action="copy-task-link" data-task-id="${escapeHtml(task.id)}">${icon('link', 13)}${escapeHtml(t('drawer.copyLink'))}</button></div>
      </aside>
    </div></div>
  </aside></div>`;
}

function runDrawerHTML(run) {
  const task = run.task;
  return `<div class="overlay-layer"><div class="drawer-scrim" data-action="close-overlay"></div><aside class="drawer narrow" role="dialog" aria-modal="true" aria-label="${escapeHtml(run.id)}">
    <header class="drawer-head"><div class="drawer-topline"><span class="task-key">${escapeHtml(run.id)}</span>${pillRun(run.status)}<span class="task-key">${escapeHtml(task?.id || run.taskId)}</span><button type="button" class="btn btn-icon btn-ghost drawer-close" data-action="close-overlay" aria-label="${escapeHtml(t('common.close'))}">${icon('close', 18)}</button></div><h2 class="drawer-title">${escapeHtml(workflowName(run))}</h2><div class="drawer-sub"><span>${escapeHtml(t('run.title'))}</span><span>·</span><span>${escapeHtml(run.id)}</span></div></header>
    <div class="drawer-scroll" id="drawer-scroll"><div class="drawer-body" style="grid-template-columns:1fr">
      <div class="drawer-main">
        ${task ? `<div class="run-task-link" data-action="open-task" data-task-id="${escapeHtml(task.id)}">${icon('fileText', 17)}<div class="rt-main"><div class="rt-title">${escapeHtml(task.title)}</div><div class="rt-sub">${escapeHtml(task.id)} · ${escapeHtml(taskStatusLabel(task.status))}</div></div>${icon('chevronRight', 16)}</div>` : ''}
        ${teams.snapshot(run)}
        ${delivery.runInfo(run,true)}
        <div class="run-facts">
          <div class="fact"><b>${escapeHtml(workflowName(run))}</b><span>${escapeHtml(t('run.workflow'))}</span></div>
          <div class="fact"><b>${run.metered || run.tokensTotal > 0 ? escapeHtml(t('run.tokenValue', { n: run.tokensTotal })) : '—'}</b><span>${escapeHtml(t('run.tokens'))}</span></div>
          <div class="fact"><b>${run.durationMs != null ? escapeHtml(fmtDuration(run.durationMs)) : '—'}</b><span>${escapeHtml(t('run.duration'))}</span></div>
          <div class="fact"><b>${run.startedAt ? escapeHtml(fmtDateTime(run.startedAt)) : '—'}</b><span>${escapeHtml(t('run.started'))}</span></div>
        </div>
        <div class="run-panel"><div class="run-head"><div class="run-title">${icon('flow', 15)}<span>${escapeHtml(t('run.steps'))}</span></div><span class="run-meta">${run.steps.length} · ${escapeHtml(t('run.title'))}</span></div><div class="run-steps run-detail-steps">${run.steps.map(stepHTML).join('')}</div></div>
        <div class="detail-block"><h4>${icon('fileText', 13)}${escapeHtml(t('run.summary'))}</h4>${run.summary?.trim() ? renderMD(run.summary) : `<p class="detail-empty">${escapeHtml(t('run.noSummary'))}</p>`}</div>
        <div class="detail-block"><h4>${icon('link', 13)}${escapeHtml(t('run.handoff'))}</h4>${run.handoff?.trim() ? `<div class="handoff-box">${escapeHtml(run.handoff)}</div>` : `<p class="detail-empty">${escapeHtml(t('run.noHandoff'))}</p>`}</div>
        ${run.status === 'cancelled' ? `<div class="attention-banner">${icon('info', 15)}<div>${escapeHtml(t('run.cancelledNote'))}</div></div>` : ''}
      </div>
    </div></div>
  </aside></div>`;
}

/* ---------- sidebar / topbar ---------- */

function sidebarHTML() {
  const me = localizedActor(state.me) || { name: '用户', role: '', glyph: '主', color: '#ffb866' };
  const navItem = (id, href, iconName) => `<a class="nav-item" data-nav="${id}" href="${href}">${icon(iconName, 18)}<span class="nav-text">${escapeHtml(t('nav.' + id))}</span>${id === 'board' ? '<span class="nav-badge" id="nav-badge-board"></span>' : id === 'runs' ? '<span class="nav-badge" id="nav-badge-runs"></span>' : ''}</a>`;
  const themeTitle = t(state.theme === 'dark' ? 'nav.themeToLight' : 'nav.themeToDark');
  return `<a class="brand" href="#/overview" aria-label="WhaleBridge">
      <img src="/favicon.svg" alt="" width="38" height="38">
      <span class="brand-text"><span class="brand-name">${state.lang === 'zh' ? '鲸桥' : 'WhaleBridge'}</span><span class="brand-sub">WHALEBRIDGE</span></span>
    </a>
    <div class="nav-group"><div class="nav-label">${escapeHtml(t('nav.work'))}</div>${navItem('overview', '#/overview', 'overview')}${navItem('projects', '#/projects', 'projects')}${navItem('board', '#/board', 'board')}${navItem('chat', '#/chat', 'chat')}</div>
    <div class="nav-group"><div class="nav-label">${escapeHtml(t('nav.ops'))}</div>${navItem('runs', '#/runs', 'runs')}${navItem('agents', '#/agents', 'agents')}${navItem('memories','#/memories','layers')}${navItem('meetings','#/meetings','users')}${navItem('backups','#/backups','shield')}</div>
    <div class="sidebar-foot">
      <div class="orbit-card"><div class="orbit-line"><span class="orbit-dot"></span><span>${escapeHtml(t('nav.localTitle'))}</span></div><div class="orbit-sub">${escapeHtml(t('nav.localSub'))}</div></div>
      <div class="who-row">${settingsButton()}${avatar(me, 'md')}<div class="who-text"><span class="who-name">${escapeHtml(me.name)}</span><span class="who-role">${escapeHtml(me.role || '')}</span></div><button type="button" class="theme-toggle" data-action="toggle-theme" title="${escapeHtml(themeTitle)}" aria-label="${escapeHtml(themeTitle)}">${icon(state.theme === 'dark' ? 'sun' : 'moon', 16)}</button></div>
    </div>`;
}

function renderShell() {
  appEl.innerHTML = `<div class="app-shell"><aside class="sidebar" id="sidebar">${sidebarHTML()}</aside><main class="main"><header class="topbar" id="topbar"></header><div class="content" id="view"></div></main></div>`;
  renderTopbar();
  updateSidebarState();
}

function renderTopbar() {
  const bar = document.getElementById('topbar'); if (!bar) return;
  const titleKey = `top.${state.view}.title`; const subKey = `top.${state.view}.sub`;
  bar.innerHTML = `<div class="topbar-title"><h1 id="page-title">${escapeHtml(t(titleKey))}</h1><div class="topbar-sub">${escapeHtml(t(subKey))}</div></div><div class="topbar-actions">${settingsButton()}<span class="live-badge ${state.live ? '' : 'offline'}" id="live-badge" title="${escapeHtml(state.live ? t('top.live') : t('top.reconnecting'))}"><span class="dot"></span><span class="live-text">${escapeHtml(state.live ? t('top.live') : t('top.reconnecting'))}</span></span><button type="button" class="btn btn-ghost btn-sm" data-action="toggle-lang" title="${escapeHtml(t('top.langSwitch'))}">${state.lang === 'zh' ? 'EN' : '中文'}</button><button type="button" class="btn btn-primary" data-action="new-task">${icon('plus', 16)}<span>${escapeHtml(t('top.newTask'))}</span></button></div>`;
}

function updateLiveBadge() {
  const strip = document.getElementById('job-strip');
  if (strip) strip.innerHTML = jobStrip();
  const badge = document.getElementById('live-badge'); if (!badge) return;
  badge.classList.toggle('offline', !state.live);
  badge.title = state.live ? t('top.live') : t('top.reconnecting');
  const txt = badge.querySelector('.live-text'); if (txt) txt.textContent = state.live ? t('top.live') : t('top.reconnecting');
}

function updateSidebarState() {
  const sidebar = document.getElementById('sidebar'); if (!sidebar) return;
  sidebar.querySelectorAll('.nav-item').forEach((a) => a.classList.toggle('active', a.dataset.nav === state.view));
  const counts = state.counts || {};
  const boardBadge = document.getElementById('nav-badge-board');
  if (boardBadge) { const open = (counts.backlog || 0) + (counts.ready || 0) + (counts.in_progress || 0) + (counts.review || 0); boardBadge.textContent = String(open); boardBadge.style.display = open > 0 ? '' : 'none'; boardBadge.classList.remove('hot'); }
  const runsBadge = document.getElementById('nav-badge-runs');
  if (runsBadge) { const aw = counts.awaitingHuman || 0; runsBadge.textContent = String(aw); runsBadge.style.display = aw > 0 ? '' : 'none'; runsBadge.classList.toggle('hot', aw > 0); }
}

function updateThemeIcon() {
  document.querySelectorAll('[data-action="toggle-theme"]').forEach((btn) => {
    const title = t(state.theme === 'dark' ? 'nav.themeToLight' : 'nav.themeToDark');
    btn.title = title; btn.setAttribute('aria-label', title);
    btn.innerHTML = icon(state.theme === 'dark' ? 'sun' : 'moon', 16);
  });
}

function toggleTheme() {
  state.theme = state.theme === 'dark' ? 'light' : 'dark';
  document.documentElement.dataset.theme = state.theme;
  try { localStorage.setItem(THEME_KEY, state.theme); } catch { /* ignore */ }
  updateThemeIcon();
}

/* ---------- bootstrap, SSE, sync ---------- */

async function loadBootstrap() {
  const data = await api('/api/bootstrap');
  state.me = data.me;
  state.avatars = data.avatars || {};
  state.agentJobs = data.agentJobs || [];
  clearTimeout(state.waitExpiry);
  const expires = Math.min(...state.agentJobs.filter(j => j.expires).map(j => j.expires));
  if (Number.isFinite(expires)) state.waitExpiry = setTimeout(() => handleServerEvent({type:'wake.expired'}), Math.max(1,expires-Date.now()+1));
  state.workspace = data.workspace;
  state.actors = data.actors;
  state.agents = data.agents;
  state.projects = data.projects;
  state.workflows = data.workflows;
  state.runtimes = data.runtimes || [];
  state.toolCount = data.toolCount;
  state.paths = data.paths;
  state.counts = data.counts || state.counts;
  state.stats = data.stats || state.stats;
  state.wake = data.wake || state.wake;
  state.convEnd = false;
  state.wakeConversations = data.wakeConversations || state.wakeConversations || [];
}

function connectSSE() {
  if (state.sse) { try { state.sse.close(); } catch { /* ignore */ } state.sse = null; }
  if (!state.token) return;
  const es = new EventSource(`/api/events?token=${encodeURIComponent(state.token)}`);
  state.sse = es;
  let openedOnce = false;
  es.onopen = () => {
    const wasReconnect = openedOnce && !state.live;
    openedOnce = true;
    state.live = true; updateLiveBadge();
    // Events sent while the stream was down are not replayed, so resync once on reconnect.
    if (wasReconnect) {
      state.pendingEvents.push({ type: 'sse.reconnected' });
      if (!state.syncTimer) state.syncTimer = setTimeout(() => { state.syncTimer = null; syncNow(); }, 200);
    }
  };
  es.onerror = () => { state.live = false; updateLiveBadge(); };
  es.addEventListener('change', (e) => {
    let ev; try { ev = JSON.parse(e.data); } catch { return; }
    handleServerEvent(ev);
  });
}

function handleServerEvent(ev) {
  if(ev.type==='workspace.restored'){
    try {
      for (const k of Object.keys(localStorage)) if(k.startsWith('wb-read:'))localStorage.removeItem(k);
      for (const k of Object.keys(sessionStorage)) if(k.startsWith('wb-draft:'))sessionStorage.removeItem(k);
    } catch {}
    location.reload();
    return;
  }
  if (ev.type==='claims.conflict') {
    const c=ev.conflicts[0];
    toast(ui('编辑冲突：','Edit conflict: ')+c.path+' · '+actorById(c.actorId).name+' / '+actorById(ev.actorId).name,'error');
  }
  if (ev.type === 'message.created' && ev.message) {
    const m = ev.message;
    if(!m.channel.startsWith('meeting:')) sharing.notify(m);
    if (m.kind === 'message' && m.authorId !== 'human' && m.authorId !== 'system' && !state.toastSeen.has(m.id)) {
      if (Array.isArray(m.mentions) && m.mentions.includes('human') && !(state.view === 'chat' && state.chat.channel === m.channel)) {
        state.toastSeen.add(m.id);
        toast(t('toast.newMention', { name: m.author?.name || '', channel: channelDisplayTitle(m.channel) }), 'info');
      }
    }
  }
  state.pendingEvents.push(ev);
  if (state.syncTimer) return;
  state.syncTimer = setTimeout(() => { state.syncTimer = null; syncNow(); }, 200);
}

async function syncNow() {
  const events = state.pendingEvents.splice(0);
  if (!state.me) return;
  try {
    await loadBootstrap();
    if (events.some(e => ['profile.updated','sse.reconnected'].includes(e.type))) {
      document.getElementById('sidebar').innerHTML = sidebarHTML();
      await renderView({ silent:true, keepScroll:true });
    }
    const strip = document.getElementById('job-strip');
    if (strip) strip.innerHTML = jobStrip();
    updateSidebarState();
    if (state.view === 'chat') {
      await syncChatIncremental(); // also refreshes channel list
    } else {
      const active = document.activeElement;
      const typing = active && active.closest && active.closest('#view') && /^(INPUT|TEXTAREA|SELECT)$/.test(active.tagName);
      if (!typing) await renderView({ silent: true, keepScroll: true });
    }
    if (state.overlay) await renderOverlay({ preserveFocus: true });
  } catch (err) { console.warn('[whalebridge] sync failed:', err); }
}

/* ---------- overlays ---------- */

function setHashParams(patch) {
  const raw = location.hash.replace(/^#\/?/, '') || 'overview';
  const qi = raw.indexOf('?');
  const path = qi >= 0 ? raw.slice(0, qi) : raw;
  const sp = new URLSearchParams(qi >= 0 ? raw.slice(qi + 1) : '');
  for (const [k, v] of Object.entries(patch)) {
    if (v === null || v === undefined || v === '') sp.delete(k); else sp.set(k, v);
  }
  const qs = sp.toString();
  history.replaceState(null, '', `#/${path}${qs ? '?' + qs : ''}`);
}

async function openTask(id) {
  if (!id) return;
  state.overlay = { kind: 'task', id };
  state.overlayDetail = null;
  setHashParams({ task: id, run: null });
  await renderOverlay();
}

async function openRun(id) {
  if (!id) return;
  state.overlay = { kind: 'run', id };
  state.overlayRun = null;
  setHashParams({ run: id, task: null });
  await renderOverlay();
}

function closeOverlay() {
  state.overlay = null; state.overlayDetail = null; state.overlayRun = null;
  state.overlayHtml = null; state.overlayKey = null;
  drawerRoot.innerHTML = '';
  setHashParams({ task: null, run: null });
  updateBodyLock();
}

async function renderOverlay({ preserveFocus = false } = {}) {
  const o = state.overlay;
  if (!o) {
    drawerRoot.innerHTML = '';
    state.overlayHtml = null; state.overlayKey = null;
    updateBodyLock();
    return;
  }
  const key = `${o.kind}:${o.id}`;
  const seq = ++state.overlaySeq;
  try {
    const resource = o.kind === 'task' ? 'tasks' : 'runs';
    const [data,dsh]=await Promise.all([
      api(`/api/${resource}/${encodeURIComponent(o.id)}`),
      o.kind==='task'?api('/api/dsh?taskId='+encodeURIComponent(o.id)).catch(()=>({links:[]})):null
    ]);
    if(o.kind==='task')data.task.dshLinks=dsh.links;
    // An SSE refresh can overlap the first load. Never roll back a newer response.
    if (state.overlay !== o || seq < state.overlayAppliedSeq) return;
    state.overlayAppliedSeq = seq;
    let html;
    if (o.kind === 'task') {
      state.overlayDetail = data;
      html = taskDrawerHTML(data);
    } else {
      state.overlayRun = data.run;
      html = runDrawerHTML(data.run);
    }
    // Another request may already have mounted this drawer while we waited.
    const fresh = state.overlayKey !== key || !drawerRoot.querySelector('.overlay-layer');
    if (!fresh && html === state.overlayHtml) return;
    // Snapshot scroll, draft, and focus right before swapping DOM so edits made during the fetch are never clobbered.
    const scroller = fresh ? null : document.getElementById('drawer-scroll');
    const scrollTop = scroller ? scroller.scrollTop : 0;
    const stickBottom = Boolean(scroller && scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 80);
    // Task rooms read like a chat: the newest discussion is at the bottom, so a freshly opened task
    // drawer starts there. Run drawers keep the summary and step list at the top.
    const openAtBottom = fresh && o.kind === 'task';
    const draftEl = fresh ? null : document.getElementById('task-composer-input');
    const draft = draftEl ? draftEl.value : null;
    let activeId = null, selStart = null, selEnd = null;
    if (!fresh && preserveFocus && document.activeElement && document.activeElement.id) {
      activeId = document.activeElement.id;
      if (typeof document.activeElement.selectionStart === 'number') {
        selStart = document.activeElement.selectionStart; selEnd = document.activeElement.selectionEnd;
      }
    }
    drawerRoot.innerHTML = html;
    state.overlayHtml = html;
    state.overlayKey = key;
    if (fresh) {
      const layer = drawerRoot.querySelector('.overlay-layer');
      if (layer) layer.classList.add('enter');
    }
    updateBodyLock();
    if (o.kind === 'task' && draft !== null) {
      const nd = document.getElementById('task-composer-input');
      if (nd) { nd.value = draft; autoGrowTextarea(nd); }
    }
    const ns = document.getElementById('drawer-scroll');
    if (ns) {
      ns.scrollTop = openAtBottom || stickBottom ? ns.scrollHeight : scrollTop;
      if (openAtBottom) {
        // Re-apply after the first layout pass so late layout (wrapped markdown, flex sizing)
        // can never leave a freshly opened task room stuck at the oldest message.
        requestAnimationFrame(() => {
          if (state.overlay !== o || state.overlayKey !== key) return;
          const freshScroller = document.getElementById('drawer-scroll');
          if (freshScroller === ns && ns.isConnected) ns.scrollTop = ns.scrollHeight;
        });
      }
    }
    if (activeId && document.activeElement?.id !== activeId) {
      const nf = document.getElementById(activeId);
      if (nf) { try { nf.focus({ preventScroll: true }); if (selStart !== null && typeof nf.setSelectionRange === 'function') nf.setSelectionRange(selStart, selEnd); } catch { /* ignore */ } }
    }
  } catch (err) {
    if (state.overlay !== o || seq < state.overlayAppliedSeq) return;
    if (err.status === 404) { toast(t('toast.loadFailed', { msg: err.message }), 'error'); closeOverlay(); }
    else console.warn('[whalebridge] overlay load failed:', err);
  }
}

/* ---------- views: fetch & dispatch ---------- */

const pageCounts = {tasks:1, runs:1};
async function fetchPages(key, size, seq) {
  const rows = new Map();
  let more = '';
  for (let page = 0; page < pageCounts[key] && state.viewSeq === seq; page++) {
    const data = await api('/api/' + key + '?limit=' + size + '&offset=' + page * size);
    for (const row of data[key]) rows.set(row.id, row);
    if (data[key].length < size) break;
    if (page === pageCounts[key]-1) more = `<button type="button" class="btn btn-soft btn-sm" data-action="load-page" data-key="${key}">${ui('已加载 '+rows.size+' 条 · 加载更多',rows.size+' loaded · Load more')}</button>`;
  }
  return { [key]: [...rows.values()], more };
}

async function renderView({ silent = false, keepScroll = false } = {}) {
  const viewEl = document.getElementById('view'); if (!viewEl) return;
  const seq = ++state.viewSeq;
  const view = state.view;
  const prevY = window.scrollY;
  if (!silent) {
    state.viewHtml = null;
    viewEl.innerHTML = `<div class="loading-state">${icon('activity', 18, 'spin')} ${escapeHtml(t('common.loading'))}</div>`;
  }
  let html = null;
  try {
    if (view === 'overview') {
      const data = await api('/api/overview');
      if (seq !== state.viewSeq || state.view !== view) return;
      state.overview = data; state.counts = data.counts; state.stats = data.stats; updateSidebarState();
      html = overviewHTML(data);
    } else if (view === 'projects') {
      const data = await api('/api/projects');
      if (seq !== state.viewSeq || state.view !== view) return;
      state.projects = data.projects;
      html = projectsHTML(data.projects);
    } else if (view === 'board') {
      const data = await fetchPages('tasks', 500, seq);
      if (seq !== state.viewSeq || state.view !== view) return;
      state.tasks = data.tasks;
      html = data.more + boardHTML(data.tasks);
    } else if (view === 'chat') {
      const chData = await api('/api/channels');
      if (seq !== state.viewSeq || state.view !== view) return;
      state.channels = chData.channels;
      if (!state.channels.some((c) => c.channel === state.chat.channel)) state.chat.channel = 'lobby';
      if (state.chat.channel === 'lobby') setHashParams({ channel: null }); else setHashParams({ channel: state.chat.channel });
      const msgData = await api(`/api/messages?channel=${encodeURIComponent(state.chat.channel)}&limit=100`);
      if (seq !== state.viewSeq || state.view !== view) return;
      state.chat.messages = msgData.messages;
      state.chat.hasOlder = msgData.messages.length === 100;
      html = chatHTML();
    } else if (view === 'runs') {
      const data = await fetchPages('runs', 100, seq);
      if (seq !== state.viewSeq || state.view !== view) return;
      state.runs = data.runs;
      html = data.more + runsHTML();
    } else if (['memories','meetings','backups'].includes(view)) {
      html=await workspace.render(view,seq);
      if(seq!==state.viewSeq||state.view!==view)return;
    } else if (view === 'agents') {
      const [agentsData, studio, monitor, teamData] = await Promise.all([api('/api/agents'), api('/api/studio'),api('/api/monitor'),loadTeams()]);
      if (seq !== state.viewSeq || state.view !== view) return;
      state.agents = agentsData.agents;
      state.actors = state.actors.map((a) => agentsData.agents.find((x) => x.id === a.id) || a);
      state.tools = studio.tools || [];
      state.toolCount = state.tools.length || state.toolCount;
      html = agentsHTML(monitor,teamData);
    }
    if (html !== null && state.viewHtml !== html) {
      viewEl.innerHTML = html;
      state.viewHtml = html;
      if (view === 'board') {
        attachBoardListeners();
        applyBoardFilters();
      } else if (view === 'chat') {
        renderChannelList();
        scrollChatToBottom();
        document.getElementById('chat-messages')?.addEventListener('scroll',markChannelRead);
        requestAnimationFrame(markChannelRead);
      }
    }
    if (keepScroll) window.scrollTo(0, prevY);
  } catch (err) {
    if (seq !== state.viewSeq || state.view !== view) return;
    if (err.status === 401) { handleUnauthorized(); return; }
    if (silent && state.viewHtml) {
      // A background refresh must never wipe a working view on a transient network/API blip.
      console.warn('[whalebridge] silent view refresh failed:', err);
      return;
    }
    state.viewHtml = null;
    viewEl.innerHTML = `<div class="card card-pad"><div class="empty"><div class="empty-icon">${icon('alert', 20)}</div><strong>${escapeHtml(t('toast.loadFailed', { msg: err.network ? (state.lang === 'zh' ? '连不上本地服务' : 'Local service unreachable') : err.message }))}</strong><button type="button" class="btn btn-soft btn-sm" data-action="refresh-view">${escapeHtml(t('common.retry'))}</button></div></div>`;
  }
}

async function refreshAll() {
  try { await loadBootstrap(); updateSidebarState(); } catch (err) { console.warn('[whalebridge] bootstrap refresh failed:', err); }
  if (state.overlay) await renderOverlay({ preserveFocus: true });
  if (state.view === 'chat') await refreshChatChannels();
  else await renderView({ silent: true, keepScroll: true });
}

/* ---------- overview view ---------- */

function overviewHTML(data) {
  const name = state.me?.name || '';
  const decisions = data.counts.awaitingHuman || 0;
  const working = data.counts.inProgress || 0;
  const connected = data.stats.agentsConnected || 0;
  const totalAgents = data.stats.agentsTotal || data.agents.length;
  let sub;
  if (state.lang === 'zh') {
    sub = decisions > 0 ? t('ov.subWithBoth', { decisions, working }) : working > 0 ? t('ov.subNoDecisions', { working }) : t('ov.subAllClear');
  } else if (decisions > 0) {
    sub = `<strong>${decisions} ${decisions === 1 ? 'decision' : 'decisions'}</strong> ${decisions === 1 ? 'is' : 'are'} waiting on you, and <strong>${working} ${working === 1 ? 'task' : 'tasks'}</strong> ${working === 1 ? 'is' : 'are'} in motion.`;
  } else if (working > 0) {
    sub = `Nothing is blocked on you right now. <strong>${working} ${working === 1 ? 'task' : 'tasks'}</strong> ${working === 1 ? 'is' : 'are'} moving with the current.`;
  } else {
    sub = t('ov.subAllClear');
  }
  const heroArt = `<svg class="hero-art" viewBox="0 0 900 240" preserveAspectRatio="none" aria-hidden="true"><path d="M0 170 C 150 90, 280 230, 440 150 S 720 80, 900 160" fill="none" stroke="rgba(126,235,248,.24)" stroke-width="1.3"/><path d="M0 195 C 170 120, 300 250, 470 170 S 740 110, 900 185" fill="none" stroke="rgba(120,170,255,.17)" stroke-width="1.1"/><circle cx="716" cy="96" r="122" fill="none" stroke="rgba(126,235,248,.1)"/><circle cx="716" cy="96" r="80" fill="none" stroke="rgba(126,235,248,.08)"/><circle cx="716" cy="96" r="4" fill="#a7f4fb" opacity=".75"/></svg>`;
  const heroActions = decisions > 0
    ? `<button type="button" class="btn btn-hero-primary btn-lg" data-action="open-task" data-task-id="${escapeHtml(data.awaitingHuman[0].id)}">${icon('shield', 16)}${escapeHtml(t('ov.reviewNow'))}</button><a class="btn btn-on-hero btn-lg" href="#/board">${escapeHtml(t('ov.openBoard'))} ${icon('arrowRight', 15)}</a>`
    : `<button type="button" class="btn btn-hero-primary btn-lg" data-action="new-task">${icon('plus', 16)}${escapeHtml(t('top.newTask'))}</button><a class="btn btn-on-hero btn-lg" href="#/board">${escapeHtml(t('ov.openBoard'))} ${icon('arrowRight', 15)}</a>`;
  const sortedAgents = sortAgents(data.agents);
  const agentStack = sortedAgents.map((a) => avatar(localizedActor(a), 'sm')).join('');
  const hero = `<section class="hero">${heroArt}<div class="hero-main"><div><div class="hero-kicker"><span class="spark"></span>${escapeHtml(t('ov.kicker'))}</div><h2>${escapeHtml(greeting(name))}</h2><p>${sub}</p></div><div class="hero-actions">${heroActions}</div></div><div class="hero-side"><div class="hero-decision"><span class="num">${decisions}</span><div><div class="lbl">${escapeHtml(t('ov.awaitingLabel'))}</div><div class="sub">${escapeHtml(t('ov.awaitingSub'))}</div></div></div><div class="hero-agents"><div class="avatar-stack">${agentStack}</div><div class="hero-agents-label">${t('ov.agentsLabel', { connected, total: totalAgents })}</div></div></div></section>`;

  const stat = (iconName, cls, value, label, subtext) => `<div class="card stat-card"><span class="stat-icon ${cls}">${icon(iconName, 19)}</span><div><div class="stat-num">${value}</div><div class="stat-label">${escapeHtml(label)}</div><div class="stat-sub">${escapeHtml(subtext)}</div></div></div>`;
  const stats = `<div class="stats-grid">${stat('activity', '', working, t('ov.stat.inProgress'), t('ov.stat.inProgressSub'))}${stat('shield', 'amber', decisions, t('ov.stat.awaiting'), t('ov.stat.awaitingSub'))}${stat('agents', 'mint', `${connected}<span style="font-size:13px;color:var(--text-3);font-weight:500"> / ${totalAgents}</span>`, t('ov.stat.agents'), t('ov.stat.agentsSub'))}${stat('chat', 'violet', data.stats.messages24h, t('ov.stat.messages'), t('ov.stat.messagesSub'))}</div>`;

  const decisionsList = data.awaitingHuman.length
    ? `<div class="decision-list">${data.awaitingHuman.map((task) => {
        const who = localizedActor(task.assignee);
        const rv = localizedActor(task.reviewer);
        return `<div class="decision-item">${avatar(who, 'md')}<div class="decision-main"><div class="decision-title">${escapeHtml(task.title)}</div><div class="decision-meta"><span class="task-key">${escapeHtml(task.id)}</span>${who ? `<span>${escapeHtml(t('ov.metaAssign', { name: who.name }))}</span>` : ''}${rv ? `<span>· ${escapeHtml(t('ov.metaReview', { name: rv.name }))}</span>` : ''}</div></div><button type="button" class="btn btn-primary btn-sm" data-action="open-task" data-task-id="${escapeHtml(task.id)}">${escapeHtml(t('ov.decisions.review'))} ${icon('arrowRight', 13)}</button></div>`;
      }).join('')}</div>`
    : `<div class="empty"><div class="empty-icon">${icon('check', 19)}</div><strong>${escapeHtml(t('ov.decisions.emptyTitle'))}</strong><span>${escapeHtml(t('ov.decisions.emptySub'))}</span></div>`;
  const decisionsCard = `<section class="card card-pad"><div class="section-head"><h2 class="section-title">${icon('shield', 17)}${escapeHtml(t('ov.decisions.title'))}<span class="count">${decisions}</span></h2><span class="section-note">${escapeHtml(t('ov.decisions.note'))}</span></div>${decisionsList}</section>`;

  const followUp=[...(data.followUp||[]),...data.inProgress.filter(task=>task.next.files?.length||task.next.owner==='human')];
  const paused=data.pausedMeetings||[];
  const pendingCard=followUp.length+paused.length?`<section class="card card-pad relay-pending">
    <div class="section-head"><h2 class="section-title">${icon('clock',17)}${ui('待跟进','Follow up')}<span class="count">${followUp.length+paused.length}</span></h2></div>
    ${followUp.map(task=>`<button class="relay-link" data-action="open-task" data-task-id="${escapeHtml(task.id)}">
      <b>${escapeHtml(task.id+' · '+task.title)}</b><span>${escapeHtml(actionLabel(task.next))}</span>${fileWarnings(task.next)}</button>`).join('')}
    ${paused.map(m=>`<a class="relay-link" href="#/meetings?project=${encodeURIComponent(m.project_id)}&room=${m.id}">
      <b>${ui('会议','Meeting')} #${m.id} · ${escapeHtml(m.topic)}</b><span>${escapeHtml(m.reason)}</span></a>`).join('')}
    </section>`:'';
  const workingList = data.inProgress.length
    ? `<div class="work-list">${data.inProgress.map((task) => {
        const who = localizedActor(task.assignee);
        const step = task.activeRun?.currentStep;
        return `<div class="work-item" data-action="open-task" data-task-id="${escapeHtml(task.id)}">${avatar(who, 'md', { dot: true })}<div class="work-main"><div class="work-title">${escapeHtml(task.title)}</div><div class="work-meta"><span class="task-key">${escapeHtml(task.id)}</span>${who ? `<span>${escapeHtml(who.name)}</span>` : ''}${step ? `<span>· ${escapeHtml(stepName(step))}</span>` : ''}<span>· ${escapeHtml(timeAgo(task.updatedAt))}</span></div><div class="work-progress"><div class="progress"><i style="width:${Number(task.progress) || 0}%"></i></div><span class="work-pct">${Number(task.progress) || 0}%</span></div></div>${icon('chevronRight', 16)}</div>`;
      }).join('')}</div>`
    : `<div class="empty"><div class="empty-icon">${icon('layers', 19)}</div><strong>${escapeHtml(t('ov.working.emptyTitle'))}</strong><span>${escapeHtml(t('ov.working.emptySub'))}</span></div>`;
  const workingCard = `<section class="card card-pad"><div class="section-head"><h2 class="section-title">${icon('activity', 17)}${escapeHtml(t('ov.working.title'))}<span class="count">${working}</span></h2><a class="text-link" href="#/board">${escapeHtml(t('ov.openBoard'))} ${icon('chevronRight', 13)}</a></div>${workingList}</section>`;

  const projectRows = data.projects.length
    ? `<div class="project-mini">${data.projects.slice(0, 5).map((p) => `<div class="project-mini-row" data-action="open-project" data-project-id="${escapeHtml(p.id)}"><span class="project-mini-mark" style="color:${escapeHtml(p.color)};background:${hexToRgba(p.color, 0.15)};border:1px solid ${hexToRgba(p.color, 0.28)}">${escapeHtml(p.key)}</span><div class="project-mini-main"><div class="project-mini-title"><span>${escapeHtml(p.name)}</span><span class="mono">${p.progress}%</span></div><div class="project-mini-sub"><div class="progress"><i style="width:${p.progress}%"></i></div><span>${escapeHtml(t('ov.progressDone', { done: p.done, total: p.total }))}</span></div></div></div>`).join('')}</div>`
    : `<div class="empty"><div class="empty-icon">${icon('projects', 19)}</div><strong>${escapeHtml(t('projects.emptyTitle'))}</strong><span>${escapeHtml(t('projects.emptyDesc'))}</span><button type="button" class="btn btn-soft btn-sm" data-action="new-project">${escapeHtml(t('projects.new'))}</button></div>`;
  const projectCard = `<section class="card card-pad"><div class="section-head"><h2 class="section-title">${icon('projects', 17)}${escapeHtml(t('ov.projects.title'))}</h2><a class="text-link" href="#/projects">${escapeHtml(t('ov.projects.viewAll'))} ${icon('chevronRight', 13)}</a></div>${projectRows}</section>`;

  const agentRows = sortedAgents.map((raw) => {
    const a = localizedActor(raw);
    return `<div class="agent-row">${avatar(a, 'md', { dot: true })}<div class="agent-row-main"><div class="agent-row-name">${escapeHtml(a.name)}<span class="muted" style="font-weight:400;font-size:10.5px">${escapeHtml(a.handle)}</span></div><div class="agent-row-role">${escapeHtml(a.role)}</div></div>${statePillForAgent(a)}</div>`;
  }).join('');
  const agentsCard = `<section class="card card-pad"><div class="section-head"><h2 class="section-title">${icon('agents', 17)}${escapeHtml(t('ov.agents.title'))}</h2><a class="text-link" href="#/agents">${escapeHtml(t('ov.agents.configure'))} ${icon('chevronRight', 13)}</a></div>${agentRows || `<div class="empty"><span>—</span></div>`}</section>`;

  const activityRows = data.recentActivity.slice(0, 9).map((a) => {
    const ic = a.type === 'message' ? 'chat' : a.type.startsWith('run.') ? 'flow' : a.type.startsWith('project.') ? 'projects' : a.type.startsWith('task.') ? 'check' : a.type.startsWith('wake.') ? 'agents' : 'sparkles';
    return `<div class="feed-item" ${a.taskId ? `data-action="open-task" data-task-id="${escapeHtml(a.taskId)}"` : ''}><span class="feed-dot">${icon(ic, 14)}</span><div class="feed-body"><div class="feed-text">${escapeHtml(a.summary)}</div><div class="feed-time">${escapeHtml(timeAgo(a.createdAt))}</div></div></div>`;
  }).join('');
  const activityCard = `<section class="card card-pad"><div class="section-head"><h2 class="section-title">${icon('sparkles', 17)}${escapeHtml(t('ov.activity.title'))}</h2></div>${activityRows || `<div class="empty"><div class="empty-icon">${icon('activity', 19)}</div><span>${escapeHtml(t('ov.activity.empty'))}</span></div>`}</section>`;

  return `${hero}${stats}<div class="overview-grid"><div class="stack">${decisionsCard}${pendingCard}${workingCard}${projectCard}</div><div class="stack">${agentsCard}${activityCard}</div></div>`;
}

/* ---------- projects view ---------- */

function projectsHTML(projects) {
  const cards = projects.map((p) => `<article class="card project-card" style="--proj-glow:${hexToRgba(p.color, 0.18)}" data-action="open-project" data-project-id="${escapeHtml(p.id)}"><div class="project-card-top"><span class="project-mark" style="color:${escapeHtml(p.color)};background:${hexToRgba(p.color, 0.15)};border:1px solid ${hexToRgba(p.color, 0.28)}">${escapeHtml(p.key)}</span><span class="pill pill-plain">${escapeHtml(t('projects.status.' + p.status))}</span></div><div class="project-card-body"><span class="eyebrow">${escapeHtml(p.key)} · ${escapeHtml(t('projects.taskCount', { n: p.total }))}</span><h3>${escapeHtml(p.name)}</h3><p>${escapeHtml(p.description || '—')}</p></div><div class="project-progress-line"><div class="progress"><i style="width:${p.progress}%"></i></div><span>${p.progress}%</span></div><div class="project-counts"><span class="count-chip">${escapeHtml(t('projects.count.open', { n: p.counts.backlog + p.counts.ready + p.counts.in_progress }))}</span><span class="count-chip">${escapeHtml(t('projects.count.review', { n: p.counts.review }))}</span><span class="count-chip">${escapeHtml(t('projects.count.done', { n: p.counts.done }))}</span></div><div class="project-foot"><span>${escapeHtml(t('projects.updated', { time: timeAgo(p.updatedAt) }))}</span><span class="go">${escapeHtml(t('projects.open'))} ${icon('arrowRight', 14)}</span></div></article>`).join('');
  return `<div class="page-intro"><div><h2>${escapeHtml(t('projects.introTitle'))}</h2><p>${escapeHtml(t('projects.introDesc'))}</p></div><button type="button" class="btn btn-primary" data-action="new-project">${icon('plus', 16)}${escapeHtml(t('projects.new'))}</button></div><div class="projects-grid">${cards}<button type="button" class="new-project-card" data-action="new-project"><span class="plus-circle">${icon('plus', 20)}</span><strong>${escapeHtml(t('projects.newCardTitle'))}</strong><span>${escapeHtml(t('projects.newCardDesc'))}</span></button></div>`;
}

/* ---------- board view ---------- */

function taskCardHTML(task) {
  const a = localizedActor(task.assignee);
  const reviewer = localizedActor(task.reviewer);
  const awaiting = task.status === 'review' && task.activeRun?.status === 'awaiting_human';
  const draggable = task.status === 'backlog' || task.status === 'ready';
  const progressLine = task.status === 'in_progress' ? `<div class="task-progress-inline"><div class="progress"><i style="width:${Number(task.progress) || 0}%"></i></div><span>${Number(task.progress) || 0}%</span></div>` : '';
  const due = task.dueDate ? `<span class="metric">${icon('clock', 11)}${escapeHtml(dueLabel(task.dueDate))}</span>` : '';
  const awaitFlag = awaiting ? `<span class="metric task-await-flag">${icon('shield', 12)}${escapeHtml(t('board.awaitingFlag'))}</span>` : '';
  return `<article class="task-card" data-action="open-task" data-task-id="${escapeHtml(task.id)}" data-project="${escapeHtml(task.projectId)}" data-assignee="${escapeHtml(task.assigneeId || '')}" data-status="${escapeHtml(task.status)}" ${draggable ? 'draggable="true"' : ''}><div class="task-card-top"><span class="task-key">${escapeHtml(task.id)}</span>${priorityBadge(task.priority)}</div><h3 class="task-card-title">${escapeHtml(task.title)}</h3>${task.labels?.length ? `<div class="task-labels">${task.labels.slice(0, 3).map((l) => `<span class="label-chip">${escapeHtml(l)}</span>`).join('')}${task.labels.length > 3 ? `<span class="label-chip">+${task.labels.length - 3}</span>` : ''}</div>` : ''}${delivery.warnings(task,true)}${task.next.stepId?`<div class="relay-status">${escapeHtml(actionLabel(task.next))}</div>`:''}${progressLine}<div class="task-card-foot"><div class="task-people">${a ? `<span class="task-person">${avatar(a, 'xs')}<span class="name">${escapeHtml(a.name)}</span></span>` : `<span class="task-person unassigned">${avatar(null, 'xs')}<span class="name">${escapeHtml(t('drawer.unassigned'))}</span></span>`}${reviewer ? `<span class="task-person" title="${escapeHtml(t('drawer.meta.reviewer'))}">${avatar(reviewer, 'xs')}</span>` : ''}</div><div class="task-foot-right">${awaitFlag}${due}${task.commentCount ? `<span class="metric">${icon('comment', 11)}${task.commentCount}</span>` : ''}</div></div></article>`;
}

function boardHTML(tasks) {
  const allAgents = agentList();
  const tabs = [`<button type="button" class="tab ${state.board.project === 'all' ? 'active' : ''}" data-action="board-project" data-project="all">${escapeHtml(t('board.all'))}<span class="tab-count">${tasks.length}</span></button>`]
    .concat(state.projects.map((p) => {
      const n = tasks.filter((task) => task.projectId === p.id).length;
      return `<button type="button" class="tab ${state.board.project === p.id ? 'active' : ''}" data-action="board-project" data-project="${escapeHtml(p.id)}">${escapeHtml(p.name)}<span class="tab-count">${n}</span></button>`;
    })).join('');
  const assigneeOptions = [`<option value="all" ${state.board.assignee === 'all' ? 'selected' : ''}>${escapeHtml(t('board.assigneeAll'))}</option>`, `<option value="none" ${state.board.assignee === 'none' ? 'selected' : ''}>${escapeHtml(t('board.assigneeNone'))}</option>`, ...allAgents.map((a) => `<option value="${escapeHtml(a.id)}" ${state.board.assignee === a.id ? 'selected' : ''}>${escapeHtml(a.name)}</option>`)].join('');
  const cols = TASK_ORDER.map((status) => {
    const list = tasks.filter((task) => task.status === status);
    const canAdd = status === 'backlog' || status === 'ready';
    return `<section class="kanban-col" data-status="${status}"><div class="col-head"><span class="col-dot"></span><span class="col-title">${escapeHtml(taskStatusLabel(status))}</span><span class="col-count">${list.length}</span>${canAdd ? `<button type="button" class="col-add" data-action="new-task" data-project-id="${state.board.project !== 'all' ? escapeHtml(state.board.project) : ''}" data-status="${status}" title="${escapeHtml(t('board.addToColumn', { column: taskStatusLabel(status) }))}" aria-label="${escapeHtml(t('board.addToColumn', { column: taskStatusLabel(status) }))}">${icon('plus', 15)}</button>` : ''}</div><div class="col-cards">${list.map(taskCardHTML).join('')}</div><div class="col-empty" data-empty-for="${status}" ${list.length ? 'hidden' : ''}>${escapeHtml(t('board.colEmpty.' + status))}</div></section>`;
  }).join('');
  return `<div class="page-intro"><div><h2>${escapeHtml(t('board.introTitle'))}</h2><p>${escapeHtml(t('board.introDesc'))}</p></div></div><div class="board-toolbar"><div class="toolbar-group" id="board-tabs">${tabs}</div><div class="toolbar-group"><select class="select-inline" id="board-assignee" aria-label="${escapeHtml(t('board.assigneeAll'))}">${assigneeOptions}</select><div class="search-box">${icon('search', 15)}<input id="board-search" type="search" autocomplete="off" placeholder="${escapeHtml(t('board.searchPlaceholder'))}" value="${escapeHtml(state.board.q || '')}" aria-label="${escapeHtml(t('board.searchPlaceholder'))}"></div></div></div><p class="board-tip">${icon('info', 13)}${escapeHtml(t('board.tip'))}</p><div class="kanban" id="board-grid">${cols}</div><div class="card card-pad" id="board-empty-global" hidden><div class="empty"><div class="empty-icon">${icon('search', 19)}</div><strong>${escapeHtml(t('board.empty'))}</strong><span>${escapeHtml(t('board.emptySub'))}</span></div></div>`;
}

function attachBoardListeners() {
  const search = document.getElementById('board-search');
  if (search) search.addEventListener('input', () => { state.board.q = search.value; applyBoardFilters(); });
  const sel = document.getElementById('board-assignee');
  if (sel) sel.addEventListener('change', () => { state.board.assignee = sel.value; applyBoardFilters(); });
}

function applyBoardFilters() {
  const grid = document.getElementById('board-grid'); if (!grid) return;
  const q = (state.board.q || '').trim().toLowerCase();
  const assignee = state.board.assignee || 'all';
  const project = state.board.project || 'all';
  let visibleTotal = 0;
  const anyFilter = Boolean(q) || assignee !== 'all' || project !== 'all';
  grid.querySelectorAll('.task-card').forEach((card) => {
    const id = card.dataset.taskId || '';
    const title = (card.querySelector('.task-card-title')?.textContent || '').toLowerCase();
    const labels = (card.querySelector('.task-labels')?.textContent || '').toLowerCase();
    const matchQ = !q || title.includes(q) || id.toLowerCase().includes(q) || labels.includes(q);
    const assigned = card.dataset.assignee || '';
    const matchA = assignee === 'all' || (assignee === 'none' ? !assigned : assigned === assignee);
    const matchP = project === 'all' || card.dataset.project === project;
    const show = matchQ && matchA && matchP;
    card.hidden = !show;
    if (show) visibleTotal++;
  });
  grid.querySelectorAll('.kanban-col').forEach((col) => {
    const visible = col.querySelectorAll('.task-card:not([hidden])').length;
    const count = col.querySelector('.col-count'); if (count) count.textContent = String(visible);
    const empty = col.querySelector('.col-empty');
    if (empty) empty.hidden = visible > 0 || anyFilter;
  });
  const globalEmpty = document.getElementById('board-empty-global');
  if (globalEmpty) globalEmpty.hidden = !(visibleTotal === 0 && state.tasks.length > 0);
  document.querySelectorAll('#board-tabs .tab').forEach((tab) => tab.classList.toggle('active', tab.dataset.project === project));
}

function setBoardProject(id) {
  state.board.project = id || 'all';
  setHashParams({ project: state.board.project === 'all' ? null : state.board.project });
  applyBoardFilters();
}

/* ---------- chat view ---------- */

function markChannelRead() {
  const box = document.getElementById('chat-messages');
  if (!box || state.view !== 'chat' || document.hidden || state.overlay || state.modalOpen ||
      box.scrollHeight-box.scrollTop-box.clientHeight > 24) return;
  const last = state.chat.messages.at(-1);
  if (!last || last.channel !== state.chat.channel) return;
  try {
    const key = 'wb-read:'+last.channel;
    if (Number(localStorage.getItem(key)) < last.id) {
      localStorage.setItem(key,String(last.id));
      renderChannelList();
    }
  } catch { /* storage unavailable */ }
}
document.addEventListener('visibilitychange',markChannelRead);
window.addEventListener('storage',event=>{ if(event.key?.startsWith('wb-read:')) renderChannelList(); });

function openChatSearch() {
  const modal = openModal({title:ui('搜索全部消息','Search messages'),
    subtitle:ui('大厅、项目频道和任务室','Lobby, project channels and task rooms'),
    body: `<div class="prefs-row"><input id="chat-query" type="search" class="input" maxlength="120" placeholder="${ui('输入关键词','Enter keywords')}">
      <button type="submit" class="btn btn-primary">${ui('搜索','Search')}</button></div>
      <div class="form-error" role="alert"></div><div class="chat-hits"></div>`});
  const hits = modal.querySelector('.chat-hits');
  const query = modal.querySelector('#chat-query');
  let cursor = 0;
  let current = '';
  wireModalForm(modal.querySelector('form'), async form=>{
    const q = query.value.trim();
    if (!q) return;
    const more = form.dataset.more === 'yes' && q === current;
    form.dataset.more = '';
    const data = await api('/api/messages/search?q='+encodeURIComponent(q)+'&beforeId='+(more ? cursor : 0));
    if (!more) hits.innerHTML = '';
    current = q;
    cursor = data.messages.at(-1)?.id || 0;
    hits.querySelector('.search-next')?.remove();
    for (const m of data.messages) {
      const item = document.createElement('details');
      item.innerHTML = `<summary><small>${escapeHtml(channelDisplayTitle(m.channel))} · ${escapeHtml(m.author?.name || m.authorId)} · ${escapeHtml(fmtDateTime(m.createdAt))}</small>
        <div>${escapeHtml(truncateText(m.body,96))}</div></summary><p>${escapeHtml(m.body)}</p><button type="button" class="btn btn-soft btn-sm">${ui('打开会话','Open conversation')}</button>`;
      item.querySelector('button').onclick = async () => {
        closeModal();
        if (m.taskId) await openTask(m.taskId);
        else await chooseChannel(m.channel);
      };
      hits.append(item);
    }
    if (!hits.children.length) hits.textContent = ui('没有找到相关消息','No results');
    if (data.hasMore) {
      const next = document.createElement('button');
      next.type='button';
      next.className='btn btn-soft btn-sm search-next';
      next.textContent=ui('更多结果','More results');
      next.onclick=()=>{ form.dataset.more='yes'; form.requestSubmit(); };
      hits.append(next);
    }
  });
}

function channelItemsHTML() {
  return state.channels.map((c) => {
    let unread = false;
    try { unread = c.lastAgentId > Number(localStorage.getItem('wb-read:'+c.channel)); } catch {}
    const active = c.channel === state.chat.channel;
    const p = c.projectId ? state.projects.find((x) => x.id === c.projectId) : null;
    const markColor = /^#[0-9a-fA-F]{6}$/.test(c.color || '') ? c.color : '#59d6e6';
    return `<button type="button" class="channel-item ${active ? 'active' : ''}" data-action="choose-channel" data-channel="${escapeHtml(c.channel)}"><span class="channel-mark" style="color:${escapeHtml(markColor)};background:${hexToRgba(markColor, 0.15)};border:1px solid ${hexToRgba(markColor, 0.26)}">${c.kind === 'lobby' ? '#' : escapeHtml(p?.key || '#')}</span><span class="channel-item-main"><span class="channel-item-title"><span class="ctitle">${unread ? `<i class="unread-dot" title="${ui("未读","Unread")}"></i>` : ""}${escapeHtml(channelDisplayTitle(c.channel))}</span><time>${escapeHtml(c.updatedAt ? timeAgo(c.updatedAt) : '')}</time></span><span class="channel-item-desc">${escapeHtml(channelSnippet(c))}</span></span></button>`;
  }).join('');
}

let channelListHtml = null;

function renderChannelList() {
  const el = document.getElementById('channel-list'); if (!el) return;
  const html = channelItemsHTML();
  if (html === channelListHtml) return;
  el.innerHTML = html;
  channelListHtml = html;
}

// Channel chats read like a live stream: entering a channel or switching to another one
// should land on the newest message at the bottom. Re-apply once after layout settles
// (flex sizing / wrapped markdown) so the first paint never sticks at the oldest message.
function scrollChatToBottom() {
  const cont = document.getElementById('chat-messages');
  if (!cont) return;
  cont.scrollTop = cont.scrollHeight;
  requestAnimationFrame(() => {
    if (!cont.isConnected) return;
    cont.scrollTop = cont.scrollHeight;
  });
}

function chatHTML() {
  const c = state.channels.find((x) => x.channel === state.chat.channel) || state.channels[0] || { channel: 'lobby', kind: 'lobby', title: '' };
  const title = c.kind === 'lobby' ? t('chat.lobbyTitle') : c.title;
  const desc = channelDisplayDesc(c);
  const members = [state.me, ...agentList()].filter(Boolean);
  const memberStack = members.map((a) => avatar(localizedActor(a), 'sm')).join('');
  const messages = state.chat.messages.length ? chatMessagesHTML(state.chat.messages) : `<div class="chat-empty">${icon('chat', 26)}<br>${escapeHtml(t('chat.emptyChannel'))}</div>`;
  let draft = state.chat.drafts[state.chat.channel];
  if (draft === undefined) {
    try { draft = sessionStorage.getItem('wb-draft:'+state.chat.channel); } catch {}
    state.chat.drafts[state.chat.channel] = draft || '';
  }
  draft ||= '';
  return `<div class="chat-layout"><aside class="card channel-card"><div class="channel-head"><h3>${escapeHtml(t('chat.channels'))}</h3><button type="button" class="btn btn-soft btn-sm" data-action="chat-search">${icon("search",14)} ${ui("搜索","Search")}</button></div><div class="channel-list" id="channel-list">${channelItemsHTML()}</div><div class="channel-foot">${icon('shield', 13)} ${escapeHtml(t('chat.channelFoot'))}</div></aside><section class="card chat-panel"><div class="chat-head"><div class="chat-head-left"><span class="chat-hash">#</span><div><h2>${escapeHtml(title)}</h2><p>${escapeHtml(desc)}</p></div></div><div class="chat-members"><div class="avatar-stack">${memberStack}</div><span class="count">${escapeHtml(t('chat.memberCount', { n: members.length }))}</span></div></div><div id="job-strip" aria-live="polite">${jobStrip()}</div><div class="chat-messages" id="chat-messages">${olderButton()}${messages}</div><div class="chat-composer"><div id="reply-preview">${quoteHTML(state.chat.replies[state.chat.channel], true)}</div>${composerHTML({ inputId: 'chat-composer-input', placeholder: t('chat.composerPlaceholder'), sendAction: 'send-chat-message', draft })}</div></section></div>`;
}

async function chooseChannel(channel) {
  if (!channel) return;
  const ta = document.getElementById('chat-composer-input');
  if (ta) state.chat.drafts[state.chat.channel] = ta.value;
  if (channel === state.chat.channel) return;
  state.chat.channel = channel;
  if (channel === 'lobby') navigate('#/chat');
  else navigate(`#/chat?channel=${encodeURIComponent(channel)}`);
}

async function refreshChatChannels() {
  try {
    const data = await api('/api/channels');
    state.channels = data.channels;
    renderChannelList();
  } catch { /* non-fatal */ }
}

function olderButton() {
  return state.chat.hasOlder ? `<button class="btn btn-ghost btn-sm" style="flex:none" data-action="older">${ui('加载更早的消息','Load older messages')}</button>` : '';
}

async function loadOlder(button) {
  const {messages, channel} = state.chat;
  if (!messages.length) return;
  button.disabled = true;
  try {
    const page = await api('/api/messages?channel='+encodeURIComponent(channel)+'&limit=100&beforeId='+messages[0].id);
    if (!button.isConnected || messages !== state.chat.messages || channel !== state.chat.channel) return;
    const box = button.parentElement;
    const y = box.scrollTop, height = box.scrollHeight;
    messages.unshift(...page.messages);
    state.chat.hasOlder = page.messages.length === 100;
    box.innerHTML = olderButton()+chatMessagesHTML(messages);
    box.scrollTop = y + box.scrollHeight - height;
  } finally { button.disabled = false; }
}

async function syncChatIncremental() {
  if (state.view !== 'chat') return;
  const channel = state.chat.channel;
  const lastId = state.chat.messages.at(-1)?.id || 0;
  try {
    const url = '/api/messages?channel='+encodeURIComponent(channel)+'&limit=100&afterId=';
    const [data, chData] = await Promise.all([api(url+lastId), api('/api/channels')]);
    let batch = data.messages;
    while (lastId && batch.length === 100 && state.view === 'chat' && state.chat.channel === channel) {
      batch = (await api(url + batch.at(-1).id)).messages;
      data.messages.push(...batch);
    }
    if (state.view !== 'chat' || state.chat.channel !== channel) return;
    state.channels = chData.channels;
    renderChannelList();
    const cont = document.getElementById('chat-messages'); if (!cont) return;
    const wasNearBottom = cont.scrollHeight - cont.scrollTop - cont.clientHeight < 120;
    let added = 0;
    for (const m of data.messages) {
      if (state.chat.messages.some((x) => x.id === m.id)) continue;
      state.chat.messages.push(m);
      cont.insertAdjacentHTML('beforeend', chatMessageHTML(m));
      added++;
    }
    if (added && wasNearBottom) cont.scrollTop = cont.scrollHeight;
    markChannelRead();
  } catch (err) { console.warn('[whalebridge] chat sync failed:', err); }
}

function appendChatMessage(msg, { forceScroll = false } = {}) {
  if (!msg) return;
  if (state.chat.messages.some((m) => m.id === msg.id)) return;
  state.chat.messages.push(msg);
  const cont = document.getElementById('chat-messages'); if (!cont) return;
  const near = cont.scrollHeight - cont.scrollTop - cont.clientHeight < 120;
  cont.insertAdjacentHTML('beforeend', chatMessageHTML(msg));
  if (forceScroll || near) cont.scrollTop = cont.scrollHeight;
}

/* ---------- runs view ---------- */

function runsHTML() {
  const workflows = state.workflows.map((wf) => {
    const steps = wf.steps.map((s, i) => `<span class="wf-step"><span class="wf-num">${i + 1}</span>${escapeHtml(workflowStepName(s))}</span>${i < wf.steps.length - 1 ? `<span class="wf-arrow">${icon('chevronRight', 12)}</span>` : ''}`).join('');
    return `<div class="card workflow-card"><div class="workflow-card-top"><span class="workflow-icon">${icon('flow', 17)}</span><h3>${escapeHtml(workflowName(wf))}</h3></div><p>${escapeHtml(workflowDesc(wf))}</p><div class="workflow-steps">${steps}</div></div>`;
  }).join('');
  const filters = [['all', 'runs.filter.all'], ['running', 'runs.filter.running'], ['awaiting', 'runs.filter.awaiting'], ['completed', 'runs.filter.completed'], ['cancelled', 'runs.filter.cancelled']];
  const filterTabs = filters.map(([v, k]) => `<button type="button" class="tab ${state.runsFilter === v ? 'active' : ''}" data-action="run-filter" data-filter="${v}">${escapeHtml(t(k))}</button>`).join('');
  const filtered = state.runs.filter((r) => state.runsFilter === 'all' || (state.runsFilter === 'awaiting' ? r.status === 'awaiting_human' : r.status === state.runsFilter));
  const rows = filtered.map((r) => {
    const done = r.steps.filter((s) => s.status === 'done').length;
    const ic = r.status === 'completed' ? 'check' : r.status === 'cancelled' ? 'close' : r.status === 'awaiting_human' ? 'shield' : 'flow';
    return `<div class="card run-row" data-action="open-run" data-run-id="${escapeHtml(r.id)}"><span class="run-row-icon ${escapeHtml(r.status)}">${icon(ic, 18)}</span><div class="run-row-main"><div class="run-row-title"><span>${escapeHtml(r.task?.title || r.taskId)}</span><span class="task-key">${escapeHtml(r.taskId || '')}</span></div><div class="run-row-meta"><span class="mono">${escapeHtml(r.id)}</span><span>${escapeHtml(t('runs.meta.workflow', { workflow: workflowName(r), started: fmtDateTime(r.startedAt || r.createdAt) }))}</span><span>${escapeHtml(t('runs.meta.steps', { done, total: r.steps.length }))}</span></div></div><div class="run-row-right"><div class="run-steps-mini">${r.steps.map((s) => `<span class="mini-step ${escapeHtml(s.status)}"></span>`).join('')}</div><span class="run-tokens">${r.metered || r.tokensTotal > 0 ? escapeHtml(t('runs.tokenShort', { n: r.tokensTotal })) : '—'}</span>${pillRun(r.status)}${icon('chevronRight', 16)}</div></div>`;
  }).join('');
  const list = rows ? `<div class="runs-list">${rows}</div>` : `<div class="card card-pad"><div class="empty"><div class="empty-icon">${icon('flow', 19)}</div><strong>${escapeHtml(t('runs.emptyTitle'))}</strong><span>${escapeHtml(t('runs.emptySub'))}</span><a class="btn btn-soft btn-sm" href="#/board">${escapeHtml(t('ov.openBoard'))} ${icon('arrowRight', 13)}</a></div></div>`;
  return `<div class="page-intro"><div><h2>${escapeHtml(t('runs.introTitle'))}</h2><p>${escapeHtml(t('runs.introDesc'))}</p></div></div><div class="eyebrow" style="margin-bottom:9px">${escapeHtml(t('runs.templates'))}</div><div class="workflow-row">${workflows}</div><div class="section-head" style="margin-bottom:11px"><h2 class="section-title">${icon('runs', 17)}${escapeHtml(t('runs.records'))}<span class="count">${state.runs.length}</span></h2><div class="toolbar-group">${filterTabs}</div></div>${list}`;
}

/* ---------- agents view ---------- */

async function showWakeHistory(button) {
  const box = button.parentElement.querySelector('.wake-history');
  const {jobs} = await api('/api/wake');
  const labels = {queued:'排队中',running:'执行中',done:'已结束',dispatched:'已派发',failed:'失败',
    cancelled:'已停止',skipped:'已跳过',interrupted:'已中断',no_reply:'未回帖'};
  box.innerHTML = jobs.map(j => {
    const retry = j.role!=='meeting' && ['failed','interrupted','no_reply'].includes(j.status);
    const seconds = j.startedAt ? Math.max(0,Math.round(((j.finishedAt ? Date.parse(j.finishedAt) : Date.now()) - Date.parse(j.startedAt))/1000)) : 0;
    return `<details><summary>#${j.id} · ${escapeHtml(j.agentName)} · ${escapeHtml(ui(labels[j.status] || j.status,j.status))} · ${seconds}s</summary>
      <small>${escapeHtml(j.channel)} · ${escapeHtml(fmtDateTime(j.createdAt))}</small>
      <p>${escapeHtml(truncateText(j.triggerBody,180))}</p>
      <p>${escapeHtml(j.detail || '')}</p>
      ${retry ? `<button type="button" class="btn btn-soft btn-sm" data-action="retry-wake" data-id="${j.id}">${ui('重新唤醒','Retry wake')}</button>` : ''}</details>`;
  }).join('') || ui('暂无记录','No activity yet');
}

function wakeSettingsHTML(agents) {
  const hasCoord = state.wake && Object.prototype.hasOwnProperty.call(state.wake, 'coordinator');
  const coord = hasCoord ? (state.wake.coordinator || '') : 'dsh';
  const wakeOn = state.wake?.enabled !== false;
  const agentWakeOn = state.wake?.agentWake !== false;
  const maxDepth = state.wake?.maxDepth ?? 3;
  const coordChoices = [
    ...sortAgents(agents.filter((a) => a.kind === 'agent' && a.enabled !== false)).map((a) => ({ value: a.id, label: a.name })),
    { value: '', label: t('wake.offOption') },
  ];
  const coordButtons = coordChoices.map((c) => `<button type="button" class="seg-btn ${coord === c.value ? 'active' : ''}" data-action="set-wake-config" data-key="coordinator" data-value="${escapeHtml(c.value)}" aria-pressed="${coord === c.value}">${escapeHtml(c.label)}</button>`).join('');
  const awVal = agentWakeOn ? '1' : '0';
  const agentButtons = [['1', t('wake.allow')], ['0', t('wake.deny')]].map(([v, l]) => `<button type="button" class="seg-btn ${awVal === v ? 'active' : ''}" data-action="set-wake-config" data-key="agentWake" data-value="${v}" aria-pressed="${awVal === v}">${escapeHtml(l)}</button>`).join('');
  const convs = Array.isArray(state.wakeConversations) ? state.wakeConversations : [];
  const convRows = convs.map((c) => `<div class="wake-conv-row"><span class="wake-conv-scope mono">${escapeHtml(c.scope)}</span><span class="wake-conv-id mono">${escapeHtml(String(c.conversationId || '').slice(0, 8))}</span><button type="button" class="agent-link-btn" data-action="reset-wake-conv" data-agent-id="${escapeHtml(c.agentId)}" data-scope="${escapeHtml(c.scope)}">${escapeHtml(t('wake.reopenWindow'))}</button></div>`).join('');
  const convSection = convs.length
    ? `<div class="wake-option wake-convs"><div class="wake-option-copy"><div class="wake-option-label">${escapeHtml(t('wake.conversationsLabel'))}</div><div class="wake-option-desc">${escapeHtml(t('wake.conversationsDesc'))}</div></div><div class="wake-conv-list">${convRows}${convs.length % 50 === 0 && !state.convEnd ? `<button type="button" class="btn btn-soft btn-sm" data-action="more-convs">${ui("更多会话","More conversations")}</button>` : ""}</div></div>`
    : '';
  return `<div class="wake-panel"><div class="wake-row"><div class="rule-text"><b>${escapeHtml(t('wake.title'))}</b> · ${escapeHtml(t(wakeOn ? 'wake.descOn' : 'wake.descOff'))}</div><button type="button" class="btn ${wakeOn ? 'btn-soft' : 'btn-primary'} btn-sm" data-action="toggle-wake">${escapeHtml(t(wakeOn ? 'wake.turnOff' : 'wake.turnOn'))}</button></div><div class="wake-options"><div class="wake-option"><div class="wake-option-copy"><div class="wake-option-label">${escapeHtml(t('wake.coordinatorLabel'))}</div><div class="wake-option-desc">${escapeHtml(t('wake.coordinatorDesc'))}</div></div><div class="segmented" role="group" aria-label="${escapeHtml(t('wake.coordinatorLabel'))}">${coordButtons}</div></div><div class="wake-option"><div class="wake-option-copy"><div class="wake-option-label">${escapeHtml(t('wake.agentWakeLabel'))}</div><div class="wake-option-desc">${escapeHtml(t('wake.agentWakeDesc', { n: maxDepth }))}</div></div><div class="segmented" role="group" aria-label="${escapeHtml(t('wake.agentWakeLabel'))}">${agentButtons}</div></div>${convSection}</div><div><button type="button" class="btn btn-soft btn-sm" data-action="wake-history">${ui('查看 / 刷新最近 25 次唤醒','View / refresh last 25 wakes')}</button><div class="wake-history"></div></div></div>`;
}

async function loadTeams() {
  try { return await api('/api/teams'); }
  catch (e) { if(e.status===404)return null; throw e; }
}

function agentsHTML(monitor,teamData) {
  const agents = sortAgents(state.agents.filter((a) => a.kind === 'agent'));
  const connected = agents.filter((a) => a.integration?.configured).length;
  const cards = agents.map((raw) => {
    const a = localizedActor(raw);
    const caps = (a.capabilities || []).map((c) => chip(c)).join('');
    const ic = a.integration?.configured;
    const rt = runtimeById(a.runtime || a.id);
    const disabled = a.enabled === false;
    return `<article class="card agent-card" style="--agent-color:${escapeHtml(a.color)}${disabled ? ';opacity:.62' : ''}"><div class="agent-card-top">${avatar(a, 'xl', { dot: true })}<div><div class="agent-card-name">${escapeHtml(a.name)}${disabled ? `<span class="pill" style="height:20px;font-size:10px">${escapeHtml(t('agents.disabled'))}</span>` : ''}${a.online ? `<span class="pill st-in_progress" style="height:20px;font-size:10px"><i></i>${escapeHtml(t('agents.online'))}</span>` : ''}</div><div class="agent-card-handle">${jobLabel(a)} · ${escapeHtml(a.handle)} · ${escapeHtml(rt?.short || rt?.name || a.runtime || a.id)}</div><div class="agent-card-role">${escapeHtml(a.role)}</div></div></div><p class="agent-card-desc">${escapeHtml(a.description)}</p><div class="agent-cap-row">${caps}</div><div class="agent-foot"><div class="agent-foot-row"><span>${escapeHtml(t('agents.stats.tasks'))} <b style="color:var(--text)">${a.stats?.tasks ?? 0}</b></span><span>${escapeHtml(t('agents.stats.messages'))} <b style="color:var(--text)">${a.stats?.messages ?? 0}</b></span></div><div class="agent-foot-row"><span>${escapeHtml(a.lastSeenAt ? t('agents.lastSeen', { time: timeAgo(a.lastSeenAt) }) : t('agents.neverSeen'))}</span><span class="integ-badge ${ic ? 'ok' : 'wait'}">${icon(ic ? 'check' : 'clock', 11)}${escapeHtml(t(ic ? 'agents.integration.configured' : 'agents.integration.waiting'))}</span></div><div class="agent-foot-row"><span>${ic && a.integration?.method ? escapeHtml(a.integration.method) : '—'}</span><span style="display:flex;gap:6px;flex-wrap:wrap"><button type="button" class="agent-link-btn" data-action="agent-edit" data-agent-id="${escapeHtml(a.id)}">${escapeHtml(t('agents.edit'))}</button><button type="button" class="agent-link-btn" data-action="agent-toggle" data-agent-id="${escapeHtml(a.id)}" data-enabled="${disabled ? '1' : '0'}">${escapeHtml(t(disabled ? 'agents.enable' : 'agents.disable'))}</button><button type="button" class="agent-link-btn" data-action="agent-setup" data-agent-id="${escapeHtml(a.id)}">${escapeHtml(t('agents.setupBtn'))} ${icon('arrowRight', 13)}</button></span></div></div></article>`;
  }).join('');
  const rules = [1, 2, 3, 4].map((n) => `<div class="rule-row"><span class="rule-num">${n}</span><div class="rule-text">${t('agents.rules.' + n)}</div></div>`).join('');
  const tools = (state.tools || []).map((tool) => `<span class="tool-chip" title="${escapeHtml(tool.description || '')}">${escapeHtml(tool.name)}</span>`).join('');
  const addBar = `<div class="section-head" style="margin:4px 0 10px"><h2 class="section-title">${icon('users', 17)}${escapeHtml(t('agents.listTitle'))}<span class="count">${agents.length}</span></h2><button type="button" class="btn btn-soft btn-sm" data-action="agent-new">${icon('plus', 14)}${escapeHtml(t('agents.add'))}</button></div>`;
  return `<section class="agents-hero"><div class="agents-hero-copy"><h2>${escapeHtml(t('agents.heroTitle'))}</h2><p>${escapeHtml(t('agents.heroDesc'))}</p></div><div class="agents-hero-stats"><div class="hero-stat"><b>${connected}<span style="font-size:13px;opacity:.65"> / ${agents.length}</span></b><span>${escapeHtml(t('agents.stat.connected'))}</span></div><div class="hero-stat"><b>${state.tools.length || state.toolCount}</b><span>${escapeHtml(t('agents.stat.tools'))}</span></div><div class="hero-stat"><b>2</b><span>${escapeHtml(t('agents.stat.gates'))}</span></div></div></section>${commandCenter(monitor)}${teams.panel(teamData)}${addBar}<div class="agents-grid">${cards}</div><div class="guide-grid"><section class="card card-pad"><div class="section-head"><h2 class="section-title">${icon('shield', 17)}${escapeHtml(t('agents.rulesTitle'))}</h2></div><div class="rules-list">${rules}</div>${wakeSettingsHTML(agents)}</section><section class="card card-pad"><div class="section-head"><h2 class="section-title">${icon('terminal', 17)}${escapeHtml(t('agents.toolsTitle'))}</h2><span class="section-note">${escapeHtml(t('agents.toolsNote', { n: state.tools.length || state.toolCount }))}</span></div><div class="tools-cloud">${tools}</div></section></div>`;
}

/* ---------- task action modals ---------- */

async function fetchDetail(taskId) {
  if (state.overlayDetail?.task?.id === taskId) return state.overlayDetail;
  return api(`/api/tasks/${encodeURIComponent(taskId)}`);
}

async function openDispatchModal(taskId) {
  let detail,teamData;
  try { [detail,teamData] = await Promise.all([fetchDetail(taskId),loadTeams()]); } catch (err) { toast(t('toast.actionFailed', { msg: err.message }), 'error'); return; }
  const task = detail.task;
  const agents = agentList();
  if (!agents.length) { toast(t('toast.actionFailed', { msg: 'No agents' }), 'error'); return; }
  let assignee = task.assignee?.id && agents.some((a) => a.id === task.assignee.id) ? task.assignee.id : agents[0].id;
  let reviewer = task.reviewer?.id && agents.some((a) => a.id === task.reviewer.id) ? task.reviewer.id : '';
  if (!reviewer || reviewer === assignee) reviewer = (agents.find((a) => a.id !== assignee) || {}).id || '';
  const wfList = state.workflows.filter(w=>!task.checks.length||w.steps.some(s=>s.key==='review'));
  const defaultWf = agents.length >= 2 ? (wfList.find((w) => w.id === 'standard') || wfList[0])?.id : (wfList.find((w) => w.id === 'direct') || wfList[0])?.id;
  const body = `<div class="form-error" role="alert"></div>${delivery.plan(task)}<p class="delivery-plan">${state.projects.find(p=>p.id===task.projectId)?.repoPath?ui('将从当前分支的已提交版本创建独立工作树。未提交改动不会复制，验收后需手动合并。','Creates a worktree from committed HEAD. Local edits are excluded. Merge separately after acceptance.'):ui('未绑定仓库，将使用独立空目录，无法合并。','No repository. Uses an empty private folder without merge.')}</p>${teams.selector(teamData?.teams||[],wfList)}<div class="field"><label for="dispatch-assignee">${escapeHtml(t('dispatch.assignee'))}</label><select class="select" id="dispatch-assignee">${agentOptions(assignee)}</select></div><div class="field" id="dispatch-reviewer-field"><label for="dispatch-reviewer">${escapeHtml(t('dispatch.reviewer'))}</label><select class="select" id="dispatch-reviewer"></select></div><div class="field"><label for="dispatch-workflow">${escapeHtml(t('dispatch.workflow'))}</label><select class="select" id="dispatch-workflow">${wfList.map((w) => `<option value="${escapeHtml(w.id)}" ${w.id === defaultWf ? 'selected' : ''}>${escapeHtml(workflowName(w))} — ${escapeHtml(workflowDesc(w))}</option>`).join('')}</select></div><div class="field"><label for="dispatch-note">${escapeHtml(t('dispatch.noteLabel'))} <span class="hint">${escapeHtml(t('common.optional'))}</span></label><textarea class="textarea" id="dispatch-note" rows="3" placeholder="${escapeHtml(t('dispatch.notePlaceholder'))}"></textarea></div>`;
  const footer = `<button type="button" class="btn btn-ghost" data-action="close-modal">${escapeHtml(t('common.cancel'))}</button><button type="submit" class="btn btn-primary">${icon('send', 15)}${escapeHtml(t('dispatch.confirm'))}</button>`;
  const modal = openModal({ title: t('dispatch.title', { id: task.id }), subtitle: t('dispatch.sub'), width: '620px', body, footer });
  const form = modal.querySelector('#modal-form');
  const assigneeSel = form.querySelector('#dispatch-assignee');
  const reviewerSel = form.querySelector('#dispatch-reviewer');
  const wfSel = form.querySelector('#dispatch-workflow');
  const reviewField = form.querySelector('#dispatch-reviewer-field');
  const note = form.querySelector('#dispatch-note');
  let needsReviewNow = false;
  function fillReviewer(selected) {
    const opts = agentList().filter((a) => a.id !== assigneeSel.value);
    let pick = opts.some((a) => a.id === selected) ? selected : (opts[0]?.id || '');
    reviewerSel.innerHTML = agentOptions(pick, { excludeId: assigneeSel.value });
    if (!pick) reviewerSel.innerHTML = '';
  }
  function syncForm() {
    const wf = wfList.find((w) => w.id === wfSel.value);
    needsReviewNow = Boolean(wf?.steps?.some((s) => s.key === 'review'));
    reviewField.hidden = !needsReviewNow;
    reviewerSel.disabled = !needsReviewNow;
    if (needsReviewNow) { fillReviewer(reviewerSel.value || reviewer); }
  }
  assigneeSel.addEventListener('change', () => { if (needsReviewNow) fillReviewer(reviewerSel.value); });
  wfSel.addEventListener('change', syncForm);
  syncForm();
  const selectedTeam=teams.bindDispatch(form,teamData?.teams||[],syncForm);
  wireModalForm(form, async () => {
    const assigneeId = assigneeSel.value;
    const wfId = wfSel.value;
    const wf = wfList.find((w) => w.id === wfId);
    const needsReview = Boolean(wf?.steps?.some((s) => s.key === 'review'));
    let reviewerId = null;
    if (needsReview) {
      reviewerId = reviewerSel.value;
      if (!reviewerId) throw new Error(t('dispatch.needReviewer'));
      if (reviewerId === assigneeId) throw new Error(t('dispatch.sameAgent'));
    }
    const res = await api(`/api/tasks/${encodeURIComponent(taskId)}/action`, { method: 'POST', body: { action: 'dispatch', ...selectedTeam(), assignee: assigneeId, reviewer: reviewerId, workflowId: wfId, note: note.value.trim() } });
    const runId = res.detail?.task?.activeRun?.id || res.detail?.runs?.[0]?.id || '';
    const assigneeName = agentList().find((a) => a.id === assigneeId)?.name || assigneeId;
    closeModal();
    toast(t('dispatch.success', { name: assigneeName, runId }), 'success');
    await refreshAll();
  });
}

async function openApproveModal(taskId) {
  let detail;
  try { detail = await fetchDetail(taskId); } catch (err) { toast(t('toast.actionFailed', { msg: err.message }), 'error'); return; }
  const task = detail.task;
  const body = `<div class="form-error" role="alert"></div><div class="field"><label for="approve-note">${escapeHtml(t('modal.approve.noteLabel'))}</label><textarea class="textarea" id="approve-note" rows="3" placeholder="${escapeHtml(t('modal.approve.placeholder'))}"></textarea></div>`;
  const footer = `<button type="button" class="btn btn-ghost" data-action="close-modal">${escapeHtml(t('common.cancel'))}</button><button type="submit" class="btn btn-primary">${icon('check', 15)}${escapeHtml(t('modal.approve.confirm'))}</button>`;
  const modal = openModal({ title: t('modal.approve.title'), subtitle: t('modal.approve.desc', { title: task.title }), body, footer });
  const form = modal.querySelector('#modal-form');
  wireModalForm(form, async () => {
    const note = form.querySelector('#approve-note').value.trim();
    const res = await api(`/api/tasks/${encodeURIComponent(taskId)}/action`, { method: 'POST', body: { action: 'approve', note, stepId:task.next.stepId } });
    closeModal();
    toast(t('modal.approve.success'), 'success');
    await refreshAll();
  });
}

async function openChangesModal(taskId) {
  let detail;
  try { detail = await fetchDetail(taskId); } catch (err) { toast(t('toast.actionFailed', { msg: err.message }), 'error'); return; }
  const task = detail.task;
  const who = localizedActor(task.assignee);
  const body = `<div class="form-error" role="alert"></div><div class="field"><label for="changes-note">${escapeHtml(t('modal.changes.noteLabel'))}</label><textarea class="textarea tall" id="changes-note" rows="4" placeholder="${escapeHtml(t('modal.changes.placeholder'))}"></textarea></div>`;
  const footer = `<button type="button" class="btn btn-ghost" data-action="close-modal">${escapeHtml(t('common.cancel'))}</button><button type="submit" class="btn btn-amber">${icon('reopen', 15)}${escapeHtml(t('modal.changes.confirm'))}</button>`;
  const modal = openModal({ title: t('modal.changes.title'), subtitle: t('modal.changes.desc', { name: who?.name || '' }), body, footer });
  const form = modal.querySelector('#modal-form');
  wireModalForm(form, async () => {
    const note = form.querySelector('#changes-note').value.trim();
    if (!note) throw new Error(t('modal.changes.required'));
    await api(`/api/tasks/${encodeURIComponent(taskId)}/action`, { method: 'POST', body: { action: 'request_changes', note, stepId:task.next.stepId } });
    closeModal();
    toast(t('modal.changes.success'), 'success');
    await refreshAll();
  });
}

async function openCancelModal(taskId) {
  let detail;
  try { detail = await fetchDetail(taskId); } catch (err) { toast(t('toast.actionFailed', { msg: err.message }), 'error'); return; }
  const task = detail.task;
  const body = `<div class="form-error" role="alert"></div><div class="field"><label for="cancel-note">${escapeHtml(t('modal.cancel.noteLabel'))}</label><textarea class="textarea" id="cancel-note" rows="3" placeholder="${escapeHtml(t('modal.cancel.placeholder'))}"></textarea></div>`;
  const footer = `<button type="button" class="btn btn-ghost" data-action="close-modal">${escapeHtml(t('common.cancel'))}</button><button type="submit" class="btn btn-danger">${icon('close', 15)}${escapeHtml(t('modal.cancel.confirm'))}</button>`;
  const modal = openModal({ title: t('modal.cancel.title'), subtitle: t('modal.cancel.desc', { title: task.title }), body, footer });
  const form = modal.querySelector('#modal-form');
  wireModalForm(form, async () => {
    const note = form.querySelector('#cancel-note').value.trim();
    await api(`/api/tasks/${encodeURIComponent(taskId)}/action`, { method: 'POST', body: { action: 'cancel', note, stepId:task.next.stepId } });
    closeModal();
    toast(t('modal.cancel.success'), 'success');
    await refreshAll();
  });
}

/* ---------- task create / edit modal ---------- */

async function openNewTaskModal({ projectId = null, status = null } = {}) {
  try { if (!state.projects.length) { const p = await api('/api/projects'); state.projects = p.projects; } } catch { /* ignore */ }
  const activeProjects = state.projects.filter((p) => p.status === 'active');
  if (!activeProjects.length) { toast(t('projects.emptyDesc'), 'info'); await openProjectModal(); return; }
  const chosenProject = projectId && activeProjects.some((p) => p.id === projectId) ? projectId : activeProjects[0].id;
  const chosenStatus = status === 'ready' ? 'ready' : 'backlog';
  const body = `<div class="form-error" role="alert"></div><div class="field"><label for="nt-project">${escapeHtml(t('taskModal.field.project'))}</label><select class="select" id="nt-project">${projectOptions(chosenProject)}</select></div><div class="field"><label for="nt-title">${escapeHtml(t('taskModal.field.title'))}</label><input class="input" id="nt-title" maxlength="200" placeholder="${escapeHtml(t('taskModal.titlePh'))}" autocomplete="off"></div><div class="field"><label for="nt-description">${escapeHtml(t('taskModal.field.description'))} <span class="hint">${escapeHtml(t('common.optional'))}</span></label><textarea class="textarea" id="nt-description" rows="4" placeholder="${escapeHtml(t('taskModal.descPh'))}"></textarea></div><div class="field"><label for="nt-acceptance">${escapeHtml(t('taskModal.field.acceptance'))} <span class="hint">Markdown · - [ ]</span></label><textarea class="textarea" id="nt-acceptance" rows="4" placeholder="${escapeHtml(t('taskModal.accPh'))}"></textarea></div>${delivery.fields('nt')}<div class="form-row-3"><div class="field"><label for="nt-status">${escapeHtml(t('taskModal.field.status'))}</label><select class="select" id="nt-status"><option value="backlog" ${chosenStatus === 'backlog' ? 'selected' : ''}>${escapeHtml(taskStatusLabel('backlog'))}</option><option value="ready" ${chosenStatus === 'ready' ? 'selected' : ''}>${escapeHtml(taskStatusLabel('ready'))}</option></select></div><div class="field"><label for="nt-priority">${escapeHtml(t('taskModal.field.priority'))}</label><select class="select" id="nt-priority">${priorityOptions('medium')}</select></div><div class="field"><label for="nt-due">${escapeHtml(t('taskModal.field.due'))} <span class="hint">${escapeHtml(t('common.optional'))}</span></label><input class="input" id="nt-due" type="date"></div></div><div class="form-row"><div class="field"><label for="nt-assignee">${escapeHtml(t('taskModal.field.assignee'))} <span class="hint">${escapeHtml(t('common.optional'))}</span></label><select class="select" id="nt-assignee">${agentOptions('', { includeNone: true, noneLabel: t('taskModal.unassigned') })}</select></div><div class="field"><label for="nt-reviewer">${escapeHtml(t('taskModal.field.reviewer'))} <span class="hint">${escapeHtml(t('common.optional'))}</span></label><select class="select" id="nt-reviewer">${agentOptions('', { includeNone: true, noneLabel: t('taskModal.unassigned') })}</select></div></div><div class="field" style="margin-bottom:6px"><label for="nt-labels">${escapeHtml(t('taskModal.field.labels'))} <span class="hint">${escapeHtml(t('taskModal.labelsHint'))}</span></label><input class="input" id="nt-labels" placeholder="${escapeHtml(t('taskModal.labelsPh'))}" autocomplete="off"></div>`;
  const footer = `<button type="button" class="btn btn-ghost" data-action="close-modal">${escapeHtml(t('common.cancel'))}</button><button type="submit" class="btn btn-primary">${icon('plus', 15)}${escapeHtml(t('taskModal.create'))}</button>`;
  const modal = openModal({ title: t('taskModal.newTitle'), subtitle: t('taskModal.newSub'), width: '660px', body, footer });
  const form = modal.querySelector('#modal-form');
  wireModalForm(form, async () => {
    const title = form.querySelector('#nt-title').value.trim();
    if (!title) throw new Error(t('taskModal.titleRequired'));
    const projectIdSel = form.querySelector('#nt-project').value;
    if (!projectIdSel) throw new Error(t('taskModal.projectRequired'));
    const assignee = form.querySelector('#nt-assignee').value || null;
    const reviewer = form.querySelector('#nt-reviewer').value || null;
    if (assignee && reviewer && assignee === reviewer) throw new Error(t('taskModal.sameAgent'));
    const res = await api('/api/tasks', { method: 'POST', body: { ...delivery.read(form,'nt'),projectId: projectIdSel, title, description: form.querySelector('#nt-description').value, acceptance: form.querySelector('#nt-acceptance').value, status: form.querySelector('#nt-status').value, priority: form.querySelector('#nt-priority').value, assignee, reviewer, dueDate: form.querySelector('#nt-due').value || null, labels: form.querySelector('#nt-labels').value } });
    closeModal();
    toast(t('toast.taskCreated', { id: res.task.id }), 'success');
    await refreshAll();
    if (res.task?.id) await openTask(res.task.id);
  });
}

async function openTaskEditModal(taskId) {
  let detail;
  try { detail = await fetchDetail(taskId); } catch (err) { toast(t('toast.actionFailed', { msg: err.message }), 'error'); return; }
  const task = detail.task;
  const canReassign = task.status === 'backlog' || task.status === 'ready';
  const assign = localizedActor(task.assignee);
  const rev = localizedActor(task.reviewer);
  const body = `<div class="form-error" role="alert"></div><div class="field"><label for="et-title">${escapeHtml(t('taskModal.field.title'))}</label><input class="input" id="et-title" maxlength="200" value="${escapeHtml(task.title)}" autocomplete="off"></div><div class="field"><label for="et-description">${escapeHtml(t('taskModal.field.description'))}</label><textarea class="textarea" id="et-description" rows="5">${escapeHtml(task.description || '')}</textarea></div><div class="field"><label for="et-acceptance">${escapeHtml(t('taskModal.field.acceptance'))}</label><textarea class="textarea" id="et-acceptance" rows="4">${escapeHtml(task.acceptance || '')}</textarea></div>${canReassign?delivery.fields('et',task):delivery.plan(task)}<div class="form-row-3"><div class="field"><label for="et-priority">${escapeHtml(t('taskModal.field.priority'))}</label><select class="select" id="et-priority">${priorityOptions(task.priority)}</select></div><div class="field"><label for="et-due">${escapeHtml(t('taskModal.field.due'))}</label><input class="input" id="et-due" type="date" value="${escapeHtml(task.dueDate || '')}"></div><div class="field"><label for="et-labels">${escapeHtml(t('taskModal.field.labels'))}</label><input class="input" id="et-labels" value="${escapeHtml((task.labels || []).join(', '))}" placeholder="${escapeHtml(t('taskModal.labelsPh'))}" autocomplete="off"></div></div>${canReassign ? `<div class="form-row"><div class="field"><label for="et-assignee">${escapeHtml(t('taskModal.field.assignee'))}</label><select class="select" id="et-assignee">${agentOptions(task.assigneeId || '', { includeNone: true, noneLabel: t('taskModal.unassigned') })}</select></div><div class="field"><label for="et-reviewer">${escapeHtml(t('taskModal.field.reviewer'))}</label><select class="select" id="et-reviewer">${agentOptions(task.reviewerId || '', { includeNone: true, noneLabel: t('taskModal.unassigned') })}</select></div></div>` : `<div class="field"><label>${escapeHtml(t('taskModal.field.assignee'))} / ${escapeHtml(t('taskModal.field.reviewer'))}</label><div class="meta-value">${assign ? `${avatar(assign, 'sm')}<span>${escapeHtml(assign.name)}</span>` : `<span class="sub">${escapeHtml(t('drawer.unassigned'))}</span>`}<span class="sub">→</span>${rev ? `${avatar(rev, 'sm')}<span>${escapeHtml(rev.name)}</span>` : `<span class="sub">${escapeHtml(t('drawer.none'))}</span>`}</div></div>`}`;
  const footer = `<button type="button" class="btn btn-ghost" data-action="close-modal">${escapeHtml(t('common.cancel'))}</button><button type="submit" class="btn btn-primary">${icon('check', 15)}${escapeHtml(t('taskModal.save'))}</button>`;
  const modal = openModal({ title: t('taskModal.editTitle', { id: task.id }), subtitle: t('taskModal.editSub'), width: '660px', body, footer });
  const form = modal.querySelector('#modal-form');
  wireModalForm(form, async () => {
    const title = form.querySelector('#et-title').value.trim();
    if (!title) throw new Error(t('taskModal.titleRequired'));
    const payload = { ...(canReassign?delivery.read(form,'et'):{}),title, description: form.querySelector('#et-description').value, acceptance: form.querySelector('#et-acceptance').value, priority: form.querySelector('#et-priority').value, dueDate: form.querySelector('#et-due').value || null, labels: form.querySelector('#et-labels').value };
    if (canReassign) {
      const assignee = form.querySelector('#et-assignee').value || null;
      const reviewer = form.querySelector('#et-reviewer').value || null;
      if (assignee && reviewer && assignee === reviewer) throw new Error(t('taskModal.sameAgent'));
      payload.assignee = assignee; payload.reviewer = reviewer;
    }
    await api(`/api/tasks/${encodeURIComponent(task.id)}`, { method: 'PATCH', body: payload });
    closeModal();
    toast(t('taskModal.updated'), 'success');
    await refreshAll();
  });
}

/* ---------- project modal ---------- */

async function openProjectModal() {
  const names = t('projectModal.color.names').split(',');
  const swatches = PROJECT_COLORS.map((c, i) => `<button type="button" class="swatch ${i === 0 ? 'selected' : ''}" style="background:${c}" data-color="${c}" title="${escapeHtml(names[i] || c)}" aria-label="${escapeHtml(names[i] || c)}"></button>`).join('');
  const body = `<div class="form-error" role="alert"></div><div class="form-row"><div class="field"><label for="np-name">${escapeHtml(t('projectModal.field.name'))}</label><input class="input" id="np-name" maxlength="80" placeholder="${escapeHtml(t('projectModal.namePh'))}" autocomplete="off"></div><div class="field"><label for="np-key">${escapeHtml(t('projectModal.field.key'))} <span class="hint">${escapeHtml(t('projectModal.keyHint'))}</span></label><input class="input" id="np-key" maxlength="6" placeholder="WB" autocomplete="off" style="text-transform:uppercase"></div></div><div class="field"><label for="np-description">${escapeHtml(t('projectModal.field.desc'))}</label><textarea class="textarea" id="np-description" rows="3" placeholder="${escapeHtml(t('projectModal.descPh'))}"></textarea></div><div class="field"><label>${escapeHtml(t('projectModal.field.color'))}</label><div class="swatches">${swatches}</div><input type="hidden" id="np-color" value="${PROJECT_COLORS[0]}"></div><div class="field"><label for="np-repo">${escapeHtml(t('projectModal.field.repo'))} <span class="hint">${escapeHtml(t('common.optional'))}</span></label><input class="input" id="np-repo" placeholder="${escapeHtml(t('projectModal.repoPh'))}" autocomplete="off"></div>`;
  const footer = `<button type="button" class="btn btn-ghost" data-action="close-modal">${escapeHtml(t('common.cancel'))}</button><button type="submit" class="btn btn-primary">${icon('plus', 15)}${escapeHtml(t('projectModal.create'))}</button>`;
  const modal = openModal({ title: t('projectModal.title'), subtitle: t('projectModal.sub'), body, footer });
  modal.querySelectorAll('.swatch').forEach((sw) => sw.addEventListener('click', () => { modal.querySelectorAll('.swatch').forEach((x) => x.classList.remove('selected')); sw.classList.add('selected'); modal.querySelector('#np-color').value = sw.dataset.color; }));
  const form = modal.querySelector('#modal-form');
  wireModalForm(form, async () => {
    const name = form.querySelector('#np-name').value.trim();
    if (!name) throw new Error(t('projectModal.nameRequired'));
    const key = form.querySelector('#np-key').value.trim().toUpperCase();
    if (!/^[A-Z][A-Z0-9]{1,5}$/.test(key)) throw new Error(t('projectModal.keyRequired'));
    const res = await api('/api/projects', { method: 'POST', body: { name, key, description: form.querySelector('#np-description').value, color: form.querySelector('#np-color').value, repoPath: form.querySelector('#np-repo').value } });
    closeModal();
    toast(t('toast.projectCreated', { name: res.project.name }), 'success');
    await loadBootstrap(); updateSidebarState();
    state.board = { project: res.project.id, q: '', assignee: 'all' };
    navigate(`#/board?project=${encodeURIComponent(res.project.id)}`);
  });
}

/* ---------- setup guide modal ---------- */

async function openSetupModal(agentId) {
  const agent = localizedActor(state.actors.find((a) => a.id === agentId) || state.agents.find((a) => a.id === agentId));
  if (!agent) return;
  if (!state.paths) { try { await loadBootstrap(); } catch { /* ignore */ } }
  const root = state.paths?.root || '';
  const mcpScript = state.paths?.mcpScript || `${root}\\src\\mcp.mjs`;
  const dshBundle = state.paths?.dshBundle || `${root}\\integrations\\dsh-mcp`;
  const runtimeId = agent.runtime || agent.id;
  const codexCmd = `codex mcp add whalebridge -- node "${mcpScript}" --agent ${agent.id}`;
  const agJson = JSON.stringify({ mcpServers: { whalebridge: { command: 'node', args: [mcpScript, '--agent', agent.id] } } }, null, 2);
  const prompt = t('setup.agentPrompt');
  const block = (headingKey, parts) => `<div class="setup-step"><h4>${escapeHtml(t(headingKey))}</h4>${parts.join('')}</div>`;
  let content = '';
  if (runtimeId === 'dsh' && agent.id === 'dsh') {
    content = block('setup.dsh.heading', [`<p>${escapeHtml(t('setup.dsh.p1'))}</p><p>${escapeHtml(t('setup.dsh.p2'))}</p><div class="eyebrow" style="margin-bottom:5px">${escapeHtml(t('setup.dsh.pathLabel'))}</div><pre class="setup-pre">${escapeHtml(dshBundle)}</pre>`]);
  } else if (runtimeId === 'codex') {
    content = block('setup.codex.heading', [`<p>${escapeHtml(t('setup.codex.p1'))}</p><pre class="setup-pre">${escapeHtml(codexCmd)}</pre><p style="margin-top:9px">${escapeHtml(t('setup.codex.p2'))}</p>`]);
  } else if (runtimeId === 'antigravity') {
    content = block('setup.antigravity.heading', [`<p>${escapeHtml(t('setup.antigravity.p1'))}</p><pre class="setup-pre">${escapeHtml(agJson)}</pre><p style="margin-top:9px">${escapeHtml(t('setup.antigravity.p2'))}</p><p>${escapeHtml(t('setup.antigravity.p3'))}</p>`]);
  } else if (runtimeId === 'opencode') {
    content = block('setup.opencode.heading', [`<p>${escapeHtml(t('setup.opencode.p1'))}</p><pre class="setup-pre">${escapeHtml(`node "${mcpScript}" --agent ${agent.id}`)}</pre><p style="margin-top:9px">${escapeHtml(t('setup.opencode.p2'))}</p><pre class="setup-pre">${escapeHtml('opencode service restart\nopencode run --format json --agent whalebridge-workspace')}</pre>`]);
  } else if (runtimeId === 'workbuddy') {
    content = block('setup.workbuddy.heading', [`<p>${escapeHtml(t('setup.workbuddy.p1'))}</p><pre class="setup-pre">${escapeHtml('codebuddy --version\ncodebuddy')}</pre><p style="margin-top:9px">${escapeHtml(t('setup.workbuddy.p2'))}</p>`]);
  } else {
    content = block('setup.stdio.heading', [`<p>${escapeHtml(t('setup.stdio.p1', { name: agent.name }))}</p><pre class="setup-pre">${escapeHtml(`node "${mcpScript}" --agent ${agent.id}`)}</pre><p style="margin-top:9px">${escapeHtml(t('setup.stdio.p2', { name: agent.name }))}</p>`]);
  }
  const promptBlock = `<div class="setup-step"><h4>${state.lang === 'zh' ? '推荐对 Agent 说' : 'Suggested prompt'}</h4><pre class="setup-pre">${escapeHtml(prompt)}</pre></div>`;
  const ic = agent.integration?.configured;
  const statusBlock = `<div class="setup-step"><h4>${escapeHtml(t('setup.currentStatus'))}</h4><div class="agent-foot-row" style="justify-content:flex-start;flex-wrap:wrap"><span class="integ-badge ${ic ? 'ok' : 'wait'}">${icon(ic ? 'check' : 'clock', 11)}${escapeHtml(t(ic ? 'agents.integration.configured' : 'agents.integration.waiting'))}</span>${agent.integration?.configPath ? `<span><span class="muted">${escapeHtml(t('setup.configPath'))}:</span> <code style="font-family:var(--mono);font-size:10.5px;word-break:break-all">${escapeHtml(agent.integration.configPath)}</code></span>` : ''}</div>${!ic ? `<p style="margin-top:8px">${escapeHtml(t('setup.unconfigured'))}</p>` : ''}</div>`;
  const body = `<div class="form-error" role="alert"></div><p style="font-size:11.5px;color:var(--text-2);line-height:1.75;margin:0 0 14px">${escapeHtml(t('setup.sub'))}</p>${content}${promptBlock}${statusBlock}<p style="font-size:11px;color:var(--text-3);line-height:1.7;margin:12px 0 0">${icon('shield', 12)} ${escapeHtml(t('setup.note'))}</p>`;
  const footer = `<button type="button" class="btn btn-primary" data-action="close-modal">${escapeHtml(t('setup.close'))}</button>`;
  openModal({ title: t('setup.title', { name: agent.name }), width: '640px', body, footer });
}

/* ---------- agent add / edit / token ---------- */

function openAgentTokenModal(agent, token) {
  const body = `<p style="font-size:12px;color:var(--text-2);line-height:1.7;margin:0 0 10px">${escapeHtml(t('agents.tokenOnce', { id: agent.id }))}</p><pre class="setup-pre" id="agent-token-text">${escapeHtml(token)}</pre>`;
  const footer = `<button type="button" class="btn btn-ghost" data-action="agent-token-copy">${escapeHtml(t('agents.tokenCopy'))}</button><button type="button" class="btn btn-primary" data-action="close-modal">${escapeHtml(t('setup.close'))}</button>`;
  openModal({ title: t('agents.tokenTitle', { name: agent.name }), width: '620px', body, footer });
}

async function openAgentModal(agentId = null) {
  const existing = agentId ? state.agents.find((a) => a.id === agentId) : null;
  if (agentId && !existing) return;
  let runtimes;
  try { runtimes = (await api('/api/runtimes')).runtimes; }
  catch (err) { toast(t('toast.actionFailed', { msg: err.message }), 'error'); return; }
  if (!runtimes.length) return;
  const runtimeId = existing ? (existing.runtime || existing.id) : runtimes[0].id;
  const rt = existing ? (runtimes.find((r) => r.id === runtimeId) || null) : runtimes[0];
  const existingIds = new Set(state.agents.map((x) => x.id));
  const defaultIdFor = (runtimeKey) => existingIds.has(runtimeKey) ? runtimeKey + '-2' : runtimeKey;
  const defaultNameFor = (runtimeOption) => {
    const baseName = String(runtimeOption?.short || runtimeOption?.name || runtimeId).replace(/[^\p{L}\p{N}_-]/gu, '').slice(0, 18) || runtimeId;
    let candidate = baseName;
    for (let n = 2; state.agents.some((x) => x.name.toLowerCase() === candidate.toLowerCase()) && n < 30; n++) candidate = `${baseName}-${n}`;
    return candidate;
  };
  const defaultId = existing ? existing.id : defaultIdFor(runtimeId);
  const defaultName = existing ? existing.name : defaultNameFor(rt);
  const runtimeOptions = runtimes.map((r) => `<option value="${escapeHtml(r.id)}" ${r.id === runtimeId ? 'selected' : ''}>${escapeHtml(r.name)} · ${escapeHtml(r.id)}</option>`).join('');
  const detailFor = (id) => { const r = runtimes.find((x) => x.id === id); return r?.probe ? `${t('agents.probeLabel')}: ${r.probe.detail || '—'}` : ''; };
  const model = existing?.settings?.model || '';
  const timeoutSec = existing?.settings?.timeoutMs ? Math.round(existing.settings.timeoutMs / 1000) : '';
  const body = `<div class="form-error" role="alert"></div>
    <div class="field"><label for="agent-runtime">${escapeHtml(t('agents.runtime'))}</label><select class="select" id="agent-runtime" ${existing ? 'disabled' : ''}>${runtimeOptions}</select><p id="agent-runtime-detail" style="margin:7px 0 0;font-size:11.5px;color:var(--text-2)">${escapeHtml(detailFor(runtimeId))}</p><p style="margin:5px 0 0;font-size:11px;color:var(--text-3);line-height:1.6">${escapeHtml(t('agents.runtimeHint'))}</p></div>
    <div class="form-row"><div class="field"><label for="agent-id">${escapeHtml(t('agents.id'))}</label><input class="input" id="agent-id" maxlength="24" value="${escapeHtml(defaultId)}" ${existing ? 'disabled' : ''} autocomplete="off"><p style="margin:5px 0 0;font-size:11px;color:var(--text-3)">${escapeHtml(t('agents.idHint'))}</p></div><div class="field"><label for="agent-name">${escapeHtml(t('agents.name'))}</label><input class="input" id="agent-name" maxlength="20" value="${escapeHtml(defaultName)}" autocomplete="off"></div></div>
    <div class="form-row"><div class="field"><label for="agent-model">${escapeHtml(t('agents.model'))}</label><input class="input" id="agent-model" maxlength="120" value="${escapeHtml(model)}" placeholder="${escapeHtml(t('agents.modelHint'))}" autocomplete="off" spellcheck="false"></div><div class="field"><label for="agent-timeout">${escapeHtml(t('agents.timeout'))}</label><input class="input" id="agent-timeout" type="number" min="1" step="1" value="${escapeHtml(String(timeoutSec))}" placeholder="${escapeHtml(t('agents.timeoutHint'))}"></div></div>`;
  const footer = `<button type="button" class="btn btn-ghost" data-action="close-modal">${escapeHtml(t('common.cancel'))}</button><button type="submit" class="btn btn-primary">${existing ? icon('check', 15) : icon('plus', 15)}${escapeHtml(t(existing ? 'taskModal.save' : 'agents.add'))}</button>`;
  const modal = openModal({ title: t('agents.add'), width: '620px', body, footer });
  const form = modal.querySelector('#modal-form');
  const rtSel = form.querySelector('#agent-runtime');
  const detail = form.querySelector('#agent-runtime-detail');
  let previousRuntime = runtimeId;
  rtSel.addEventListener('change', () => {
    detail.textContent = detailFor(rtSel.value);
    if (existing) return;
    const idEl = form.querySelector('#agent-id'); const nameEl = form.querySelector('#agent-name');
    const prevRt = runtimes.find((r) => r.id === previousRuntime) || null;
    const nextRt = runtimes.find((r) => r.id === rtSel.value) || null;
    if (idEl.value === defaultIdFor(previousRuntime)) idEl.value = defaultIdFor(rtSel.value);
    if (nameEl.value === defaultNameFor(prevRt)) nameEl.value = defaultNameFor(nextRt);
    previousRuntime = rtSel.value;
  });
  wireModalForm(form, async () => {
    const name = form.querySelector('#agent-name').value.trim();
    if (!name) throw new Error(ui('请填写显示名', 'Enter a display name'));
    const model = form.querySelector('#agent-model').value.trim();
    const timeoutRaw = form.querySelector('#agent-timeout').value.trim();
    let timeoutMs;
    if (timeoutRaw !== '') { const n = Number(timeoutRaw); if (!Number.isFinite(n) || n <= 0) throw new Error(ui('超时需为正数秒', 'Timeout must be positive seconds')); timeoutMs = Math.round(n * 1000); }
    if (existing) {
      const payload = { name, model, timeoutMs: timeoutMs ?? null };
      await api(`/api/agents/${encodeURIComponent(existing.id)}`, { method: 'PATCH', body: payload });
      closeModal();
      await refreshAll();
      toast(t('agents.saved'), 'success');
    } else {
      const runtime = rtSel.value;
      const id = form.querySelector('#agent-id').value.trim();
      const payload = { runtime, id, name, model };
      if (timeoutMs !== undefined) payload.timeoutMs = timeoutMs;
      const res = await api('/api/agents', { method: 'POST', body: payload });
      closeModal();
      await refreshAll();
      toast(t('agents.added', { name: res.agent.name }), 'success');
      if (res.token) openAgentTokenModal(res.agent, res.token);
    }
  });
}

/* ---------- login / fatal ---------- */

function attachLoginLangHandler() {
  // global click delegation handles data-action="toggle-lang"; nothing else needed
}

function renderLogin(errorMsg = '') {
  state.bootMode = 'login'; state.loginError = errorMsg || '';
  document.title = t('app.title');
  appEl.innerHTML = `<div class="login-screen"><button type="button" class="btn btn-ghost btn-sm" data-action="toggle-lang" style="position:absolute;top:18px;right:20px;z-index:2">${state.lang === 'zh' ? 'EN' : '中文'}</button><div class="login-card"><img class="login-logo" src="/favicon.svg" alt="WhaleBridge"><h1>${escapeHtml(t('login.title'))}</h1><p>${escapeHtml(t('login.desc'))}</p><form id="login-form" novalidate><input class="input" id="login-key" type="password" autocomplete="off" spellcheck="false" placeholder="${escapeHtml(t('login.placeholder'))}" aria-label="${escapeHtml(t('login.placeholder'))}" style="margin-bottom:4px"><div class="login-error" id="login-error" role="alert">${escapeHtml(errorMsg || '')}</div><button class="btn btn-primary btn-lg" type="submit">${escapeHtml(t('login.submit'))}</button></form><div class="login-hint">${escapeHtml(t('login.hintPrefix'))}<code>data/secrets.json</code>${escapeHtml(t('login.hintMid'))}<code>humanToken</code>${escapeHtml(t('login.hintSuffix'))}</div></div></div>`;
  const form = document.getElementById('login-form');
  const input = document.getElementById('login-key');
  const errEl = document.getElementById('login-error');
  const btn = form.querySelector('button[type="submit"]');
  setTimeout(() => { try { input.focus(); } catch { /* ignore */ } }, 40);
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const key = input.value.trim();
    if (!key) { errEl.textContent = t('login.errorEmpty'); return; }
    btn.disabled = true; btn.textContent = t('login.checking'); errEl.textContent = '';
    try {
      const res = await fetch('/api/auth/whoami', { headers: { authorization: `Bearer ${key}` } });
      if (!res.ok) { errEl.textContent = t('login.errorInvalid'); btn.disabled = false; btn.textContent = t('login.submit'); return; }
      setToken(key);
      state.token = key;
      await bootApp();
    } catch {
      errEl.textContent = t('login.fatalDesc'); btn.disabled = false; btn.textContent = t('login.submit');
    }
  });
}

function renderFatal(message = '') {
  state.bootMode = 'fatal'; state.fatalMsg = message || '';
  appEl.innerHTML = `<div class="login-screen"><button type="button" class="btn btn-ghost btn-sm" data-action="toggle-lang" style="position:absolute;top:18px;right:20px;z-index:2">${state.lang === 'zh' ? 'EN' : '中文'}</button><div class="login-card"><img class="login-logo" src="/favicon.svg" alt="WhaleBridge"><h1>${escapeHtml(t('login.fatalTitle'))}</h1><p>${escapeHtml(t('login.fatalDesc'))}</p>${message ? `<div class="login-error" style="margin-bottom:12px">${escapeHtml(message)}</div>` : ''}<button type="button" class="btn btn-primary btn-lg" data-action="retry-boot">${escapeHtml(t('login.retry'))}</button></div></div>`;
}

function handleUnauthorized() {
  setToken(null); state.token = null; state.me = null;
  if (state.sse) { try { state.sse.close(); } catch { /* ignore */ } state.sse = null; }
  renderLogin(t('login.errorInvalid'));
}

/* ---------- language switching ---------- */

function applyDocumentLang() {
  document.documentElement.lang = state.lang === 'zh' ? 'zh-CN' : 'en';
  document.title = t('app.title');
}

function setLang(lang) {
  if (lang !== 'zh' && lang !== 'en') return;
  state.lang = lang;
  try { localStorage.setItem(LANG_KEY, lang); } catch { /* ignore */ }
  applyDocumentLang();
  if (state.bootMode === 'fatal') { renderFatal(state.fatalMsg); return; }
  if (!state.me) { renderLogin(state.loginError || ''); return; }
  if (state.modalOpen) closeModal();
  renderShell();
  renderView();
  if (state.overlay) renderOverlay({ preserveFocus: false });
}

/* ---------- routing ---------- */

function parseHash() {
  const raw = location.hash.replace(/^#\/?/, '') || 'overview';
  const qi = raw.indexOf('?');
  const path = qi >= 0 ? raw.slice(0, qi) : raw;
  const params = Object.fromEntries(new URLSearchParams(qi >= 0 ? raw.slice(qi + 1) : ''));
  return { name: path.split('/')[0] || 'overview', params };
}

function navigate(hash) {
  if (location.hash === hash) onRoute();
  else location.hash = hash;
}

async function onRoute() {
  if (!state.me) return;
  const { name, params } = parseHash();
  const allowed = ['overview', 'projects', 'board', 'chat', 'runs', 'agents','memories','meetings','backups'];
  state.view = allowed.includes(name) ? name : 'overview';
  state.params = params || {};
  if (state.view === 'meetings' && state.params.project) workspace.selectProject(state.params.project);
  if (state.view === 'board') state.board.project = state.params.project || 'all';
  if (state.view === 'chat') state.chat.channel = state.params.channel || 'lobby';
  updateSidebarState();
  renderTopbar();
  window.scrollTo(0, 0);
  await renderView();
  if (state.params.task) await openTask(state.params.task);
  else if (state.params.run) await openRun(state.params.run);
  else if (state.overlay) { state.overlay = null; state.overlayHtml = null; state.overlayKey = null; drawerRoot.innerHTML = ''; updateBodyLock(); }
}

/* ---------- chat send ---------- */

async function sendChatMessage() {
  const ta = document.getElementById('chat-composer-input'); if (!ta) return;
  const body = ta.value.trim();
  const key=fileKey(ta.id), files=sharing.pendingFiles(key);
  if (!body && !files.length) { toast(t('chat.messageRequired'), 'error'); return; }
  const btn = document.querySelector('[data-action="send-chat-message"]');
  if (btn) btn.disabled = true;
  try {
    const channel = state.chat.channel;
    const reply = state.chat.replies[channel];
    const res = await api('/api/messages', { method: 'POST', body: { channel, body, replyTo: reply?.id, attachments:await sharing.encodeFiles(files) } });
    sharing.clearSent(key,files,ta);
    if (state.chat.replies[channel] === reply) {
      delete state.chat.replies[channel];
      if (channel === state.chat.channel) setReply(null);
    }
    if ((state.chat.drafts[channel] || '').trim() === body) {
      state.chat.drafts[channel] = '';
      try { sessionStorage.removeItem('wb-draft:'+channel); } catch {}
      ta.value = ''; ta.style.height = '';
    }
    if (state.chat.channel !== channel) return;
    appendChatMessage(res.message, { forceScroll: true });
    if (btn) btn.disabled = false;
    ta.focus();
    refreshChatChannels();
  } catch (err) {
    if (btn) btn.disabled = false;
    toast(t('toast.chatFailed', { msg: err.message }), 'error');
  }
}

async function sendTaskComment() {
  if (!state.overlay || state.overlay.kind !== 'task') return;
  const ta = document.getElementById('task-composer-input'); if (!ta) return;
  const body = ta.value.trim();
  const key=fileKey(ta.id), files=sharing.pendingFiles(key);
  if (!body && !files.length) { toast(t('drawer.commentEmpty'), 'error'); return; }
  const btn = document.querySelector('[data-action="send-task-comment"]');
  if (btn) btn.disabled = true;
  try {
    await api(`/api/tasks/${encodeURIComponent(state.overlay.id)}/comments`, { method: 'POST', body: { body, attachments:await sharing.encodeFiles(files) } });
    sharing.clearSent(key,files,ta);
    ta.value = '';
    toast(t('toast.commentSent'), 'success');
    await refreshAll();
    const sc = document.getElementById('drawer-scroll'); if (sc) sc.scrollTop = sc.scrollHeight;
    const nt = document.getElementById('task-composer-input'); if (nt) nt.focus();
  } catch (err) {
    if (btn) btn.disabled = false;
    toast(t('toast.commentFailed', { msg: err.message }), 'error');
  }
}

async function copyTaskLink(taskId) {
  if (!taskId) return;
  const url = `${location.origin}${location.pathname}#/board?task=${encodeURIComponent(taskId)}`;
  const ok = await copyText(url);
  toast(ok ? t('common.copied') : t('toast.needHttpsCopy'), ok ? 'success' : 'error');
}

/* ---------- click actions ---------- */

async function handleTaskActionClick(el) {
  const act = el.dataset.taskAction;
  const taskId = el.dataset.taskId || state.overlay?.id;
  if (!taskId) return;
  if (act === 'dispatch') return openDispatchModal(taskId);
  if (act === 'approve') return openApproveModal(taskId);
  if (act === 'request_changes') return openChangesModal(taskId);
  if (act === 'cancel') return openCancelModal(taskId);
  if (act === 'edit') return openTaskEditModal(taskId);
  el.disabled = true;
  try {
    const res = await api(`/api/tasks/${encodeURIComponent(taskId)}/action`, { method: 'POST', body: { action: act } });
    state.overlayDetail = null;
    toast(t('toast.saved'), 'success');
    await refreshAll();
  } catch (err) {
    el.disabled = false;
    toast(t('toast.actionFailed', { msg: err.message }), 'error');
  }
}

function insertMention(targetId, mention) {
  const ta = document.getElementById(targetId); if (!ta) return;
  const start = ta.selectionStart ?? ta.value.length;
  const end = ta.selectionEnd ?? ta.value.length;
  const before = ta.value.slice(0, start);
  const after = ta.value.slice(end);
  const needSpaceBefore = before && !/[\s(\[]$/.test(before);
  const insert = `${needSpaceBefore ? ' ' : ''}${mention} `;
  ta.value = before + insert + after;
  const pos = before.length + insert.length;
  ta.focus();
  try { ta.setSelectionRange(pos, pos); } catch { /* ignore */ }
  autoGrowTextarea(ta);
  ta.dispatchEvent(new Event('input', { bubbles: true }));
}

function autoGrowTextarea(ta) {
  if (!ta || ta.tagName !== 'TEXTAREA') return;
  ta.style.height = 'auto';
  ta.style.height = Math.min(ta.scrollHeight, 180) + 'px';
}

async function handleDocumentClick(e) {
  const target = e.target instanceof Element ? e.target : null; if (!target) return;
  const el = target.closest('[data-action]'); if (!el) return;
  if (el.disabled) return;
  const action = el.dataset.action;
  try {
    switch (action) {
      case 'team': await teams.action(el); break;
      case 'dsh-link': await dshLink(el,{ui,api,openModal,closeModal,wireModalForm,refreshAll,toast}); break;
      case 'workspace': await workspace.action(el); break;
      case 'chat-search': openChatSearch(); break;
      case 'older': await loadOlder(el); break;
      case 'load-page':
        if (Object.hasOwn(pageCounts,el.dataset.key)) {
          el.disabled = true;
          pageCounts[el.dataset.key]++;
          await renderView({silent:true,keepScroll:true});
        }
        break;
      case 'settings': openSettings(); break;
      case 'reply': setReply(state.chat.messages.find(m => m.id === Number(el.dataset.id))); break;
      case 'cancel-reply': setReply(null); break;
      case 'toggle-theme': toggleTheme(); break;
      case 'toggle-lang': setLang(state.lang === 'zh' ? 'en' : 'zh'); break;
      case 'close-modal': closeModal(); break;
      case 'close-overlay': closeOverlay(); break;
      case 'open-task': e.preventDefault(); await openTask(el.dataset.taskId); break;
      case 'open-project': {
        const id = el.dataset.projectId;
        state.board = { project: id, q: '', assignee: 'all' };
        navigate(`#/board?project=${encodeURIComponent(id)}`);
        break;
      }
      case 'new-task': await openNewTaskModal({ projectId: el.dataset.projectId || (state.board.project !== 'all' ? state.board.project : null), status: el.dataset.status || null }); break;
      case 'new-project': await openProjectModal(); break;
      case 'task-action': await handleTaskActionClick(el); break;
      case 'merge-preview': await delivery.preview(el.dataset.id); break;
      case 'open-run': await openRun(el.dataset.runId); break;
      case 'run-filter': state.runsFilter = el.dataset.filter || 'all'; await renderView({ silent: true, keepScroll: true }); break;
      case 'agent-setup': await openSetupModal(el.dataset.agentId); break;
      case 'agent-new': await openAgentModal(); break;
      case 'agent-edit': await openAgentModal(el.dataset.agentId); break;
      case 'agent-toggle': {
        const agentId = el.dataset.agentId;
        const enable = el.dataset.enabled === '1';
        const who = actorById(agentId)?.name || agentId;
        if (!enable && !confirm(t('agents.confirmDisable', { name: who }))) break;
        await api(`/api/agents/${encodeURIComponent(agentId)}`, { method: 'PATCH', body: { enabled: enable } });
        await refreshAll();
        toast(t(enable ? 'agents.enabledToast' : 'agents.disabledToast', { name: who }), 'success');
        break;
      }
      case 'agent-token-copy': {
        const text = document.getElementById('agent-token-text')?.textContent || '';
        if (text && await copyText(text)) toast(t('agents.tokenCopied'), 'success');
        break;
      }
      case 'toggle-wake': {
        const next = !(state.wake?.enabled !== false);
        const res = await api('/api/wake/config', { method: 'PATCH', body: { enabled: next } });
        state.wake = { ...(state.wake || {}), ...res };
        const panel = document.getElementById('prefs-wake');
        if (panel) panel.innerHTML = wakeSettingsHTML(agentList());
        await renderView({ silent: true, keepScroll: true });
        toast(t(res.enabled ? 'wake.onToast' : 'wake.offToast'), 'success');
        break;
      }
      case 'set-wake-config': {
        const key = el.dataset.key;
        const value = el.dataset.value;
        const patch = key === 'coordinator' ? { coordinator: value || '' } : key === 'agentWake' ? { agentWake: value === '1' } : null;
        if (!patch) break;
        const res = await api('/api/wake/config', { method: 'PATCH', body: patch });
        state.wake = { ...(state.wake || {}), ...res };
        const panel = document.getElementById('prefs-wake');
        if (panel) panel.innerHTML = wakeSettingsHTML(agentList());
        await renderView({ silent: true, keepScroll: true });
        toast(t('wake.settingsSaved'), 'success');
        break;
      }
      case 'claim-files': claimDialog(); break;
      case 'release-file':
        if(confirm(ui('确认对方已停止编辑？释放声明不会停止编辑进程。','Check editing has stopped. Release this claim?'))) {
          await api('/api/claims',{method:'POST',body:{action:'release',id:Number(el.dataset.id)}});
          await renderView({silent:true,keepScroll:true});
        }
        break;
      case 'stop-wake':
        if(confirm(el.dataset.status==='queued'?ui('取消本条排队？','Remove this queued wake?'):
          ui('停止这一批本地唤醒？已写入的文件不会回滚，外部会话可能仍在运行。','Stop this local batch? Writes remain and external sessions may continue.'))) {
          await api('/api/wake/stop',{method:'POST',body:{id:Number(el.dataset.id)}});
          toast(ui('已请求停止','Stop requested'),'info');
        }
        break;
      case 'wake-history': await showWakeHistory(el); break;
      case 'retry-wake': {
        if (!confirm(ui('请确认上次工作尚未完成。重新唤醒可能重复执行原指令，继续吗？','Check the previous result first. Retry may repeat the original work. Continue?'))) break;
        const button = el.closest('.wake-history').parentElement.querySelector('[data-action="wake-history"]');
        await api('/api/wake/retry',{method:'POST',body:{id:Number(el.dataset.id)}});
        await showWakeHistory(button);
        toast(ui('已重新排队','Queued again'),'success');
        break;
      }
      case 'more-convs': {
        const panel = el.closest('.wake-panel');
        const prev = state.wakeConversations;
        const data = await api('/api/wake/conversations?offset='+prev.length);
        state.wakeConversations = prev.concat(data.conversations);
        state.convEnd = data.conversations.length < 50;
        panel.outerHTML = wakeSettingsHTML(agentList());
        break;
      }
      case 'reset-wake-conv': {
        const res = await api('/api/wake/conversations/reset', { method: 'POST', body: { agentId: el.dataset.agentId, scope: el.dataset.scope } });
        state.convEnd = false;
        state.wakeConversations = res.conversations || [];
        const panel = document.getElementById('prefs-wake');
        if (panel) panel.innerHTML = wakeSettingsHTML(agentList());
        await renderView({ silent: true, keepScroll: true });
        toast(t('wake.windowReset'), 'success');
        break;
      }
      case 'board-project': setBoardProject(el.dataset.project); break;
      case 'choose-channel': await chooseChannel(el.dataset.channel); break;
      case 'insert-mention': insertMention(el.dataset.target, el.dataset.mention); break;
      case 'send-task-comment': await sendTaskComment(); break;
      case 'send-chat-message': await sendChatMessage(); break;
      case 'copy-task-link': await copyTaskLink(el.dataset.taskId || state.overlay?.id); break;
      case 'refresh-view': await renderView(); break;
      case 'retry-boot': await bootApp(); break;
      case 'edit-task': await openTaskEditModal(el.dataset.taskId || state.overlay?.id); break;
      default: break;
    }
  } catch (err) {
    console.error('[whalebridge] click action failed', action, err);
    toast(t('toast.actionFailed', { msg: err?.message || String(err) }), 'error');
  }
}

function handleDocumentKeydown(e) {
  if (e.key === 'Escape') {
    if (modalRoot.children.length > 0) { closeModal(); e.preventDefault(); return; }
    if (state.overlay) { closeOverlay(); e.preventDefault(); return; }
  }
  const ta = e.target;
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && ta && ta.matches && ta.matches('textarea[data-send]')) {
    e.preventDefault();
    const btn = document.querySelector(`[data-action="${ta.dataset.send}"]`);
    if (btn && !btn.disabled) btn.click();
  }
}

function handleDocumentInput(e) {
  const ta = e.target;
  if (!ta) return;
  if (ta.id === 'chat-composer-input') {
    state.chat.drafts[state.chat.channel] = ta.value;
    try { sessionStorage.setItem('wb-draft:'+state.chat.channel,ta.value); } catch {}
    autoGrowTextarea(ta);
  } else if (ta.id === 'task-composer-input') {
    autoGrowTextarea(ta);
  }
}

function cleanupDrag() {
  state.draggingTask = null;
  document.querySelectorAll('.task-card.dragging').forEach((x) => x.classList.remove('dragging'));
  document.querySelectorAll('.kanban-col.drop-ok, .kanban-col.drop-no').forEach((x) => x.classList.remove('drop-ok', 'drop-no'));
}

function handleDragStart(e) {
  const card = e.target instanceof Element ? e.target.closest('.task-card[draggable="true"]') : null;
  if (!card) return;
  state.draggingTask = card.dataset.taskId;
  card.classList.add('dragging');
  try { e.dataTransfer.effectAllowed = 'move'; e.dataTransfer.setData('text/plain', card.dataset.taskId); } catch { /* ignore */ }
}

function handleDragOver(e) {
  if (!state.draggingTask) return;
  const col = e.target instanceof Element ? e.target.closest('.kanban-col') : null;
  if (!col) return;
  const ok = col.dataset.status === 'backlog' || col.dataset.status === 'ready';
  col.classList.toggle('drop-ok', ok);
  col.classList.toggle('drop-no', !ok);
  e.preventDefault();
  try { e.dataTransfer.dropEffect = ok ? 'move' : 'none'; } catch { /* ignore */ }
}

function handleDragLeave(e) {
  const col = e.target instanceof Element ? e.target.closest('.kanban-col') : null;
  if (col && !col.contains(e.relatedTarget)) col.classList.remove('drop-ok', 'drop-no');
}

async function handleDrop(e) {
  if (!state.draggingTask) return;
  const col = e.target instanceof Element ? e.target.closest('.kanban-col') : null;
  if (!col) return;
  e.preventDefault();
  const taskId = state.draggingTask;
  const target = col.dataset.status;
  cleanupDrag();
  if (target === 'backlog' || target === 'ready') {
    const card = document.querySelector(`.task-card[data-task-id="${CSS.escape(taskId)}"]`);
    if (card && card.dataset.status === target) return;
    try {
      const res = await api(`/api/tasks/${encodeURIComponent(taskId)}/action`, { method: 'POST', body: { action: target } });
      state.overlayDetail = null;
      await refreshAll();
    } catch (err) { toast(t('toast.actionFailed', { msg: err.message }), 'error'); }
  } else {
    toast(t('board.dropNo'), 'info');
  }
}

/* ---------- boot ---------- */

async function bootApp() {
  state.token = localStorage.getItem(TOKEN_KEY);
  if (!state.token) { state.me = null; renderLogin(); return; }
  try {
    const who = await api('/api/auth/whoami');
    state.me = who.actor;
    await loadBootstrap();
    state.me = state.actors.find((a) => a.id === state.me.id) || state.me;
    state.bootMode = 'app';
    renderShell();
    connectSSE();
    await onRoute();
  } catch (err) {
    if (err.status === 401) { setToken(null); state.token = null; state.me = null; renderLogin(t('login.errorInvalid')); }
    else { state.me = null; renderFatal(err.network ? (state.lang === 'zh' ? '连不上本地鲸桥服务。' : 'Could not reach the local WhaleBridge service.') : err.message); }
  }
}

function init() {
  try {
    const u = new URL(location.href);
    const key = u.searchParams.get('key');
    if (key) { localStorage.setItem(TOKEN_KEY, key); u.searchParams.delete('key'); history.replaceState(null, '', u.pathname + u.search + u.hash); }
  } catch { /* ignore */ }
  try {
    state.theme = localStorage.getItem(THEME_KEY) || document.documentElement.dataset.theme || 'dark';
    if (state.theme !== 'light' && state.theme !== 'dark') state.theme = 'dark';
    document.documentElement.dataset.theme = state.theme;
    const savedLang = localStorage.getItem(LANG_KEY);
    state.lang = savedLang === 'en' || savedLang === 'zh' ? savedLang : ((navigator.language || '').toLowerCase().startsWith('en') ? 'en' : 'zh');
  } catch { state.lang = 'zh'; state.theme = 'dark'; }
  applyDocumentLang();
  document.addEventListener('click', handleDocumentClick);
  document.addEventListener('keydown', handleDocumentKeydown);
  document.addEventListener('input', handleDocumentInput);
  document.addEventListener('dragstart', handleDragStart);
  document.addEventListener('dragover', handleDragOver);
  document.addEventListener('dragleave', handleDragLeave);
  document.addEventListener('drop', (e) => { handleDrop(e).catch((err) => console.warn(err)); });
  document.addEventListener('dragend', cleanupDrag);
  window.addEventListener('hashchange', () => { onRoute().catch((err) => console.warn('[whalebridge] route failed', err)); });
  window.addEventListener('beforeunload', () => { try { state.sse?.close(); } catch { /* ignore */ } });
  window.__WB = { state };
  bootApp();
}

function fileKey(id) { return id==='chat-composer-input' ? state.chat.channel : 'task:'+state.overlay?.id; }
sharing.initSharing({ui,toast,key:fileKey,token:()=>state.token,title:channelDisplayTitle,
  visible:m=>m.taskId ? state.overlay?.id===m.taskId : !state.overlay && state.view==='chat' && state.chat.channel===m.channel,
  open:m=>{ if (state.modalOpen) closeModal(); if (m.taskId) openTask(m.taskId); else navigate('#/chat?channel='+encodeURIComponent(m.channel)); }
});
const teams=teamViews({state,ui,api,agentList,actorById,avatar,agentOptions,workflowName,openModal,closeModal,wireModalForm,toast,renderView});
const delivery=deliveryViews({ui,actorById,fmtDateTime,api,openModal,closeModal,wireModalForm,refreshAll,toast});
const workspace=workspaceViews({state,ui,api,openModal,closeModal,wireModalForm,renderView,toast,agentList,actorById,avatar,fmtDateTime,openNewTaskModal,navigate});
init();

function ui(zh, en) { return state.lang === 'zh' ? zh : en; }

function settingsButton() {
  const label = ui('设置', 'Settings');
  return `<button type="button" class="theme-toggle settings-button" data-action="settings" title="${label}" aria-label="${label}">⚙</button>`;
}

async function cropAvatar(file) {
  if (!/^image\/(jpeg|webp|png)$/.test(file.type) || file.size > 8 * 1024 * 1024)
    throw Error(ui('请选择 8 MB 以内的 JPG、PNG 或 WebP 图片','Choose a JPG, PNG or WebP up to 8 MB'));
  const bitmap = await createImageBitmap(file);
  const side = Math.min(bitmap.width, bitmap.height);
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = 160;
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0,0,160,160);
  ctx.drawImage(bitmap, (bitmap.width-side)/2, (bitmap.height-side)/2, side, side, 0,0,160,160);
  bitmap.close();
  return canvas.toDataURL('image/jpeg', 0.86);
}

function openSettings() {
  const people = [state.me, ...agentList()];
  const modal = openModal({
    title: ui('设置','Settings'),
    subtitle: ui('成员资料在工作台共享，外观和语言保存在此浏览器。','Profiles are shared. Appearance and language apply to this browser.'),
    body: `<div class="prefs">
      <div class="prefs-people">${people.map(a => `<button type="button" data-person="${a.id}">${avatar(a,'sm')}<span>${escapeHtml(a.name)}</span></button>`).join('')}</div>
      <div class="prefs-photo"><div id="portrait"></div>
        <button class="btn btn-soft btn-sm" type="button" id="upload-photo">${ui('上传头像','Upload photo')}</button>
        <input hidden type="file" accept="image/png,image/jpeg,image/webp" id="photo-file">
        <button type="button" class="btn btn-ghost btn-sm" id="clear-photo">${ui('移除头像','Remove photo')}</button>
      </div>
      <div class="prefs-row"><label>${ui('昵称','Nickname')}<input class="input" id="nickname" autocomplete="off" maxlength="40"></label>
        <label>${ui('专属颜色','Color')}<input id="tint" type="color"></label></div>
      <small id="fixed-id"></small>
      <div class="prefs-row"><label>${ui('外观','Appearance')}<select class="input" id="appearance"><option value="dark">${ui('深色','Dark')}</option><option value="light">${ui('浅色','Light')}</option></select></label>
        <label>${ui('语言','Language')}<select class="input" id="language"><option value="zh">简体中文</option><option value="en">English</option></select></label></div>
      <label>${ui('桌面通知 · 仅本浏览器，需保持页面打开','Desktop alerts · keep this tab open')}<select class="input" id="desktop-alerts">
        <option value="off">${ui('关闭','Off')}</option><option value="mentions">${ui('提及我和待验收','Mentions and approvals')}</option><option value="all">${ui('全部成员消息和待验收','All member messages and approvals')}</option>
      </select></label>
      <details><summary>${ui('唤醒与值守 · 即时生效','Wake and routing · applies immediately')}</summary><div id="prefs-wake">${wakeSettingsHTML(agentList())}</div></details>
      <div class="form-error" role="alert"></div></div>`,
    footer: `<button type="button" class="btn btn-ghost" id="restore-profile">${ui('恢复默认资料','Reset profile')}</button><button class="btn btn-primary" type="submit">${ui('保存设置','Save settings')}</button>`
  });
  const get = id => modal.querySelector('#'+id);
  const name = get('nickname'), tint = get('tint'), file = get('photo-file');
  const save = modal.querySelector('[type=submit]');
  const error = modal.querySelector('.form-error');
  let person, image, pending = 0;
  get('appearance').value = state.theme;
  get('language').value = state.lang;
  get('desktop-alerts').value=sharing.notificationMode();
  function preview() {
    const src = image ?? state.avatars[person.id];
    get('portrait').innerHTML = src ? `<img class="portrait" alt="" src="${escapeHtml(src)}">` :
      avatar({ ...person, id: '', color: tint.value, glyph: name.value === person.name ? person.glyph : [...name.value][0] || '?' }, 'xl');
  }
  function select(a) {
    person = a;
    pending++;
    save.disabled = false;
    image = undefined;
    file.value = error.textContent = '';
    name.value = a.name;
    tint.value = a.color;
    get('fixed-id').textContent = ui('固定标识 ','Fixed identity ') + a.handle + ' · @' + a.id + ui('　每次保存一位成员',' · Save one member at a time');
    for (const b of modal.querySelectorAll('[data-person]')) b.setAttribute('aria-pressed', b.dataset.person === a.id);
    preview();
  }
  for (const b of modal.querySelectorAll('[data-person]')) b.onclick = () => {
    if (b.dataset.person === person.id) return;
    if ((name.value !== person.name || tint.value !== person.color || image !== undefined) &&
        !confirm(ui('切换成员会放弃当前资料修改，继续吗？','Discard unsaved profile changes?'))) return;
    select(people.find(a => a.id === b.dataset.person));
  };
  select(people[0]);
  name.oninput = tint.oninput = preview;
  get('upload-photo').onclick = () => file.click();
  get('clear-photo').onclick = () => { pending++; save.disabled = false; image = ''; file.value = ''; preview(); };
  file.onchange = async () => {
    if (!file.files.length) return;
    const key = ++pending;
    save.disabled = true;
    error.textContent = '';
    try {
      const result = await cropAvatar(file.files[0]);
      if (key === pending) { image = result; preview(); }
    } catch (err) { if (key === pending) error.textContent = err.message; }
    finally { if (key === pending) save.disabled = false; }
  };
  async function persist(reset) {
    if (!reset && get('desktop-alerts').value!==sharing.notificationMode()) await sharing.enableNotifications(get('desktop-alerts').value);
    const lang = get('language').value, theme = get('appearance').value;
    if (reset || name.value !== person.name || tint.value !== person.color || image !== undefined)
      await api('/api/profiles/' + person.id, {method:'PATCH', body:{reset, name:name.value, color:tint.value, image}});
    await loadBootstrap();
    if (!reset && theme !== state.theme) toggleTheme();
    setLang(reset ? state.lang : lang);
    toast(ui('设置已保存','Settings saved'),'success');
  }
  get('restore-profile').onclick = async () => {
    if (confirm(ui('恢复这位成员的默认昵称、颜色和头像？','Reset this member’s name, color and photo?')))
      try { await persist(true); } catch (err) { error.textContent = err.message; }
  };
  wireModalForm(modal.querySelector('form'), () => persist(false));
}

function jobLabel(a) {
  const job = state.agentJobs?.find(j => j.id === a.id);
  if (!state.live) return ui('同步中','Syncing');
  if (job?.status === 'waiting') return ui('等待回复','Awaiting reply');
  if (!job) return ui('空闲','Idle');
  if (job.status === 'queued') return ui('排队中','Queued');
  return job.role === 'coordinator' ? ui('调度中','Routing') : ui('执行中','Running');
}
function jobStrip() {
  return agentList().map(a => `<span>${avatar(a,'xs')}${escapeHtml(a.name)} · ${jobLabel(a)}</span>`).join('');
}
function quoteHTML(m, cancel = false) {
  if (!m) return '';
  return `<div class="reply-quote"><span><b>${escapeHtml(actorById(m.authorId).name)}</b>　${escapeHtml(truncateText(m.body,180))}</span>${cancel ? `<button type="button" class="btn btn-ghost btn-sm" data-action="cancel-reply" aria-label="${t('common.close')}">×</button>` : ''}</div>`;
}
function setReply(message) {
  state.chat.replies[state.chat.channel] = message;
  const bar = document.getElementById('reply-preview');
  if (bar) bar.innerHTML = quoteHTML(message, true);
  document.getElementById('chat-composer-input')?.focus();
}

function durationLabel(ms) {
  const s=Math.max(0,Math.floor(ms/1000));
  return Math.floor(s/60)+'m '+String(s%60).padStart(2,'0')+'s';
}

function commandCenter(model) {
  const {active,recent,claims}=model;
  const status={queued:ui('排队','Queued'),running:ui('运行中','Running'),dispatched:ui('等待回帖','Awaiting reply'),
    interrupted:ui('中断','Interrupted'),cancelled:ui('已停止','Stopped'),failed:ui('失败','Failed'),
    no_reply:ui('未回帖','No reply'),skipped:ui('已跳过','Skipped'),done:ui('已结束','Finished')};
  const cards=agentList().map(a=>{
    const jobs=active.filter(j=>j.agentId===a.id);
    const assigned=model.assignments.filter(t=>t.agentId===a.id).map(t=>`<button type="button" class="ops-task" data-action="open-task" data-task-id="${escapeHtml(t.taskId)}">
      <b>${escapeHtml(t.taskId)} · ${t.role==='review'?ui('待评审','Review'):ui('负责实施','Implement')} · ${t.progress||0}%</b>
      <span>${escapeHtml(t.title)}</span>${fileWarnings(t)}<small>${escapeHtml(t.workspace||'')}</small></button>`).join('');
    const last=recent.find(j=>j.agentId===a.id);
    const pending=jobs.filter(j=>j.status==='queued').length;
    const work=jobs.map(j=>{
      const start=Date.parse(j.startedAt||j.createdAt);
      const name=j.taskId ? j.taskId+' · '+(j.title||'') : channelDisplayTitle(j.channel);
      const label=j.role==='meeting'?ui('会议','Meeting'):j.role==='review'?ui('评审','Review'):j.role==='implement'?ui('实施','Implement'):j.role==='coordinator'?ui('值守','Routing'):ui('消息','Message');
      return `<div class="ops-job">
        <div><b>${escapeHtml(name)}</b><small>${label} · ${status[j.status]} · <time data-since="${start}">${durationLabel(Date.now()-start)}</time></small>
        <small>${escapeHtml(j.workspace||'')}</small></div>
        ${j.status==='dispatched'?'':`<button type="button" class="agent-link-btn" data-action="stop-wake" data-id="${j.id}" data-status="${j.status}">${j.status==='queued'?ui('取消排队','Dequeue'):ui('停止','Stop')}</button>`}
      </div>`;
    }).join('');
    const lastFail=recent.find(j=>j.agentId===a.id && ['failed','no_reply','interrupted'].includes(j.status));
    return `<article class="ops-card" style="--agent:${a.color}">
      <div class="ops-line">${avatar(a,'sm')}<b>${escapeHtml(a.name)}</b><small>${ui('排队','Queued')} ${pending}</small></div>
      ${assigned}${work||`<div class="ops-idle">${ui('当前无唤醒任务','No active wake')}</div>`}
      <small>${ui('最近活动','Last seen')} · ${a.lastSeenAt?escapeHtml(timeAgo(a.lastSeenAt)):'—'}</small>
      ${last?`<small>${ui('最近唤醒','Last wake')} #${last.id} · ${status[last.status]||'—'} · ${escapeHtml(channelDisplayTitle(last.channel))}</small>`:''}
      ${lastFail?`<details><summary>${ui('最近异常','Last issue')} · #${lastFail.id} ${status[lastFail.status]}</summary><p>${escapeHtml(lastFail.detail||'—')}</p></details>`:''}
    </article>`;
  }).join('');
  const files=claims.map(c=>{
    const p=state.projects.find(x=>x.id===c.projectId);
    return `<div class="ops-line claim-row"><b>${escapeHtml(c.path)}</b><span>${escapeHtml(c.taskId||p?.name||'WhaleBridge')}</span>
      <span>${escapeHtml(actorById(c.actorId).name)}</span><small data-until="${c.expiresAt}">${durationLabel(c.expiresAt-Date.now())}</small>
      <button type="button" class="agent-link-btn" data-action="release-file" data-id="${c.id}">${ui('释放','Release')}</button></div>`;
  }).join('');
  return `<section id="command-center" class="card card-pad">
    <div class="section-head"><h2 class="section-title">${icon('flow',17)}${ui('Agent 指挥中心','Agent command center')}</h2>
      <span class="section-note">${ui('执行中','Running')} ${active.filter(j=>j.status==='running').length} · ${ui('等待回帖','Awaiting reply')} ${active.filter(j=>j.status==='dispatched').length}</span></div>
    <div class="ops-grid">${cards}</div>
    <div class="ops-line"><b>${ui('文件编辑协调','File coordination')} · ${claims.length}</b><button type="button" class="btn btn-soft btn-sm" data-action="claim-files">${ui('登记文件','Claim files')}</button></div>
    <small>${ui('协作声明有效期 30 分钟，不会阻止外部编辑器写入。','Claims last 30 minutes. External editors can still write.')}</small>
    ${files}
    <div class="ops-recent"><button type="button" class="agent-link-btn" data-action="wake-history">${ui('查看 / 刷新最近 25 次唤醒','View / refresh last 25 wakes')}</button><div class="wake-history"></div></div>
  </section>`;
}

function claimDialog() {
  const modal=openModal({title:ui('登记我正在编辑的文件','Claim files for myself'),
    body:`<div class="prefs"><select class="input" id="claim-project"><option value="">WhaleBridge</option>
      ${state.projects.map(p=>`<option value="${escapeHtml(p.id)}">${escapeHtml(p.name)}</option>`).join('')}</select>
      <label>${ui('相对路径，每行一个文件','Relative paths, one per line')}<textarea class="input" id="claim-paths" rows="4" placeholder="src/app.mjs"></textarea></label>
      <div class="form-error" role="alert"></div></div>`,
    footer:`<button type="submit" class="btn btn-primary">${ui('登记 / 续期','Claim / renew')}</button>`});
  wireModalForm(modal.querySelector('form'),async()=>{
    const paths=modal.querySelector('#claim-paths').value.split('\n').map(p=>p.trim()).filter(Boolean);
    const res=await api('/api/claims',{method:'POST',body:{action:'claim',projectId:modal.querySelector('#claim-project').value||undefined,paths}});
    if(!res.ok) throw Error(res.conflicts.map(c=>c.path+' · '+actorById(c.actorId).name+' '+ui('正在编辑','editing')).join(' / '));
    closeModal();
    await renderView({silent:true,keepScroll:true});
  });
}
setInterval(()=>{
  if (state.view!=='agents'||document.hidden||!state.me) return;
  const now=Date.now();
  document.querySelectorAll('#command-center [data-since]').forEach(el=>el.textContent=durationLabel(now-Number(el.dataset.since)));
  let expired=false;
  document.querySelectorAll('#command-center [data-until]').forEach(el=>{
    el.textContent=durationLabel(Number(el.dataset.until)-now);
    if(Number(el.dataset.until)<=now) expired=true;
  });
  if (expired && now-(state.lastExpiryRefresh||0)>10000) {
    state.lastExpiryRefresh=now;
    renderView({silent:true,keepScroll:true});
  }
},1000);
