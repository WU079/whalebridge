// WorkBuddy Code (the CLI formerly shipped as CodeBuddy Code) runtime adapter.
// Written against WorkBuddy Code 2.192.0 docs: `codebuddy -p --output-format stream-json`.
//
// Each wake is a fresh single-shot print session. The whalebridge MCP server is
// injected per run with --mcp-config + --strict-mcp-config (it carries the member's
// own --agent identity), and tool access is a fixed whitelist under dontAsk with
// the CodeBuddy Bash sandbox enabled.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import {
  ROOT, cleanLine, existingDir, toolMode, runProcess, timeoutDetail,
  parseAgentSettings, resolveTimeoutFor, localWakeConfig, wakeBridgeArgs,
} from './common.mjs';

// dontAsk denies every unlisted tool. Web / subagents / AskUserQuestion stay off.
export const WorkspaceTools = 'Read,Edit,Write,MultiEdit,NotebookEdit,Glob,Grep,LSP,Bash,PowerShell,ToolSearch,DeferExecuteTool,mcp__whalebridge';
export const ReadOnlyTools = 'Read,Glob,Grep,LSP,ToolSearch,DeferExecuteTool,mcp__whalebridge';

function findWorkBuddyEntry(ctx) {
  const local = localWakeConfig(ctx);
  const candidates = [process.env.WHALE_WORKBUDDY_EXE, local.workbuddyExe, local.workbuddyEntry].filter(Boolean);
  for (const file of candidates) {
    try { if (fs.statSync(file).isFile()) return file; } catch { /* keep looking */ }
  }
  return null;
}

function invocation(entry, args) {
  // The npm package's bin is a Node script without an extension; a standalone exe also works.
  if (path.extname(entry).toLowerCase() === '.exe') return { command: entry, args };
  return { command: process.execPath, args: [entry, ...args] };
}

function validCount(n) { return Number.isSafeInteger(n) && n >= 0 && n <= 1e12; }

// Only non-secret per-member overrides are allowed in agents.settings.env.
// (API keys never go to the database — they belong in the OS env or the CLI's own config dir.)
export const MemberEnvKeys = ['CODEBUDDY_CONFIG_DIR', 'CODEBUDDY_INTERNET_ENVIRONMENT'];
function memberEnv(settings) {
  const out = {};
  const source = settings?.env;
  if (!source || typeof source !== 'object' || Array.isArray(source)) return out;
  for (const key of MemberEnvKeys) if (typeof source[key] === 'string' && source[key].trim()) out[key] = source[key].trim();
  return out;
}

