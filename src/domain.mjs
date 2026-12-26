import { attachmentStore, decodeFiles } from './attachments.mjs';
import {createTeams} from './teams.mjs';
import {createChecks} from './checks.mjs';
import {planning} from './plan.mjs';
import {createTree,releaseTree,verifyTree,preview,merge} from './worktrees.mjs';
import {createClaims} from './claims.mjs';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';

import { HubError } from './errors.mjs';
export { HubError };
import { ADAPTER_LIST, getAdapter } from './adapters/index.mjs';

export const TASK_STATUSES = ['backlog', 'ready', 'in_progress', 'review', 'done'];
export const TASK_STATUS_LABELS = {
  backlog: '待整理', ready: '可开工', in_progress: '进行中', review: '评审中', done: '已完成',
};
export const PRIORITIES = ['low', 'medium', 'high', 'urgent'];
export const PRIORITY_LABELS = { low: '低', medium: '中', high: '高', urgent: '紧急' };
export const RUN_STATUS_LABELS = {
  running: '进行中', awaiting_human: '待用户验收', completed: '已完成', cancelled: '已撤回',
};

const iso = () => new Date().toISOString();

function parseJson(value, fallback) {
  try {
    const parsed = JSON.parse(value);
    return parsed ?? fallback;
  } catch {
    return fallback;
  }
}

function truncate(value, max = 80) {
  const s = String(value ?? '').replace(/\s+/g, ' ').trim();
  return s.length > max ? s.slice(0, max - 1) + '…' : s;
}

function text(value, field, { max = 8000, required = false, fallback = '' } = {}) {
  if (value === undefined || value === null) {
    if (required) throw new HubError(`${field} 不能为空。`, 400, 'validation_error');
    return fallback;
  }
  if (typeof value !== 'string') throw new HubError(`${field} 需要是文本。`, 400, 'validation_error');
  const trimmed = value.trim();
  if (required && !trimmed) throw new HubError(`${field} 不能为空。`, 400, 'validation_error');
  if (trimmed.length > max) throw new HubError(`${field} 太长了（最多 ${max} 个字符）。`, 400, 'validation_error');
  return trimmed;
}

function normalizeLabels(value) {
  if (value === undefined || value === null) return [];
  let list;
  if (Array.isArray(value)) list = value;
  else if (typeof value === 'string') list = value.split(/[,，]/);
  else throw new HubError('labels 需要是字符串数组或逗号分隔的文本。', 400, 'validation_error');
  const out = [];
  for (const item of list) {
    const tag = String(item).trim().replace(/^#/, '');
    if (!tag) continue;
    if (tag.length > 24) throw new HubError('单个标签最多 24 个字符。', 400, 'validation_error');
    if (!out.includes(tag)) out.push(tag);
  }
  if (out.length > 8) throw new HubError('一个任务最多 8 个标签。', 400, 'validation_error');
  return out;
}

function dateOnly(value) {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    throw new HubError('dueDate 需要是 YYYY-MM-DD 格式。', 400, 'validation_error');
  }
  return value;
}

