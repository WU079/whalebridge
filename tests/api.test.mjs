import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHub } from '../src/app.mjs';

async function waitForEvent(reader, type = 'message.created', timeoutMs = 4000) {
  const decoder = new TextDecoder();
  const deadline = Date.now() + timeoutMs;
  let buf = '';
  while (Date.now() < deadline) {
    const { value, done } = await Promise.race([
      reader.read(),
      new Promise((resolve) => setTimeout(() => resolve({ value: undefined, done: false, timeout: true }), Math.max(20, deadline - Date.now()))),
    ]);
    if (done) break;
    if (!value) continue;
    buf += decoder.decode(value, { stream: true });
    const frames = buf.split('\n\n');
    buf = frames.pop() || '';
    for (const frame of frames) {
      const dataLine = frame.split('\n').find((l) => l.startsWith('data: '));
      if (!dataLine) continue;
      try {
        const ev = JSON.parse(dataLine.slice(6));
        if (ev.type === type) return ev;
      } catch { /* ignore */ }
    }
  }
  throw new Error(`timed out waiting for SSE ${type}`);
}

test('WhaleBridge API, permissions and Cezar-style workflow', async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-api-'));
  const hub = await createHub({ dataDir, port: 0, wakeConfig: { enabled: false } });
  const info = await hub.start();
  const base = info.url;
  const human = hub.secrets.humanToken;
  const tokens = hub.secrets.agents;

  async function call(method, route, token, body, headers = {}) {
    const res = await fetch(base + route, {
      method,
      headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...headers },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    let data = null;
    try { data = await res.json(); } catch { /* ignore */ }
    return { status: res.status, data };
  }
  async function tool(agent, name, args = {}) {
    return call('POST', '/api/tools/call', tokens[agent], { name, arguments: args });
  }
  const json = async (method, route, token, body) => {
    const r = await call(method, route, token, body);
    assert.ok(r.status >= 200 && r.status < 300, `${method} ${route} -> ${r.status} ${JSON.stringify(r.data)}`);
    return r.data;
  };

  try {
    await t.test('health is public; everything else needs a valid token', async () => {
      const health = await call('GET', '/api/health');
      assert.equal(health.status, 200);
      assert.equal(health.data.name, 'whalebridge');
      assert.equal((await call('GET', '/api/overview')).status, 401);
      assert.equal((await call('GET', '/api/overview', 'not-a-token')).status, 401);
      assert.equal((await call('GET', '/api/tasks/WB-1', 'nope')).status, 401);
    });

    await t.test('starter workspace contains the real project, five tasks and MCP tools', async () => {
      const boot = await json('GET', '/api/bootstrap', human);
      assert.equal(boot.me.id, 'human');
      assert.equal(boot.projects.length, 1);
      assert.equal(boot.projects[0].key, 'WB');
      assert.equal(boot.counts.total, 5);
      assert.equal(boot.counts.ready, 3);
      assert.equal(boot.toolCount, 19);
      assert.deepEqual(boot.workflows.map((w) => w.id), ['standard', 'direct']);
      const studio = await json('GET', '/api/studio', human);
      assert.equal(studio.tools.length, 19);
      assert.ok(studio.instructions.includes('鲸桥'));
      for (const name of ['get_inbox', 'submit_for_review', 'submit_review', 'post_message', 'report_progress']) {
        assert.ok(studio.tools.some((x) => x.name === name), name);
      }
      assert.equal(studio.tools.some((x) => /approve|dispatch|cancel/.test(x.name)), false, 'human-gate actions are not agent tools');
    });

    await t.test('project creation validates keys and creates a channel', async () => {
      let r = await call('POST', '/api/projects', human, { name: 'Bad', key: 'x', description: '' });
      assert.equal(r.status, 400);
      r = await call('POST', '/api/projects', human, { name: 'Bad', key: 'WB', description: '' });
      assert.equal(r.status, 409);
      const created = await json('POST', '/api/projects', human, { name: '第二条支流', key: 'LAB', description: '测试项目', color: '#be9bff' });
      assert.equal(created.project.key, 'LAB');
      const channels = await json('GET', '/api/channels', human);
      assert.ok(channels.channels.some((c) => c.channel === `project:${created.project.id}`));
      const msgs = await json('GET', `/api/messages?channel=project:${created.project.id}`, human);
      assert.match(msgs.messages[0].body, /已建立/);
    });

    const lab = await json('GET', '/api/projects', human).then((d) => d.projects.find((p) => p.key === 'LAB'));
    assert.ok(lab, 'LAB project exists');

    await t.test('human creates tasks; validation rejects empty title or same owner/reviewer', async () => {
      let r = await call('POST', '/api/tasks', human, { projectId: lab.id, title: '' });
      assert.equal(r.status, 400);
      r = await call('POST', '/api/tasks', human, { projectId: lab.id, title: 'x', assignee: 'dsh', reviewer: 'dsh' });
      assert.equal(r.status, 400);
      const made = await json('POST', '/api/tasks', human, {
        projectId: lab.id, title: '实现协作总线', description: '目标\n\n- A\n- B', acceptance: '- [ ] A 可用\n- [ ] B 可验',
        status: 'ready', priority: 'high', assignee: 'dsh', reviewer: 'codex', labels: ['backend', 'MCP'], dueDate: '2027-01-15',
      });
      assert.equal(made.task.id, 'LAB-1');
      assert.equal(made.task.status, 'ready');
      assert.deepEqual(made.task.labels, ['backend', 'MCP']);
    });

    await t.test('agents cannot call human interfaces, dispatch, approve or create active tasks', async () => {
      let r = await call('POST', '/api/tasks/LAB-1/action', tokens.dsh, { action: 'dispatch', assignee: 'dsh', reviewer: 'codex' });
      assert.equal(r.status, 403);
      r = await call('POST', '/api/tasks/LAB-1/action', tokens.codex, { action: 'approve', note: 'self approve' });
      assert.equal(r.status, 403);
      r = await call('POST', '/api/tasks', tokens.dsh, { projectId: lab.id, title: 'agent active task', status: 'in_progress' });
      assert.equal(r.status, 403);
      r = await call('POST', '/api/projects', tokens.dsh, { name: 'agent project', key: 'AGP' });
      assert.equal(r.status, 403);
      r = await tool('dsh', 'approve_task', { taskId: 'LAB-1' });
      assert.equal(r.status, 400);
      assert.equal(r.data.error.code, 'unknown_tool');
    });

    await t.test('agent can propose a backlog task but not choose its state', async () => {
      const r = await tool('codex', 'create_task', { projectId: lab.id, title: '补一份性能验证', description: '测 p95', priority: 'medium' });
      assert.equal(r.status, 200);
      assert.equal(r.data.result.task.status, 'backlog');
      assert.equal(r.data.result.task.id, 'LAB-2');
    });

    let runId;
    await t.test('owner dispatches standard flow; steps, inbox and mentions line up', async () => {
      const dispatched = await json('POST', '/api/tasks/LAB-1/action', human, { action: 'dispatch', assignee: 'dsh', reviewer: 'codex', workflowId: 'standard' });
      assert.equal(dispatched.task.status, 'in_progress');
      assert.equal(dispatched.task.activeRun.status, 'running');
      runId = dispatched.task.activeRun.id;
      assert.match(runId, /^R-[0-9A-F]{6}$/);
      assert.deepEqual(dispatched.task.activeRun.steps.map((s) => `${s.key}:${s.status}:${s.assigneeId}`), ['implement:in_progress:dsh', 'review:pending:codex', 'human_gate:pending:null']);
      const dshInbox = (await tool('dsh', 'get_inbox')).data.result;
      assert.ok(dshInbox.tasks.some((x) => x.id === 'LAB-1'));
      assert.ok(dshInbox.mentions.some((m) => m.channel === 'task:LAB-1'));
      const codexInbox = (await tool('codex', 'get_inbox')).data.result;
      assert.equal(codexInbox.reviews.length, 0, 'reviewer is not asked before implementation is submitted');
      let r = await call('POST', '/api/tasks/LAB-1/action', human, { action: 'dispatch', assignee: 'dsh', reviewer: 'codex' });
      assert.equal(r.status, 409, 'cannot dispatch the same task twice while it is active');
    });

    await t.test('gate: report_progress is assignee-only; owner cannot accept a running task', async () => {
      let r = await tool('codex', 'report_progress', { taskId: 'LAB-1', message: 'not mine', percent: 10 });
      assert.equal(r.status, 403);
      r = await call('POST', '/api/tasks/LAB-1/action', human, { action: 'approve', note: 'too early' });
      assert.equal(r.status, 409);
      r = await tool('dsh', 'report_progress', { taskId: 'LAB-1', message: '总线骨架完成', percent: 40 });
      assert.equal(r.status, 200);
      assert.equal(r.data.result.progress, 40);
      r = await tool('dsh', 'report_progress', { taskId: 'LAB-1', message: 'bad percent', percent: 120 });
      assert.equal(r.status, 400);
    });

    await t.test('gate: only assignee submits; only named reviewer reviews; no self-review', async () => {
      let r = await tool('codex', 'submit_for_review', { taskId: 'LAB-1', summary: 'not implementer' });
      assert.equal(r.status, 403);
      r = await tool('dsh', 'submit_review', { taskId: 'LAB-1', verdict: 'pass', summary: 'cannot review self' });
      assert.equal(r.status, 403);
      r = await tool('dsh', 'submit_for_review', { taskId: 'LAB-1', summary: '实现完成，等待评审。', handoff: '验证：单测通过' });
      assert.equal(r.status, 200);
      assert.equal(r.data.result.status, 'review');
      assert.equal(r.data.result.reviewer, 'codex');
      let detail = await json('GET', '/api/tasks/LAB-1', human);
      assert.equal(detail.task.activeRun.status, 'running');
      assert.equal(detail.task.activeRun.currentStep.key, 'review');
      assert.equal((await call('POST', '/api/tasks/LAB-1/action', human, { action: 'approve', note: 'skip review' })).status, 409);
      r = await tool('dsh', 'submit_for_review', { taskId: 'LAB-1', summary: 'again' });
      assert.equal(r.status, 409);
      const inbox = (await tool('codex', 'get_inbox')).data.result;
      assert.ok(inbox.reviews.some((x) => x.id === 'LAB-1'));
    });

    await t.test('changes verdict opens round 2; ledger keeps every round', async () => {
      const r = await tool('codex', 'submit_review', { taskId: 'LAB-1', verdict: 'changes', summary: '缺性能数据，请补。' });
      assert.equal(r.status, 200);
      let detail = await json('GET', '/api/tasks/LAB-1', human);
      assert.equal(detail.task.status, 'in_progress');
      assert.equal(detail.task.activeRun.status, 'running');
      assert.equal(detail.task.activeRun.steps.length, 5);
      assert.deepEqual(detail.task.activeRun.steps.map((s) => `${s.key}:${s.status}`), ['implement:done', 'review:done', 'human_gate:pending', 'implement:in_progress', 'review:pending']);
      assert.equal(detail.task.activeRun.steps[3].name, '实施 · 第 2 轮');
    });

    await t.test('second submission → reviewer pass → Awaiting owner (not done)', async () => {
      let r = await tool('dsh', 'report_progress', { taskId: 'LAB-1', message: '已补性能脚本', percent: 85 });
      assert.equal(r.status, 200);
      r = await tool('dsh', 'submit_for_review', { taskId: 'LAB-1', stepId:(await json('GET','/api/tasks/LAB-1',human)).task.next.stepId, summary: '已补性能验证。', handoff: 'p95=110ms' });
      assert.equal(r.status, 200);
      r = await tool('codex', 'submit_review', { taskId: 'LAB-1', stepId:(await json('GET','/api/tasks/LAB-1',human)).task.next.stepId, verdict: 'pass', summary: '复查通过。' });
      assert.equal(r.status, 200);
      assert.equal(r.data.result.runStatus, 'awaiting_human');
      let detail = await json('GET', '/api/tasks/LAB-1', human);
      assert.equal(detail.task.status, 'review');
      assert.equal(detail.task.activeRun.status, 'awaiting_human');
      assert.equal((await call('POST', '/api/tasks/LAB-1/action', tokens.dsh, { action: 'approve', note: 'agent cannot approve' })).status, 403);
    });

    await t.test('owner request-changes at the human gate creates another implementation round', async () => {
      let r = await call('POST', '/api/tasks/LAB-1/action', human, { action: 'request_changes', note: '' });
      assert.equal(r.status, 400);
      r = await call('POST', '/api/tasks/LAB-1/action', human, { action: 'request_changes', note: '再补一条异常路径测试。' });
      assert.equal(r.status, 200);
      const detail = await json('GET', '/api/tasks/LAB-1', human);
      assert.equal(detail.task.status, 'in_progress');
      assert.equal(detail.task.activeRun.status, 'running');
      assert.equal(detail.task.activeRun.steps.length, 7);
      assert.equal(detail.task.activeRun.currentStep.key, 'implement');
      assert.equal(detail.task.activeRun.currentStep.name, '实施 · 第 3 轮');
      const r3 = await tool('dsh', 'submit_for_review', { taskId: 'LAB-1', stepId:(await json('GET','/api/tasks/LAB-1',human)).task.next.stepId, summary: '补了异常路径测试。' });
      assert.equal(r3.status, 200);
      const r4 = await tool('codex', 'submit_review', { taskId: 'LAB-1', stepId:(await json('GET','/api/tasks/LAB-1',human)).task.next.stepId, verdict: 'pass', summary: '通过。' });
      assert.equal(r4.status, 200);
    });

    await t.test('owner acceptance completes the task and closes every step', async () => {
      const r = await call('POST', '/api/tasks/LAB-1/action', human, { action: 'approve', note: '验收通过。' });
      assert.equal(r.status, 200);
      const detail = await json('GET', '/api/tasks/LAB-1', human);
      assert.equal(detail.task.status, 'done');
      assert.equal(detail.task.progress, 100);
      assert.equal(detail.task.activeRun.status, 'completed');
      assert.equal(detail.task.activeRun.steps.every((s) => s.status === 'done'), true);
      assert.equal(detail.task.activeRun.steps.filter((s) => s.key === 'human_gate').length, 2);
      const run = await json('GET', `/api/runs/${runId}`, human);
      assert.equal(run.run.id, runId);
      assert.equal(run.run.workflowId, 'standard');
      assert.ok(run.run.summary.includes('补了异常路径测试'));
      const overview = await json('GET', '/api/overview', human);
      assert.equal(overview.counts.done, 1);
      assert.equal(overview.counts.awaitingHuman, 0);
      const runs = await json('GET', `/api/runs?taskId=LAB-1`, human);
      assert.equal(runs.runs.length, 1);
    });

    await t.test('direct workflow skips peer review and lands in owner acceptance', async () => {
      const made = await json('POST', '/api/tasks', human, { projectId: lab.id, title: '快速文案修订', status: 'ready', assignee: 'antigravity' });
      const dispatched = await json('POST', `/api/tasks/${made.task.id}/action`, human, { action: 'dispatch', assignee: 'antigravity', workflowId: 'direct' });
      assert.deepEqual(dispatched.task.activeRun.steps.map((s) => `${s.key}:${s.status}`), ['implement:in_progress', 'human_gate:pending']);
      const sub = await tool('antigravity', 'submit_for_review', { taskId: made.task.id, summary: '文案已修订。' });
      assert.equal(sub.status, 200);
      assert.equal(sub.data.result.status, 'review');
      const detail = await json('GET', `/api/tasks/${made.task.id}`, human);
      assert.equal(detail.task.activeRun.status, 'awaiting_human');
      assert.equal(detail.task.activeRun.currentStep.key, 'human_gate');
    });

    await t.test('cancel run returns task to Ready and preserves history; re-dispatch works', async () => {
      const made = await json('POST', '/api/tasks', human, { projectId: lab.id, title: '取消后重派', status: 'ready' });
      const d = await json('POST', `/api/tasks/${made.task.id}/action`, human, { action: 'dispatch', assignee: 'dsh', reviewer: 'codex' });
      const rid = d.task.activeRun.id;
      let r = await call('POST', `/api/tasks/${made.task.id}/action`, human, { action: 'cancel', note: '方向先对一下' });
      assert.equal(r.status, 200);
      let detail = await json('GET', `/api/tasks/${made.task.id}`, human);
      assert.equal(detail.task.status, 'ready');
      assert.equal(detail.task.activeRunId, null);
      const oldRun = await json('GET', `/api/runs/${rid}`, human);
      assert.equal(oldRun.run.status, 'cancelled');
      r = await tool('dsh', 'report_progress', { taskId: made.task.id, message: 'after cancel' });
      assert.equal(r.status, 403, 'cancelled task refuses progress updates');
      const d2 = await json('POST', `/api/tasks/${made.task.id}/action`, human, { action: 'dispatch', assignee: 'codex', reviewer: 'antigravity', workflowId: 'standard' });
      assert.equal(d2.task.activeRun.status, 'running');
      assert.notEqual(d2.task.activeRun.id, rid);
      const list = await json('GET', `/api/runs?taskId=${made.task.id}`, human);
      assert.equal(list.runs.length, 2);
    });

    await t.test('human drag/status rules: Ready ↔ Backlog allowed, bypassing workflow is blocked', async () => {
      let r = await call('POST', '/api/tasks/LAB-2/action', human, { action: 'ready' });
      assert.equal(r.status, 200);
      assert.equal(r.data.task.status, 'ready');
      r = await call('POST', '/api/tasks/LAB-2/action', human, { action: 'backlog' });
      assert.equal(r.status, 200);
      r = await call('POST', '/api/tasks/LAB-1/action', human, { action: 'ready' });
      assert.equal(r.status, 200, 'moving a Done task to Ready reopens it');
      let detail = await json('GET', '/api/tasks/LAB-1', human);
      assert.equal(detail.task.status, 'ready');
      assert.equal(detail.task.progress, 0);
      r = await call('POST', '/api/tasks/LAB-1/action', human, { action: 'dispatch', assignee: 'dsh', reviewer: 'codex' });
      assert.equal(r.status, 200);
      r = await call('POST', '/api/tasks/LAB-1/action', human, { action: 'ready' });
      assert.equal(r.status, 409, 'active run cannot be dragged to Ready');
    });

    await t.test('messages: @mentions resolve by handle; inbox unread is consumed once; channels validate', async () => {
      let r = await tool('codex', 'post_message', { channel: 'lobby', body: '@用户 请看一下大厅的消息。也 @Antigravity 一下。' });
      assert.equal(r.status, 200);
      assert.deepEqual(new Set(r.data.result.message.mentions), new Set(['human', 'antigravity']));
      await tool('dsh', 'get_inbox'); // unrelated: consume dsh inbox
      // Directly test human mention via last-seen on antigravity: first get_inbox consumes, second should not repeat the same mention.
      const first = (await tool('antigravity', 'get_inbox')).data.result;
      assert.ok(first.mentions.some((m) => m.body.includes('请看一下大厅的消息')), 'mention delivered to antigravity');
      const second = (await tool('antigravity', 'get_inbox')).data.result;
      assert.equal(second.mentions.some((m) => m.body.includes('请看一下大厅的消息')), false, 'same mention is not delivered twice');
      r = await tool('dsh', 'post_message', { channel: 'lobby', body: 'hello @Codex' });
      const read = await json('GET', '/api/messages?channel=lobby&limit=5', human);
      assert.ok(read.messages.some((m) => m.authorId === 'dsh' && m.mentions.includes('codex')));
      r = await tool('dsh', 'post_message', { channel: 'nowhere', body: 'x' });
      assert.equal(r.status, 400);
      r = await tool('dsh', 'post_message', { channel: 'lobby', body: '   ' });
      assert.equal(r.status, 400);
      r = await tool('dsh', 'post_message', { channel: 'lobby', body: 'hi', mentions: ['nobody'] });
      assert.equal(r.status, 400);
      const channels = await json('GET', '/api/channels', human);
      const lobby = channels.channels.find((c) => c.channel === 'lobby');
      assert.ok(lobby.lastMessage);
    });

    await t.test('SSE stream delivers live message events', async () => {
      const controller = new AbortController();
      const res = await fetch(base + '/api/events?token=' + encodeURIComponent(human), { signal: controller.signal });
      assert.equal(res.status, 200);
      assert.match(res.headers.get('content-type') || '', /text\/event-stream/);
      const reader = res.body.getReader();
      const pending = waitForEvent(reader, 'message.created');
      await new Promise((resolve) => setTimeout(resolve, 100));
      await json('POST', '/api/messages', human, { channel: 'lobby', body: 'SSE live check' });
      const ev = await pending;
      assert.equal(ev.message.body, 'SSE live check');
      controller.abort();
    });

    await t.test('profile permissions, stable mentions and channel-scoped replies', async () => {
      const route = '/api/profiles/dsh';
      const profile = {name:'小鲸',color:'#233344'};
      assert.equal((await call('PATCH',route,tokens.dsh,profile)).status,403);
      for (const name of ['Codex','HUMAN','用户','鲸桥','@bad','']) {
        assert.equal((await call('PATCH',route,human,{...profile,name})).status,400);
      }
      await json('PATCH',route,human,profile);
      for (const body of ['@dsh','@DSH','@小鲸']) {
        const {message} = await json('POST','/api/messages',human,{channel:'lobby',body});
        assert.deepEqual(message.mentions,['dsh']);
        const reply = await tool('codex','post_message',{channel:'lobby',body:'收到',replyTo:message.id});
        assert.equal(reply.data.result.message.replyTo.body,body);
        assert.deepEqual(reply.data.result.message.mentions,[]);
        assert.equal((await call('POST','/api/messages',human,{channel:'project:whalebridge',body:'test',replyTo:message.id})).status,400);
      }
      await json('PATCH',route,human,{reset:true});
      const boot = await json('GET','/api/bootstrap',human);
      assert.equal(boot.agents.find(a=>a.id==='dsh').name,'DSH');
    });

    await t.test('integration status is persisted and human-only', async () => {
      let r = await call('POST', '/api/integrations/codex', tokens.codex, { configured: true });
      assert.equal(r.status, 403);
      const updated = await json('POST', '/api/integrations/codex', human, { configured: true, method: 'MCP (stdio)', configPath: '~/.codex/config.toml' });
      assert.equal(updated.agent.integration.configured, true);
      const agents = await json('GET', '/api/agents', human);
      assert.equal(agents.agents.find((a) => a.id === 'codex').integration.configured, true);
    });
  } finally {
    await hub.close();
    try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});
