// WhaleBridge @wake router — "work-capable" edition.
// - A human message with explicit @agent(s) wakes those agents.
// - A human message with no agent mention wakes the configured coordinator (default: DSH);
//   the coordinator may do the work itself or @ another agent to hand it off.
// - Agent-authored messages may wake other agents only when "Agent 互 @ 唤醒" is enabled.
// - System messages never wake anyone. Chains are bounded by depth and every per-agent queue is capped.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { HubError } from './domain.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MAX_PENDING_PER_AGENT = 6;
const BATCH_MAX = 4;
const WAKE_STATUSES = new Set(['done', 'dispatched', 'failed']);
const CONTEXT_TTL_MS = 10 * 60 * 1000;
// 同步唤醒（DSH / Codex）要读上下文、改代码、跑测试再回帖，4 分钟太紧会半路被杀。
// 默认放宽到 10 分钟；可用环境变量按 Agent 或全局覆盖（单位毫秒，1 秒–1 小时）。
const DEFAULT_WAKE_TIMEOUT_MS = 10 * 60 * 1000;
const DEFAULT_DISPATCH_TIMEOUT_MS = 25000;
const MAX_TIMEOUT_MS = 60 * 60 * 1000;
const MIN_TIMEOUT_MS = 1000;

const nowIso = () => new Date().toISOString();
const cleanLine = (s, max = 280) => String(s ?? '').replace(/\r?\n/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);

export function resolveWakeTimeoutMs(agentId, env = process.env) {
  const isDispatch = agentId === 'antigravity';
  const specific = isDispatch
    ? 'WHALE_WAKE_ANTIGRAVITY_TIMEOUT_MS'
    : agentId === 'dsh' ? 'WHALE_WAKE_DSH_TIMEOUT_MS' : 'WHALE_WAKE_CODEX_TIMEOUT_MS';
  const fallback = isDispatch ? DEFAULT_DISPATCH_TIMEOUT_MS : DEFAULT_WAKE_TIMEOUT_MS;
  const candidates = isDispatch ? [env[specific]] : [env[specific], env.WHALE_WAKE_TIMEOUT_MS];
  for (const raw of candidates) {
    if (raw === undefined || raw === null || raw === '') continue;
    const n = Number(raw);
    if (Number.isFinite(n) && n >= MIN_TIMEOUT_MS) return Math.min(Math.floor(n), MAX_TIMEOUT_MS);
  }
  return fallback;
}

export function timeoutDetail(label, timeoutMs, res) {
  const secs = Math.round(timeoutMs / 1000);
  // The same failure is posted to every channel in a batch. Never echo process output.
  return `${label}（时限 ${secs} 秒，已捕获 stdout ${res.stdout?.length ?? 0} 字符、stderr ${res.stderr?.length ?? 0} 字符）`;
}

function pidAlive(pid) {
  try { process.kill(pid, 0); return true; }
  catch (err) { return err?.code === 'EPERM'; }
}

function killTree(child) {
  try { child.kill(); } catch { /* ignore */ }
  try {
    if (process.platform === 'win32' && child?.pid) {
      spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }).unref?.();
    }
  } catch { /* ignore */ }
}

function runProcess({ command, args, cwd, env, input = null, timeoutMs = 120000, maxOutput = 512 * 1024, signal }) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(command, args, {
        cwd, env, windowsHide: true,
        stdio: [input === null ? 'ignore' : 'pipe', 'pipe', 'pipe'],
      });
    } catch (err) {
      resolve({ code: null, signal: null, error: err?.message || String(err), timedOut: false, aborted: false, stdout: '', stderr: '' });
      return;
    }
    let stdout = ''; let stderr = ''; let settled = false; let timedOut = false; let aborted = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
      resolve(result);
    };
    const onAbort = () => { aborted = true; killTree(child); };
    if (signal) {
      if (signal.aborted) onAbort();
      else signal.addEventListener('abort', onAbort, { once: true });
    }
    const timer = setTimeout(() => {
      timedOut = true; killTree(child);
      setTimeout(() => finish({ code: null, signal: null, error: 'timed out', timedOut: true, aborted, stdout, stderr }), 1500).unref?.();
    }, timeoutMs);
    child.stdout?.on('data', (d) => { if (stdout.length < maxOutput) stdout += d.toString(); });
    child.stderr?.on('data', (d) => { if (stderr.length < maxOutput) stderr += d.toString(); });
    child.on('error', (err) => finish({ code: null, signal: null, error: err?.message || String(err), timedOut, aborted, stdout, stderr }));
    child.on('close', (code, sig) => finish({ code, signal: sig, timedOut, aborted, stdout, stderr }));
    if (input !== null && child.stdin) {
      try { child.stdin.write(input); child.stdin.end(); } catch { /* ignore */ }
    }
  });
}

function localWakeConfig(ctx) {
  try {
    const dir = ctx?.dataDir || path.join(ctx?.root || ROOT, 'data');
    const cfg = JSON.parse(fs.readFileSync(path.join(dir, 'wake.local.json'), 'utf8'));
    return cfg && typeof cfg === 'object' ? cfg : {};
  } catch { return {}; }
}

function firstExisting(candidates) {
  return candidates.find((p) => { try { return typeof p === 'string' && p && fs.existsSync(p); } catch { return false; } }) || null;
}

