// MCP stdio bridge protocol tests for WhaleBridge.
// Run: node --disable-warning=ExperimentalWarning --test tests/mcp.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHub } from '../src/app.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MCP_SCRIPT = path.join(ROOT, 'src', 'mcp.mjs');

const EXPECTED_TOOL_NAMES = [
  'run_checks','whoami',
  'get_inbox', 'meeting_reply', 'project_memory', 'read_attachment', 'file_claims',
  'list_projects',
  'list_tasks',
  'get_task',
  'list_channels',
  'read_messages',
  'post_message',
  'create_task',
  'comment_on_task',
  'report_progress',
  'submit_for_review',
  'submit_review',
  'list_runs',
  'get_run',
];

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Build an isolated environment: inherit PATH etc., drop any WHALE_* settings from the outer shell.
function cleanEnv(extra = {}) {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (/^whale_/i.test(key)) delete env[key];
  }
  return { ...env, ...extra };
}

async function removeDir(dir) {
  for (let attempt = 0; attempt < 10; attempt++) {
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      return;
    } catch (err) {
      if (!['EBUSY', 'EPERM', 'ENOTEMPTY'].includes(err?.code)) throw err;
      await delay(100 * (attempt + 1));
    }
  }
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
}

// A minimal MCP stdio client around one `node src/mcp.mjs ...` child process.
class BridgeProc {
  constructor({ label, args, env = {} }) {
    this.label = label || args.join(' ');
    this.args = args;
    this.env = env;
    this.child = null;
    this.ready = false;
    this.closed = false;
    this.exitInfo = null;
    this.stderr = '';
    this.stdoutBuf = '';
    this.lineCount = 0;
    this.blankStdout = 0;
    this.badStdout = [];
    this.messages = [];
    this.pending = new Map();
    this.nextId = 0;
    this.sentIds = new Set();
  }

