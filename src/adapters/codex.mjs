// Codex CLI runtime adapter (`codex exec`).
import {
  ROOT, cleanLine, existingDir, findCodexExe, wakeBridgeArgs, toolMode,
  runProcess, timeoutDetail, parseAgentSettings, resolveTimeoutFor,
} from './common.mjs';
import { cliMeter } from './meter.mjs';

async function runCodex(prompt, ctx = {}) {
  const root = ctx.root || ROOT;
  const workdir = ctx.jobs?.[0]?.runScope ? ctx.workspace : existingDir(ctx.workspace) ? ctx.workspace : root;
  const exe = findCodexExe();
  if (!exe) return { status: 'failed', detail: '找不到同目录下的 codex.exe 和 codex-code-mode-host.exe，请检查 Codex 安装或 WHALE_CODEX_EXE' };
  const sandbox = toolMode(ctx, process.env.WHALE_WAKE_CODEX_SANDBOX || 'workspace-write');
  const settings = parseAgentSettings(ctx.agent);
  const model = ctx.policy?.model || settings.model || '';
  const timeoutMs = ctx.timeoutMs ?? resolveTimeoutFor(codex, settings);
  const agentId = ctx.agent?.id || 'codex';
  const res = await runProcess({
    command: exe,
    meter: ctx.meter,
    args: ['exec', ...(ctx.meter ? ['--json'] : []), '--skip-git-repo-check', '--sandbox', sandbox, '-c', 'approval_policy="never"',
      '-c', 'mcp_servers.whalebridge.command=' + JSON.stringify(process.execPath),
      '-c', 'mcp_servers.whalebridge.args=' + JSON.stringify(wakeBridgeArgs(ctx, agentId)),
      '-c', 'mcp_servers.whalebridge.env.ELECTRON_RUN_AS_NODE="1"',
      ...(model ? ['--model', model] : []), '-C', workdir, '-'],
    cwd: workdir,
    env: { ...process.env },
    input: prompt,
    timeoutMs,
    signal: ctx.signal,
  });
  if (res.timedOut) return { status: 'failed', detail: timeoutDetail('Codex 会话超时', timeoutMs, res) };
  if (res.aborted) return { status: 'failed', detail: '唤醒被中止' };
  if (res.error) return { status: 'failed', detail: cleanLine(res.error) };
  const combined = `${res.stdout || ''}\n${res.stderr || ''}`;
  if (/requires approval|approval policy is never/i.test(combined) && /mcp/i.test(combined)) {
    return { status: 'failed', detail: 'Codex 没有自动放行 whalebridge MCP 工具（检查 default_tools_approval_mode）' };
  }
  if (res.code !== 0) return { status: 'failed', detail: cleanLine(res.stderr || res.stdout || `退出码 ${res.code}`) };
  return { status: 'done', detail: cleanLine(res.stdout) || 'Codex finished' };
}

const codex = {
  id: 'codex',
  name: 'Codex',
  short: 'Codex',
  summary: 'Codex CLI 的无头回合，擅长拆仓库、改代码与代码评审。',
  mode: 'sync',
  usage: true,
  session: false,
  toolModes: ['host', 'read-only', 'workspace-write'],
  defaultTimeoutMs: 10 * 60 * 1000,
  timeoutEnv: 'WHALE_WAKE_CODEX_TIMEOUT_MS',
  globalTimeout: true,
  setup: 'codex',
  mcpLabel: 'Codex',
  role: 'Codex · 架构实现 / 代码评审',
  description: '擅长拆仓库、动手改代码，也能在验收前认真挑毛病。',
  capabilities: ['实现', '评审', '重构'],
  createMeter() { return cliMeter('codex'); },
  probe() {
    const exe = findCodexExe();
    if (!exe) return { ready: false, detail: '未找到完整的 Codex 安装（codex.exe 与 codex-code-mode-host.exe；可设 WHALE_CODEX_EXE）' };
    return { ready: true, detail: '已找到 Codex 可执行文件（登录状态由 Codex 自己管理）' };
  },
  run: runCodex,
};

export default codex;