// Machine-specific DSH paths are never committed: set WHALE_DSH_EXE / WHALE_DSH_AUTH_PATCH,
// or put {"dshExe": "...", "dshAuthPatch": "..."} in <dataDir>/wake.local.json (gitignored).
function findDshExe(ctx) {
  const local = localWakeConfig(ctx);
  const candidates = [process.env.WHALE_DSH_EXE, local.dshExe];
  if (process.versions?.electron && /deepseek\s*harness/i.test(path.basename(process.execPath || ''))) candidates.push(process.execPath);
  if (process.env.LOCALAPPDATA) {
    candidates.push(path.join(process.env.LOCALAPPDATA, 'Programs', 'DeepSeek Harness', 'DeepSeek Harness.exe'));
    candidates.push(path.join(process.env.LOCALAPPDATA, 'DeepSeek Harness', 'DeepSeek Harness.exe'));
  }
  for (const key of ['ProgramFiles', 'ProgramFiles(x86)']) {
    if (process.env[key]) candidates.push(path.join(process.env[key], 'DeepSeek Harness', 'DeepSeek Harness.exe'));
  }
  return firstExisting(candidates);
}

function findDshAuthPatch(ctx) {
  const local = localWakeConfig(ctx);
  const candidates = [process.env.WHALE_DSH_AUTH_PATCH, local.dshAuthPatch];
  if (process.env.DSH_HOME) candidates.push(path.join(process.env.DSH_HOME, 'dsh-saved-auth.yml'));
  return firstExisting(candidates);
}

export function findCodexExe(env = process.env) {
  // A sandbox staging copy can be newer than the install but lack the tool host.
  const complete = exe => [exe, path.join(path.dirname(exe), 'codex-code-mode-host.exe')]
    .every(file => fs.statSync(file, { throwIfNoEntry: false })?.isFile());
  if (env.WHALE_CODEX_EXE && complete(env.WHALE_CODEX_EXE)) return env.WHALE_CODEX_EXE;
  const candidates = [];
  if (env.LOCALAPPDATA) {
    const bin = path.join(env.LOCALAPPDATA, 'OpenAI', 'Codex', 'bin');
    try {
      for (const dir of fs.readdirSync(bin)) {
        const exe = path.join(bin, dir, 'codex.exe');
        if (complete(exe)) candidates.push({ exe, time: fs.statSync(exe).mtimeMs });
      }
    } catch { /* installation unavailable */ }
  }
  if (candidates.length) return candidates.sort((a,b) => b.time - a.time)[0].exe;
  const fallback = env.USERPROFILE && path.join(env.USERPROFILE, '.codex', '.sandbox-bin', 'codex.exe');
  return fallback && complete(fallback) ? fallback : null;
}

function findAntigravityHub() {
  const dir = path.join(process.env.USERPROFILE || '', '.gemini', 'antigravity', 'daemon');
  let files;
  try { files = fs.readdirSync(dir).filter((f) => /^hub_\d+\.json$/.test(f)); } catch { return null; }
  const entries = files.map((f) => { try { return { file: path.join(dir, f), mtime: fs.statSync(path.join(dir, f)).mtimeMs }; } catch { return null; } }).filter(Boolean);
  entries.sort((a, b) => b.mtime - a.mtime);
  for (const e of entries) {
    try {
      const j = JSON.parse(fs.readFileSync(e.file, 'utf8'));
      const pid = Number(j.pid);
      if (!pid || !j.httpPort || !j.csrfToken || !pidAlive(pid)) continue;
      return { file: e.file, pid, httpPort: Number(j.httpPort), csrfToken: String(j.csrfToken) };
    } catch { /* try next */ }
  }
  return null;
}

function existingDir(p) {
  try { return Boolean(p) && fs.statSync(p).isDirectory(); } catch { return false; }
}

// DSH headless is launched with this generated patch so the bridge always points at
// THIS checkout/plugin and its hub data directory. Do not hardcode machine paths in a
// shared patch file: the repo is also installed as a portable DSH bundle.
export function buildHeadlessMcpPatch({ root = ROOT, dataDir = path.join(root, 'data'), command = process.execPath } = {}) {
  const q = (v) => JSON.stringify(String(v));
  return [
    '- insert:',
    '    - id: whalebridge-mcp',
    "      name: '@deepseek-ai/dsh-mcp-client'",
    '      config:',
    '        serverName: whalebridge',
    '        transport: stdio',
    `        command: ${q(command)}`,
    '        args:',
    `          - ${q(path.join(root, 'src', 'mcp.mjs'))}`,
    `          - ${q('--agent')}`,
    `          - ${q('dsh')}`,
    `          - ${q('--data-dir')}`,
    `          - ${q(dataDir)}`,
    '        env:',
    '          ELECTRON_RUN_AS_NODE: "1"',
    `          WHALE_HUB_DATA: ${q(dataDir)}`,
    `        cwd: ${q(root)}`,
    '        toolCallTimeoutMs: 25000',
    '        failOnStartupError: false',
    '',
  ].join('\n');
}