// Parse `--output-format stream-json` ndjson. Only the final `result` event is used:
// it carries the final text, session_id and result.usage (for a fresh single-turn
// session this equals this turn). usage_update stage/snapshot events are NOT summed.
export function workbuddyMeter() {
  let pending = '', discard = false, sessionId, usage, text, error, sawResult = false;
  function consume(line) {
    let e;
    try { e = JSON.parse(line); } catch { return; }
    if (typeof e.session_id === 'string') sessionId = e.session_id;
    if (e.type !== 'result') return;
    sawResult = true;
    if (typeof e.session_id === 'string') sessionId = e.session_id;
    if (typeof e.result === 'string') text = e.result;
    if (e.is_error) {
      const reasons = Array.isArray(e.errors) ? e.errors.filter(Boolean).join(' | ') : '';
      error = String(e.result || e.error || reasons || e.subtype || 'WorkBuddy 报错');
    }
    const u = e.usage;
    if (u && validCount(u.input_tokens) && validCount(u.output_tokens) && (u.input_tokens > 0 || u.output_tokens > 0)) {
      usage = { tokensIn: u.input_tokens, tokensOut: u.output_tokens };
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
  return { push, finish() { push('\n'); return { usage, sessionId, text, error, sawResult }; } };
}

export function buildWorkBuddyArgs(ctx, agentId) {
  const root = ctx.root || ROOT;
  const dataDir = ctx.dataDir || path.join(root, 'data');
  const mode = toolMode(ctx, process.env.WHALE_WAKE_WORKBUDDY_MODE || 'workspace-write');
  const tools = mode === 'read-only' ? ReadOnlyTools : WorkspaceTools;
  const bridgeArgs = wakeBridgeArgs(ctx, agentId);
  const mcpConfig = {
    mcpServers: {
      whalebridge: {
        type: 'stdio',
        command: process.execPath,
        args: bridgeArgs,
        env: { ELECTRON_RUN_AS_NODE: '1', WHALE_HUB_DATA: dataDir },
      },
    },
  };
  const settings = { sandbox: { enabled: true } };
  return [
    '-p', '--output-format', 'stream-json', '--verbose',
    // NOTE: this version wants each allowed tool as its own argv item; a single
    // comma-joined string is silently ignored by its CLI parser.
    '--permission-mode', 'dontAsk', '--allowedTools', ...tools.split(','),
    '--mcp-config', JSON.stringify(mcpConfig), '--strict-mcp-config',
    '--settings', JSON.stringify(settings),
  ];
}

async function runWorkBuddy(prompt, ctx = {}) {
  const root = ctx.root || ROOT;
  const workdir = ctx.jobs?.[0]?.runScope ? ctx.workspace : existingDir(ctx.workspace) ? ctx.workspace : root;
  const entry = findWorkBuddyEntry(ctx);
  if (!entry) return { status: 'failed', detail: '找不到 WorkBuddy 入口（设置 WHALE_WORKBUDDY_EXE，或在数据目录 wake.local.json 里写 workbuddyExe，指向 bin/codebuddy）' };
  const settings = parseAgentSettings(ctx.agent);
  const model = ctx.policy?.model || settings.model || '';
  const timeoutMs = ctx.timeoutMs ?? resolveTimeoutFor(workbuddy, settings);
  const args = buildWorkBuddyArgs(ctx, ctx.agent?.id || 'workbuddy');
  if (model) args.push('--model', model);
  const { command, args: fullArgs } = invocation(entry, args);

  const local = workbuddyMeter();
  const sink = ctx.meter
    ? { push: (chunk) => { local.push(chunk); ctx.meter.push(chunk); } }
    : { push: (chunk) => local.push(chunk) };

  const res = await runProcess({
    command, args: fullArgs, cwd: workdir,
    env: { ...process.env, ...memberEnv(settings), CODEBUDDY_CODE_DISABLE_BACKGROUND_TASKS: '1' },
    input: prompt, timeoutMs, signal: ctx.signal, meter: sink,
  });
  const parsed = local.finish();
  const base = { ...(parsed.usage ? { usage: parsed.usage } : {}), ...(parsed.sessionId ? { sessionId: parsed.sessionId } : {}) };
  if (res.timedOut) return { status: 'failed', detail: timeoutDetail('WorkBuddy 会话超时', timeoutMs, res) };
  if (res.aborted) return { status: 'failed', detail: '唤醒被中止' };
  if (res.error) return { status: 'failed', detail: cleanLine(res.error) };
  if (res.code !== 0 || parsed.error) {
    return { status: 'failed', detail: cleanLine(res.stderr || parsed.error || parsed.text || `退出码 ${res.code}`), ...base };
  }
  if (!parsed.sawResult) {
    return { status: 'failed', detail: cleanLine(res.stderr || 'WorkBuddy 没有返回 result 事件（可能还没有登录）'), ...base };
  }
  const detail = cleanLine(parsed.text) || 'WorkBuddy finished';
  return { status: 'done', detail, ...base };
}

const workbuddy = {
  id: 'workbuddy',
  name: 'WorkBuddy',
  short: 'WorkBuddy',
  summary: 'WorkBuddy Code（CodeBuddy CLI）的无头会话：dontAsk + 工具白名单；本机实测它的 Bash 沙箱没生效，workspace-write 只靠白名单约束。',
  mode: 'sync',
  usage: true,
  session: false,
  toolModes: ['workspace-write', 'read-only'],
  defaultTimeoutMs: 10 * 60 * 1000,
  timeoutEnv: 'WHALE_WAKE_WORKBUDDY_TIMEOUT_MS',
  globalTimeout: true,
  setup: 'workbuddy',
  mcpLabel: 'WorkBuddy',
  promptHint: '\n（你是 WorkBuddy：鲸桥 MCP 工具名是 mcp__whalebridge__get_inbox、mcp__whalebridge__get_task、mcp__whalebridge__report_progress、mcp__whalebridge__run_checks、mcp__whalebridge__submit_for_review、mcp__whalebridge__post_message。调用鲸桥工具时用这些名字；不要直接改 hub.sqlite 或 secrets.json。）',
  role: 'WorkBuddy · 实现 / 评审',
  description: 'WorkBuddy Code（CodeBuddy CLI）的协作 Agent：一次唤醒跑一个无头回合，权限白名单由鲸桥按档位传入；Bash 没有 OS 级沙箱兜底，只在信任仓库使用。',
  capabilities: ['实现', '评审', '命令行'],
  createMeter() { return workbuddyMeter(); },
  probe(agent, ctx = {}) {
    const entry = findWorkBuddyEntry(ctx);
    if (!entry) return { ready: false, detail: '未找到 WorkBuddy 入口（WHALE_WORKBUDDY_EXE 或 wake.local.json 的 workbuddyExe）' };
    let version = '';
    try {
      const inv = invocation(entry, ['--version']);
      const r = spawnSync(inv.command, inv.args, { encoding: 'utf8', timeout: 8000, windowsHide: true });
      if (r.status === 0) version = String(r.stdout || '').trim();
    } catch { /* ignore */ }
    if (!version) return { ready: false, detail: '找到 WorkBuddy 入口，但运行 --version 失败' };
    return { ready: true, detail: `已找到 WorkBuddy ${cleanLine(version, 30)}（首次要在本机交互登录，或设 CODEBUDDY_API_KEY）` };
  },
  run: runWorkBuddy,
};

export default workbuddy;