export function createDomain(db, { projectRoot = null, dataDir, onMention = null } = {}) {
  const attachments = attachmentStore(db);
  const emitter = new EventEmitter();
  emitter.setMaxListeners(100);
  let pendingEvents = null;
  const emit = event => pendingEvents ? pendingEvents.push(event) : emitter.emit('change', event);
  const teams=createTeams(db,emit);
  const checks=createChecks(db,emit);
  const plans=planning(db,projectRoot,emit);
  const claims=createClaims(db,projectRoot,emit);
  let workflowHook = null, workspace;

  // Publish transitions only after the task, run, messages and wake job commit together.
  function transition(fn) {
    return (...args) => {
      db.exec('BEGIN IMMEDIATE');
      const events = [];
      pendingEvents = events;
      let result;
      try {
        result = fn(...args);
        db.exec('COMMIT');
      } catch (err) {
        db.exec('ROLLBACK');
        throw err;
      } finally {
        pendingEvents = null;
      }
      for (const event of events) emit(event);
      return result;
    };
  }

  function handoffStep(actor, runId, message) {
    const step = findInProgressStep(runId);
    if (step?.kind === 'agent') workflowHook?.(actor, message, step);
  }
  let mentionHook = typeof onMention === 'function' ? onMention : null;

  // ---------- lookups / serializers ----------

  const actorRow = (id) => (id ? db.prepare('SELECT * FROM agents WHERE id = ?').get(id) : undefined);
  const projectRow = (id) => (id ? db.prepare('SELECT * FROM projects WHERE id = ?').get(id) : undefined);
  const taskRow = (id) => (id ? db.prepare('SELECT * FROM tasks WHERE id = ?').get(id) : undefined);
  const runRow = (id) => (id ? db.prepare('SELECT * FROM runs WHERE id = ?').get(id) : undefined);

  function actorOut(row, { includePresence = true } = {}) {
    if (!row) return null;
    if (row.kind === 'system') {
      return { id: row.id, name: row.name, handle: row.handle, kind: row.kind, role: row.role, description: row.description, color: row.color, glyph: row.glyph, capabilities: parseJson(row.capabilities, []), online: false, lastSeenAt: null };
    }
    const out = {
      id: row.id, name: row.name, handle: row.handle, kind: row.kind, role: row.role,
      description: row.description, color: row.color, glyph: row.glyph,
      capabilities: parseJson(row.capabilities, []),
    };
    if (includePresence) {
      const seen = row.last_seen_at ? Date.parse(row.last_seen_at) : 0;
      out.lastSeenAt = row.last_seen_at || null;
      out.lastSeenVia = row.last_seen_via || null;
      out.online = row.kind === 'human' ? true : Boolean(seen && Date.now() - seen < 15 * 60 * 1000);
    }
    if (row.kind === 'agent') {
      out.runtime = row.runtime || row.id;
      out.enabled = row.enabled !== 0;
      out.settings = parseJson(row.settings, {});
    }
    return out;
  }

  function resolveActorRef(value) {
    if (!value) return null;
    const raw = String(value).trim();
    if (!raw) return null;
    const row = db.prepare('SELECT * FROM agents WHERE id = ? OR lower(handle) = lower(?) OR lower(name) = lower(?)').get(raw, raw.startsWith('@') ? raw : '@' + raw, raw);
    return row || null;
  }

  function requireAgentRef(value, field, { optional = false } = {}) {
    if (value === null || value === undefined || value === '') {
      if (optional) return null;
      throw new HubError(`${field} 不能为空。`, 400, 'validation_error');
    }
    const row = resolveActorRef(value);
    if (!row || row.kind !== 'agent') throw new HubError(`${field} 必须是平台里的 Agent 成员。`, 400, 'validation_error');
    if (row.enabled === 0) throw new HubError(`${field} 指向的成员已停用，请先启用或换一位。`, 400, 'validation_error');
    return row.id;
  }

  function requireHuman(actor) {
    if (!actor || actor.kind !== 'human') throw new HubError('这件事只能由用户来做。', 403, 'human_only');
  }

  function requireAgent(actor) {
    if (!actor || actor.kind !== 'agent') throw new HubError('这件事只能由 Agent 来做。', 403, 'agent_only');
  }

  function projectBrief(row) {
    if (!row) return null;
    return { id: row.id, key: row.key, name: row.name, color: row.color, repoPath: row.repo_path || null };
  }

  function runOut(row, { includeTask = true, logs=false } = {}) {
    if (!row) return null;
    const steps = db.prepare('SELECT * FROM run_steps WHERE run_id = ? ORDER BY position ASC').all(row.id).map((s) => ({
      id: s.id, position: s.position, key: s.key, name: s.name, kind: s.kind,
      assigneeId: s.assignee || null, assignee: s.assignee ? actorOut(actorRow(s.assignee)) : null,
      status: s.status, summary: s.summary || '', verdict: s.verdict || null, startedAt: s.started_at, finishedAt: s.finished_at,
    }));
    const current = [...steps].reverse().find((s) => s.status === 'in_progress')
      || steps.find((s) => s.status === 'pending') || steps[steps.length - 1] || null;
    const trow = includeTask ? taskRow(row.task_id) : null;
    const prow = projectRow(row.project_id);
    return {
      id: row.id, taskId: row.task_id, projectId: row.project_id, workflowId: row.workflow_id,
      workflowName: row.workflow_name, status: row.status, statusLabel: RUN_STATUS_LABELS[row.status] || row.status,
      checks:parseJson(row.checks,[]), evidence:row.checks?checks.history(row.id,logs):[],
      team:parseJson(row.team_snapshot,null),
      metered:Boolean(db.prepare('SELECT 1 FROM team_usage WHERE run_id=? LIMIT 1').get(row.id)),
      usage:db.prepare('SELECT agent_id agentId,step_id stepId,model,source,tokens_in tokensIn,tokens_out tokensOut FROM team_usage WHERE run_id=? ORDER BY rowid').all(row.id),
      isolation:parseJson(row.isolation,null), submittedSha:row.submitted_sha, mergedSha:row.merged_sha,
      branch: row.branch || null, worktreePath: row.worktree_path || null,
      summary: row.summary || '', handoff: row.handoff || '',
      tokensIn: row.tokens_in, tokensOut: row.tokens_out, tokensTotal: row.tokens_in + row.tokens_out,
      createdBy: actorOut(actorRow(row.created_by)), createdAt: row.created_at, startedAt: row.started_at,
      updatedAt: row.updated_at, finishedAt: row.finished_at || null,
      durationMs: row.started_at ? Math.max(0, Date.parse(row.finished_at || iso()) - Date.parse(row.started_at)) : null,
      steps, currentStep: current,
      task: trow ? { id: trow.id, title: trow.title, status: trow.status, priority: trow.priority, projectId: trow.project_id } : undefined,
      project: projectBrief(prow),
    };
  }

  function nextAction(row, run) {
    const step=run?.steps.find(s=>s.status==='in_progress');
    const round=run?.steps.filter(s=>s.key==='implement').length || 0;
    const state={round,stepId:step?.id??null,owner:'human',action:'dispatch'};
    if (row.status==='done') return {...state,owner:null,action:'done'};
    if (row.status==='backlog') return {...state,action:'plan'};
    if (row.status==='ready') return state;
    if (!step || (step.kind==='agent' && !step.assigneeId))
      return {...state,action:step?.key==='review'?'missingReviewer':'checkRun'};
    return {...state,owner:step.assigneeId||'human',action:step.key,
      files:step.assigneeId?claims.alerts(row.id,step.assigneeId):[]};
  }

  // Step position isn't chronological for a preallocated human gate.
  function handoffHistory(id) {
    const rows=db.prepare(`SELECT s.*,r.handoff,r.id AS runId,
      (SELECT count(*) FROM run_steps i WHERE i.run_id=s.run_id AND i.key='implement'
        AND i.position<=s.position) AS round
      FROM run_steps s JOIN runs r ON r.id=s.run_id
      WHERE r.task_id=? AND s.status='done' AND s.key IN ('implement','review','human_gate')
      ORDER BY r.rowid DESC,s.finished_at DESC,s.id DESC`).all(id);
    // Pair each human decision with the corresponding passing review, even on tied timestamps.
    const passed=new Map();
    for(const s of rows.filter(s=>s.key==='review' && s.verdict==='pass').sort((a,b)=>a.id-b.id)){
      if(!passed.has(s.runId)) passed.set(s.runId,[]);
      passed.get(s.runId).push(s.round);
    }
    for(const s of rows.filter(s=>s.key==='human_gate').sort((a,b)=>a.id-b.id))
      s.round=passed.get(s.runId)?.shift()??s.round;
    const order={implement:1,review:2,human_gate:3};
    rows.sort((a,b)=>a.runId===b.runId ? b.round-a.round || order[b.key]-order[a.key] : 0);
    const seen=new Set();
    return rows.map(s=>{
      let delivery=parseJson(s.delivery,null);
      if(s.key==='implement' && !seen.has(s.runId)){
        if(!delivery && s.handoff) delivery={handoff:s.handoff};
        seen.add(s.runId);
      }
      return {runId:s.runId,round:s.round,stepId:s.id,by:s.assignee||'human',at:s.finished_at,
        kind:s.key,summary:s.summary,verdict:s.verdict,delivery};
    });
  }
  function checkStep(step,input) {
    if (input.stepId!==undefined && input.stepId!==step?.id)
      throw new HubError('任务轮次已变化，请刷新任务并核对交接卡。',409,'stale_step');
  }

  function checkedSubmission(step,input) {
    // Older tool schemas only allow summary. Support a separate first line for those clients.
    const header=typeof input.summary==='string' && /^WB-STEP (\d+)\r?\n/.exec(input.summary);
    if(header && input.stepId===undefined)
      input={...input,stepId:Number(header[1]),summary:input.summary.slice(header[0].length)};
    checkStep(step,input);
    if(input.stepId===undefined && db.prepare(`SELECT 1 FROM run_steps s JOIN runs r ON r.id=s.run_id
      WHERE r.task_id=(SELECT task_id FROM runs WHERE id=?) AND s.key=? AND s.assignee=?
      AND s.id<>? AND s.started_at IS NOT NULL LIMIT 1`).get(step.run_id,step.key,step.assignee,step.id))
      throw new HubError('任务曾退回或重派，请用 get_task 核对 task.next.stepId 并传入 stepId。旧工具可在 summary 首行单独写 WB-STEP 加空格和步骤编号。',409,'step_required');
    return input;
  }

  function taskOut(row) {
    if (!row) return null;
    const p = projectRow(row.project_id);
    const activeRun = row.active_run_id ? runOut(runRow(row.active_run_id), { includeTask: false }) : null;
    const commentCount = db.prepare(`SELECT COUNT(*) AS c FROM messages WHERE channel = ? AND kind = 'message'`).get('task:' + row.id).c;
    const lastMsg = db.prepare(`SELECT created_at FROM messages WHERE channel = ? ORDER BY id DESC LIMIT 1`).get('task:' + row.id);
    return {
      id: row.id, seq: row.seq, projectId: row.project_id, title: row.title,
      description: row.description || '', acceptance: row.acceptance || '',
      status: row.status, statusLabel: TASK_STATUS_LABELS[row.status] || row.status,
      priority: row.priority, priorityLabel: PRIORITY_LABELS[row.priority] || row.priority,
      assigneeId: row.assignee || null, assignee: row.assignee ? actorOut(actorRow(row.assignee)) : null,
      reviewerId: row.reviewer || null, reviewer: row.reviewer ? actorOut(actorRow(row.reviewer)) : null,
      labels: parseJson(row.labels, []), progress: row.progress, dueDate: row.due_date || null,
      createdBy: row.created_by, createdAt: row.created_at, updatedAt: row.updated_at,
      startedAt: row.started_at || null, completedAt: row.completed_at || null,
      activeRunId: row.active_run_id || null, activeRun,
      ...plans.describe(row),
      next: nextAction(row,activeRun), commentCount, lastMessageAt: lastMsg?.created_at || null,
      project: p ? { id: p.id, key: p.key, name: p.name, color: p.color } : null,
    };
  }

  function messageOut(row) {
    if (!row) return null;
    const a = actorRow(row.author_id);
    const quote = row.reply_to && db.prepare('SELECT id, author_id AS authorId, substr(body,1,180) AS body FROM messages WHERE id=? AND channel=?').get(row.reply_to, row.channel);
    return {
      id: row.id, channel: row.channel, authorId: row.author_id, author: actorOut(a), attachments:attachments.list(row.id), replyTo: quote || null,
      kind: row.kind, body: row.body, mentions: parseJson(row.mentions, []),
      taskId: row.task_id || null, createdAt: row.created_at,
    };
  }

  function activityOut(row) {
    return {
      id: row.id, type: row.type, actorId: row.actor_id || null,
      actor: row.actor_id ? actorOut(actorRow(row.actor_id)) : null,
      projectId: row.project_id || null, taskId: row.task_id || null, runId: row.run_id || null,
      messageId: row.message_id || null, summary: row.summary, createdAt: row.created_at,
    };
  }

  function addActivity(type, fields) {
    const createdAt = iso();
    const info = db.prepare(`
      INSERT INTO activities (type, actor_id, project_id, task_id, run_id, message_id, summary, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(type, fields.actorId || null, fields.projectId || null, fields.taskId || null, fields.runId || null, fields.messageId || null, fields.summary, createdAt);
    const out = activityOut(db.prepare('SELECT * FROM activities WHERE id = ?').get(info.lastInsertRowid));
    emit({ type: 'activity.created', activity: out });
    return out;
  }

  // ---------- channels & messages ----------

  function parseChannel(channel) {
    const raw = String(channel ?? '').trim();
    if (!raw) throw new HubError('channel 不能为空。可用：lobby、project:<项目 id>、task:<任务 id>。', 400, 'validation_error');
    if (raw === 'lobby' || raw === '#lobby' || raw === '大厅' || raw === '协作大厅') {
      return { channel: 'lobby', kind: 'lobby', title: '协作大厅', projectId: null, taskId: null, color: '#59d6e6' };
    }
    let m = /^project:([A-Za-z0-9_-]+)$/.exec(raw);
    if (m) {
      const p = projectRow(m[1]);
      if (!p) throw new HubError(`找不到项目「${m[1]}」。`, 404, 'not_found');
      return { channel: `project:${p.id}`, kind: 'project', title: p.name, projectId: p.id, taskId: null, color: p.color };
    }
    m = /^task:([A-Za-z0-9_-]+)$/.exec(raw);
    if (m) {
      const t = taskRow(m[1]);
      if (!t) throw new HubError(`找不到任务「${m[1]}」。`, 404, 'not_found');
      return { channel: `task:${t.id}`, kind: 'task', title: t.title, projectId: t.project_id, taskId: t.id, color: '#a7c7ff' };
    }
    throw new HubError('channel 格式不对。可用：lobby、project:<项目 id>、task:<任务 id>。', 400, 'validation_error');
  }

  function resolveMentionIds(body, explicit) {
    const all = db.prepare('SELECT id, name, handle, kind, enabled FROM agents').all();
    const actors = all.filter((a) => a.kind === 'human' || (a.kind === 'agent' && a.enabled !== 0));
    const ids = new Set();
    if (Array.isArray(explicit)) {
      for (const item of explicit) {
        const found = actors.find((a) => a.id.toLowerCase() === String(item).toLowerCase()
          || a.handle.slice(1).toLowerCase() === String(item).replace(/^@/, '').toLowerCase());
        if (!found) throw new HubError(`mentions 里的「${item}」不是可用成员。可用 id：${actors.map((a) => a.id).join(' / ')}。`, 400, 'validation_error');
        ids.add(found.id);
      }
    } else if (explicit !== undefined && explicit !== null) {
      throw new HubError('mentions 需要是成员 id 的数组。', 400, 'validation_error');
    }
    for (const m of String(body).matchAll(/@([\p{L}\p{N}_-]+)/gu)) {
      const word = m[1].toLowerCase();
      const found = actors.find((a) => a.id === word || a.handle.slice(1).toLowerCase() === word || a.name.toLowerCase() === word);
      if (found) ids.add(found.id);
    }
    return [...ids];
  }

  function insertMessage({ channel, authorId, kind = 'message', body, mentions = [], taskId = null, replyTo = null, files = [] }) {
    const createdAt = iso();
    const info = db.prepare(`
      INSERT INTO messages (channel, author_id, kind, body, mentions, task_id, created_at, reply_to)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(channel, authorId, kind, body, JSON.stringify(mentions), taskId, createdAt, replyTo);
    attachments.save(info.lastInsertRowid,files);
    const out = messageOut(db.prepare('SELECT * FROM messages WHERE id = ?').get(info.lastInsertRowid));
    emit({ type: 'message.created', channel, message: out });
    return out;
  }

  function systemMessage(channel, body, { mentions = [], taskId = null } = {}) {
    return insertMessage({ channel, authorId: 'system', kind: 'system', body, mentions, taskId });
  }

  const postMessage = transition(postMessageImpl);
  function postMessageImpl(actor, { channel, body, mentions, replyTo = null, attachments:items } = {}) {
    const files = decodeFiles(items);
    if (files.length && !body?.trim?.()) body = '📎 附件 × ' + files.length;
    if (!actor || actor.kind === 'system') throw new HubError('需要成员身份才能发言。', 401, 'unauthorized');
    const info = parseChannel(channel);
    const clean = text(body, '消息正文', { max: 8000, required: true });
    if(actor.kind==='agent' && db.prepare("SELECT 1 FROM meetings WHERE status='running' AND instr(?,turn_key)>0 LIMIT 1").get(clean))
      throw new HubError('会议邀请不能发到普通频道，请使用会议专用入口。',400);
    const mentionIds = resolveMentionIds(clean, mentions);
    if (replyTo !== null && (!Number.isSafeInteger(replyTo) || !db.prepare("SELECT 1 FROM messages WHERE id=? AND channel=? AND kind='message'").get(replyTo, info.channel))) {
      throw new HubError('只能引用当前频道的有效消息', 400, 'validation_error');
    }
    const msg = insertMessage({ files, replyTo, channel: info.channel, authorId: actor.id, body: clean, mentions: mentionIds, taskId: info.taskId });
    if (info.taskId) {
      db.prepare('UPDATE tasks SET updated_at = ? WHERE id = ?').run(iso(), info.taskId);
      emit({ type: 'task.updated', taskId: info.taskId, projectId: info.projectId });
    }
    const where = info.kind === 'task' ? `任务「${truncate(info.title, 24)}」` : `#${info.title}`;
    addActivity('message', {
      actorId: actor.id, projectId: info.projectId, taskId: info.taskId, messageId: msg.id,
      summary: `${actor.name} 在${where}留言：${truncate(clean, 72)}`,
    });
    if (msg.kind === 'message' && mentionHook && (actor.kind === 'human' || actor.kind === 'agent')) {
      try {
        mentionHook(actor, msg, { channel: info.channel, kind: info.kind, projectId: info.projectId, taskId: info.taskId, title: info.title });
      } catch (err) {
        console.error('[whalebridge] mention wake hook failed:', err?.message || err);
      }
    }
    return msg;
  }

  function listMessages(channel, { limit = 50, afterId = 0, beforeId = 0 } = {}) {
    const info = parseChannel(channel);
    const lim = Math.min(Math.max(Number(limit) || 50, 1), 200);
    let rows;
    if (Number(afterId) > 0) {
      rows = db.prepare('SELECT * FROM messages WHERE channel = ? AND id > ? ORDER BY id ASC LIMIT ?').all(info.channel, Number(afterId), lim);
    } else if (Number(beforeId) > 0) {
      rows = db.prepare('SELECT * FROM messages WHERE channel = ? AND id < ? ORDER BY id DESC LIMIT ?').all(info.channel, Number(beforeId), lim).reverse();
    } else {
      rows = db.prepare('SELECT * FROM (SELECT * FROM messages WHERE channel = ? ORDER BY id DESC LIMIT ?) ORDER BY id ASC').all(info.channel, lim);
    }
    return { channel: info.channel, kind: info.kind, title: info.title, messages: rows.map(messageOut) };
  }

  function searchMessages(query, beforeId) {
    const q = text(query,'搜索词',{max:120,required:true});
    const rows = db.prepare(`SELECT * FROM messages WHERE channel NOT LIKE 'meeting:%' AND id < ? AND instr(lower(body),lower(?)) > 0
      ORDER BY id DESC LIMIT 31`).all(pageOffset(beforeId) || Number.MAX_SAFE_INTEGER,q);
    return {messages:rows.slice(0,30).map(messageOut), hasMore:rows.length>30};
  }

  function listChannels() {
    const projects = db.prepare('SELECT * FROM projects ORDER BY created_at ASC').all();
    const rows = [{ channel: 'lobby', title: '协作大厅', description: '所有人和 Agent 都在这里。@到谁，谁就会在自己的收件箱里看到。', kind: 'lobby', color: '#59d6e6', projectId: null }];
    for (const p of projects) {
      rows.push({ channel: `project:${p.id}`, title: p.name, description: p.description, kind: 'project', color: p.color, projectId: p.id });
    }
    return rows.map((c) => {
      const last = db.prepare('SELECT * FROM messages WHERE channel = ? ORDER BY id DESC LIMIT 1').get(c.channel);
      const count = db.prepare('SELECT COUNT(*) AS c FROM messages WHERE channel = ?').get(c.channel).c;
      const lastAgentId = db.prepare("SELECT max(id) AS n FROM messages WHERE channel=? AND kind='message' AND author_id!='human'").get(c.channel).n || 0;
      return { ...c, lastAgentId, messageCount: count, lastMessage: last ? messageOut(last) : null, updatedAt: last?.created_at || null };
    });
  }

  // ---------- projects ----------

  function listProjects() {
    const projects = db.prepare('SELECT * FROM projects ORDER BY created_at ASC').all();
    return projects.map((p) => {
      const counts = Object.fromEntries(TASK_STATUSES.map((s) => [s, 0]));
      for (const r of db.prepare('SELECT status, COUNT(*) AS c FROM tasks WHERE project_id = ? GROUP BY status').all(p.id)) counts[r.status] = r.c;
      const total = Object.values(counts).reduce((a, b) => a + b, 0);
      const lastAct = db.prepare('SELECT MAX(created_at) AS t FROM activities WHERE project_id = ?').get(p.id).t;
      return {
        id: p.id, key: p.key, name: p.name, description: p.description, color: p.color, status: p.status,
        repoPath: p.repo_path || null, counts, total, done: counts.done, open: total - counts.done,
        progress: total ? Math.round((counts.done / total) * 100) : 0, lastActivityAt: lastAct,
        createdAt: p.created_at, updatedAt: p.updated_at,
      };
    });
  }

  function createProject(actor, input = {}) {
    requireHuman(actor);
    const key = text(input.key, '项目代号', { max: 8, required: true }).toUpperCase();
    if (!/^[A-Z][A-Z0-9]{1,5}$/.test(key)) throw new HubError('项目代号要 2–6 位，用大写字母开头，只能含大写字母和数字，比如 WB、QLIB。', 400, 'validation_error');
    if (db.prepare('SELECT 1 FROM projects WHERE key = ?').get(key)) throw new HubError(`项目代号 ${key} 已经被用了。`, 409, 'conflict');
    const name = text(input.name, '项目名称', { max: 80, required: true });
    const description = text(input.description, '项目描述', { max: 1200, fallback: '' });
    const color = input.color && /^#[0-9a-fA-F]{6}$/.test(input.color) ? input.color : '#59d6e6';
    const repoPath = text(input.repoPath, '仓库路径', { max: 400, fallback: '' }) || null;
    const id = 'p_' + crypto.randomBytes(4).toString('hex');
    const now = iso();
    db.prepare(`
      INSERT INTO projects (id, key, name, description, color, repo_path, next_task_no, created_by, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, ?)
    `).run(id, key, name, description, color, repoPath, actor.id, now, now);
    insertMessage({ channel: `project:${id}`, authorId: 'system', kind: 'system', body: `项目「${name}」（${key}）已建立。` });
    addActivity('project.created', { actorId: actor.id, projectId: id, summary: `${actor.name} 创建了项目「${name}」` });
    emit({ type: 'project.created', projectId: id });
    return listProjects().find((p) => p.id === id);
  }

  function updateProject(actor, id, patch = {}) {
    requireHuman(actor);
    const p = projectRow(id);
    if (!p) throw new HubError('找不到这个项目。', 404, 'not_found');
    const fields = [];
    const params = [];
    if (patch.name !== undefined) {
      const v = text(patch.name, '项目名称', { max: 80, required: true });
      if (v !== p.name) { fields.push('name = ?'); params.push(v); }
    }
    if (patch.description !== undefined) {
      const v = text(patch.description, '项目描述', { max: 1200, fallback: '' });
      if (v !== p.description) { fields.push('description = ?'); params.push(v); }
    }
    if (patch.color !== undefined) {
      if (!/^#[0-9a-fA-F]{6}$/.test(patch.color)) throw new HubError('颜色需要是 #RRGGBB。', 400, 'validation_error');
      fields.push('color = ?'); params.push(patch.color);
    }
    if (patch.repoPath !== undefined) {
      const v = text(patch.repoPath, '仓库路径', { max: 400, fallback: '' }) || null;
      if(v!==p.repo_path && db.prepare("SELECT 1 FROM runs WHERE project_id=? AND status IN ('running','awaiting_human')").get(p.id))
        throw new HubError('项目有运行中的任务，请先收尾再切换仓库。',409);
      fields.push('repo_path = ?'); params.push(v);
    }
    if (patch.status !== undefined) {
      if (!['active', 'archived'].includes(patch.status)) throw new HubError('status 只能是 active 或 archived。', 400, 'validation_error');
      fields.push('status = ?'); params.push(patch.status);
    }
    if (!fields.length) return listProjects().find((x) => x.id === id);
    fields.push('updated_at = ?'); params.push(iso());
    db.prepare(`UPDATE projects SET ${fields.join(', ')} WHERE id = ?`).run(...params, id);
    emit({ type: 'project.updated', projectId: id });
    return listProjects().find((x) => x.id === id);
  }

  // ---------- tasks ----------

  function taskFilters(actor, filters = {}) {
    const where = [];
    const params = [];
    if (filters.projectId) { where.push('project_id = ?'); params.push(String(filters.projectId)); }
    if (filters.status) {
      const statuses = (Array.isArray(filters.status) ? filters.status : String(filters.status).split(',')).map((s) => s.trim()).filter(Boolean);
      for (const s of statuses) if (!TASK_STATUSES.includes(s)) throw new HubError(`未知的任务状态：${s}`, 400, 'validation_error');
      if (statuses.length) { where.push(`status IN (${statuses.map(() => '?').join(',')})`); params.push(...statuses); }
    }
    if (filters.assignee) {
      if (filters.assignee === 'me') { where.push('assignee = ?'); params.push(actor.id); }
      else if (filters.assignee === 'none') where.push('assignee IS NULL');
      else { where.push('assignee = ?'); params.push(String(filters.assignee)); }
    }
    if (filters.reviewer) {
      if (filters.reviewer === 'me') { where.push('reviewer = ?'); params.push(actor.id); }
      else { where.push('reviewer = ?'); params.push(String(filters.reviewer)); }
    }
    if (filters.q) { where.push('(title LIKE ? OR id LIKE ? OR description LIKE ?)'); const q = `%${String(filters.q)}%`; params.push(q, q, q); }
    return { clause: where.length ? 'WHERE ' + where.join(' AND ') : '', params };
  }

  function pageOffset(value) {
    const n = Number(value);
    return Number.isSafeInteger(n) && n > 0 ? n : 0;
  }

  function listTasks(actor, filters = {}) {
    const { clause, params } = taskFilters(actor, filters);
    const limit = Math.min(Math.max(Number(filters.limit) || 200, 1), 500);
    const rows = db.prepare(`SELECT * FROM tasks ${clause} ORDER BY seq ASC, id ASC LIMIT ? OFFSET ?`).all(...params, limit, pageOffset(filters.offset));
    return rows.map(taskOut);
  }

  function getTaskDetail(actor, id) {
    const row = taskRow(id);
    if (!row) throw new HubError(`找不到任务「${id}」。`, 404, 'not_found');
    const task = taskOut(row);
    const messages = db.prepare('SELECT * FROM messages WHERE channel = ? ORDER BY id ASC').all('task:' + id).map(messageOut);
    const runs = db.prepare('SELECT * FROM runs WHERE task_id = ? ORDER BY created_at DESC').all(id).map((r) => runOut(r));
    return { task, messages, runs, history:handoffHistory(id) };
  }

  const createTask=transition(createTaskImpl);
  function createTaskImpl(actor, input = {}) {
    if (!actor || actor.kind === 'system') throw new HubError('需要成员身份才能创建任务。', 401, 'unauthorized');
    const p = projectRow(text(input.projectId, 'projectId', { max: 80, required: true }));
    if (!p) throw new HubError('找不到这个项目。', 404, 'not_found');
    if (p.status === 'archived') throw new HubError('这个项目已经归档，不能再加任务。', 409, 'archived');
    let status = input.status === undefined ? 'backlog' : String(input.status);
    if (actor.kind === 'agent') status = 'backlog';
    if (!['backlog', 'ready'].includes(status)) throw new HubError('新任务只能放在「待整理」或「可开工」。', 400, 'validation_error');
    const title = text(input.title, '标题', { max: 200, required: true });
    const description = text(input.description, '描述', { max: 12000, fallback: '' });
    const acceptance = text(input.acceptance, '验收标准', { max: 8000, fallback: '' });
    const priority = PRIORITIES.includes(input.priority) ? input.priority : 'medium';
    const labels = normalizeLabels(input.labels);
    const dueDate = dateOnly(input.dueDate);
    const assignee = requireAgentRef(input.assignee, 'assignee', { optional: true });
    const reviewer = requireAgentRef(input.reviewer, 'reviewer', { optional: true });
    if (assignee && reviewer && assignee === reviewer) throw new HubError('负责人和评审人不能是同一个 Agent。', 400, 'validation_error');
    const now = iso();
    const seq = p.next_task_no;
    const id = `${p.key}-${seq}`;
      db.prepare('UPDATE projects SET next_task_no = ?, updated_at = ? WHERE id = ?').run(seq + 1, now, p.id);
      db.prepare(`
        INSERT INTO tasks (id, seq, project_id, title, description, acceptance, status, priority, assignee, reviewer, labels, progress, due_date, created_by, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?)
      `).run(id, seq, p.id, title, description, acceptance, status, priority, assignee, reviewer, JSON.stringify(labels), dueDate, actor.id, now, now);
      const plan=plans.normalize(taskRow(id),input,actor);
      db.prepare('UPDATE tasks SET plan=? WHERE id=?').run(plan,id);
    const task = taskOut(taskRow(id));
    insertMessage({
      channel: `task:${id}`, authorId: 'system', kind: 'system', taskId: id,
      body: `${actor.name} ${actor.kind === 'agent' ? '提议了新任务' : '创建了任务'}「${title}」，放在「${TASK_STATUS_LABELS[status]}」。`,
    });
    addActivity('task.created', {
      actorId: actor.id, projectId: p.id, taskId: id,
      summary: `${actor.name} ${actor.kind === 'agent' ? '提议了' : '新建了'}任务「${truncate(title, 32)}」`,
    });
    emit({ type: 'task.created', taskId: id, projectId: p.id });
    return task;
  }

  function updateTask(actor, id, patch = {}) {
    requireHuman(actor);
    const row = taskRow(id);
    if (!row) throw new HubError(`找不到任务「${id}」。`, 404, 'not_found');
    const sets = [];
    const params = [];
    let changed = false;
    if(['checks','blockedBy','writePaths'].some(key=>patch[key]!==undefined)){
      const plan=plans.normalize(row,patch,actor);
      if(plan!==row.plan){sets.push('plan = ?');params.push(plan);changed=true;}
    }
    if (patch.title !== undefined) { const v = text(patch.title, '标题', { max: 200, required: true }); if (v !== row.title) { sets.push('title = ?'); params.push(v); changed = true; } }
    if (patch.description !== undefined) { const v = text(patch.description, '描述', { max: 12000, fallback: '' }); if (v !== row.description) { sets.push('description = ?'); params.push(v); changed = true; } }
    if (patch.acceptance !== undefined) { const v = text(patch.acceptance, '验收标准', { max: 8000, fallback: '' }); if (v !== row.acceptance) { sets.push('acceptance = ?'); params.push(v); changed = true; } }
    if (patch.priority !== undefined) {
      if (!PRIORITIES.includes(patch.priority)) throw new HubError('priority 不对，只能是 low / medium / high / urgent。', 400, 'validation_error');
      if (patch.priority !== row.priority) { sets.push('priority = ?'); params.push(patch.priority); changed = true; }
    }
    if (patch.labels !== undefined) { const v = normalizeLabels(patch.labels); const s = JSON.stringify(v); if (s !== row.labels) { sets.push('labels = ?'); params.push(s); changed = true; } }
    if (patch.dueDate !== undefined) { const v = dateOnly(patch.dueDate); if (v !== row.due_date) { sets.push('due_date = ?'); params.push(v); changed = true; } }
    if (patch.reviewer !== undefined) {
      if(['in_progress','review'].includes(row.status))throw new HubError('运行中的评审人已锁定，请撤回后重派。',409);
      const v = requireAgentRef(patch.reviewer, 'reviewer', { optional: true });
      if (v === row.assignee) throw new HubError('负责人和评审人不能是同一个 Agent。', 400, 'validation_error');
      if (v !== row.reviewer) { sets.push('reviewer = ?'); params.push(v); changed = true; }
    }
    if (patch.assignee !== undefined) {
      if (['in_progress', 'review'].includes(row.status)) throw new HubError('任务已经开跑，不能改负责人；先撤回或完成这轮运行。', 409, 'invalid_state');
      const v = requireAgentRef(patch.assignee, 'assignee', { optional: true });
      const rv = patch.reviewer !== undefined ? requireAgentRef(patch.reviewer, 'reviewer', { optional: true }) : row.reviewer;
      if (v && rv && v === rv) throw new HubError('负责人和评审人不能是同一个 Agent。', 400, 'validation_error');
      if (v !== row.assignee) { sets.push('assignee = ?'); params.push(v); changed = true; }
    }
    if (!changed) return taskOut(row);
    const now = iso();
    sets.push('updated_at = ?'); params.push(now);
    db.prepare(`UPDATE tasks SET ${sets.join(', ')} WHERE id = ?`).run(...params, id);
    addActivity('task.updated', { actorId: actor.id, projectId: row.project_id, taskId: id, summary: `${actor.name} 更新了任务「${truncate(row.title, 30)}」` });
    emit({ type: 'task.updated', taskId: id, projectId: row.project_id });
    return taskOut(taskRow(id));
  }

  function setTaskStatus(actor, id, status) {
    requireHuman(actor);
    const row = taskRow(id);
    if (!row) throw new HubError(`找不到任务「${id}」。`, 404, 'not_found');
    if (!['backlog', 'ready', 'done'].includes(status)) {
      throw new HubError('通过看板只能移到「待整理」「可开工」或直接标成「已完成」；开工、评审、验收要走流程动作。', 400, 'invalid_transition');
    }
    if (row.status === status) return taskOut(row);
    if(status==='done'){
      plans.ready(row);
      if(plans.parse(row).checks.length) throw new HubError('配置了验收命令，请派活并通过复验后验收。',409);
    }
    if ((row.status === 'in_progress' || row.status === 'review') && row.active_run_id) {
      const run = runRow(row.active_run_id);
      if (run && ['running', 'awaiting_human'].includes(run.status)) {
        throw new HubError('这个任务正处在一轮运行里：进行中的不能硬拖走，验收中的请用「验收通过」或「打回修改」。', 409, 'invalid_transition');
      }
    }
    const now = iso();
    let startedAt = row.started_at;
    let completedAt = row.completed_at;
    let progress = row.progress;
    let activeRunId = row.active_run_id;
    if (status === 'done') { completedAt = now; progress = 100; }
    if (status === 'ready' || status === 'backlog') {
      progress = 0; completedAt = null;
      if (row.status === 'done') { startedAt = null; activeRunId = null; }
    }
    if (status === 'backlog') startedAt = null;
    db.prepare('UPDATE tasks SET status = ?, progress = ?, started_at = ?, completed_at = ?, active_run_id = ?, updated_at = ? WHERE id = ?')
      .run(status, progress, startedAt, completedAt, activeRunId, now, id);
    systemMessage(`task:${id}`, `用户把任务移到了「${TASK_STATUS_LABELS[status]}」。`, { taskId: id });
    addActivity('task.status', { actorId: actor.id, projectId: row.project_id, taskId: id, summary: `用户把「${truncate(row.title, 28)}」移到了「${TASK_STATUS_LABELS[status]}」` });
    emit({ type: 'task.updated', taskId: id, projectId: row.project_id });
    return taskOut(taskRow(id));
  }

  // ---------- workflows / runs ----------

  function listWorkflows() {
    return db.prepare("SELECT * FROM workflows ORDER BY CASE id WHEN 'standard' THEN 0 WHEN 'direct' THEN 1 ELSE 2 END, id ASC").all().map((w) => ({
      id: w.id, name: w.name, description: w.description, steps: parseJson(w.steps, []), builtin: Boolean(w.builtin),
    }));
  }

  function getWorkflow(id) {
    const row = db.prepare('SELECT * FROM workflows WHERE id = ?').get(id);
    if (!row) throw new HubError('找不到这个工作流。', 404, 'not_found');
    return { id: row.id, name: row.name, description: row.description, steps: parseJson(row.steps, []) };
  }

  const runSelect = 'SELECT * FROM runs';
  function listRuns(filters = {}) {
    const where = []; const params = [];
    if (filters.taskId) { where.push('task_id = ?'); params.push(filters.taskId); }
    if (filters.projectId) { where.push('project_id = ?'); params.push(filters.projectId); }
    if (filters.status) { where.push('status = ?'); params.push(filters.status); }
    const limit = Math.min(Math.max(Number(filters.limit) || 100, 1), 300);
    const rows = db.prepare(`${runSelect} ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?`).all(...params, limit, pageOffset(filters.offset));
    return rows.map((r) => runOut(r));
  }

  function getRun(actor, id) {
    const row = runRow(id);
    if (!row) throw new HubError(`找不到运行记录「${id}」。`, 404, 'not_found');
    return runOut(row,{logs:true});
  }

  function mergeCandidate(id){
    const run=runRow(id);
    const row=run && taskRow(run.task_id);
    if(!row || row.active_run_id!==id || row.status!=='done')
      throw new HubError('任务未验收或已重开，请检查当前运行。',409);
    plans.ready(row);
    return run;
  }
  function previewMerge(actor,id) {
    requireHuman(actor);
    return preview(mergeCandidate(id));
  }
  const mergeRun=transition((actor,id,input)=>{
    requireHuman(actor);
    const run=mergeCandidate(id);
    const sha=merge(run,input);
    db.prepare('UPDATE runs SET merged_sha=?,updated_at=? WHERE id=?').run(sha,iso(),id);
    addActivity('run.merged',{actorId:actor.id,projectId:run.project_id,taskId:run.task_id,runId:id,summary:run.task_id+' 已合并 '+sha.slice(0,10)});
    emit({type:'run.updated',runId:id,taskId:run.task_id});
    return {sha};
  });

  function dispatchTask(actor,id,input={}) {
    let tree;
    try {
      return transition(dispatchTaskImpl)(actor,id,input,t=>{tree=t;});
    } catch(err) {
      if(tree && !db.prepare('SELECT 1 FROM runs WHERE worktree_path=?').get(tree.dir)){
        try {releaseTree(tree);} catch { /* preserve a modified worktree */ }
      }
      throw err;
    }
  }
  function dispatchTaskImpl(actor, id, input, created) {
    requireHuman(actor);
    const row = taskRow(id);
    if (!row) throw new HubError(`找不到任务「${id}」。`, 404, 'not_found');
    if (!['backlog', 'ready'].includes(row.status)) throw new HubError('只有「待整理」或「可开工」的任务能派活。', 409, 'invalid_state');
    const team=input.teamId?teams.snapshot(input.teamId,input.teamRevision):null;
    if(team)input={...input,assignee:team.assignee,reviewer:team.reviewer,workflowId:team.workflowId};
    const assignee = requireAgentRef(input.assignee ?? row.assignee, 'assignee');
    const wf = getWorkflow(input.workflowId || 'standard');
    const needsReview = wf.steps.some((s) => s.key === 'review');
    let reviewer = null;
    if (needsReview) {
      reviewer = requireAgentRef(input.reviewer ?? row.reviewer, 'reviewer');
      if (reviewer === assignee) throw new HubError('评审人不能和执行人是同一个 Agent。', 400, 'validation_error');
    }
    const now = iso();
    plans.ready(row);
    const commands=plans.parse(row).checks;
    if(commands.length && (!needsReview||!projectRow(row.project_id).repo_path))
      throw new HubError('可执行验收需要 Git 仓库与独立评审人，请使用标准交付流。',409);
    const note = text(input.note, 'note', {max:8000, fallback:''});
    const runId = 'R-' + crypto.randomBytes(3).toString('hex').toUpperCase();
    const tree=createTree(dataDir,projectRow(row.project_id).repo_path,id,runId);
    created(tree);
    db.prepare(`
      INSERT INTO runs (id, task_id, project_id, workflow_id, workflow_name, status, created_by, created_at, started_at, updated_at)
      VALUES (?, ?, ?, ?, ?, 'running', ?, ?, ?, ?)
    `).run(runId, id, row.project_id, wf.id, wf.name, actor.id, now, now, now);
    db.prepare('UPDATE runs SET worktree_path=?,branch=?,isolation=?,checks=? WHERE id=?')
      .run(tree.dir,tree.branch,JSON.stringify(tree.meta),commands.length?JSON.stringify(commands):null,runId);
    if(team)db.prepare('UPDATE runs SET team_snapshot=? WHERE id=?').run(JSON.stringify(team),runId);
    let position = 1;
    for (const step of wf.steps) {
      let stepAssignee = null;
      let stepStatus = 'pending';
      let startedAt = null;
      if (step.assigneeRole === 'implementer') { stepAssignee = assignee; stepStatus = 'in_progress'; startedAt = now; }
      else if (step.assigneeRole === 'reviewer') stepAssignee = reviewer;
      db.prepare(`
        INSERT INTO run_steps (run_id, position, key, name, kind, assignee, status, started_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `).run(runId, position++, step.key, step.name, step.kind, stepAssignee, stepStatus, startedAt);
    }
    db.prepare(`
      UPDATE tasks SET status = 'in_progress', assignee = ?, reviewer = ?, active_run_id = ?, progress = 0,
        started_at = ?, completed_at = NULL, updated_at = ? WHERE id = ?
    `).run(assignee, reviewer, runId, now, now, id);
    const aName = actorRow(assignee).name;
    const rName = reviewer ? actorRow(reviewer).name : null;
    const dispatchMessage = systemMessage(`task:${id}`, `用户派活了 · 运行 ${runId} 开始：${wf.name}。执行 @${aName}${needsReview ? ` → 评审 @${rName}` : ''} → 验收 @用户。`, { taskId: id, mentions: needsReview ? [assignee, reviewer] : [assignee] });
    const trigger = note ? insertMessage({ channel:dispatchMessage.channel, authorId:actor.id,
      body:note, mentions:[assignee], taskId:id }) : dispatchMessage;
    handoffStep(actor, runId, trigger);
    addActivity('run.dispatched', { actorId: actor.id, projectId: row.project_id, taskId: id, runId, summary: `用户派活给 ${aName}：${truncate(row.title, 30)}` });
    emit({ type: 'task.updated', taskId: id, projectId: row.project_id });
    emit({ type: 'run.created', runId, taskId: id });
    return runOut(runRow(runId));
  }

  function activeRunFor(row) {
    if (!row.active_run_id) throw new HubError('这个任务没有正在进行的运行。', 409, 'invalid_state');
    return runRow(row.active_run_id);
  }

  function findInProgressStep(runId, key) {
    return db.prepare(`SELECT * FROM run_steps WHERE run_id = ? AND status = 'in_progress' ORDER BY position DESC LIMIT 1`).get(runId)
      || (key ? db.prepare(`SELECT * FROM run_steps WHERE run_id = ? AND key = ? AND status = 'in_progress' ORDER BY position DESC LIMIT 1`).get(runId, key) : undefined);
  }

  // A human gate is created with the workflow; if an earlier round already consumed it,
  // the next round gets a fresh one at the end of the ledger so no round overwrites another.
  function activateHumanGate(runId, now) {
    const existing = db.prepare(`SELECT * FROM run_steps WHERE run_id = ? AND key = 'human_gate' AND status = 'pending' ORDER BY position ASC LIMIT 1`).get(runId);
    if (existing) {
      db.prepare(`UPDATE run_steps SET status = 'in_progress', started_at = ? WHERE id = ?`).run(now, existing.id);
      return existing.id;
    }
    const maxPos = db.prepare('SELECT COALESCE(MAX(position), 0) AS m FROM run_steps WHERE run_id = ?').get(runId).m;
    const info = db.prepare(`INSERT INTO run_steps (run_id, position, key, name, kind, assignee, status, started_at) VALUES (?, ?, 'human_gate', '用户验收', 'human', NULL, 'in_progress', ?)`).run(runId, maxPos + 1, now);
    return info.lastInsertRowid;
  }

  const submitForReview = transition(submitForReviewImpl);
  function submitForReviewImpl(actor, id, input = {}) {
    requireAgent(actor);
    const row = taskRow(id);
    if (!row) throw new HubError(`找不到任务「${id}」。`, 404, 'not_found');
    if (row.assignee !== actor.id) throw new HubError('只有这个任务的执行人可以提交评审。', 403, 'not_assignee');
    if (row.status !== 'in_progress') throw new HubError('只有在「进行中」的任务才能提交评审。', 409, 'invalid_state');
    const run = activeRunFor(row);
    if (run.status !== 'running') throw new HubError('这轮运行现在不在实施阶段。', 409, 'invalid_state');
    const step = findInProgressStep(run.id);
    if (!step || step.kind !== 'agent') throw new HubError('当前没有可提交的实施步骤。', 409, 'invalid_state');
    if (step.key !== 'implement' || step.assignee !== actor.id) throw new HubError('当前步骤不是你的实施步骤，不能提交。', 409, 'invalid_step');
    input=checkedSubmission(step,input);
    const summary = text(input.summary, 'summary', { max: 8000, required: true });
    const handoff = text(input.handoff, 'handoff', { max: 12000, fallback: '' });
    const now = iso();
    plans.ready(row);
    const sha=run.worktree_path?verifyTree(run,true):null;
    checks.gate(run,step,sha);
    db.prepare('UPDATE runs SET submitted_sha=? WHERE id=?').run(sha,run.id);
    const delivery={handoff,sha};
    for(const key of ['changes','verification','openIssues','nextSteps'])
      delivery[key]=text(input[key],key,{max:2000});
    db.prepare('UPDATE run_steps SET delivery=? WHERE id=?').run(JSON.stringify(delivery),step.id);
    const nextReview = db.prepare(`SELECT * FROM run_steps WHERE run_id = ? AND position > ? AND key = 'review' AND status = 'pending' ORDER BY position ASC LIMIT 1`).get(run.id, step.position);
    let reviewer = null;
    if (nextReview) {
      reviewer = requireAgentRef(input.reviewer ?? row.reviewer, 'reviewer');
      if(run.team_snapshot&&reviewer!==JSON.parse(run.team_snapshot).reviewer)
        throw new HubError('评审人已由派活模板指定。',409,'team_reviewer');
      if (reviewer === actor.id) throw new HubError('不能自己评审自己，请让另一位 Agent 来评审。', 400, 'validation_error');
      if (reviewer === row.assignee) throw new HubError('评审人不能和负责人是同一个 Agent。', 400, 'validation_error');
    }
    db.prepare(`UPDATE run_steps SET status = 'done', summary = ?, finished_at = ? WHERE id = ?`).run(summary, now, step.id);
    let humanGate;
    if (nextReview) {
      db.prepare(`UPDATE run_steps SET assignee = ?, status = 'in_progress', started_at = ? WHERE id = ?`).run(reviewer, now, nextReview.id);
    } else {
      activateHumanGate(run.id, now);
    }
    db.prepare('UPDATE runs SET summary = ?, handoff = ?, status = ?, updated_at = ? WHERE id = ?')
      .run(summary, handoff, nextReview ? 'running' : 'awaiting_human', now, run.id);
    db.prepare('UPDATE tasks SET status = ?, reviewer = ?, progress = ?, updated_at = ? WHERE id = ?')
      .run('review', reviewer ?? row.reviewer, nextReview ? 62 : 85, now, id);
    const body = handoff ? `${summary}\n\n**交接说明**\n${handoff}` : summary;
    insertMessage({ channel: `task:${id}`, authorId: actor.id, body, mentions: reviewer ? [reviewer] : [], taskId: id });
    if (nextReview) {
      const reviewMessage = systemMessage(`task:${id}`, `@${actorRow(actor.id).name} 已提交评审，请 @${actorRow(reviewer).name} 给出结论：通过，或者指出要改的地方。`, { taskId: id, mentions: [actor.id, reviewer] });
      handoffStep(actor, run.id, reviewMessage);
    } else {
      systemMessage(`task:${id}`, `实施完成，等 @用户 做最后验收。`, { taskId: id, mentions: ['human'] });
    }
    claims.releaseTask(id,actor.id);
    addActivity('run.submitted', { actorId: actor.id, projectId: row.project_id, taskId: id, runId: run.id, summary: `${actor.name} 提交了「${truncate(row.title, 30)}」${nextReview ? '等待同行评审' : '等待用户验收'}` });
    emit({ type: 'task.updated', taskId: id, projectId: row.project_id });
    emit({ type: 'run.updated', runId: run.id, taskId: id });
    return getTaskDetail(actor, id);
  }

  function addReworkSteps(run, task, { implementName, reviewName } = {}) {
    const now = iso();
    const maxPos = db.prepare('SELECT COALESCE(MAX(position), 0) AS m FROM run_steps WHERE run_id = ?').get(run.id).m;
    const rounds = db.prepare(`SELECT COUNT(*) AS c FROM run_steps WHERE run_id = ? AND key = 'implement'`).get(run.id).c;
    db.prepare(`INSERT INTO run_steps (run_id, position, key, name, kind, assignee, status, started_at) VALUES (?, ?, 'implement', ?, 'agent', ?, 'in_progress', ?)`)
      .run(run.id, maxPos + 1, implementName || `实施 · 第 ${rounds + 1} 轮`, task.assignee, now);
    const wf = getWorkflow(run.workflow_id);
    const needsReview = wf.steps.some((s) => s.key === 'review');
    if (needsReview && task.reviewer) {
      db.prepare(`INSERT INTO run_steps (run_id, position, key, name, kind, assignee, status) VALUES (?, ?, 'review', ?, 'agent', ?, 'pending')`)
        .run(run.id, maxPos + 2, reviewName || `同行评审 · 第 ${rounds + 1} 轮`, task.reviewer);
    }
    return rounds + 1;
  }

  function verifySubmission(run) {
    if(run.branch && verifyTree(run,true)!==run.submitted_sha)
      throw new HubError('交付提交已变化，请退回后重新提交。',409);
  }

  const submitReview = transition(submitReviewImpl);
  function submitReviewImpl(actor, id, input = {}) {
    requireAgent(actor);
    const row = taskRow(id);
    if (!row) throw new HubError(`找不到任务「${id}」。`, 404, 'not_found');
    if (row.reviewer !== actor.id) throw new HubError('你没有被指定为这个任务的评审人。', 403, 'not_reviewer');
    if (row.status !== 'review') throw new HubError('这个任务现在不在评审阶段。', 409, 'invalid_state');
    const run = activeRunFor(row);
    if (run.status !== 'running') throw new HubError('任务当前不等待同行评审。', 409, 'invalid_state');
    const step = db.prepare(`SELECT * FROM run_steps WHERE run_id = ? AND key = 'review' AND status = 'in_progress' ORDER BY position DESC LIMIT 1`).get(run.id);
    if (!step || step.assignee !== actor.id) throw new HubError('当前没有排队给你的评审步骤。', 409, 'invalid_step');
    input=checkedSubmission(step,input);
    const verdict = input.verdict === 'pass' || input.verdict === 'changes' ? input.verdict : null;
    if (!verdict) throw new HubError('verdict 只能是 pass 或 changes。', 400, 'validation_error');
    const summary = text(input.summary, 'summary', { max: 8000, required: true });
    const now = iso();
    db.prepare(`UPDATE run_steps SET status = 'done', summary = ?, verdict = ?, finished_at = ? WHERE id = ?`).run(summary, verdict, now, step.id);
    insertMessage({ channel: `task:${id}`, authorId: actor.id, body: `${verdict === 'pass' ? '**评审通过**' : '**需要修改**'}\n\n${summary}`, taskId: id });
    checks.idle(run.id);
    if (verdict === 'pass') {
      plans.ready(row);
      verifySubmission(run);
      checks.gate(run,step,run.submitted_sha);
      activateHumanGate(run.id, now);
      db.prepare(`UPDATE runs SET status = 'awaiting_human', updated_at = ? WHERE id = ?`).run(now, run.id);
      db.prepare('UPDATE tasks SET progress = ?, updated_at = ? WHERE id = ?').run(88, now, id);
      systemMessage(`task:${id}`, `同行评审通过。@用户，这份交付等你做最后验收。`, { taskId: id, mentions: ['human'] });
      claims.releaseTask(id,actor.id);
      addActivity('run.review_passed', { actorId: actor.id, projectId: row.project_id, taskId: id, runId: run.id, summary: `${actor.name} 评审通过「${truncate(row.title, 30)}」，等用户验收` });
    } else {
      const round = addReworkSteps(run, row);
      db.prepare(`UPDATE runs SET status = 'running', updated_at = ? WHERE id = ?`).run(now, run.id);
      db.prepare('UPDATE tasks SET status = ?, progress = ?, updated_at = ? WHERE id = ?').run('in_progress', 55, now, id);
      const changesMessage = systemMessage(`task:${id}`, `评审要求修改：退回给 @${actorRow(row.assignee).name}，改完后再请 @${actorRow(actor.id).name} 看一轮。`, { taskId: id, mentions: [row.assignee, actor.id] });
      handoffStep(actor, run.id, changesMessage);
      claims.releaseTask(id,actor.id);
      addActivity('run.changes_requested', { actorId: actor.id, projectId: row.project_id, taskId: id, runId: run.id, summary: `${actor.name} 对「${truncate(row.title, 30)}」提出修改意见（第 ${round} 轮）` });
    }
    emit({ type: 'task.updated', taskId: id, projectId: row.project_id });
    emit({ type: 'run.updated', runId: run.id, taskId: id });
    return getTaskDetail(actor, id);
  }

  const approveTask = transition(approveTaskImpl);
  function approveTaskImpl(actor, id, input = {}) {
    requireHuman(actor);
    const row = taskRow(id);
    if (!row) throw new HubError(`找不到任务「${id}」。`, 404, 'not_found');
    if (row.status !== 'review') throw new HubError('只有「评审中」的任务可以验收。', 409, 'invalid_state');
    const run = activeRunFor(row);
    if (run.status === 'running') throw new HubError('还在等同行评审，暂时不能验收。', 409, 'invalid_state');
    if (run.status !== 'awaiting_human') throw new HubError('这轮运行不在「待用户验收」状态。', 409, 'invalid_state');
    checkStep(findInProgressStep(run.id),input);
    plans.ready(row);
    verifySubmission(run);
    const note = text(input.note, '验收备注', { max: 8000, fallback: '' });
    const now = iso();
    db.prepare(`UPDATE run_steps SET status = 'done', verdict = 'pass', summary = ?, finished_at = ? WHERE run_id = ? AND key = 'human_gate' AND status = 'in_progress'`).run(note || '验收通过', now, run.id);
    db.prepare(`UPDATE runs SET status = 'completed', finished_at = ?, updated_at = ? WHERE id = ?`).run(now, now, run.id);
    db.prepare(`UPDATE tasks SET status = 'done', progress = 100, completed_at = ?, updated_at = ? WHERE id = ?`).run(now, now, id);
    insertMessage({ channel: `task:${id}`, authorId: actor.id, body: note ? `验收通过。\n\n${note}` : '验收通过，可以收工了。', mentions: row.assignee ? [row.assignee] : [], taskId: id });
    systemMessage(`task:${id}`, `运行 ${run.id} 完成 · 用户已验收，任务交付。`, { taskId: id });
    addActivity('run.approved', { actorId: actor.id, projectId: row.project_id, taskId: id, runId: run.id, summary: `用户验收通过：${truncate(row.title, 32)}` });
    emit({ type: 'task.updated', taskId: id, projectId: row.project_id });
    emit({ type: 'run.updated', runId: run.id, taskId: id });
    return getTaskDetail(actor, id);
  }

  const requestChangesHuman = transition(requestChangesHumanImpl);
  function requestChangesHumanImpl(actor, id, input = {}) {
    requireHuman(actor);
    const row = taskRow(id);
    if (!row) throw new HubError(`找不到任务「${id}」。`, 404, 'not_found');
    if (row.status !== 'review') throw new HubError('只有「评审中」的任务可以打回。', 409, 'invalid_state');
    const run = activeRunFor(row);
    if (run.status !== 'awaiting_human') throw new HubError('这轮运行现在不在等用户验收。', 409, 'invalid_state');
    checkStep(findInProgressStep(run.id),input);
    const note = text(input.note, '打回原因', { max: 8000, required: true });
    const now = iso();
    db.prepare(`UPDATE run_steps SET status = 'done', verdict = 'changes', summary = ?, finished_at = ? WHERE run_id = ? AND key = 'human_gate' AND status = 'in_progress'`).run(note, now, run.id);
    const round = addReworkSteps(run, row);
    db.prepare(`UPDATE runs SET status = 'running', updated_at = ? WHERE id = ?`).run(now, run.id);
    db.prepare(`UPDATE tasks SET status = 'in_progress', progress = 55, completed_at = NULL, updated_at = ? WHERE id = ?`).run(now, id);
    insertMessage({ channel: `task:${id}`, authorId: actor.id, body: `打回修改。\n\n${note}`, mentions: row.assignee ? [row.assignee] : [], taskId: id });
    const reworkMessage = systemMessage(`task:${id}`, `用户打回了这次交付，@${actorRow(row.assignee).name} 请按意见修改后再提交。`, { taskId: id, mentions: [row.assignee] });
    handoffStep(actor, run.id, reworkMessage);
    addActivity('run.human_changes', { actorId: actor.id, projectId: row.project_id, taskId: id, runId: run.id, summary: `用户打回修改：${truncate(row.title, 30)}（第 ${round} 轮）` });
    emit({ type: 'task.updated', taskId: id, projectId: row.project_id });
    emit({ type: 'run.updated', runId: run.id, taskId: id });
    return getTaskDetail(actor, id);
  }

  const cancelRun = transition(cancelRunImpl);
  function cancelRunImpl(actor, id, input = {}) {
    requireHuman(actor);
    const row = taskRow(id);
    if (!row) throw new HubError(`找不到任务「${id}」。`, 404, 'not_found');
    if (!['in_progress', 'review'].includes(row.status)) throw new HubError('这个任务没有可以撤回的运行。', 409, 'invalid_state');
    const run = activeRunFor(row);
    if (!['running', 'awaiting_human'].includes(run.status)) throw new HubError('这轮运行已经结束，不用撤回。', 409, 'invalid_state');
    checkStep(findInProgressStep(run.id),input);
    checks.idle(run.id);
    const note = text(input.note, '撤回原因', { max: 1000, fallback: '' });
    const now = iso();
    db.prepare(`UPDATE run_steps SET status = 'cancelled', finished_at = COALESCE(finished_at, ?) WHERE run_id = ? AND status IN ('pending', 'in_progress')`).run(now, run.id);
    db.prepare(`UPDATE runs SET status = 'cancelled', finished_at = ?, updated_at = ? WHERE id = ?`).run(now, now, run.id);
    db.prepare(`UPDATE tasks SET status = 'ready', progress = 0, active_run_id = NULL, completed_at = NULL, updated_at = ? WHERE id = ?`).run(now, id);
    systemMessage(`task:${id}`, `用户撤回了这轮派活${note ? `：${note}` : '。'}任务回到「可开工」，随时可以重新派。`, { taskId: id });
    claims.releaseTask(id);
    addActivity('run.cancelled', { actorId: actor.id, projectId: row.project_id, taskId: id, runId: run.id, summary: `用户撤回了「${truncate(row.title, 30)}」的运行` });
    emit({ type: 'task.updated', taskId: id, projectId: row.project_id });
    emit({ type: 'run.updated', runId: run.id, taskId: id });
    return getTaskDetail(actor, id);
  }

  // ---------- agents / presence ----------

  function listAgents() {
    const rows = db.prepare('SELECT * FROM agents ORDER BY CASE kind WHEN \'human\' THEN 0 WHEN \'agent\' THEN 1 ELSE 2 END, id ASC').all();
    const integrations = Object.fromEntries(db.prepare('SELECT * FROM integrations').all().map((i) => [i.agent_id, i]));
    return rows.map((r) => {
      const out = actorOut(r);
      if (r.kind === 'agent') {
        const tasks = db.prepare('SELECT COUNT(*) AS c FROM tasks WHERE assignee = ? OR reviewer = ?').get(r.id, r.id).c;
        const msgs = db.prepare('SELECT COUNT(*) AS c FROM messages WHERE author_id = ? AND kind = ?').get(r.id, 'message').c;
        const integ = integrations[r.id];
        out.stats = { tasks, messages: msgs };
        out.integration = { configured: Boolean(integ?.configured), method: integ?.method || 'MCP (stdio)', configPath: integ?.config_path || null, notes: integ?.notes || null, updatedAt: integ?.updated_at || null };
      }
      return out;
    });
  }

  function setIntegration(actor, agentId, patch = {}) {
    requireHuman(actor);
    const a = actorRow(agentId);
    if (!a || a.kind !== 'agent') throw new HubError('只能给 Agent 配置接入。', 404, 'not_found');
    const current = db.prepare('SELECT * FROM integrations WHERE agent_id = ?').get(agentId) || {};
    const configured = patch.configured === undefined ? Boolean(current.configured) : Boolean(patch.configured);
    const method = patch.method !== undefined ? text(patch.method, 'method', { max: 100, fallback: 'MCP (stdio)' }) : (current.method || 'MCP (stdio)');
    const configPath = patch.configPath !== undefined ? text(patch.configPath, 'configPath', { max: 500, fallback: '' }) || null : (current.config_path || null);
    const notes = patch.notes !== undefined ? text(patch.notes, 'notes', { max: 2000, fallback: '' }) || null : (current.notes || null);
    db.prepare(`
      INSERT INTO integrations (agent_id, configured, method, config_path, notes, updated_at) VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(agent_id) DO UPDATE SET configured = excluded.configured, method = excluded.method, config_path = excluded.config_path, notes = excluded.notes, updated_at = excluded.updated_at
    `).run(agentId, configured ? 1 : 0, method, configPath, notes, iso());
    addActivity('integration.updated', { actorId: actor.id, summary: `${a.name} 的接入状态已更新为「${configured ? '已配置' : '未配置'}」` });
    emit({ type: 'agent.updated', agentId });
    return listAgents().find((x) => x.id === agentId);
  }

  function normalizeAgentSettings(patch = {}, current = {}) {
    const next = { ...current };
    const input = { ...(patch.settings && typeof patch.settings === 'object' && !Array.isArray(patch.settings) ? patch.settings : {}) };
    for (const key of ['model', 'timeoutMs', 'env']) if (Object.prototype.hasOwnProperty.call(patch, key)) input[key] = patch[key];
    if (Object.prototype.hasOwnProperty.call(input, 'model')) {
      const raw = input.model;
      if (raw === null || raw === '' || raw === undefined) delete next.model;
      else if (typeof raw !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,119}$/.test(raw.trim())) throw new HubError('模型 ID 无效，请检查格式和长度。', 400, 'validation_error');
      else next.model = raw.trim();
    }
    if (Object.prototype.hasOwnProperty.call(input, 'timeoutMs')) {
      const raw = input.timeoutMs;
      if (raw === null || raw === '' || raw === 0) delete next.timeoutMs;
      else {
        const n = Number(raw);
        if (!Number.isFinite(n) || n < 1000 || n > 3600000) throw new HubError('timeoutMs 需要是 1000–3600000 之间的数字（毫秒）。', 400, 'validation_error');
        next.timeoutMs = Math.floor(n);
      }
    }
    if (Object.prototype.hasOwnProperty.call(input, 'env')) {
      if (input.env === null) delete next.env;
      else if (typeof input.env !== 'object' || Array.isArray(input.env)) throw new HubError('settings.env 需要是 \"键\": \"值\" 的对象。', 400, 'validation_error');
      else {
        // Non-secret, runtime-specific overrides only (see adapters/workbuddy.mjs).
        const cleaned = {};
        for (const key of ['CODEBUDDY_CONFIG_DIR', 'CODEBUDDY_INTERNET_ENVIRONMENT']) {
          const value = input.env[key];
          if (typeof value === 'string' && value.trim()) cleaned[key] = value.trim().slice(0, 500);
        }
        if (Object.keys(cleaned).length) next.env = cleaned; else delete next.env;
      }
    }
    return next;
  }

  function createAgent(actor, input = {}) {
    requireHuman(actor);
    const runtime = String(input.runtime || '').trim();
    const adapter = getAdapter(runtime);
    if (!adapter) throw new HubError(`未知运行时「${runtime || '空'}」，可用：${ADAPTER_LIST.map((a) => a.id).join(' / ')}。`, 400, 'validation_error');
    const id = String(input.id || runtime).trim().toLowerCase();
    if (!/^[a-z][a-z0-9_-]{1,23}$/.test(id)) throw new HubError('成员 id 需以小写字母开头、2–24 位，只含小写字母、数字、下划线和短横线。', 400, 'validation_error');
    // OpenCode V2 reads its whole config (including the whalebridge MCP --agent
    // identity) from the user's global config; that identity is fixed to "opencode".
    if (runtime === 'opencode' && id !== 'opencode') throw new HubError('OpenCode 成员的 id 必须是 opencode（全局 OpenCode 配置用这个身份）。', 400, 'validation_error');
    if (runtime === 'opencode' && db.prepare("SELECT 1 FROM agents WHERE kind = 'agent' AND (runtime = 'opencode' OR id = 'opencode')").get())
      throw new HubError('OpenCode 运行时目前只支持一个成员（已有 OpenCode 成员）。', 409, 'conflict');
    const existing = db.prepare('SELECT id, name, handle FROM agents').all();
    if (existing.some((a) => a.id.toLowerCase() === id)) throw new HubError(`成员 id「${id}」已被占用。`, 409, 'conflict');
    const name = text(input.name, '显示名', { required: true, max: 20 }).normalize('NFKC');
    if (!/^[\p{L}\p{N}_-]{1,20}$/u.test(name)) throw new HubError('显示名限 1–20 个文字、数字、下划线或短横线。', 400, 'validation_error');
    if (existing.some((a) => a.name.toLowerCase() === name.toLowerCase())) throw new HubError('显示名与其他成员重复。', 409, 'conflict');
    let handle = input.handle === undefined || input.handle === '' ? '@' + name : String(input.handle).trim();
    if (!handle.startsWith('@')) handle = '@' + handle;
    if (!/^@[\p{L}\p{N}_-]{1,24}$/u.test(handle)) throw new HubError('handle 需以 @ 开头，后接 1–24 个文字、数字、下划线或短横线。', 400, 'validation_error');
    if (existing.some((a) => a.handle.toLowerCase() === handle.toLowerCase())) throw new HubError('handle 与其他成员重复。', 409, 'conflict');
    const palette = ['#59d6e6', '#65e0a5', '#c49bff', '#78a9ff', '#ffbd73', '#ff8195'];
    const count = db.prepare("SELECT COUNT(*) AS c FROM agents WHERE kind = 'agent'").get().c;
    const color = typeof input.color === 'string' && /^#[a-f0-9]{6}$/i.test(input.color) ? input.color : palette[count % palette.length];
    const capabilities = Array.isArray(input.capabilities)
      ? input.capabilities.map((c) => String(c).trim().slice(0, 16)).filter(Boolean).slice(0, 8)
      : [...(adapter.capabilities || [])];
    const settings = normalizeAgentSettings(input, {});
    const now = iso();
    db.prepare(`INSERT INTO agents (id, name, handle, kind, role, description, color, glyph, capabilities, runtime, enabled, settings, created_at)
      VALUES (?, ?, ?, 'agent', ?, ?, ?, ?, ?, ?, 1, ?, ?)`).run(
      id, name, handle, text(input.role, 'role', { max: 80, fallback: adapter.role || adapter.name || '' }),
      text(input.description, 'description', { max: 300, fallback: adapter.description || adapter.summary || '' }),
      color, [...name][0], JSON.stringify(capabilities), runtime, JSON.stringify(settings), now);
    db.prepare(`INSERT INTO integrations (agent_id, configured, method) VALUES (?, 0, 'MCP (stdio)') ON CONFLICT(agent_id) DO NOTHING`).run(id);
    addActivity('agent.created', { actorId: actor.id, summary: `新增 Agent「${name}」· 运行时 ${adapter.name}` });
    emit({ type: 'agent.updated', agentId: id });
    return listAgents().find((x) => x.id === id);
  }

  function updateAgent(actor, agentId, patch = {}) {
    requireHuman(actor);
    const row = actorRow(agentId);
    if (!row || row.kind !== 'agent') throw new HubError('成员不存在。', 404, 'not_found');
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) throw new HubError('需要 JSON 对象。', 400, 'validation_error');
    const sets = []; const args = [];
    const others = db.prepare('SELECT id, name, handle FROM agents WHERE id <> ?').all(agentId);
    if (Object.prototype.hasOwnProperty.call(patch, 'enabled')) {
      if (typeof patch.enabled !== 'boolean') throw new HubError('enabled 需要是布尔值。', 400, 'validation_error');
      sets.push('enabled = ?'); args.push(patch.enabled ? 1 : 0);
    }
    if (Object.prototype.hasOwnProperty.call(patch, 'name')) {
      const name = text(patch.name, '显示名', { required: true, max: 20 }).normalize('NFKC');
      if (!/^[\p{L}\p{N}_-]{1,20}$/u.test(name)) throw new HubError('显示名限 1–20 个文字、数字、下划线或短横线。', 400, 'validation_error');
      if (others.some((a) => [a.id, a.name, a.handle.slice(1)].some((v) => v.toLowerCase() === name.toLowerCase()))) throw new HubError('显示名与其他成员的名称或固定标识重复。', 409, 'conflict');
      sets.push('name = ?', 'glyph = ?'); args.push(name, [...name][0]);
    }
    if (Object.prototype.hasOwnProperty.call(patch, 'role')) {
      sets.push('role = ?'); args.push(text(patch.role, 'role', { max: 80, fallback: '' }));
    }
    if (Object.prototype.hasOwnProperty.call(patch, 'description')) {
      sets.push('description = ?'); args.push(text(patch.description, 'description', { max: 300, fallback: '' }));
    }
    if (['model', 'timeoutMs', 'settings', 'env'].some((k) => Object.prototype.hasOwnProperty.call(patch, k))) {
      const current = parseJson(row.settings, {}) || {};
      const merged = normalizeAgentSettings(patch, current);
      sets.push('settings = ?'); args.push(JSON.stringify(merged));
    }
    if (!sets.length) throw new HubError('没有可更新的字段。', 400, 'validation_error');
    db.prepare(`UPDATE agents SET ${sets.join(', ')} WHERE id = ?`).run(...args, agentId);
    addActivity('agent.updated', { actorId: actor.id, summary: `成员「${row.name}」的设置已更新` });
    emit({ type: 'agent.updated', agentId });
    return listAgents().find((x) => x.id === agentId);
  }

  function markSeen(actor, via = 'mcp') {
    if (!actor || actor.kind === 'system') return;
    const row = actorRow(actor.id);
    if (!row) return;
    const now = iso();
    const prev = row.last_seen_at;
    db.prepare('UPDATE agents SET last_seen_at = ?, last_seen_via = ? WHERE id = ?').run(now, via, actor.id);
    if (!prev || Date.now() - Date.parse(prev) > 15000) {
      emit({ type: 'agent.seen', agentId: actor.id, at: now });
    }
  }

  // ---------- inbox / overview ----------

  function unreadMentionsFor(actorRowFresh, limit = 20) {
    const rows = db.prepare(`
      SELECT * FROM messages WHERE id > ? AND mentions LIKE ? AND author_id != ? ORDER BY id ASC LIMIT ?
    `).all(actorRowFresh.inbox_cursor, '%"' + actorRowFresh.id + '"%', actorRowFresh.id, limit);
    return rows.map((r) => {
      let channelTitle = r.channel === 'lobby' ? '协作大厅' : r.channel;
      if (r.channel.startsWith('task:')) channelTitle = '任务 ' + r.channel.slice(5);
      if (r.channel.startsWith('project:')) { const p = projectRow(r.channel.slice(8)); channelTitle = p ? p.name : channelTitle; }
      return { ...messageOut(r), channelTitle };
    });
  }

  function compactTask(task) {
    return {
      scanLimited:task.scanLimited,unmerged:task.unmerged,blockedBy:task.blockedBy,blockers:task.blockers,writePaths:task.writePaths,overlaps:task.overlaps,
      worktreePath:task.activeRun?.worktreePath,branch:task.activeRun?.branch,checks:task.checks,
      next: task.next, id: task.id, title: task.title, status: task.status, statusLabel: task.statusLabel, priority: task.priority,
      projectId: task.projectId, projectName: task.project?.name, assignee: task.assignee ? task.assignee.id : null,
      reviewer: task.reviewer ? task.reviewer.id : null, progress: task.progress, labels: task.labels,
      dueDate: task.dueDate, updatedAt: task.updatedAt, activeRunId: task.activeRunId, activeRunStatus: task.activeRun?.status || null,
      description: truncate(task.description, 400),
    };
  }

  function getInbox(actor, { limit = 20 } = {}) {
    requireAgent(actor);
    const fresh = actorRow(actor.id);
    const lim = Math.min(Math.max(Number(limit) || 20, 1), 50);
    const mine = db.prepare(`SELECT * FROM tasks WHERE assignee = ? AND status = 'in_progress' ORDER BY updated_at DESC`).all(actor.id).map(taskOut);
    const reviewRows = db.prepare(`SELECT * FROM tasks WHERE reviewer = ? AND status = 'review' ORDER BY updated_at DESC`).all(actor.id);
    const reviews = [];
    for (const tr of reviewRows) {
      if (!tr.active_run_id) continue;
      const step = db.prepare(`SELECT * FROM run_steps WHERE run_id = ? AND key = 'review' AND status = 'in_progress' AND assignee = ? ORDER BY position DESC LIMIT 1`).get(tr.active_run_id, actor.id);
      if (step) reviews.push(taskOut(tr));
    }
    const mentions = unreadMentionsFor(fresh, lim + 1);
    const hasMore = mentions.length > lim;
    if (hasMore) mentions.pop();
    const lobby = db.prepare(`SELECT * FROM (SELECT * FROM messages WHERE channel = 'lobby' ORDER BY id DESC LIMIT 6) ORDER BY id ASC`).all().map(messageOut);
    return {
      me: actorOut(actorRow(actor.id)),
      summary: { assigned: mine.length, waitingForMyReview: reviews.length, newMentions: mentions.length },
      tasks: mine.map((t) => ({ ...compactTask(t), acceptance: truncate(t.acceptance, 600), activeRunId: t.activeRunId })),
      reviews: reviews.map((t) => ({ ...compactTask(t), acceptance: truncate(t.acceptance, 600), activeRunId: t.activeRunId })),
      mentions, hasMore, recentLobby: lobby,
      fileHint:'next.files 非空时，expiring 请续期，expired 请重新登记，conflict 先与 holder 协调，未确认前勿覆盖。',
      hint: (hasMore ? '还有未读提及，继续调用 get_inbox。' : '') + '任务详情用 get_task；提交实施用 submit_for_review；评审结论用 submit_review；发消息用 post_message。',
    };
  }

  function listActivities(limit = 20) {
    const lim = Math.min(Math.max(Number(limit) || 20, 1), 100);
    return db.prepare('SELECT * FROM activities ORDER BY id DESC LIMIT ?').all(lim).map(activityOut);
  }

  function dashboardSummary(agents) {
    const counts = Object.fromEntries(TASK_STATUSES.map(s => [s,0]));
    for (const row of db.prepare('SELECT status, count(*) AS n FROM tasks GROUP BY status').all()) counts[row.status] = row.n;
    const total = Object.values(counts).reduce((n,k) => n+k,0);
    const awaitingHuman = db.prepare(`SELECT count(*) AS n FROM tasks t JOIN runs r ON t.active_run_id=r.id
      WHERE t.status='review' AND r.status='awaiting_human'`).get().n;
    const since = new Date(Date.now()-86400000).toISOString();
    const messages24h = db.prepare('SELECT COUNT(*) AS c FROM messages WHERE created_at >= ?').get(since).c;
    return {
      counts: {...counts, total, awaitingHuman, inProgress:counts.in_progress, inReview:counts.review},
      stats: { agentsConnected:agents.filter(a => a.kind==='agent' && a.integration?.configured).length,
        agentsTotal:agents.filter(a => a.kind==='agent').length, messages24h }
    };
  }

  function getOverview() {
    const agents = listAgents().filter(a => a.kind === 'agent');
    const select = sql => db.prepare(sql).all().map(taskOut);
    const inProgress = select("SELECT * FROM tasks WHERE status='in_progress' ORDER BY seq");
    const awaitingHuman = select(`SELECT t.* FROM tasks t JOIN runs r ON t.active_run_id=r.id
      WHERE t.status='review' AND r.status='awaiting_human' ORDER BY t.seq`);
    return { generatedAt:iso(), ...dashboardSummary(agents), projects:listProjects(), agents,
      followUp:select(`SELECT t.* FROM tasks t LEFT JOIN runs r ON r.id=t.active_run_id
        WHERE (t.status='review' AND coalesce(r.status,'')!='awaiting_human')
        OR (t.status='ready' AND EXISTS(SELECT 1 FROM runs WHERE task_id=t.id)) ORDER BY t.updated_at DESC`),
      pausedMeetings:db.prepare("SELECT id,topic,project_id,reason FROM meetings WHERE status='paused' ORDER BY updated_at DESC").all(),
      awaitingHuman, inProgress, recentActivity:listActivities(14) };
  }

  // ---------- MCP tool layer ----------

  const toolHandlers = {
    run_checks(actor,args){
      requireAgent(actor);
      const taskId=text(args.taskId,'taskId',{required:true,max:80});
      const row=taskRow(taskId);
      if(!row)throw new HubError('任务不存在',404);
      plans.ready(row);
      return checks.start(actor,{taskId,stepId:args.stepId});
    },
    project_memory(actor,args){requireAgent(actor);return workspace.memory(actor,args);},
    meeting_reply(actor,args){requireAgent(actor);return workspace.speak(actor,args);},
    whoami(actor) {
      requireAgent(actor);
      const row = actorRow(actor.id);
      const mine = db.prepare(`SELECT COUNT(*) AS c FROM tasks WHERE assignee = ? AND status = 'in_progress'`).get(actor.id).c;
      const reviews = db.prepare(`SELECT COUNT(*) AS c FROM tasks WHERE reviewer = ? AND status = 'review'`).get(actor.id).c;
      return {
        actor: actorOut(actorRow(actor.id)), hub: '鲸桥 WhaleBridge', role: actorRow(actor.id).role,
        openTasks: mine, reviewTasks: reviews,
        unreadMentions: unreadMentionsFor(row, 50).length,
        rules: ['派活和最终验收只能由用户做，Agent 不要尝试绕过。', '先 get_inbox 看有没有找你的活；开工中用 report_progress 留进度；做完用 submit_for_review。', '被指定为评审人时，用 submit_review 给 pass 或 changes。'],
      };
    },
    get_inbox(actor, args = {}) {
      return getInbox(actor, args);
    },
    list_projects() {
      return {
        projects: listProjects().map((p) => ({ id: p.id, key: p.key, name: p.name, description: truncate(p.description, 180), counts: p.counts, total: p.total, progress: p.progress, status: p.status })),
      };
    },
    list_tasks(actor, args = {}) {
      const tasks = listTasks(actor, args).map(compactTask);
      return { count: tasks.length, tasks };
    },
    get_task(actor, args = {}) {
      const id = text(args.taskId, 'taskId', { max: 80, required: true });
      const detail = getTaskDetail(actor, id);
      return {
        task: detail.task,
        handoff:{latest:detail.history.find(s=>s.kind==='implement')||null,
          lastReturn:detail.history.find(s=>s.verdict==='changes')||null,
          lastReview:detail.history.find(s=>s.kind==='review')||null},
        comments: detail.messages.slice(-30),
        runs: detail.runs.map((r) => ({
          id: r.id, workflowName: r.workflowName, status: r.status, statusLabel: r.statusLabel, createdAt: r.createdAt,
          summary: truncate(r.summary, 1000), currentStep: r.currentStep ? { key: r.currentStep.key, name: r.currentStep.name, status: r.currentStep.status, assignee: r.currentStep.assigneeId } : null,
          steps: r.steps.map((s) => ({ key: s.key, name: s.name, status: s.status, assignee: s.assigneeId, verdict: s.verdict, summary: truncate(s.summary, 300) })),
        })),
      };
    },
    list_channels() {
      return {
        channels: listChannels().map((c) => ({ channel: c.channel, title: c.title, description: truncate(c.description, 140), kind: c.kind, lastMessageAt: c.updatedAt })),
        formats: ['lobby', 'project:<projectId>', 'task:<taskId>'],
      };
    },
    read_messages(actor, args = {}) {
      const channel = text(args.channel, 'channel', { max: 100, required: true });
      if(/^meeting:\d+$/.test(channel)){
        requireAgent(actor);
        return workspace.transcript(actor,Number(channel.slice(8)),args.afterId??0);
      }
      return listMessages(channel, { limit: args.limit ?? 30, afterId: args.afterId ?? 0 });
    },
    file_claims(actor,args) { requireAgent(actor); return claims.manage(actor,args); },
    read_attachment(actor,args) { return attachments.readTool(args); },
    post_message(actor, args = {}) {
      if(typeof args.channel==='string' && /^meeting:\d+$/.test(args.channel)){
        requireAgent(actor);
        const [key,...lines]=text(args.body,'body',{max:4100,required:true}).split(/\r?\n/);
        return workspace.speak(actor,{id:Number(args.channel.slice(8)),key,body:lines.join('\n')},'post_message');
      }
      const msg = postMessage(actor, { channel: text(args.channel, 'channel', { max: 100, required: true }), body: text(args.body, 'body', { max: 8000, required: true }), attachments: args.attachments, mentions: args.mentions, replyTo: args.replyTo });
      return { ok: true, message: msg };
    },
    create_task(actor, args = {}) {
      requireAgent(actor);
      const task = createTask(actor, {
        projectId: args.projectId, title: args.title, description: args.description, acceptance: args.acceptance,
        blockedBy:args.blockedBy,writePaths:args.writePaths,checks:args.checks,
        priority: args.priority, labels: args.labels, dueDate: args.dueDate, status: 'backlog', assignee: args.assignee, reviewer: args.reviewer,
      });
      return { ok: true, task: compactTask(task), note: '已放进「待整理」。什么时候派活由用户决定。' };
    },
    comment_on_task(actor, args = {}) {
      const taskId = text(args.taskId, 'taskId', { max: 80, required: true });
      const msg = postMessage(actor, { channel: `task:${taskId}`, body: text(args.body, 'body', { max: 8000, required: true }), mentions: args.mentions });
      return { ok: true, message: { id: msg.id, channel: msg.channel, createdAt: msg.createdAt, mentions: msg.mentions } };
    },
    report_progress(actor, args = {}) {
      requireAgent(actor);
      const taskId = text(args.taskId, 'taskId', { max: 80, required: true });
      const row = taskRow(taskId);
      if (!row) throw new HubError(`找不到任务「${taskId}」。`, 404, 'not_found');
      if (row.status !== 'in_progress' || row.assignee !== actor.id) throw new HubError('只能给自己名下「进行中」的任务报进度。', 403, 'not_assignee');
      const body = text(args.message, 'message', { max: 4000, required: true });
      let progress = row.progress;
      if (args.percent !== undefined && args.percent !== null) {
        const p = Number(args.percent);
        if (!Number.isFinite(p) || p < 0 || p > 100) throw new HubError('percent 要是 0–100 的数字。', 400, 'validation_error');
        progress = Math.round(p);
      }
      db.prepare('UPDATE tasks SET progress = ?, updated_at = ? WHERE id = ?').run(progress, iso(), taskId);
      const msg = postMessage(actor, { channel: `task:${taskId}`, body: `进度更新${args.percent !== undefined && args.percent !== null ? `（${progress}%）` : ''}：${body}`, mentions: args.mentions });
      return { ok: true, progress, messageId: msg.id };
    },
    submit_for_review(actor, args = {}) {
      requireAgent(actor);
      const taskId = text(args.taskId, 'taskId', { max: 80, required: true });
      const detail = submitForReview(actor, taskId, args);
      return {
        ok: true, taskId, status: detail.task.status, statusLabel: detail.task.statusLabel,
        reviewer: detail.task.reviewer ? detail.task.reviewer.id : null,
        message: detail.task.reviewer && detail.task.status === 'review' && detail.task.activeRun?.status === 'running'
          ? `已提交，等评审人 ${detail.task.reviewer.name} 给结论。` : '已提交，等用户验收。',
      };
    },
    submit_review(actor, args = {}) {
      requireAgent(actor);
      const taskId = text(args.taskId, 'taskId', { max: 80, required: true });
      const detail = submitReview(actor, taskId, args);
      return {
        ok: true, taskId, verdict: args.verdict, status: detail.task.status, statusLabel: detail.task.statusLabel,
        runStatus: detail.task.activeRun?.status || null, next: args.verdict === 'pass' ? '等用户验收。' : '已退回给执行 Agent 返工。',
      };
    },
    list_runs(actor, args = {}) {
      const runs = listRuns({ taskId: args.taskId, projectId: args.projectId, status: args.status, limit: args.limit ?? 20 });
      return { count: runs.length, runs: runs.map((r) => ({ id: r.id, taskId: r.taskId, taskTitle: r.task?.title, workflowName: r.workflowName, status: r.status, statusLabel: r.statusLabel, createdAt: r.createdAt, currentStep: r.currentStep ? { key: r.currentStep.key, name: r.currentStep.name, status: r.currentStep.status, assignee: r.currentStep.assigneeId } : null })) };
    },
    get_run(actor, args = {}) {
      return { run: getRun(actor, text(args.runId, 'runId', { max: 80, required: true })) };
    },
  };

  function callTool(actor, name, args = {}) {
    if (!actor || actor.kind === 'system') throw new HubError('需要有效的成员令牌。', 401, 'unauthorized');
    if (!Object.prototype.hasOwnProperty.call(toolHandlers, name)) throw new HubError(`没有这个工具：${name}`, 400, 'unknown_tool');
    if (args === null || typeof args !== 'object' || Array.isArray(args)) throw new HubError('工具参数需要是 JSON 对象。', 400, 'validation_error');
    if (name === 'get_inbox') {
      // Presence updates must never consume unread messages.
      const result = toolHandlers[name](actor, args);
      const cursor = result.mentions.at(-1)?.id;
      if (cursor) db.prepare('UPDATE agents SET inbox_cursor=max(inbox_cursor, ?) WHERE id=?').run(cursor, actor.id);
      markSeen(actor);
      return result;
    }
    if (actor.kind === 'agent') markSeen(actor);
    return toolHandlers[name](actor, args);
  }

  function toolNames() { return Object.keys(toolHandlers); }

  function systemMessageTo(channel, body, mentions = []) {
    const info = parseChannel(channel);
    return systemMessage(info.channel, body, { taskId: info.taskId, mentions });
  }

  return {
    transaction:transition, insertMessage, setWorkspace(value){workspace=value;},
    db, emitter, on: emitter.on.bind(emitter), emit,
    actorRow, actorOut, resolveActorRef, listAgents, markSeen, setIntegration, createAgent, updateAgent,
    setWorkflowHook(fn) { workflowHook = fn; },
    setOnMention(fn) { mentionHook = typeof fn === 'function' ? fn : null; },
    setOnHumanMention(fn) { mentionHook = typeof fn === 'function' ? fn : null; },
    systemMessageTo, addActivity,
    listProjects, createProject, updateProject,
    listTasks, getTaskDetail, createTask, createTaskImpl, updateTask, setTaskStatus,
    previewMerge, mergeRun, dispatchTask, submitForReview, submitReview, approveTask, requestChangesHuman, cancelRun,
    listWorkflows, getWorkflow, listRuns, getRun,
    parseChannel, postMessage, listMessages, searchMessages, listChannels, listActivities,
    teams, plans, checks, claims, attachments, dashboardSummary, getOverview, getInbox, callTool, toolNames,
  };
}