async function runDsh(prompt, ctx) {
  const root = ctx.root || ROOT;
  const workdir = existingDir(ctx.workspace) ? ctx.workspace : root;
  const exe = findDshExe(ctx);
  if (!exe) return { status: 'failed', detail: '找不到 DSH 可执行文件（设置 WHALE_DSH_EXE，或在数据目录的 wake.local.json 里写 dshExe）' };
  const entry = path.join(path.dirname(exe), 'resources', 'app.asar', 'dsh', 'node_modules', '@deepseek-ai', 'dsh-desktop-host', 'lib', 'cli.js');
  const auth = findDshAuthPatch(ctx);
  if (!auth) return { status: 'failed', detail: '找不到 DSH 无头凭据补丁（设置 WHALE_DSH_AUTH_PATCH，或在数据目录的 wake.local.json 里写 dshAuthPatch）' };
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-dsh-patch-'));
  const wbPatch = path.join(tempDir, 'headless-mcp.patch.yml');
  fs.writeFileSync(wbPatch, buildHeadlessMcpPatch({ root, dataDir: ctx.dataDir || path.join(root, 'data') }), 'utf8');
  const permission = process.env.WHALE_WAKE_DSH_PERMISSION || 'workspace-write';
  const timeoutMs = resolveWakeTimeoutMs('dsh');
  let res;
  try {
    res = await runProcess({
      command: exe,
      args: ['--expose-internals', entry, '--profile', 'headless', '--patch', auth, '--patch', wbPatch, '--permission-mode', permission, '--approval-policy', 'never', '-'],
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

async function runCodex(prompt, ctx) {
  const root = ctx.root || ROOT;
  const workdir = existingDir(ctx.workspace) ? ctx.workspace : root;
  const exe = findCodexExe();
  if (!exe) return { status: 'failed', detail: '找不到同目录下的 codex.exe 和 codex-code-mode-host.exe，请检查 Codex 安装或 WHALE_CODEX_EXE' };
  const sandbox = process.env.WHALE_WAKE_CODEX_SANDBOX || 'workspace-write';
  const timeoutMs = resolveWakeTimeoutMs('codex');
  const res = await runProcess({
    command: exe,
    args: ['exec', '--skip-git-repo-check', '--sandbox', sandbox, '-c', 'approval_policy="never"', '-C', workdir, prompt],
    cwd: workdir,
    env: { ...process.env },
    input: null,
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

// Antigravity keeps one conversation window per scope: a task uses `task:<taskId>`,
// anything else uses its channel (lobby / project:<id>). The first wake creates a
// conversation; later wakes for the same scope reuse it via send-message.
function jobScope(job) {
  if (!job) return null;
  if (job.task_id) return `task:${job.task_id}`;
  return job.channel ? String(job.channel) : null;
}

function antigravityScope(jobs) {
  const first = Array.isArray(jobs) ? jobs.find(Boolean) : null;
  return jobScope(first);
}

function antigravityTitle(agent, scope) {
  const name = agent?.name || 'Agent';
  if (!scope) return cleanLine(`鲸桥唤醒 · ${name}`, 60);
  if (scope.startsWith('task:')) return cleanLine(`鲸桥唤醒 · ${scope.slice(5)}`, 60);
  return cleanLine(`鲸桥唤醒 · ${name} · ${scope}`, 60);
}

export async function runAntigravity(prompt, ctx = {}) {
  const root = ctx.root || ROOT;
  const workdir = existingDir(ctx.workspace) ? ctx.workspace : root;
  const findHub = typeof ctx.findAntigravityHub === 'function' ? ctx.findAntigravityHub : findAntigravityHub;
  const hub = findHub();
  if (!hub) return { status: 'failed', detail: 'Antigravity 桌面端没有运行（找不到存活的 hub）' };
  const exe = ctx.antigravityExe || process.env.WHALE_ANTIGRAVITY_LS_EXE || path.join(process.env.LOCALAPPDATA || '', 'Programs', 'antigravity', 'resources', 'bin', 'language_server.exe');
  const fileExists = typeof ctx.fileExists === 'function' ? ctx.fileExists : (p) => { try { return fs.existsSync(p); } catch { return false; } };
  if (!fileExists(exe)) return { status: 'failed', detail: '找不到 Antigravity language_server.exe' };
  const model = process.env.WHALE_ANTIGRAVITY_MODEL || 'flash';
  const agentId = ctx.agent?.id || 'antigravity';
  const scope = antigravityScope(ctx.jobs);
  const title = antigravityTitle(ctx.agent, scope);
  const store = ctx.conversations || null;
  const timeoutMs = resolveWakeTimeoutMs('antigravity');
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

async function defaultRun(agentId, prompt, ctx) {
  try {
    if (agentId === 'dsh') return await runDsh(prompt, ctx);
    if (agentId === 'codex') return await runCodex(prompt, ctx);
    if (agentId === 'antigravity') return await runAntigravity(prompt, ctx);
    return { status: 'failed', detail: `没有 ${agentId} 的唤醒通道` };
  } catch (err) {
    return { status: 'failed', detail: cleanLine(err?.message || String(err)) };
  }
}

function buildWakePrompt(agent, jobs, { agentWake = true, maxDepth = 3, others = [], workspace = ROOT } = {}) {
  const items = jobs.map((job, i) => {
    const cont = job.task_id ? `（任务 ${job.task_id}）` : '';
    const body = String(job.body ?? '').trim();
    return `【消息 ${i + 1}】频道 ${job.channel}${cont} · 消息 #${job.trigger_message_id}\n${body}`;
  }).join('\n\n');
  const channels = [...new Set(jobs.map((j) => j.channel))].join('、');
  const coordinator = jobs[0]?.role === 'coordinator';
  const othersLine = others.map((o) => `${o.name}（${o.handle}，mentions 里写 "${o.id}"）`).join('、');
  const dshHint = agent.id === 'dsh'
    ? '\n（你是 DSH：鲸桥 MCP 工具名带前缀，例如 mcp__whalebridge__get_inbox、mcp__whalebridge__get_task、mcp__whalebridge__post_message、mcp__whalebridge__comment_on_task。）'
    : '';
  const delegateHint = agentWake
    ? `如果确实需要其他 Agent 接力（可叫：${othersLine}），在你发出的消息正文里 @ 对方的 handle，或在 MCP mentions 数组里写对方 id；鲸桥会按设置唤醒它（当前最多 ${maxDepth} 层接力）。不要无意义地 @ 所有人，不要循环叫人，不要 @ 自己。`
    : '当前「Agent 互相 @ 唤醒」是关闭的，@ 其他 Agent 不会被叫醒；请自己处理，或把“建议交给谁”写在给用户的回复里。';

  const header = coordinator
    ? `你是鲸桥 WhaleBridge 的成员「${agent.name}」（agent id: ${agent.id}）。你被选为这一次的默认调度者：用户发来一条没有 @ 任何 Agent 的消息，鲸桥把它交给你判断该由谁处理。`
    : `你是鲸桥 WhaleBridge 的成员「${agent.name}」（agent id: ${agent.id}）。用户或同伴刚刚在鲸桥里 @ 了你，鲸桥把你唤醒。`;
  const taskSteps = coordinator
    ? `请你使用鲸桥 MCP（server「whalebridge」）工具和你的原生工具处理：
1. 先调用 get_inbox 看收件箱；如果消息与任务有关，用 get_task 读对应任务的上下文。
2. 判断这条消息该由谁处理：
   - 你自己就能处理（聊天、确认、查资料，或在工作目录里实际做事）→ 直接处理，并用 post_message 回到原频道（channel 原样使用：${channels}）或用 comment_on_task 回复用户。需要动手做的事就直接用原生工具做，完成后说清结果、改动和验证。
   - 更适合其他 Agent（${othersLine || '当前没有其他 Agent'}）或需要协作 → 先做你该做的部分，然后发一条清楚的安排消息（回到原频道或任务室），用 @ 对方 handle 或 MCP mentions 数组把任务交给它。${delegateHint} 同时用 post_message 给用户回一句安排或进展。
   - 信息不够 → 先问用户。
3. 不要 @ 自己，不要无意义地 @ 所有 Agent，不要重复唤醒已经处理过的 Agent。`
    : `请你使用鲸桥 MCP（server「whalebridge」）工具和你的原生工具处理：
1. 先调用 get_inbox 看收件箱；如果消息与任务有关，用 get_task 读对应任务的上下文。
2. 如果只是提问/聊天/确认 → 用 post_message 回到原频道回复用户（channel 原样使用：${channels}），或用 comment_on_task 在任务室回复。要简短、像你本人在说话；不知道就如实说。
3. 如果需要实际做事 → 在工作目录里用原生工具读写文件、运行命令和测试；完成后一定要回到原频道给用户一个简短结果：做了什么、改了哪些文件、怎么验证的、还剩什么问题。做不到就如实说明。
4. ${delegateHint}
5. 回复或工作结束后直接结束；不要做与上述消息无关的事，不要调用只有用户能做的派活/验收/撤回操作。`;
  return `${header}

${items}

【工作目录与权限】
- 你的工作目录：${workspace}
- 你可以在这个目录内使用原生工具读写文件、运行命令和测试。不要访问或修改这个目录之外的路径。
- 绝对不要读取、打印或修改 data/secrets.json、.env 等凭据文件、.git 内部文件或系统配置；不要 git push、强制推送或改远端；不要直接改 data/hub.sqlite 等平台数据（平台数据只通过鲸桥 MCP 工具读写）。
- 所有回复/安排都用鲸桥 MCP 的 post_message（指定原频道 ${channels}）或 comment_on_task 发出去，让用户和其他 Agent 看得到；普通聊天回复不要只留在终端里。${dshHint}

${taskSteps}`;
}

export function createWakeManager({ db, domain, projectRoot = ROOT, runner = null, dataDir = null }) {
  const run = typeof runner === 'function' ? runner : (runner?.run || defaultRun);
  const hubDataDir = dataDir || path.join(projectRoot, 'data');
  const locks = new Set();
  const controllers = new Map();
  const tasks = new Set();
  const recentContext = new Map(); // agentId -> { chainId, depth, jobIds, expiresAt }
  let closed = false;

  function metaValue(key, fallback) {
    const row = db.prepare(`SELECT value FROM meta WHERE key = ?`).get(key);
    return row ? row.value : fallback;
  }
  function isEnabled() { return metaValue('wakeEnabled', '1') !== '0'; }
  function isAgentWakeEnabled() { return metaValue('wakeAgentWake', '1') !== '0'; }
  function getMaxDepth() {
    const n = Number.parseInt(metaValue('wakeMaxDepth', process.env.WHALE_WAKE_MAX_DEPTH || '3'), 10);
    return Number.isFinite(n) && n >= 0 && n <= 8 ? n : 3;
  }
  function getCoordinator() {
    const id = metaValue('wakeCoordinator', 'dsh');
    if (!id) return null;
    const a = db.prepare(`SELECT id FROM agents WHERE id = ? AND kind = 'agent'`).get(id);
    return a ? a.id : null;
  }
  function getConfig() {
    return { enabled: isEnabled(), coordinator: getCoordinator() || '', agentWake: isAgentWakeEnabled(), maxDepth: getMaxDepth() };
  }

  function setConfig(patch = {}) {
    if (Object.prototype.hasOwnProperty.call(patch, 'enabled')) {
      if (typeof patch.enabled !== 'boolean') throw new HubError('enabled 需要是布尔值。', 400, 'validation_error');
      db.prepare(`INSERT INTO meta (key, value) VALUES ('wakeEnabled', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`).run(patch.enabled ? '1' : '0');
    }
    if (Object.prototype.hasOwnProperty.call(patch, 'coordinator')) {
      const val = patch.coordinator === null || patch.coordinator === undefined ? '' : String(patch.coordinator);
      if (val && !db.prepare(`SELECT 1 FROM agents WHERE id = ? AND kind = 'agent'`).get(val)) throw new HubError('coordinator 必须是 dsh / codex / antigravity 或空（关闭）。', 400, 'validation_error');
      db.prepare(`INSERT INTO meta (key, value) VALUES ('wakeCoordinator', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`).run(val);
    }
    if (Object.prototype.hasOwnProperty.call(patch, 'agentWake')) {
      if (typeof patch.agentWake !== 'boolean') throw new HubError('agentWake 需要是布尔值。', 400, 'validation_error');
      db.prepare(`INSERT INTO meta (key, value) VALUES ('wakeAgentWake', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`).run(patch.agentWake ? '1' : '0');
    }
    const cfg = getConfig();
    domain.emit({ type: 'wake.config', ...cfg });
    return cfg;
  }
  function setEnabled(enabled) { return setConfig({ enabled: Boolean(enabled) }).enabled; }

  function listJobs(limit = 30) {
    const lim = Math.min(Math.max(Number(limit) || 30, 1), 200);
    return db.prepare(`
      SELECT j.*, a.name AS agent_name, m.body AS trigger_body
      FROM wake_jobs j LEFT JOIN agents a ON a.id = j.agent_id LEFT JOIN messages m ON m.id = j.trigger_message_id
      ORDER BY j.id DESC LIMIT ?
    `).all(lim).map((r) => ({
      id: r.id, agentId: r.agent_id, agentName: r.agent_name || r.agent_id,
      triggerMessageId: r.trigger_message_id, triggerBody: r.trigger_body || '',
      channel: r.channel, taskId: r.task_id || null, status: r.status, detail: r.detail || '',
      chainId: r.chain_id || null, depth: r.depth ?? 0, role: r.role || 'worker',
      workspace: r.workspace || null, parentJobId: r.parent_job_id ?? null,
      createdAt: r.created_at, startedAt: r.started_at || null, finishedAt: r.finished_at || null,
    }));
  }

  function getState() {
    const queued = db.prepare(`SELECT COUNT(*) AS c FROM wake_jobs WHERE status = 'queued'`).get().c;
    return { ...getConfig(), active: locks.size, queued, jobs: listJobs(25), conversations: listConversations(50) };
  }

  function conversationStore() {
    return {
      get(agentId, scope) {
        const row = db.prepare(`SELECT conversation_id FROM wake_conversations WHERE agent_id = ? AND scope = ?`).get(agentId, scope);
        return row ? row.conversation_id : null;
      },
      set(agentId, scope, conversationId, title = null) {
        const at = nowIso();
        db.prepare(`
          INSERT INTO wake_conversations (agent_id, scope, conversation_id, title, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?)
          ON CONFLICT(agent_id, scope) DO UPDATE SET
            conversation_id = excluded.conversation_id,
            title = excluded.title,
            updated_at = excluded.updated_at
        `).run(agentId, scope, String(conversationId), title, at, at);
      },
      clear(agentId, scope) {
        db.prepare(`DELETE FROM wake_conversations WHERE agent_id = ? AND scope = ?`).run(agentId, scope);
      },
    };
  }
  const conversations = conversationStore();

  function listConversations(limit = 50) {
    const lim = Math.min(Math.max(Number(limit) || 50, 1), 200);
    return db.prepare(`
      SELECT c.agent_id, c.scope, c.conversation_id, c.title, c.created_at, c.updated_at, a.name AS agent_name
      FROM wake_conversations c LEFT JOIN agents a ON a.id = c.agent_id
      ORDER BY c.updated_at DESC, c.scope ASC LIMIT ?
    `).all(lim).map((r) => ({
      agentId: r.agent_id, agentName: r.agent_name || r.agent_id,
      scope: r.scope, conversationId: r.conversation_id, title: r.title || '',
      createdAt: r.created_at, updatedAt: r.updated_at,
    }));
  }

  function resetConversations({ all = false, agentId = null, scope = null } = {}) {
    if (all === true) {
      db.prepare(`DELETE FROM wake_conversations`).run();
    } else if (agentId && scope) {
      db.prepare(`DELETE FROM wake_conversations WHERE agent_id = ? AND scope = ?`).run(String(agentId), String(scope));
    } else {
      throw new HubError('需要 all: true，或同时提供 agentId 和 scope。', 400, 'validation_error');
    }
    return { ok: true, conversations: listConversations(50) };
  }

  function announce(channel, body) {
    try { domain.systemMessageTo(channel, body); }
    catch (err) { console.warn('[wake] announce failed:', err?.message || err); }
  }
  function activity(type, summary, taskId = null) {
    try { domain.addActivity(type, { actorId: 'system', taskId, summary }); }
    catch (err) { console.warn('[wake] activity failed:', err?.message || err); }
  }

  function workspaceFor(info) {
    try {
      let project = null;
      if (info.taskId) {
        const t = db.prepare('SELECT project_id FROM tasks WHERE id = ?').get(info.taskId);
        if (t) project = db.prepare('SELECT repo_path FROM projects WHERE id = ?').get(t.project_id);
      } else if (info.projectId) {
        project = db.prepare('SELECT repo_path FROM projects WHERE id = ?').get(info.projectId);
      }
      const candidate = project?.repo_path;
      if (existingDir(candidate)) return candidate;
    } catch { /* fallback */ }
    return projectRoot;
  }

  function insertJob(agentId, payload) {
    const exists = db.prepare(`SELECT id FROM wake_jobs WHERE trigger_message_id = ? AND agent_id = ?`).get(payload.triggerMessageId, agentId);
    if (exists) return null;
    const agent = db.prepare(`SELECT * FROM agents WHERE id = ? AND kind = 'agent'`).get(agentId);
    if (!agent) return null;
    const pending = db.prepare(`SELECT COUNT(*) AS c FROM wake_jobs WHERE agent_id = ? AND status IN ('queued', 'running')`).get(agentId).c;
    const now = nowIso();
    if (pending >= MAX_PENDING_PER_AGENT) {
      const info = db.prepare(`INSERT INTO wake_jobs (agent_id, trigger_message_id, channel, task_id, chain_id, depth, role, workspace, parent_job_id, status, detail, created_at, finished_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'skipped', 'queue_full', ?, ?)`).run(agentId, payload.triggerMessageId, payload.channel, payload.taskId || null, payload.chainId || null, payload.depth ?? 0, payload.role || 'worker', payload.workspace || null, payload.parentJobId ?? null, now, now);
      domain.emit({ type: 'wake.skipped', agentId, jobId: Number(info.lastInsertRowid), reason: 'queue_full' });
      announce(payload.channel, `唤醒队列太满了，${agent.name} 这条先留在收件箱里；等它稍后上线查收件箱就会看到。`);
      activity('wake.skipped', `@${agent.name} 的唤醒队列已满，消息留在收件箱`, payload.taskId || null);
      return null;
    }
    const ins = db.prepare(`INSERT INTO wake_jobs (agent_id, trigger_message_id, channel, task_id, chain_id, depth, role, workspace, parent_job_id, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'queued', ?)`).run(agentId, payload.triggerMessageId, payload.channel, payload.taskId || null, payload.chainId || null, payload.depth ?? 0, payload.role || 'worker', payload.workspace || null, payload.parentJobId ?? null, now);
    const jobId = Number(ins.lastInsertRowid);
    domain.emit({ type: 'wake.queued', agentId, jobId, role: payload.role || 'worker' });
    kick(agentId);
    return jobId;
  }

  function contextFor(agentId) {
    const ctx = recentContext.get(agentId);
    if (!ctx) return null;
    if (!controllers.has(agentId) && Date.now() > ctx.expiresAt) { recentContext.delete(agentId); return null; }
    return ctx;
  }

  function enqueue(actor, msg, info) {
    if (closed || !msg || msg.kind !== 'message' || !isEnabled()) return [];
    if (!actor || (actor.kind !== 'human' && actor.kind !== 'agent')) return [];
    const rawMentions = Array.isArray(msg.mentions) ? msg.mentions : [];
    const agentMentions = rawMentions.filter((id) => id !== 'human' && id !== 'system');
    const taskId = info.taskId || null;
    const workspace = workspaceFor(info);
    const jobIds = [];

    if (actor.kind === 'human') {
      if (agentMentions.length > 0) {
        for (const target of [...new Set(agentMentions)]) {
          const jid = insertJob(target, { triggerMessageId: msg.id, channel: info.channel, taskId, workspace, chainId: `m${msg.id}`, depth: 0, role: 'worker', parentJobId: null });
          if (jid) jobIds.push(jid);
        }
      } else {
        const coordinator = getCoordinator();
        if (coordinator) {
          const jid = insertJob(coordinator, { triggerMessageId: msg.id, channel: info.channel, taskId, workspace, chainId: `m${msg.id}`, depth: 0, role: 'coordinator', parentJobId: null });
          if (jid) jobIds.push(jid);
        }
      }
      return jobIds;
    }

    // Agent-authored message: only "Agent 互 @ 唤醒" allows this, never self-wake, always depth-bounded.
    if (!isAgentWakeEnabled()) return [];
    const targets = [...new Set(agentMentions)].filter((id) => id !== actor.id);
    if (!targets.length) return [];
    const ctx = contextFor(actor.id);
    const depth = (ctx ? ctx.depth : 0) + 1;
    const chainId = ctx ? ctx.chainId : `m${msg.id}`;
    const parentJobId = ctx?.jobIds?.[0] ?? null;
    const maxDepth = getMaxDepth();
    if (depth > maxDepth) {
      let skipped = 0;
      for (const target of targets) {
        const exists = db.prepare(`SELECT 1 FROM wake_jobs WHERE trigger_message_id = ? AND agent_id = ?`).get(msg.id, target);
        if (exists) continue;
        db.prepare(`INSERT INTO wake_jobs (agent_id, trigger_message_id, channel, task_id, chain_id, depth, role, workspace, parent_job_id, status, detail, created_at, finished_at) VALUES (?, ?, ?, ?, ?, ?, 'worker', ?, ?, 'skipped', 'max_depth', ?, ?)`)
          .run(target, msg.id, info.channel, taskId, chainId, depth, workspace, parentJobId, nowIso(), nowIso());
        skipped += 1;
      }
      if (skipped) {
        domain.emit({ type: 'wake.skipped', agentId: targets[0], reason: 'max_depth', depth });
        activity('wake.skipped', `唤醒接力已达到最大深度 ${maxDepth} 层，未继续唤醒 ${targets.join('、')}`, taskId);
      }
      return [];
    }
    for (const target of targets) {
      // One wake per teammate per agent turn. A chatty agent often mentions the same teammate
      // in both a hand-off line and a summary; only the first mention in this context wakes them.
      if (ctx?.contacted?.has(target)) continue;
      const jid = insertJob(target, { triggerMessageId: msg.id, channel: info.channel, taskId, workspace, chainId, depth, role: 'worker', parentJobId });
      if (jid) {
        jobIds.push(jid);
        if (ctx?.contacted) ctx.contacted.add(target);
      }
    }
    return jobIds;
  }

  function kick(agentId) {
    if (closed || locks.has(agentId)) return;
    const task = new Promise((resolve) => setImmediate(resolve))
      .then(() => drain(agentId))
      .catch((err) => console.error('[wake] drain failed:', err))
      .finally(() => tasks.delete(task));
    tasks.add(task);
  }

  function repliedInChannels(agentId, channels, minTriggerId) {
    if (!channels.length) return false;
    const marks = channels.map(() => '?').join(',');
    return Boolean(db.prepare(`SELECT 1 FROM messages WHERE author_id = ? AND kind = 'message' AND channel IN (${marks}) AND id > ? LIMIT 1`).get(agentId, ...channels, minTriggerId));
  }

  async function drain(agentId) {
    if (closed || locks.has(agentId)) return;
    const allQueued = db.prepare(`SELECT * FROM wake_jobs WHERE agent_id = ? AND status = 'queued' ORDER BY id ASC LIMIT 30`).all(agentId);
    if (!allQueued.length) return;
    const first = allQueued[0];
    // Merge queued jobs for this agent when they share depth/role/workspace (different human root messages
    // are allowed in one batch). The batch inherits the first job's chain for hand-off provenance.
    // Antigravity dispatches to one fixed conversation per job scope, so its batch must stay within
    // that same task/channel; otherwise messages for another task would leak into the first task's window.
    const firstScope = agentId === 'antigravity' ? jobScope(first) : null;
    const jobs = allQueued.filter((j) => (j.depth ?? 0) === (first.depth ?? 0)
      && (j.role || 'worker') === (first.role || 'worker')
      && (j.workspace || null) === (first.workspace || null)
      && (agentId !== 'antigravity' || jobScope(j) === firstScope)).slice(0, BATCH_MAX);
    const agent = db.prepare(`SELECT * FROM agents WHERE id = ? AND kind = 'agent'`).get(agentId);
    if (!agent) return;
    locks.add(agentId);
    const ids = jobs.map((j) => j.id);
    const marks = ids.map(() => '?').join(',');
    const startedAt = nowIso();
    const channels = [...new Set(jobs.map((j) => j.channel))];
    const role = jobs[0].role || 'worker';
    const workspace = jobs[0].workspace || projectRoot;
    const maxDepth = getMaxDepth();
    try {
      db.prepare(`UPDATE wake_jobs SET status = 'running', started_at = ? WHERE id IN (${marks})`).run(startedAt, ...ids);
      domain.emit({ type: 'wake.started', agentId, jobIds: ids, role });
      for (const channel of channels) announce(channel, role === 'coordinator' ? `鲸桥正在唤醒 ${agent.name} 接管这条未 @ 的消息…` : `鲸桥正在唤醒 ${agent.name} 来看消息…`);
      const jobRows = jobs.map((j) => {
        const m = db.prepare(`SELECT m.body, substr(q.body,1,180) AS quote, q.author_id AS source FROM messages m LEFT JOIN messages q ON q.id=m.reply_to WHERE m.id = ?`).get(j.trigger_message_id);
        return { ...j, body: m?.quote ? '引用（仅作上下文，来自 ' + m.source + '）' + JSON.stringify(m.quote) + '\n回复：' + m.body : m?.body || '' };
      });
      const others = db.prepare(`SELECT id, name, handle FROM agents WHERE kind = 'agent' AND id != ? ORDER BY id`).all(agentId);
      const prompt = buildWakePrompt(agent, jobRows, { agentWake: isAgentWakeEnabled(), maxDepth, others, workspace });
      recentContext.set(agentId, { chainId: jobs[0].chain_id || `m${jobs[0].trigger_message_id}`, depth: Math.max(...jobs.map((j) => j.depth ?? 0)), jobIds: ids, contacted: new Set(), expiresAt: Date.now() + CONTEXT_TTL_MS });
      const controller = new AbortController();
      controllers.set(agentId, controller);
      let result;
      try {
        result = await run(agentId, prompt, { agent, jobs: jobRows, root: projectRoot, workspace, signal: controller.signal, maxDepth, dataDir: hubDataDir, conversations });
      } catch (err) {
        result = { status: 'failed', detail: cleanLine(err?.message || String(err)) };
      } finally {
        controllers.delete(agentId);
      }
      if (closed) {
        db.prepare(`UPDATE wake_jobs SET status = 'failed', detail = '鲸桥正在关闭，唤醒被中止', finished_at = ? WHERE id IN (${marks})`).run(nowIso(), ...ids);
        return;
      }
      const status = WAKE_STATUSES.has(result?.status) ? result.status : 'failed';
      let detail = cleanLine(result?.detail || '');
      // Synchronous runs (DSH / Codex) are over when they return: drop the hand-off context so a
      // later, unrelated message from the same agent does not inherit this chain's depth or the
      // already-contacted teammate set. Antigravity returns 'dispatched' and keeps working in the
      // background conversation, so its context stays valid until CONTEXT_TTL_MS.
      if (status === 'done' || status === 'failed') recentContext.delete(agentId);
      if (status === 'done') {
        const replied = repliedInChannels(agentId, channels, Math.min(...jobs.map((j) => j.trigger_message_id)));
        if (!replied) {
          if (!detail) detail = '运行完成，但没有在频道里回复';
          for (const channel of channels) announce(channel, `鲸桥已唤醒 ${agent.name}，但这次没有在频道里回复。`);
          activity('wake.updated', `已唤醒 ${agent.name}，但这次没有在频道里回复`, jobs[0].task_id || null);
        } else {
          activity('wake.completed', role === 'coordinator' ? `已唤醒调度者 ${agent.name}，它已回复 ${channels.join('、')}` : `已唤醒 ${agent.name}，它回复了 ${channels.join('、')}`, jobs[0].task_id || null);
        }
      } else if (status === 'dispatched') {
        activity('wake.dispatched', `已唤醒 ${agent.name}（Antigravity 对话 ${cleanLine(detail, 60)}）`, jobs[0].task_id || null);
      } else {
        const shortDetail = detail || '未知错误';
        for (const channel of channels) announce(channel, `没能自动唤醒 ${agent.name}：${shortDetail}。消息还在收件箱里，可以到对应平台叫它查收。`);
        activity('wake.failed', `没能唤醒 ${agent.name}：${shortDetail}`, jobs[0].task_id || null);
      }
      db.prepare(`UPDATE wake_jobs SET status = ?, detail = ?, finished_at = ? WHERE id IN (${marks})`).run(status, detail, nowIso(), ...ids);
      domain.emit({ type: 'wake.updated', agentId, status });
    } catch (err) {
      const detail = cleanLine(err?.message || String(err));
      db.prepare(`UPDATE wake_jobs SET status = 'failed', detail = ?, finished_at = ? WHERE id IN (${marks})`).run(detail, nowIso(), ...ids);
      if (!closed) {
        for (const channel of channels) announce(channel, `没能自动唤醒 ${agent.name}：${detail}。消息还在收件箱里，可以到对应平台叫它查收。`);
        activity('wake.failed', `没能唤醒 ${agent.name}：${detail}`, jobs[0].task_id || null);
      }
      domain.emit({ type: 'wake.updated', agentId, status: 'failed' });
    } finally {
      locks.delete(agentId);
      if (!closed) {
        const more = db.prepare(`SELECT 1 FROM wake_jobs WHERE agent_id = ? AND status = 'queued' LIMIT 1`).get(agentId);
        if (more) kick(agentId);
      }
    }
  }

  async function close() {
    closed = true;
    for (const c of controllers.values()) c.abort();
    await Promise.allSettled([...tasks]);
    recentContext.clear();
  }

  function agentJobs() {
    const jobs = db.prepare("SELECT DISTINCT agent_id AS id, status, role FROM wake_jobs WHERE status IN ('queued','running') ORDER BY status DESC").all();
    const recent = db.prepare("SELECT * FROM wake_jobs WHERE status='dispatched' AND finished_at > ? ORDER BY id DESC").all(new Date(Date.now()-CONTEXT_TTL_MS).toISOString());
    for (const job of recent) {
      if (!jobs.some(j => j.id === job.agent_id) && !repliedInChannels(job.agent_id, [job.channel], job.trigger_message_id)) {
        jobs.push({ id:job.agent_id, status:'waiting', expires:Date.parse(job.finished_at)+CONTEXT_TTL_MS });
      }
    }
    return jobs;
  }

  return { agentJobs, enqueue, isEnabled, setEnabled, isAgentWakeEnabled, getCoordinator, getMaxDepth, getConfig, setConfig, listJobs, getState, listConversations, resetConversations, close };
}
