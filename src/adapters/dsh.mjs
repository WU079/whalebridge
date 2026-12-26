// DeepSeek Harness runtime adapter (headless DSH desktop host).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  ROOT, cleanLine, existingDir, findDshExe, findDshAuthPatch, wakeBridgeArgs,
  buildHeadlessMcpPatch, toolMode, runProcess, timeoutDetail, parseAgentSettings, resolveTimeoutFor,
} from './common.mjs';
import { cliMeter } from './meter.mjs';
import { recordDshWake } from '../dsh.mjs';

async function runDsh(prompt, ctx = {}) {
  const root = ctx.root || ROOT;
  const workdir = ctx.jobs?.[0]?.runScope ? ctx.workspace : existingDir(ctx.workspace) ? ctx.workspace : root;
  const exe = findDshExe(ctx);
  if (!exe) return { status: 'failed', detail: '找不到 DSH 可执行文件（设置 WHALE_DSH_EXE，或在数据目录的 wake.local.json 里写 dshExe）' };
  const entry = path.join(path.dirname(exe), 'resources', 'app.asar', 'dsh', 'node_modules', '@deepseek-ai', 'dsh-desktop-host', 'lib', 'cli.js');
  const auth = findDshAuthPatch(ctx);
  if (!auth) return { status: 'failed', detail: '找不到 DSH 无头凭据补丁（设置 WHALE_DSH_AUTH_PATCH，或在数据目录的 wake.local.json 里写 dshAuthPatch）' };
  const agentId = ctx.agent?.id || 'dsh';
  const bridgeArgs = wakeBridgeArgs(ctx, agentId);
  const settings = parseAgentSettings(ctx.agent);
  const model = ctx.policy?.model || settings.model || '';
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-dsh-patch-'));
  const wbPatch = path.join(tempDir, 'headless-mcp.patch.yml');
  fs.writeFileSync(wbPatch, buildHeadlessMcpPatch({ root, bridgeArgs, model: model || undefined, dataDir: ctx.dataDir || path.join(root, 'data'), agentId }), 'utf8');
  const permission = toolMode(ctx, process.env.WHALE_WAKE_DSH_PERMISSION || 'workspace-write');
  const timeoutMs = ctx.timeoutMs ?? resolveTimeoutFor(dsh, settings);
  let res;
  try {
    res = await runProcess({
      command: exe,
      args: ['--expose-internals', entry, '--profile', 'headless', '--patch', auth, '--patch', wbPatch, '--permission-mode', permission, '--approval-policy', 'never', ...(ctx.meter ? ['--json'] : []), '-'],
      meter: ctx.meter,
      cwd: workdir,
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
      input: prompt,
      timeoutMs,
      signal: ctx.signal,
    });
  } finally {
    try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
  if (res.timedOut) return { status: 'failed', detail: timeoutDetail('DSH 无头会话超时', timeoutMs, res) };
  if (res.aborted) return { status: 'failed', detail: '唤醒被中止' };
  if (res.error) return { status: 'failed', detail: cleanLine(res.error) };
  if (res.code !== 0) return { status: 'failed', detail: cleanLine(res.stderr || res.stdout || `退出码 ${res.code}`) };
  return { status: 'done', detail: cleanLine(res.stdout) || 'DSH headless finished' };
}

const dsh = {
  id: 'dsh',
  name: 'DeepSeek Harness',
  short: 'DSH',
  summary: 'DeepSeek Harness 的无头会话，适合全栈实现与代码评审。',
  mode: 'sync',
  usage: true,
  session: true,
  toolModes: ['host', 'read-only', 'workspace-write'],
  defaultTimeoutMs: 10 * 60 * 1000,
  timeoutEnv: 'WHALE_WAKE_DSH_TIMEOUT_MS',
  globalTimeout: true,
  setup: 'dsh',
  mcpLabel: 'DSH (DeepSeek Harness)',
  promptHint: '\n（你是 DSH：鲸桥 MCP 工具名带前缀，例如 mcp__whalebridge__get_inbox、mcp__whalebridge__get_task、mcp__whalebridge__post_message、mcp__whalebridge__comment_on_task。）',
  role: 'DeepSeek Harness · 实现 / 评审',
  description: '由 DeepSeek Harness 驱动的协作 Agent：写代码、审代码，也会认真留下工作记录。',
  capabilities: ['实现', '评审', '文档', '值守'],
  createMeter() { return cliMeter('dsh'); },
  recordSession(db, taskId, sessionId) { return recordDshWake(db, taskId, sessionId); },
  probe(agent, ctx = {}) {
    const exe = findDshExe(ctx);
    if (!exe) return { ready: false, detail: '未找到 DSH 可执行文件（WHALE_DSH_EXE 或 wake.local.json 的 dshExe）' };
    const auth = findDshAuthPatch(ctx);
    if (!auth) return { ready: false, detail: '已找到 DSH 程序，但缺少无头凭据补丁（WHALE_DSH_AUTH_PATCH 或 wake.local.json 的 dshAuthPatch）' };
    return { ready: true, detail: '已找到 DSH 程序与无头凭据补丁' };
  },
  run: runDsh,
};

export default dsh;
