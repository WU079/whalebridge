import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHub } from '../src/app.mjs';
import { buildHeadlessMcpPatch, resolveWakeTimeoutMs, timeoutDetail } from '../src/wake.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, { timeout = 5000, msg = 'condition' } = {}) {
  const start = Date.now();
  for (;;) {
    let v;
    try { v = await fn(); } catch { v = false; }
    if (v) return v;
    if (Date.now() - start > timeout) throw new Error(`timed out waiting for ${msg}`);
    await sleep(20);
  }
}

test('headless DSH wake patch follows the installed checkout and data dir, not hardcoded machine paths', () => {
  const root = path.join(os.tmpdir(), 'wb patch root');
  const dataDir = path.join(os.tmpdir(), 'wb patch data');
  const patch = buildHeadlessMcpPatch({ root, dataDir, command: '/usr/bin/node' });
  assert.match(patch, /name: '@deepseek-ai\/dsh-mcp-client'/);
  assert.ok(patch.includes('command: "/usr/bin/node"'));
  assert.ok(patch.includes(JSON.stringify(path.join(root, 'src', 'mcp.mjs'))));
  assert.ok(patch.includes(JSON.stringify(dataDir)));
  assert.match(patch, /ELECTRON_RUN_AS_NODE: "1"/);
  assert.doesNotMatch(patch, /Program Files|Deepseek Harness/);
});

