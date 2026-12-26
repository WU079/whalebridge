// OpenCode CLI runtime adapter (tested against OpenCode 2.6.7 on Windows).
//
// OpenCode V2 keeps its configuration in a shared background server, so the
// whalebridge MCP server and the two unattended permission agents
// (whalebridge-workspace / whalebridge-readonly) live in the user's global
// OpenCode config, not in this repo. See docs/INTEGRATIONS.md.
// Each wake is a fresh `opencode run` over stdin; stdout is a JSON event stream.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import {
  ROOT, cleanLine, existingDir, toolMode, runProcess, timeoutDetail,
  parseAgentSettings, resolveTimeoutFor, localWakeConfig,
} from './common.mjs';

// Agent ids defined in the user's global OpenCode config (see docs/INTEGRATIONS.md).
export const WorkspaceWriteAgent = 'whalebridge-workspace';
export const ReadOnlyAgent = 'whalebridge-readonly';

function findOpenCodeExe(ctx) {
  const local = localWakeConfig(ctx);
  const candidates = [process.env.WHALE_OPENCODE_EXE, local.opencodeExe].filter(Boolean);
  for (const dir of String(process.env.PATH || '').split(path.delimiter)) {
    if (dir) candidates.push(path.join(dir, 'opencode.exe'));
  }
  for (const file of candidates) {
    try { if (fs.statSync(file).isFile()) return file; } catch { /* keep looking */ }
  }
  return null;
}

function validCount(n) { return Number.isSafeInteger(n) && n >= 0 && n <= 1e12; }

// Parse the ndjson stream of `opencode run --format json`:
//   step_start / tool_use / text / step_finish / error
// Known machine fields only: sessionID, text parts, token counters, error messages.
export function opencodeMeter() {
  let pending = '', discard = false, sessionId, usage;
  const texts = [], errors = [];
  function consume(line) {
    let e;
    try { e = JSON.parse(line); } catch { return; }
    if (typeof e.sessionID === 'string') sessionId = e.sessionID;
    if (e.type === 'text' && typeof e.part?.text === 'string') texts.push(e.part.text);
    if (e.type === 'error') {
      const message = e.error?.message || e.error?.data?.message || e.error?.type || 'OpenCode 报错';
      errors.push(String(message));
    }
    if (e.type === 'step_finish') {
      const t = e.part?.tokens;
      if (validCount(t?.input) && validCount(t?.output)) {
        usage = { tokensIn: (usage?.tokensIn || 0) + t.input, tokensOut: (usage?.tokensOut || 0) + t.output };
      }
    }
  }
  function push(chunk) {
    const parts = chunk.split('\n');
    for (let i = 0; i < parts.length; i++) {
      if (!discard) pending += parts[i];
      if (pending.length > 524288) { discard = true; pending = ''; }
      if (i === parts.length - 1) break;
      if (!discard) consume(pending);
      pending = ''; discard = false;
    }
  }
  return { push, finish() { push('\n'); return { usage, sessionId, text: texts.join('\n'), error: errors.join(' | ') }; } };
}

async function runOpenCode(prompt, ctx = {}) {
  const root = ctx.root || ROOT;
  const workdir = ctx.jobs?.[0]?.runScope ? ctx.workspace : existingDir(ctx.workspace) ? ctx.workspace : root;
  const exe = findOpenCodeExe(ctx);
  if (!exe) return { status: 'failed', detail: '找不到 OpenCode 可执行文件（设置 WHALE_OPENCODE_EXE，或在数据目录的 wake.local.json 里写 opencodeExe）' };
  const settings = parseAgentSettings(ctx.agent);
  // toolMode collapses "host" to the adapter default, like the DSH/Codex adapters.
  const mode = toolMode(ctx, process.env.WHALE_WAKE_OPENCODE_MODE || 'workspace-write');
  const agentName = mode === 'read-only' ? ReadOnlyAgent : WorkspaceWriteAgent;
  const model = ctx.policy?.model || settings.model || '';
  const timeoutMs = ctx.timeoutMs ?? resolveTimeoutFor(opencode, settings);
  const args = ['run', '--format', 'json', '--agent', agentName, ...(model ? ['--model', model] : [])];

  const local = opencodeMeter();
  // When this run is a task step, wake.mjs already made a meter from createMeter();
  // tee the stream so both sides can read it.
  const sink = ctx.meter
    ? { push: (chunk) => { local.push(chunk); ctx.meter.push(chunk); } }
    : { push: (chunk) => local.push(chunk) };

  const res = await runProcess({
    command: exe, args, cwd: workdir, env: { ...process.env },
    input: prompt, timeoutMs, signal: ctx.signal, meter: sink,
  });
  const parsed = local.finish();
  const base = { ...(parsed.usage ? { usage: parsed.usage } : {}), ...(parsed.sessionId ? { sessionId: parsed.sessionId } : {}) };
  if (res.timedOut) return { status: 'failed', detail: timeoutDetail('OpenCode 会话超时', timeoutMs, res) };
  if (res.aborted) return { status: 'failed', detail: '唤醒被中止' };
  if (res.error) return { status: 'failed', detail: cleanLine(res.error) };
  if (res.code !== 0) {
    return { status: 'failed', detail: cleanLine(res.stderr || parsed.error || parsed.text || `退出码 ${res.code}`), ...base };
  }
  const detail = cleanLine(parsed.text) || cleanLine(parsed.error) || 'OpenCode finished';
  return { status: 'done', detail, ...base };
}

const opencode = {
  id: 'opencode',
  name: 'OpenCode',
  short: 'OpenCode',
  summary: 'OpenCode CLI（V2）的无头会话：一次唤醒跑一个回合，用 whalebridge-workspace / whalebridge-readonly 两个自定义权限 agent 收窄权限。',
  mode: 'sync',
  usage: true,
  session: false,
  toolModes: ['workspace-write', 'read-only'],
  defaultTimeoutMs: 10 * 60 * 1000,
  timeoutEnv: 'WHALE_WAKE_OPENCODE_TIMEOUT_MS',
  globalTimeout: true,
  setup: 'opencode',
  mcpLabel: 'OpenCode',
  promptHint: '\n（你是 OpenCode：鲸桥 MCP 工具名带 whalebridge_ 前缀，例如 whalebridge_get_inbox、whalebridge_get_task、whalebridge_report_progress、whalebridge_run_checks、whalebridge_submit_for_review、whalebridge_post_message。调用鲸桥工具时用这些名字；不要直接改 hub.sqlite 或 secrets.json。）',
  role: 'OpenCode · 实现 / 评审',
  description: 'OpenCode CLI 的协作 Agent。用官方免费模型也能跑，换成自己的 provider/model 只需要填模型 ID。',
  capabilities: ['实现', '评审', '命令行'],
  createMeter() { return opencodeMeter(); },
  probe(agent, ctx = {}) {
    const exe = findOpenCodeExe(ctx);
    if (!exe) return { ready: false, detail: '未找到 OpenCode 可执行文件（WHALE_OPENCODE_EXE 或 wake.local.json 的 opencodeExe）' };
    let version = '';
    try {
      const r = spawnSync(exe, ['--version'], { encoding: 'utf8', timeout: 8000, windowsHide: true });
      if (r.status === 0) version = String(r.stdout || '').trim();
    } catch { /* ignore */ }
    if (!version) return { ready: false, detail: '找到 OpenCode 程序，但运行 --version 失败' };
    return { ready: true, detail: `已找到 ${cleanLine(version, 40)}（需全局配置登记 whalebridge MCP 与两个权限 agent，并重启过 OpenCode 服务）` };
  },
  run: runOpenCode,
};

export default opencode;
