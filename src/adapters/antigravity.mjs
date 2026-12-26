// Antigravity desktop runtime adapter. It dispatches into the desktop app's
// conversation API; one conversation per task (or channel) is reused.
import fs from 'node:fs';
import path from 'node:path';
import {
  ROOT, cleanLine, existingDir, findAntigravityHub, antigravityScope, antigravityTitle,
  runProcess, timeoutDetail, parseAgentSettings, resolveTimeoutFor, MIN_TIMEOUT_MS,
} from './common.mjs';

export async function runAntigravity(prompt, ctx = {}) {
  const root = ctx.root || ROOT;
  const workdir = ctx.jobs?.[0]?.runScope ? ctx.workspace : existingDir(ctx.workspace) ? ctx.workspace : root;
  const findHub = typeof ctx.findAntigravityHub === 'function' ? ctx.findAntigravityHub : findAntigravityHub;
  const hub = findHub();
  if (!hub) return { status: 'failed', detail: 'Antigravity 桌面端没有运行（找不到存活的 hub）' };
  const exe = ctx.antigravityExe || process.env.WHALE_ANTIGRAVITY_LS_EXE || path.join(process.env.LOCALAPPDATA || '', 'Programs', 'antigravity', 'resources', 'bin', 'language_server.exe');
  const fileExists = typeof ctx.fileExists === 'function' ? ctx.fileExists : (p) => { try { return fs.existsSync(p); } catch { return false; } };
  if (!fileExists(exe)) return { status: 'failed', detail: '找不到 Antigravity language_server.exe' };
  const settings = parseAgentSettings(ctx.agent);
  const model = ctx.policy?.model || settings.model || process.env.WHALE_ANTIGRAVITY_MODEL || 'flash';
  const agentId = ctx.agent?.id || 'antigravity';
  const scope = antigravityScope(ctx.jobs);
  const title = antigravityTitle(ctx.agent, scope);
  const store = ctx.conversations || null;
  const timeoutMs = ctx.timeoutMs ?? resolveTimeoutFor(antigravity, settings);
  const deadline = Date.now() + timeoutMs;
  const proc = typeof ctx.runProcess === 'function' ? ctx.runProcess : runProcess;
  const env = { ...process.env, ANTIGRAVITY_LS_ADDRESS: `127.0.0.1:${hub.httpPort}`, ANTIGRAVITY_CSRF_TOKEN: hub.csrfToken };
  const invoke = (args) => proc({
    command: exe,
    args,
    cwd: workdir,
    env,
    input: null,
    timeoutMs: Math.max(MIN_TIMEOUT_MS, deadline - Date.now()),
    signal: ctx.signal,
  });
  const failureFor = (label, res) => {
    if (res.timedOut) return { status: 'failed', detail: timeoutDetail(label, timeoutMs, res) };
    if (res.aborted) return { status: 'failed', detail: '唤醒被中止' };
    if (res.error) return { status: 'failed', detail: cleanLine(res.error) };
    if (res.code !== 0) return { status: 'failed', detail: cleanLine(res.stderr || res.stdout || `退出码 ${res.code}`) };
    return null;
  };

  // send-message returns exit 0 even for a non-existent conversation, so an existing
  // mapping is only trusted after get-conversation-metadata confirms the trajectory.
  const existing = store && scope ? store.get(agentId, scope) : null;
  if (existing) {
    const meta = await invoke(['agentapi', 'get-conversation-metadata', String(existing)]);
    if (meta.timedOut || meta.aborted || meta.error) return failureFor('Antigravity get-conversation-metadata 超时', meta);
    if (meta.code === 0) {
      const sent = await invoke(['agentapi', 'send-message', '--', String(existing), prompt]);
      if (sent.timedOut || sent.aborted || sent.error) return failureFor('Antigravity send-message 超时', sent);
      if (sent.code === 0) {
        return { status: 'dispatched', detail: `conversation ${String(existing).slice(0, 8)}（复用 ${scope || '默认窗口'}）` };
      }
      // Verified a moment ago but send failed (e.g. closed mid-flight): fall through to a fresh window.
    }
    if (store && scope) store.clear(agentId, scope);
  }

  const res = await invoke(['agentapi', 'new-conversation', `--model=${model}`, `--title=${title}`, '--', prompt]);
  const failure = failureFor('Antigravity new-conversation 超时', res);
  if (failure) return failure;
  try {
    const j = JSON.parse(res.stdout);
    const cid = j?.response?.newConversation?.conversationId || j?.conversationId;
    if (!cid) return { status: 'failed', detail: 'Antigravity 没有返回 conversationId' };
    if (store && scope) store.set(agentId, scope, String(cid), title);
    return { status: 'dispatched', detail: `conversation ${String(cid).slice(0, 8)}（新建 ${scope || '默认窗口'}）` };
  } catch {
    return { status: 'failed', detail: cleanLine(res.stdout) || 'Antigravity 返回内容无法解析' };
  }
}

const antigravity = {
  id: 'antigravity',
  name: 'Antigravity',
  short: 'Antigravity',
  summary: 'Antigravity 桌面端对话：派发后先返回，稍后核对回帖；权限由桌面端掌控。',
  mode: 'dispatch',
  usage: false,
  session: true,
  toolModes: ['host'],
  defaultTimeoutMs: 25000,
  timeoutEnv: 'WHALE_WAKE_ANTIGRAVITY_TIMEOUT_MS',
  globalTimeout: false,
  setup: 'antigravity',
  mcpLabel: 'Antigravity',
  role: 'Antigravity · 界面实现 / 原型',
  description: '把想法很快做成看得见、点得动的界面。',
  capabilities: ['界面', '原型', '评审'],
  probe() {
    const hub = findAntigravityHub();
    if (!hub) return { ready: false, detail: 'Antigravity 桌面端没有运行（找不到存活的 hub）' };
    return { ready: true, detail: 'Antigravity 桌面端 hub 存活' };
  },
  run: runAntigravity,
};

export default antigravity;