test('wake defaults: master on, coordinator dsh, agent-to-agent enabled, depth 3', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-wake-defaults-'));
  const hub = await createHub({ dataDir, port: 0, wakeRunner: async () => ({ status: 'done', detail: 'unused' }) });
  try {
    const info = await hub.start();
    const res = await fetch(info.url + '/api/bootstrap', { headers: { authorization: 'Bearer ' + hub.secrets.humanToken } });
    const boot = await res.json();
    assert.deepEqual(boot.wake, { enabled: true, coordinator: 'dsh', agentWake: true, maxDepth: 3 });
  } finally {
    await hub.close();
    try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

test('timeout announcements report counts without copying cross-channel output', () => {
  const detail = timeoutDetail('Codex 会话超时', 600000, { stdout: 'room-a', stderr: 'room-b!' });
  assert.match(detail, /600 秒.*stdout 6 字符.*stderr 7 字符/);
  assert.doesNotMatch(detail, /room-/);
});

test('wake timeout defaults to 10 minutes and can be overridden by env per agent', () => {
  assert.equal(resolveWakeTimeoutMs('dsh', {}), 600000);
  assert.equal(resolveWakeTimeoutMs('codex', {}), 600000);
  assert.equal(resolveWakeTimeoutMs('antigravity', {}), 25000);
  assert.equal(resolveWakeTimeoutMs('dsh', { WHALE_WAKE_TIMEOUT_MS: '900000' }), 900000);
  assert.equal(resolveWakeTimeoutMs('codex', { WHALE_WAKE_TIMEOUT_MS: '900000', WHALE_WAKE_CODEX_TIMEOUT_MS: '300000' }), 300000);
  assert.equal(resolveWakeTimeoutMs('antigravity', { WHALE_WAKE_TIMEOUT_MS: '900000', WHALE_WAKE_ANTIGRAVITY_TIMEOUT_MS: '60000' }), 60000);
  assert.equal(resolveWakeTimeoutMs('dsh', { WHALE_WAKE_TIMEOUT_MS: 'nope' }), 600000);
  assert.equal(resolveWakeTimeoutMs('dsh', { WHALE_WAKE_TIMEOUT_MS: '500' }), 600000);
});

test('WhaleBridge @wake v2: triage, hand-off, work mode and safety caps', async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-wake2-'));
  const calls = [];
  // Start in the old inbox-only shape; individual tests switch the new routing on explicitly.
  const hub = await createHub({
    dataDir, port: 0,
    wakeConfig: { enabled: true, coordinator: '', agentWake: false },
    wakeRunner: async (agentId, prompt, ctx) => {
      calls.push({
        agentId, prompt, ids: ctx.jobs.map((j) => j.id), channels: ctx.jobs.map((j) => j.channel),
        roles: ctx.jobs.map((j) => j.role), depth: ctx.jobs[0]?.depth ?? 0, workspace: ctx.workspace,
      });
      return handler(agentId, prompt, ctx);
    },
  });
  const info = await hub.start();
  const base = info.url;
  const human = hub.secrets.humanToken;
  const tokens = hub.secrets.agents;
  const rootProject = path.resolve(import.meta.dirname, '..');

  async function call(method, route, token, body) {
    const res = await fetch(base + route, { method, headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body !== undefined ? { 'content-type': 'application/json' } : {}) }, body: body !== undefined ? JSON.stringify(body) : undefined });
    let data = null; try { data = await res.json(); } catch { /* ignore */ }
    return { status: res.status, data };
  }
  async function mention(token, channel, body) {
    const r = await call('POST', '/api/messages', token, { channel, body });
    assert.equal(r.status, 201, JSON.stringify(r.data));
    return r.data.message;
  }
  const jobs = (agentId) => hub.db.prepare('SELECT * FROM wake_jobs WHERE agent_id = ? ORDER BY id').all(agentId);
  const jobByTrigger = (messageId, agentId) => hub.db.prepare('SELECT * FROM wake_jobs WHERE trigger_message_id = ? AND agent_id = ?').get(messageId, agentId);
  const allJobsForTrigger = (messageId) => hub.db.prepare('SELECT * FROM wake_jobs WHERE trigger_message_id = ? ORDER BY id').all(messageId);
  const terminal = (j) => ['done', 'dispatched', 'failed', 'skipped'].includes(j.status);
  async function reply(agentId, channel, text) {
    const actor = hub.domain.actorOut(hub.domain.actorRow(agentId));
    hub.domain.callTool(actor, 'post_message', { channel, body: text });
  }
  async function agentPost(agentId, channel, body) {
    const actor = hub.domain.actorOut(hub.domain.actorRow(agentId));
    const result = hub.domain.callTool(actor, 'post_message', { channel, body });
    return result?.message || result;
  }
  // Default fake runner: simulate a useful answer in the first triggered channel.
  let handler = async (agentId, prompt, ctx) => {
    await reply(agentId, ctx.jobs[0].channel, `模拟回复：${agentId} 收到了`);
    return { status: 'done', detail: 'fake completed' };
  };

  try {
    await t.test('only the human can change wake settings; invalid values are rejected', async () => {
      let r = await call('PATCH', '/api/wake/config', tokens.dsh, { enabled: false });
      assert.equal(r.status, 403);
      r = await call('PATCH', '/api/wake/config', human, { coordinator: 'nobody' });
      assert.equal(r.status, 400);
      r = await call('PATCH', '/api/wake/config', human, { agentWake: 'yes' });
      assert.equal(r.status, 400);
      r = await call('PATCH', '/api/wake/config', human, {});
      assert.equal(r.status, 400);
      r = await call('PATCH', '/api/wake/config', human, { enabled: true, coordinator: 'dsh', agentWake: true });
      assert.equal(r.status, 200);
      assert.deepEqual(r.data, { enabled: true, coordinator: 'dsh', agentWake: true, maxDepth: 3 });
      // back to inbox-only baseline for the deterministic tests below
      r = await call('PATCH', '/api/wake/config', human, { coordinator: '', agentWake: false });
      assert.equal(r.status, 200);
      assert.equal(r.data.coordinator, '');
      assert.equal(r.data.agentWake, false);
    });

    await t.test('with both triggers off: agent/system mentions and human no-@ messages do not wake', async () => {
      let r = await call('POST', '/api/tools/call', tokens.codex, { name: 'post_message', arguments: { channel: 'lobby', body: '@DSH 这条不应唤醒', mentions: ['dsh'] } });
      assert.equal(r.status, 200);
      await mention(human, 'lobby', '普通消息，没有 @');
      await mention(human, 'lobby', '@用户 自言自语');
      await sleep(120);
      assert.equal(hub.db.prepare('SELECT COUNT(*) AS c FROM wake_jobs').get().c, 0);
    });

    await t.test('human @DSH wakes DSH in work mode: prompt carries workspace + native tools and reply lands in the room', async () => {
      const before = calls.length;
      const msg = await mention(human, 'task:WB-1', '@DSH 来任务室聊两句，看看唤醒是否通了');
      await waitFor(() => jobByTrigger(msg.id, 'dsh')?.status === 'done', { msg: 'DSH wake done' });
      const job = jobByTrigger(msg.id, 'dsh');
      assert.equal(job.channel, 'task:WB-1');
      assert.equal(job.depth, 0);
      assert.equal(job.role, 'worker');
      const c = calls.slice(before).find((x) => x.agentId === 'dsh');
      assert.ok(c);
      assert.match(c.prompt, /task:WB-1/);
      assert.match(c.prompt, /来任务室聊两句/);
      assert.match(c.prompt, /原生工具/);
      assert.ok(c.prompt.includes(`工作目录：${rootProject}`));
      assert.match(c.prompt, /data\/secrets\.json/);
      assert.equal(c.workspace, rootProject);
      const room = hub.db.prepare(`SELECT * FROM messages WHERE channel = 'task:WB-1' ORDER BY id`).all();
      assert.ok(room.some((m) => m.kind === 'system' && m.body.includes('正在唤醒 DSH')));
      assert.ok(room.some((m) => m.author_id === 'dsh' && m.body.includes('模拟回复：dsh 收到了')));
    });

    await t.test('master switch off keeps @ as inbox-only; agents cannot flip it', async () => {
      let r = await call('PATCH', '/api/wake/config', human, { enabled: false });
      assert.equal(r.status, 200);
      assert.equal(r.data.enabled, false);
      assert.equal((await call('GET', '/api/bootstrap', human)).data.wake.enabled, false);
      const beforeCalls = calls.length;
      const msg = await mention(human, 'lobby', '@Codex 关闭时这条只进收件箱');
      await sleep(150);
      assert.equal(jobByTrigger(msg.id, 'codex'), undefined);
      assert.equal(calls.length, beforeCalls);
      const inbox = await call('POST', '/api/tools/call', tokens.codex, { name: 'get_inbox', arguments: {} });
      assert.ok(inbox.data.result.mentions.some((m) => m.id === msg.id));
      r = await call('PATCH', '/api/wake/config', human, { enabled: true });
      assert.equal(r.status, 200);
    });

    await t.test('explicit multiple @ wakes several agents; agent-authored @ does not wake when Agent互@ is off', async () => {
      const before = calls.length;
      const msg = await mention(human, 'lobby', '@DSH @Codex 都来大厅说一句');
      await waitFor(() => ['dsh', 'codex'].every((id) => jobByTrigger(msg.id, id)?.status === 'done'), { msg: 'both replies done' });
      const fresh = calls.slice(before);
      assert.deepEqual(new Set(fresh.map((c) => c.agentId)), new Set(['dsh', 'codex']));
      const countBefore = hub.db.prepare('SELECT COUNT(*) AS c FROM wake_jobs').get().c;
      await reply('codex', 'lobby', '回复里 @DSH 和 @Antigravity，只是收件箱提及');
      await sleep(150);
      assert.equal(hub.db.prepare('SELECT COUNT(*) AS c FROM wake_jobs').get().c, countBefore);
    });

    await t.test('queued mentions coalesce into one batched wake and stay in the same workspace/chain', async () => {
      let release; let startedResolve;
      const gate = new Promise((r) => { release = r; });
      const started = new Promise((r) => { startedResolve = r; });
      let first = true;
      handler = async (agentId, prompt, ctx) => {
        if (first) { first = false; startedResolve(); }
        await gate;
        await reply(agentId, ctx.jobs[0].channel, `批量回复：${ctx.jobs.length} 条`);
        return { status: 'done', detail: 'batch complete' };
      };
      const beforeCalls = calls.length;
      const m1 = await mention(human, 'lobby', '@Antigravity 第一条');
      await started;
      await waitFor(() => jobs('antigravity').some((j) => j.trigger_message_id === m1.id && j.status === 'running'), { msg: 'antigravity running' });
      const m2 = await mention(human, 'lobby', '@Antigravity 第二条');
      const m3 = await mention(human, 'lobby', '@Antigravity 第三条');
      await sleep(100);
      assert.equal(jobByTrigger(m2.id, 'antigravity').status, 'queued');
      assert.equal(jobByTrigger(m3.id, 'antigravity').status, 'queued');
      release();
      await waitFor(() => [m1, m2, m3].every((m) => terminal(jobByTrigger(m.id, 'antigravity')) && jobByTrigger(m.id, 'antigravity').status === 'done'), { msg: 'antigravity batch done' });
      const fresh = calls.slice(beforeCalls).filter((c) => c.agentId === 'antigravity');
      assert.equal(fresh.length, 2, 'one running wake + one batched queued wake');
      assert.equal(fresh[1].ids.length, 2);
      assert.match(fresh[1].prompt, /第二条/);
      assert.match(fresh[1].prompt, /第三条/);
      assert.ok(hub.db.prepare(`SELECT 1 FROM messages WHERE author_id = 'antigravity' AND body LIKE '批量回复：2 条'`).get());
    });

    await t.test('queue overflow is visibly explained and does not spawn beyond the pending cap', async () => {
      let release; let startedResolve;
      const gate = new Promise((r) => { release = r; });
      const started = new Promise((r) => { startedResolve = r; });
      let first = true;
      handler = async (agentId, prompt, ctx) => {
        if (first) { first = false; startedResolve(); }
        await gate;
        await reply(agentId, ctx.jobs[0].channel, 'codex 队列测试回复');
        return { status: 'done', detail: 'ok' };
      };
      const firstMsg = await mention(human, 'lobby', '@Codex 占住队列');
      await started;
      await waitFor(() => jobByTrigger(firstMsg.id, 'codex')?.status === 'running', { msg: 'codex running' });
      const ids = [];
      for (let i = 0; i < 7; i++) { const m = await mention(human, 'lobby', `@Codex 排队 ${i}`); ids.push(m.id); }
      await sleep(100);
      const statuses = ids.map((id) => jobByTrigger(id, 'codex').status);
      assert.equal(statuses.filter((s) => s === 'queued').length, 5);
      assert.equal(statuses.filter((s) => s === 'skipped').length, 2);
      assert.ok(hub.db.prepare(`SELECT 1 FROM messages WHERE channel = 'lobby' AND kind = 'system' AND body LIKE '%唤醒队列太满了%'`).get());
      release();
      await waitFor(() => jobs('codex').every(terminal), { timeout: 7000, msg: 'codex queue drained' });
      assert.equal(jobs('codex').filter((j) => ids.includes(j.trigger_message_id)).filter((j) => j.status === 'failed').length, 0);
    });

    await t.test('failure is explained in-channel and leaves the mention in the inbox', async () => {
      handler = async () => ({ status: 'failed', detail: '模拟通道离线' });
      const msg = await mention(human, 'project:whalebridge', '@Codex 试试失败路径');
      await waitFor(() => jobByTrigger(msg.id, 'codex')?.status === 'failed', { msg: 'failed job recorded' });
      const job = jobByTrigger(msg.id, 'codex');
      assert.match(job.detail, /模拟通道离线/);
      assert.ok(hub.db.prepare(`SELECT * FROM messages WHERE channel = 'project:whalebridge' AND kind = 'system' AND body LIKE '%没能自动唤醒 Codex%'`).all().some((m) => m.body.includes('模拟通道离线')));
      assert.ok(hub.db.prepare(`SELECT 1 FROM messages WHERE id = ?`).get(msg.id));
      const inbox = await call('POST', '/api/tools/call', tokens.codex, { name: 'get_inbox', arguments: {} });
      assert.ok(inbox.data.result.mentions.some((m) => m.id === msg.id));
    });

    await t.test('Antigravity dispatch is recorded without pretending a public reply was seen', async () => {
      handler = async () => ({ status: 'dispatched', detail: 'conversation abc12345' });
      const msg = await mention(human, 'lobby', '@Antigravity 派发测试');
      await waitFor(() => jobByTrigger(msg.id, 'antigravity')?.status === 'dispatched', { msg: 'dispatched job recorded' });
      assert.match(jobByTrigger(msg.id, 'antigravity').detail, /conversation/);
      assert.ok(hub.db.prepare(`SELECT 1 FROM activities WHERE type = 'wake.dispatched' ORDER BY id DESC LIMIT 1`).get());
    });

    await t.test('workspace follows project.repoPath and the prompt grants work-capable native tools', async () => {
      const workDir = path.join(dataDir, 'work');
      fs.mkdirSync(workDir, { recursive: true });
      let r = await call('PATCH', '/api/projects/whalebridge', human, { repoPath: workDir });
      assert.equal(r.status, 200);
      handler = async (agentId, prompt, ctx) => { await reply(agentId, ctx.jobs[0].channel, '工作区测试回复'); return { status: 'done', detail: 'ok' }; };
      const before = calls.length;
      const msg = await mention(human, 'task:WB-2', '@DSH 在工作区检查一下');
      await waitFor(() => jobByTrigger(msg.id, 'dsh')?.status === 'done', { msg: 'workspace job done' });
      const c = calls.slice(before).find((x) => x.agentId === 'dsh');
      assert.equal(c.workspace, workDir);
      assert.equal(jobByTrigger(msg.id, 'dsh').workspace, workDir);
      assert.ok(c.prompt.includes(`工作目录：${workDir}`));
      assert.match(c.prompt, /可以在.*使用原生工具读写文件、运行命令和测试/);
      await call('PATCH', '/api/projects/whalebridge', human, { repoPath: rootProject });
    });

    await t.test('no-@ human message wakes the coordinator, who can @ a teammate: depth 1, same chain, parent job recorded', async () => {
      let r = await call('PATCH', '/api/wake/config', human, { coordinator: 'dsh', agentWake: true });
      assert.equal(r.status, 200);
      handler = async (agentId, prompt, ctx) => {
        if (agentId === 'dsh') {
          await reply('dsh', ctx.jobs[0].channel, '@Codex 这条更适合你，请接力回一句。');
          // The summary line mentions @Codex again; one agent turn must only wake Codex once.
          await reply('dsh', ctx.jobs[0].channel, '@用户 已交给 @Codex 接力，等它回应。');
          return { status: 'done', detail: 'coordinator delegated' };
        }
        if (agentId === 'codex') {
          await reply('codex', ctx.jobs[0].channel, 'Codex 接力收到。');
          return { status: 'done', detail: 'teammate replied' };
        }
        return { status: 'done', detail: 'unexpected' };
      };
      const before = calls.length;
      const msg = await mention(human, 'lobby', '有件小事，交给值守判断一下该怎么处理。');
      await waitFor(() => {
        const root = jobByTrigger(msg.id, 'dsh');
        if (!root || root.status !== 'done') return false;
        const dshMsg = hub.db.prepare(`SELECT * FROM messages WHERE author_id = 'dsh' AND channel = 'lobby' AND body LIKE '%@Codex%' AND id > ?`).get(msg.id);
        if (!dshMsg) return false;
        return allJobsForTrigger(dshMsg.id).some((j) => j.agent_id === 'codex' && j.status === 'done');
      }, { msg: 'coordinator hand-off done' });
      const root = jobByTrigger(msg.id, 'dsh');
      assert.equal(root.role, 'coordinator');
      assert.equal(root.depth, 0);
      assert.equal(root.chain_id, `m${msg.id}`);
      const dshMsg = hub.db.prepare(`SELECT * FROM messages WHERE author_id = 'dsh' AND channel = 'lobby' AND body LIKE '%@Codex%' AND id > ?`).get(msg.id);
      assert.ok(dshMsg);
      assert.ok(dshMsg.mentions.includes('codex'));
      const child = jobByTrigger(dshMsg.id, 'codex');
      assert.equal(child.role, 'worker');
      assert.equal(child.depth, 1);
      assert.equal(child.chain_id, `m${msg.id}`);
      assert.equal(child.parent_job_id, root.id);
      const fresh = calls.slice(before);
      const cDsh = fresh.find((c) => c.agentId === 'dsh');
      const cCodex = fresh.find((c) => c.agentId === 'codex');
      assert.match(cDsh.prompt, /没有 @ 任何 Agent/);
      assert.match(cDsh.prompt, /调度者/);
      assert.match(cDsh.prompt, /原生工具/);
      assert.match(cDsh.prompt, /Codex（@Codex/);
      assert.match(cCodex.prompt, /这条更适合你/);
      assert.match(cCodex.prompt, /原生工具/);
      assert.ok(hub.db.prepare(`SELECT 1 FROM messages WHERE channel = 'lobby' AND kind = 'system' AND body LIKE '%接管这条未 @ 的消息%'`).get());
      assert.ok(hub.db.prepare(`SELECT * FROM messages WHERE channel = 'lobby' AND author_id = 'codex' AND body = 'Codex 接力收到。'`).get());
      assert.equal(hub.db.prepare(`SELECT COUNT(*) AS c FROM wake_jobs WHERE agent_id = 'codex' AND chain_id = ? AND depth = 1`).get(`m${msg.id}`).c, 1, 'same teammate mentioned twice in one coordinator turn wakes only once');
    });

    await t.test('Agent互@ toggle: allowed -> other agents wake, self is ignored; blocked -> nothing wakes', async () => {
      handler = async (agentId, prompt, ctx) => { await reply(agentId, ctx.jobs[0].channel, `互@回复：${agentId}`); return { status: 'done', detail: 'ok' }; };
      // allow + maybe recent context exists for antigravity (depth from earlier); ensure a clean chain via a short context-safe target
      const msg1 = await agentPost('antigravity', 'lobby', '@DSH @Codex @Antigravity 同伴互@测试');
      await waitFor(() => ['dsh', 'codex'].every((id) => jobByTrigger(msg1.id, id)?.status === 'done'), { msg: 'agent-to-agent wakes done' });
      assert.equal(jobByTrigger(msg1.id, 'antigravity'), undefined, 'author never wakes itself');
      assert.ok(jobByTrigger(msg1.id, 'dsh').depth >= 1);
      assert.ok(jobByTrigger(msg1.id, 'codex').depth >= 1);
      // block
      let r = await call('PATCH', '/api/wake/config', human, { agentWake: false });
      assert.equal(r.data.agentWake, false);
      const countBefore = hub.db.prepare('SELECT COUNT(*) AS c FROM wake_jobs').get().c;
      const before = calls.length;
      const msg2 = await agentPost('antigravity', 'lobby', '@DSH 关闭互@后这条不应唤醒');
      await sleep(150);
      assert.equal(hub.db.prepare('SELECT COUNT(*) AS c FROM wake_jobs').get().c, countBefore);
      assert.equal(calls.length, before);
      assert.equal(jobByTrigger(msg2.id, 'dsh'), undefined);
      // allow again for the depth test
      r = await call('PATCH', '/api/wake/config', human, { agentWake: true });
      assert.equal(r.data.agentWake, true);
    });

    await t.test('finished synchronous wake drops its hand-off context; a later message starts a fresh chain', async () => {
      handler = async (agentId, prompt, ctx) => {
        if (agentId === 'dsh') await reply('dsh', ctx.jobs[0].channel, '@Codex 请接力看这条');
        else await reply(agentId, ctx.jobs[0].channel, '接力收到。');
        return { status: 'done', detail: 'ok' };
      };
      const first = await mention(human, 'lobby', '@DSH 第一条：叫 Codex 接力');
      await waitFor(() => {
        const root = jobByTrigger(first.id, 'dsh');
        if (!root || root.status !== 'done') return false;
        const handoff = hub.db.prepare(`SELECT * FROM messages WHERE author_id = 'dsh' AND channel = 'lobby' AND body LIKE '%请接力看这条%' AND id > ?`).get(first.id);
        return Boolean(handoff && jobByTrigger(handoff.id, 'codex')?.status === 'done');
      }, { msg: 'first hand-off finished' });
      // DSH's wake has returned (status=done). A later independent message from DSH must not inherit
      // that turn's depth or its already-contacted teammate set (which would silently suppress Codex).
      const later = await agentPost('dsh', 'lobby', '@Codex 这是一条新的独立消息，请接力。');
      await waitFor(() => jobByTrigger(later.id, 'codex')?.status === 'done', { msg: 'later message wakes Codex on a fresh chain' });
      const job = jobByTrigger(later.id, 'codex');
      assert.equal(job.depth, 1);
      assert.equal(job.chain_id, `m${later.id}`);
      assert.equal(job.parent_job_id, null);
    });

    await t.test('hand-off chain stops at max depth 3 and records a skipped max_depth job', async () => {
      let r = await call('PATCH', '/api/wake/config', human, { coordinator: 'dsh', agentWake: true });
      assert.equal(r.status, 200);
      const next = { dsh: ['codex', '@Codex 继续接力'], codex: ['antigravity', '@Antigravity 继续接力'], antigravity: ['dsh', '@DSH 继续接力'] };
      handler = async (agentId, prompt, ctx) => {
        const [target, body] = next[agentId];
        await reply(agentId, ctx.jobs[0].channel, body);
        return { status: 'done', detail: `handed to ${target}` };
      };
      const msg = await mention(human, 'lobby', '深度链测试：请开始接力。');
      await waitFor(() => {
        const rows = hub.db.prepare(`SELECT * FROM wake_jobs WHERE chain_id = ? ORDER BY id`).all(`m${msg.id}`);
        const skipped = rows.find((x) => x.status === 'skipped' && x.detail === 'max_depth');
        return skipped && rows.filter((x) => x.status === 'done').length === 4;
      }, { timeout: 6000, msg: 'max-depth chain terminal' });
      await sleep(150);
      const rows = hub.db.prepare(`SELECT * FROM wake_jobs WHERE chain_id = ? ORDER BY id`).all(`m${msg.id}`);
      assert.deepEqual(rows.filter((x) => x.status === 'done').map((x) => `${x.agent_id}:${x.depth}`), ['dsh:0', 'codex:1', 'antigravity:2', 'dsh:3']);
      const skipped = rows.filter((x) => x.status === 'skipped' && x.detail === 'max_depth');
      assert.equal(skipped.length, 1);
      assert.equal(skipped[0].agent_id, 'codex');
      assert.equal(skipped[0].depth, 4);
      assert.ok(hub.db.prepare(`SELECT 1 FROM activities WHERE type = 'wake.skipped' AND summary LIKE '%最大深度%'`).get());
      // nothing further should run
      const totalAfter = rows.length;
      await sleep(200);
      assert.equal(hub.db.prepare(`SELECT COUNT(*) AS c FROM wake_jobs WHERE chain_id = ?`).get(`m${msg.id}`).c, totalAfter);
    });

    await t.test('state endpoint is human-only and exposes the selectable settings + job audit', async () => {
      assert.equal((await call('GET', '/api/wake', tokens.codex)).status, 403);
      const state = await call('GET', '/api/wake', human);
      assert.equal(state.status, 200);
      assert.equal(state.data.enabled, true);
      assert.equal(state.data.coordinator, 'dsh');
      assert.equal(state.data.agentWake, true);
      assert.equal(state.data.maxDepth, 3);
      assert.ok(Array.isArray(state.data.jobs) && state.data.jobs.some((j) => j.role === 'coordinator'));
      assert.ok(state.data.jobs.some((j) => j.detail === 'max_depth'));
      assert.ok('active' in state.data && 'queued' in state.data);
    });
  } finally {
    await hub.close();
    try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});