  async start(timeoutMs = 15000) {
    this.readyPromise = new Promise((resolve, reject) => {
      this._resolveReady = resolve;
      this._rejectReady = reject;
    });
    // If the startup timeout wins the race, do not turn a later exit into an unhandled rejection.
    this.readyPromise.catch(() => {});
    this.closePromise = new Promise((resolve) => { this._resolveClose = resolve; });

    this.child = spawn(process.execPath, [MCP_SCRIPT, ...this.args], {
      cwd: ROOT,
      env: cleanEnv(this.env),
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    this.child.stdout.setEncoding('utf8');
    this.child.stderr.setEncoding('utf8');
    this.child.stdout.on('data', (chunk) => this._onStdout(chunk));
    this.child.stderr.on('data', (chunk) => this._onStderr(chunk));
    this.child.stdin.on('error', () => { /* the close/exit handler reports the real failure */ });
    this.child.once('error', (err) => this._onProcessError(err));
    this.child.once('close', (code, signal) => this._onClose(code, signal));

    let timer;
    try {
      await Promise.race([
        this.readyPromise,
        new Promise((_, reject) => {
          timer = setTimeout(() => {
            reject(new Error(`${this.label}: 启动超时（${timeoutMs}ms 内没等到 ready 日志）。stderr=${JSON.stringify(this.stderr)}`));
          }, timeoutMs);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
    return this;
  }

  _onStderr(chunk) {
    this.stderr += chunk;
    if (!this.ready && this.stderr.includes('[whalebridge-mcp] ready as ')) {
      this.ready = true;
      this._resolveReady?.();
    }
  }

  _onStdout(chunk) {
    this.stdoutBuf += chunk;
    let nl;
    while ((nl = this.stdoutBuf.indexOf('\n')) >= 0) {
      let line = this.stdoutBuf.slice(0, nl);
      this.stdoutBuf = this.stdoutBuf.slice(nl + 1);
      if (line.endsWith('\r')) line = line.slice(0, -1);
      this._onLine(line);
    }
  }

  _onLine(line) {
    this.lineCount += 1;
    if (line.trim() === '') {
      this.blankStdout += 1;
      return;
    }
    let msg;
    try {
      msg = JSON.parse(line);
    } catch (err) {
      this._stdoutCorrupt(`无法解析的 stdout 行: ${JSON.stringify(line)} (${err.message})`);
      return;
    }
    if (!msg || typeof msg !== 'object' || Array.isArray(msg) || msg.jsonrpc !== '2.0') {
      this._stdoutCorrupt(`不是合法 JSON-RPC 2.0 消息: ${JSON.stringify(line)}`);
      return;
    }
    this.messages.push(msg);
    if (msg.id !== undefined && msg.id !== null && this.pending.has(msg.id)) {
      const entry = this.pending.get(msg.id);
      this.pending.delete(msg.id);
      clearTimeout(entry.timer);
      entry.resolve(msg);
    }
  }

  _stdoutCorrupt(reason) {
    const message = `${this.label}: ${reason}`;
    this.badStdout.push(reason);
    const err = new Error(message);
    for (const entry of this.pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(err);
    }
    this.pending.clear();
  }

  _onProcessError(err) {
    const error = new Error(`${this.label}: 子进程错误: ${err?.message || err}`);
    this._rejectReady?.(error);
    for (const entry of this.pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(error);
    }
    this.pending.clear();
  }

  _onClose(code, signal) {
    if (this.closed) return;
    this.closed = true;
    this.exitInfo = { code, signal };
    if (this.stdoutBuf.length > 0) {
      const rest = this.stdoutBuf.replace(/\r$/, '');
      this.stdoutBuf = '';
      if (rest.trim() !== '') this.badStdout.push(`没有换行结尾的 stdout 残留: ${JSON.stringify(rest)}`);
    }
    if (!this.ready) {
      this._rejectReady?.(new Error(`${this.label}: 未就绪就退出（code=${code}, signal=${signal}）。stderr=${JSON.stringify(this.stderr)}`));
    }
    for (const [id, entry] of this.pending) {
      clearTimeout(entry.timer);
      entry.reject(new Error(`${this.label}: 等待 ${entry.method}(id=${id}) 时进程退出（code=${code}, signal=${signal}）。stderr=${JSON.stringify(this.stderr)}`));
    }
    this.pending.clear();
    this._resolveClose?.(this.exitInfo);
  }

  async request(method, params, timeoutMs = 15000) {
    if (this.closed) throw new Error(`${this.label}: 进程已退出，无法发送 ${method}`);
    if (this.child.stdin.destroyed || this.child.stdin.writableEnded) {
      throw new Error(`${this.label}: stdin 已关闭，无法发送 ${method}`);
    }
    const id = ++this.nextId;
    this.sentIds.add(id);
    const message = { jsonrpc: '2.0', id, method };
    if (params !== undefined) message.params = params;
    const response = new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`${this.label}: 等待 ${method}(id=${id}) 响应超时（${timeoutMs}ms）。stderr=${JSON.stringify(this.stderr)}`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer, method });
    });
    this.child.stdin.write(JSON.stringify(message) + '\n');
    const resp = await response;
    assert.equal(resp.jsonrpc, '2.0', `${this.label}: 响应的 jsonrpc 应为 2.0`);
    assert.equal(resp.id, id, `${this.label}: 响应 id 应匹配请求 id=${id}`);
    return resp;
  }

  notify(method, params) {
    if (this.closed) throw new Error(`${this.label}: 进程已退出，无法发送通知 ${method}`);
    const message = { jsonrpc: '2.0', method };
    if (params !== undefined) message.params = params;
    this.child.stdin.write(JSON.stringify(message) + '\n');
  }

  async waitForClose(timeoutMs = 5000) {
    if (this.closed) return this.exitInfo;
    let timer;
    try {
      return await Promise.race([
        this.closePromise,
        new Promise((_, reject) => {
          timer = setTimeout(() => {
            reject(new Error(`${this.label}: 等待进程退出超时（${timeoutMs}ms）。stderr=${JSON.stringify(this.stderr)}`));
          }, timeoutMs);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  async endInput(timeoutMs = 5000) {
    if (!this.child) return null;
    if (!this.closed) {
      try { this.child.stdin.end(); } catch { /* already closed */ }
    }
    return await this.waitForClose(timeoutMs);
  }

  async stop() {
    if (!this.child || this.closed) return;
    try { this.child.stdin.end(); } catch { /* ignore */ }
    try {
      await this.waitForClose(2000);
      return;
    } catch { /* fall through to forced cleanup */ }
    try { this.child.kill(); } catch { /* ignore */ }
    try {
      await this.waitForClose(1500);
      return;
    } catch { /* fall through to Windows taskkill */ }
    if (process.platform === 'win32' && this.child.pid) {
      try {
        spawnSync('taskkill', ['/pid', String(this.child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
      } catch { /* ignore */ }
    }
    try { this.child.kill('SIGKILL'); } catch { /* ignore */ }
    try {
      await this.waitForClose(1500);
    } catch {
      throw new Error(`${this.label}: 清理时无法结束子进程 pid=${this.child.pid}`);
    }
  }
}

async function rpcOk(bridge, method, params) {
  const resp = await bridge.request(method, params);
  assert.equal(resp.error, undefined, `${method} 不应返回 JSON-RPC error: ${JSON.stringify(resp.error)}`);
  assert.ok(Object.prototype.hasOwnProperty.call(resp, 'result'), `${method} 响应应包含 result`);
  return resp.result;
}

async function callTool(bridge, name, args = {}) {
  const result = await rpcOk(bridge, 'tools/call', { name, arguments: args });
  assert.ok(Array.isArray(result.content), `${name}: result.content 应为数组`);
  assert.ok(result.content.length > 0, `${name}: result.content 不应为空`);
  for (const item of result.content) {
    assert.equal(item.type, 'text', `${name}: content 项应为 text`);
    assert.equal(typeof item.text, 'string', `${name}: content.text 应为字符串`);
    assert.ok(item.text.length > 0, `${name}: content.text 不应为空`);
  }
  return {
    isError: result.isError === true,
    text: result.content.map((item) => item.text).join('\n'),
    result,
  };
}

function parseOk(envelope, name) {
  assert.equal(envelope.isError, false, `${name} 应成功，实际返回错误: ${envelope.text}`);
  try {
    return JSON.parse(envelope.text);
  } catch (err) {
    assert.fail(`${name} 的 content.text 应是可解析 JSON: ${err.message}; 原文=${envelope.text}`);
  }
}

function assertCleanStdout(bridge, { expectAllAnswered = true } = {}) {
  assert.deepEqual(bridge.badStdout, [], `${bridge.label}: stdout 出现非 JSON-RPC 杂音`);
  assert.equal(bridge.blankStdout, 0, `${bridge.label}: stdout 不应出现空行`);
  for (const msg of bridge.messages) {
    assert.equal(msg.jsonrpc, '2.0', `${bridge.label}: stdout 每条消息都应是 JSON-RPC 2.0`);
  }
  assert.equal(
    bridge.messages.filter((msg) => msg.id === undefined || msg.id === null).length,
    0,
    `${bridge.label}: 通知不应产生响应`,
  );
  if (expectAllAnswered) {
    assert.equal(bridge.messages.length, bridge.sentIds.size, `${bridge.label}: 每个请求应恰好收到一个响应`);
    for (const msg of bridge.messages) {
      assert.ok(bridge.sentIds.has(msg.id), `${bridge.label}: 收到没有对应请求的响应 id=${msg.id}`);
    }
  }
}

async function runToExit(args, { env = {}, timeoutMs = 10000 } = {}) {
  const child = spawn(process.execPath, [MCP_SCRIPT, ...args], {
    cwd: ROOT,
    env: cleanEnv(env),
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  let stdout = '';
  let stderr = '';
  let timedOut = false;
  child.stdout.on('data', (chunk) => { stdout += chunk; });
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  const timer = setTimeout(() => {
    timedOut = true;
    try { child.kill('SIGKILL'); } catch { /* ignore */ }
  }, timeoutMs);
  try {
    const { code, signal } = await new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('close', (code, signal) => resolve({ code, signal }));
    });
    return { code, signal, stdout, stderr, timedOut };
  } finally {
    clearTimeout(timer);
  }
}

test('WhaleBridge MCP stdio bridge', async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-mcp-'));
  const bridges = new Set();
  let hub = null;

  const spawnBridge = async (options) => {
    const bridge = new BridgeProc(options);
    bridges.add(bridge);
    await bridge.start();
    return bridge;
  };

  t.after(async () => {
    for (const bridge of [...bridges]) await bridge.stop();
    if (hub) {
      try { await hub.close(); } catch { /* best effort */ }
    }
    await removeDir(dataDir);
  });

    hub = await createHub({ dataDir, port: 0, wakeConfig: { enabled: false } });
  const info = await hub.start();
  const hubUrl = info.url;

  let dsh;
  let codex;

  await t.test('hub starts on an ephemeral port and dsh/codex bridges connect with their own identity', async () => {
    assert.match(hubUrl, /^http:\/\/127\.0\.0\.1:\d+$/);
    assert.ok(info.port > 0, 'port 0 应被替换为实际监听端口');
    const serverJson = JSON.parse(fs.readFileSync(path.join(dataDir, 'server.json'), 'utf8'));
    assert.equal(serverJson.url, hubUrl, 'hub 应把实际地址写入 data/server.json');
    assert.equal(typeof hub.secrets.agents.dsh, 'string');
    assert.equal(typeof hub.secrets.agents.codex, 'string');
    assert.notEqual(hub.secrets.agents.dsh, hub.secrets.agents.codex);

    // dsh: no WHALE_HUB_URL -> bridge must discover the hub via data/server.json.
    dsh = await spawnBridge({
      label: 'dsh',
      args: ['--agent', 'dsh', '--data-dir', dataDir],
    });
    // codex: explicit env override points at the same live hub.
    codex = await spawnBridge({
      label: 'codex',
      args: ['--agent', 'codex', '--data-dir', dataDir],
      env: { WHALE_HUB_URL: hubUrl },
    });

    assert.equal(dsh.ready, true);
    assert.match(dsh.stderr, /\[whalebridge-mcp\] ready as DSH \(DeepSeek Harness\)/);
    assert.ok(dsh.stderr.includes(hubUrl), `dsh ready 日志应包含 hub 地址: ${JSON.stringify(dsh.stderr)}`);
    assert.match(codex.stderr, /\[whalebridge-mcp\] ready as Codex/);
    assert.ok(codex.stderr.includes(hubUrl), `codex ready 日志应包含 hub 地址: ${JSON.stringify(codex.stderr)}`);
    assertCleanStdout(dsh);
    assertCleanStdout(codex);
  });

  await t.test('initialize returns protocolVersion, whalebridge serverInfo, tools capability and 鲸桥 instructions', async () => {
    for (const [bridge, label] of [[dsh, 'dsh'], [codex, 'codex']]) {
      const result = await rpcOk(bridge, 'initialize', {
        protocolVersion: '2025-06-18',
        capabilities: {},
        clientInfo: { name: 'whalebridge-mcp-tests', version: '1.0.0' },
      });
      assert.equal(result.protocolVersion, '2025-06-18', `${label}: protocolVersion 应匹配请求`);
      assert.equal(result.serverInfo?.name, 'whalebridge');
      assert.equal(typeof result.serverInfo?.version, 'string');
      assert.ok(result.serverInfo.version.length > 0);
      assert.ok(result.capabilities?.tools && typeof result.capabilities.tools === 'object', `${label}: capabilities.tools 应存在`);
      assert.equal(typeof result.instructions, 'string');
      assert.ok(result.instructions.includes('鲸桥'), `${label}: instructions 应包含「鲸桥」`);
      assert.ok(result.instructions.includes('get_inbox'), `${label}: instructions 应说明协作流程`);
    }
  });

  await t.test('notifications/initialized is silent, ping works, and unknown methods return JSON-RPC errors', async () => {
    for (const bridge of [dsh, codex]) {
      const beforeMessages = bridge.messages.length;
      const beforeLines = bridge.lineCount;
      bridge.notify('notifications/initialized');
      await delay(300);
      assert.equal(bridge.messages.length, beforeMessages, `${bridge.label}: notifications/initialized 不应产生响应`);
      assert.equal(bridge.lineCount, beforeLines, `${bridge.label}: notifications/initialized 不应写任何 stdout 行`);
      assert.equal(bridge.stdoutBuf, '', `${bridge.label}: stdout 不应残留半行`);

      const pong = await rpcOk(bridge, 'ping');
      assert.deepEqual(pong, {}, `${bridge.label}: ping 应返回空对象`);
    }

    const unknown = await dsh.request('no/such/method');
    assert.equal(unknown.result, undefined);
    assert.equal(unknown.error?.code, -32601);
    assert.match(unknown.error?.message || '', /no\/such\/method/);
    assert.deepEqual(await rpcOk(dsh, 'ping'), {}, '未知方法报错后 ping 仍应可用');
  });

  await t.test('tools/list exposes exactly the 20 expected tools and no human-gate tools', async () => {
    const dshList = await rpcOk(dsh, 'tools/list');
    const codexList = await rpcOk(codex, 'tools/list');
    assert.ok(Array.isArray(dshList.tools));
    assert.equal(dshList.tools.length, 20, 'tools/list 应正好 20 个工具');
    const names = dshList.tools.map((tool) => tool.name);
    assert.equal(new Set(names).size, 20, '工具名不应重复');
    assert.deepEqual([...names].sort(), [...EXPECTED_TOOL_NAMES].sort(), '工具名应齐全');

    for (const tool of dshList.tools) {
      assert.equal(typeof tool.description, 'string');
      assert.ok(tool.description.length > 0, `${tool.name}: description 不应为空`);
      assert.equal(tool.inputSchema?.type, 'object', `${tool.name}: inputSchema.type 应为 object`);
      assert.equal(typeof tool.inputSchema?.properties, 'object', `${tool.name}: inputSchema.properties 应存在`);
      assert.ok(Array.isArray(tool.inputSchema?.required), `${tool.name}: inputSchema.required 应为数组`);
      for (const key of tool.inputSchema.required) {
        assert.ok(Object.prototype.hasOwnProperty.call(tool.inputSchema.properties, key), `${tool.name}: required 字段 ${key} 应在 properties 中`);
      }
    }

    assert.deepEqual(
      codexList.tools.map((tool) => tool.name).sort(),
      [...EXPECTED_TOOL_NAMES].sort(),
      '两个身份应看到同一套工具',
    );

    assert.deepEqual(names.filter((name) => /approve|dispatch|cancel/i.test(name)), [], '不应暴露 approve/dispatch/cancel 工具');
    for (const forbidden of ['approve', 'approve_task', 'dispatch', 'dispatch_task', 'cancel', 'cancel_task']) {
      assert.equal(names.includes(forbidden), false, `不应暴露人工闸门工具 ${forbidden}`);
    }
  });

  await t.test('whoami reports the calling agent identity', async () => {
    const dshWho = parseOk(await callTool(dsh, 'whoami'), 'whoami');
    assert.equal(dshWho.actor?.id, 'dsh');
    assert.equal(dshWho.actor?.kind, 'agent');
    assert.equal(dshWho.actor?.name, 'DSH');
    assert.ok(dshWho.hub.includes('鲸桥'));
    assert.equal(typeof dshWho.role, 'string');
    assert.ok(Array.isArray(dshWho.rules) && dshWho.rules.length > 0);
    assert.equal(typeof dshWho.openTasks, 'number');
    assert.equal(typeof dshWho.reviewTasks, 'number');
    assert.equal(typeof dshWho.unreadMentions, 'number');

    const codexWho = parseOk(await callTool(codex, 'whoami'), 'whoami');
    assert.equal(codexWho.actor?.id, 'codex');
    assert.equal(codexWho.actor?.kind, 'agent');
    assert.equal(codexWho.actor?.name, 'Codex');
  });

  await t.test('get_inbox and list_tasks read the shared seeded workspace', async () => {
    const inbox = parseOk(await callTool(dsh, 'get_inbox'), 'get_inbox');
    assert.equal(inbox.me?.id, 'dsh');
    assert.ok(inbox.summary && typeof inbox.summary === 'object');
    for (const key of ['assigned', 'waitingForMyReview', 'newMentions']) {
      assert.equal(typeof inbox.summary[key], 'number', `summary.${key} 应为数字`);
    }
    assert.ok(Array.isArray(inbox.tasks));
    assert.ok(Array.isArray(inbox.reviews));
    assert.ok(Array.isArray(inbox.mentions));
    assert.ok(Array.isArray(inbox.recentLobby));
    assert.ok(
      inbox.recentLobby.some((msg) => msg.channel === 'lobby' && msg.authorId === 'system'),
      '收件箱应包含大厅的欢迎消息',
    );
    assert.ok(inbox.recentLobby.every((msg) => typeof msg.authorId === 'string'), '近期大厅消息应带 authorId');

    const codexInbox = parseOk(await callTool(codex, 'get_inbox'), 'get_inbox');
    assert.equal(codexInbox.me?.id, 'codex');
    assert.ok(Array.isArray(codexInbox.tasks));

    const all = parseOk(await callTool(dsh, 'list_tasks', { limit: 50 }), 'list_tasks');
    assert.equal(all.count, all.tasks.length);
    assert.ok(all.count >= 5, `应有至少 5 个种子任务，实际 ${all.count}`);
    const ids = all.tasks.map((task) => task.id);
    for (const id of ['WB-1', 'WB-2', 'WB-3', 'WB-4', 'WB-5']) {
      assert.ok(ids.includes(id), `list_tasks 应包含种子任务 ${id}`);
    }
    const wb1 = all.tasks.find((task) => task.id === 'WB-1');
    assert.equal(typeof wb1.title, 'string');
    assert.equal(typeof wb1.status, 'string');
    assert.equal(wb1.projectId, 'whalebridge');
    assert.equal(wb1.assignee, 'dsh');
    assert.equal(wb1.reviewer, 'codex');

    const ready = parseOk(await callTool(dsh, 'list_tasks', { status: 'ready' }), 'list_tasks');
    assert.ok(ready.count >= 1);
    assert.equal(ready.count, ready.tasks.length);
    assert.equal(ready.tasks.every((task) => task.status === 'ready'), true, 'status 过滤应生效');
    assert.ok(ready.tasks.some((task) => task.id === 'WB-1'));

    const mine = parseOk(await callTool(dsh, 'list_tasks', { assignee: 'me', status: 'ready' }), 'list_tasks');
    assert.ok(mine.count >= 1);
    assert.equal(mine.tasks.every((task) => task.assignee === 'dsh'), true, 'assignee=me 过滤应生效');
    assert.ok(mine.tasks.some((task) => task.id === 'WB-1'));
  });

  await t.test('real stdio clients exchange an image and coordinate changes',async()=>{
    const data='iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
    const sent=parseOk(await callTool(dsh,'post_message',{channel:'lobby',body:'preview',attachments:[{name:'preview.png',data}]}),'post_message');
    const id=sent.message.attachments[0].id;
    const image=await rpcOk(codex,'tools/call',{name:'read_attachment',arguments:{id}});
    assert.deepEqual(image.content,[{type:'image',mimeType:'image/png',data}]);
    const files=async (client,action)=>parseOk(await callTool(client,'file_claims',{action,paths:['src/app.mjs']}),'file_claims');
    assert.equal((await files(dsh,'claim')).ok,true);
    assert.equal((await files(codex,'claim')).ok,false);
    assert.equal((await files(dsh,'release')).ok,true);
  });

  await t.test('post_message from dsh and codex persists messages with the correct author', async () => {
    const dshBody = '来自 dsh 的 MCP 协议测试消息，@Codex 请查收。';
    const dshSent = parseOk(await callTool(dsh, 'post_message', { channel: 'lobby', body: dshBody }), 'post_message');
    assert.equal(dshSent.ok, true);
    const m1 = dshSent.message;
    assert.equal(typeof m1.id, 'number');
    assert.equal(m1.channel, 'lobby');
    assert.equal(m1.authorId, 'dsh');
    assert.equal(m1.author?.id, 'dsh');
    assert.equal(m1.author?.kind, 'agent');
    assert.equal(m1.body, dshBody);
    assert.ok(m1.mentions.includes('codex'), '正文里的 @Codex 应被识别为 mentions');

    const codexBody = '来自 codex 的 MCP 协议测试消息，收到。';
    const codexSent = parseOk(await callTool(codex, 'post_message', { channel: 'lobby', body: codexBody }), 'post_message');
    assert.equal(codexSent.ok, true);
    const m2 = codexSent.message;
    assert.equal(m2.channel, 'lobby');
    assert.equal(m2.authorId, 'codex');
    assert.equal(m2.author?.id, 'codex');
    assert.equal(m2.author?.kind, 'agent');
    assert.equal(m2.body, codexBody);
    assert.notEqual(m2.id, m1.id);

    const read = parseOk(await callTool(dsh, 'read_messages', { channel: 'lobby', limit: 30 }), 'read_messages');
    assert.equal(read.channel, 'lobby');
    assert.ok(Array.isArray(read.messages));
    const r1 = read.messages.find((msg) => msg.id === m1.id);
    const r2 = read.messages.find((msg) => msg.id === m2.id);
    assert.ok(r1 && r2, '大厅应能读回两条新消息');
    assert.equal(r1.authorId, 'dsh');
    assert.equal(r1.author?.id, 'dsh');
    assert.equal(r1.body, dshBody);
    assert.equal(r2.authorId, 'codex');
    assert.equal(r2.author?.id, 'codex');
    assert.equal(r2.body, codexBody);
    assert.ok(read.messages.indexOf(r1) < read.messages.indexOf(r2), '消息应按时间顺序返回');
  });

  await t.test('get_task returns the full detail of a shared task', async () => {
    const detail = parseOk(await callTool(dsh, 'get_task', { taskId: 'WB-1' }), 'get_task');
    assert.equal(detail.task?.id, 'WB-1');
    assert.equal(typeof detail.task.title, 'string');
    assert.ok(detail.task.title.length > 0);
    assert.ok(detail.task.description.length > 0);
    assert.ok(detail.task.acceptance.length > 0);
    assert.equal(detail.task.status, 'ready');
    assert.equal(detail.task.assigneeId, 'dsh');
    assert.equal(detail.task.assignee?.id, 'dsh');
    assert.equal(detail.task.reviewerId, 'codex');
    assert.equal(detail.task.reviewer?.id, 'codex');
    assert.equal(detail.task.project?.key, 'WB');
    assert.ok(Array.isArray(detail.task.labels));
    assert.ok(Array.isArray(detail.comments));
    assert.ok(Array.isArray(detail.runs));

    const viaCodex = parseOk(await callTool(codex, 'get_task', { taskId: 'WB-1' }), 'get_task');
    assert.equal(viaCodex.task.id, 'WB-1');
    assert.equal(viaCodex.task.title, detail.task.title);
    assert.equal(viaCodex.task.status, 'ready');
  });

  await t.test('unknown tools and permission errors become readable isError results without killing the bridge', async () => {
    for (const badTool of ['approve_task', 'dispatch', 'cancel']) {
      const denied = await callTool(dsh, badTool, { taskId: 'WB-1' });
      assert.equal(denied.isError, true, `${badTool} 应返回 isError=true`);
      assert.match(denied.text, /未知工具/, `${badTool} 错误应可读: ${denied.text}`);
      assert.ok(denied.text.includes(badTool), `错误应指出工具名 ${badTool}`);
      assert.deepEqual(await rpcOk(dsh, 'ping'), {}, `${badTool} 调用失败后 ping 仍应可用`);
    }

    // WB-1 is assigned to dsh; codex is not allowed to submit it for review.
    const permissionDenied = await callTool(codex, 'submit_for_review', { taskId: 'WB-1', summary: '越权提交测试' });
    assert.equal(permissionDenied.isError, true);
    assert.match(permissionDenied.text, /失败/);
    assert.match(permissionDenied.text, /执行人/, `权限错误应说明原因: ${permissionDenied.text}`);
    assert.ok(permissionDenied.text.includes('submit_for_review'));

    // Missing task is also a tool-level error, not a process crash.
    const missing = await callTool(dsh, 'get_task', { taskId: 'WB-999' });
    assert.equal(missing.isError, true);
    assert.match(missing.text, /找不到任务/);
    assert.ok(missing.text.includes('WB-999'));

    assert.deepEqual(await rpcOk(dsh, 'ping'), {});
    assert.deepEqual(await rpcOk(codex, 'ping'), {});
    assert.equal(dsh.closed, false);
    assert.equal(codex.closed, false);
    assert.equal(parseOk(await callTool(dsh, 'whoami'), 'whoami').actor.id, 'dsh');
    assert.equal(parseOk(await callTool(codex, 'whoami'), 'whoami').actor.id, 'codex');
  });

  await t.test('--token/WHALE_HUB_URL overrides, --agent default and startup failures match the bridge source', async () => {
    // WHALE_HUB_URL wins over a bogus server.json, and --token wins over secrets.json lookup.
    const overrideDir = path.join(dataDir, 'override-data');
    fs.mkdirSync(overrideDir, { recursive: true });
    fs.writeFileSync(path.join(overrideDir, 'server.json'), JSON.stringify({ url: 'http://127.0.0.1:1' }) + '\n');
    const overrideBridge = await spawnBridge({
      label: 'override(env+token)',
      args: ['--agent', 'codex', '--data-dir', overrideDir, '--token', hub.secrets.agents.codex],
      env: { WHALE_HUB_URL: hubUrl },
    });
    assert.match(overrideBridge.stderr, /ready as Codex/);
    assert.ok(overrideBridge.stderr.includes(hubUrl), 'ready 日志应显示被环境变量覆盖后的地址');
    assert.equal(overrideBridge.stderr.includes('127.0.0.1:1'), false, '不应使用 server.json 里的假地址');
    assert.equal(parseOk(await callTool(overrideBridge, 'whoami'), 'whoami').actor.id, 'codex');
    assertCleanStdout(overrideBridge);
    assert.equal((await overrideBridge.endInput()).code, 0, 'stdin.end() 后桥应以 0 退出');

    // A missing --agent defaults to dsh (parseArgs in src/mcp.mjs).
    const defaultAgentBridge = await spawnBridge({
      label: 'default-agent',
      args: ['--data-dir', dataDir],
    });
    assert.match(defaultAgentBridge.stderr, /ready as DSH \(DeepSeek Harness\)/);
    assert.equal(parseOk(await callTool(defaultAgentBridge, 'whoami'), 'whoami').actor.id, 'dsh');
    assertCleanStdout(defaultAgentBridge);
    assert.equal((await defaultAgentBridge.endInput()).code, 0);

    // An unknown agent has no token in secrets.json: the bridge logs a readable error and exits 1 at startup.
    const ghost = await runToExit(['--agent', 'ghost', '--data-dir', dataDir]);
    assert.equal(ghost.timedOut, false, `未知 agent 应及时退出: ${ghost.stderr}`);
    assert.equal(ghost.code, 1, `未知 agent 应退出 1，实际 code=${ghost.code} signal=${ghost.signal} stderr=${ghost.stderr}`);
    assert.equal(ghost.stdout, '', '启动失败时 stdout 不应有杂音');
    assert.ok(ghost.stderr.includes('没找到 Agent「ghost」的令牌'), `stderr 应解释缺少令牌: ${ghost.stderr}`);

    // An invalid --token is accepted at startup (src/mcp.mjs validates only token presence),
    // so the failure surfaces as a readable tool error on the first hub call instead of an early exit.
    const badTokenBridge = await spawnBridge({
      label: 'bad-token',
      args: ['--agent', 'dsh', '--data-dir', dataDir, '--token', 'wb_dsh_definitely_invalid'],
      env: { WHALE_HUB_URL: hubUrl },
    });
    assert.match(badTokenBridge.stderr, /ready as DSH/);
    const init = await rpcOk(badTokenBridge, 'initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'whalebridge-mcp-tests', version: '1.0.0' },
    });
    assert.equal(init.serverInfo?.name, 'whalebridge');
    badTokenBridge.notify('notifications/initialized');
    const badWho = await callTool(badTokenBridge, 'whoami');
    assert.equal(badWho.isError, true, '无效 token 的 whoami 应返回 isError=true');
    assert.match(badWho.text, /访问令牌无效/, `无效 token 错误应可读: ${badWho.text}`);
    assert.deepEqual(await rpcOk(badTokenBridge, 'ping'), {}, 'token 无效时桥进程仍应响应 ping');
    assert.equal(badTokenBridge.closed, false);
    assertCleanStdout(badTokenBridge);
    assert.equal((await badTokenBridge.endInput()).code, 0);
  });

  await t.test('all bridge stdout is pure JSON-RPC and stdin.end() makes both bridges exit cleanly', async () => {
    for (const bridge of [dsh, codex]) {
      assertCleanStdout(bridge);
      assert.equal(bridge.closed, false);
      const { code, signal } = await bridge.endInput();
      assert.equal(code, 0, `${bridge.label}: stdin.end() 后应以 0 退出`);
      assert.equal(signal, null);
      await delay(30);
      assertCleanStdout(bridge);
    }
  });
});
