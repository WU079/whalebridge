// Shared plumbing for runtime adapters: process runner, path probes, timeouts,
// wake prompt plumbing. Adapter modules own platform-specific knowledge; wake.mjs
// owns the queue and only talks to adapters through the contract in
// docs/ADAPTERS.md.
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { HubError } from '../errors.mjs';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
export const DEFAULT_WAKE_TIMEOUT_MS = 10 * 60 * 1000;
export const DEFAULT_DISPATCH_TIMEOUT_MS = 25000;
export const MAX_TIMEOUT_MS = 60 * 60 * 1000;
export const MIN_TIMEOUT_MS = 1000;

export const nowIso = () => new Date().toISOString();
export const cleanLine = (s, max = 280) => String(s ?? '').replace(/\r?\n/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);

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

export function runProcess({ command, args, cwd, env, input = null, timeoutMs = 120000, maxOutput = 512 * 1024, signal, meter }) {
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
    child.stdout?.setEncoding('utf8');
    child.stdout?.on('data', (d) => { if(meter)meter.push(d);else if (stdout.length < maxOutput) stdout += d; });
    child.stderr?.setEncoding?.('utf8');
    child.stderr?.on('data', (d) => { if (stderr.length < maxOutput) stderr += d.toString(); });
    child.on('error', (err) => finish({ code: null, signal: null, error: err?.message || String(err), timedOut, aborted, stdout, stderr }));
    child.on('close', (code, sig) => finish({ code, signal: sig, timedOut, aborted, stdout, stderr }));
    if (input !== null && child.stdin) {
      // A short-lived CLI may close its pipe before a long transcript finishes writing.
      child.stdin.on('error', () => {}); // process exit and receipt determine the outcome
      child.stdin.end(input);
    }
  });
}

export function localWakeConfig(ctx) {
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
export function findDshExe(ctx) {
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

export function findDshAuthPatch(ctx) {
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

export function findAntigravityHub() {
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

export function existingDir(p) {
  try { return Boolean(p) && fs.statSync(p).isDirectory(); } catch { return false; }
}

// Explicitly bind every spawned client to the hub that owns this job.
// An installed client may be configured for a different checkout or port.
export function wakeBridgeArgs(ctx, agentId) {
  const root = ctx.root || ROOT;
  const dataDir = ctx.dataDir || path.join(root, 'data');
  const args = [path.join(root, 'src', 'mcp.mjs'), '--agent', agentId, '--data-dir', dataDir];
  const info = JSON.parse(fs.readFileSync(path.join(dataDir, 'server.json'), 'utf8'));
  const url = new URL(info.url);
  if (url.protocol !== 'http:' || !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname))
    throw new HubError('无法验证当前工作台的本地服务地址。', 409);
  return [...args, '--url', url.origin];
}

// DSH headless is launched with this generated patch so the bridge always points at
// THIS checkout/plugin and its hub data directory. Do not hardcode machine paths in a
// shared patch file: the repo is also installed as a portable DSH bundle.
export function buildHeadlessMcpPatch({ root = ROOT, dataDir = path.join(root, 'data'), command = process.execPath, bridgeArgs, model, agentId = 'dsh' } = {}) {
  const q = (v) => JSON.stringify(String(v));
  return [
    ...(model ? ['- id: agent-default-model','  config:','    provider: deepseek-official','    model: '+q(model)] : []),
    '- insert:',
    '    - id: whalebridge-mcp',
    "      name: '@deepseek-ai/dsh-mcp-client'",
    '      config:',
    '        serverName: whalebridge',
    '        transport: stdio',
    `        command: ${q(command)}`,
    '        args:',
    ...(bridgeArgs || [path.join(root,'src','mcp.mjs'),'--agent',agentId,'--data-dir',dataDir]).map(arg=>'          - '+q(arg)),
    '        env:',
    '          ELECTRON_RUN_AS_NODE: "1"',
    `          WHALE_HUB_DATA: ${q(dataDir)}`,
    `        cwd: ${q(root)}`,
    '        toolCallTimeoutMs: 180000',
    '        failOnStartupError: false',
    '',
  ].join('\n');
}

export function toolMode(ctx, defaultMode) {
  if (ctx.jobs?.[0]?.role === 'meeting') return 'read-only';
  return ctx.policy?.tools && ctx.policy.tools !== 'host' ? ctx.policy.tools : defaultMode;
}

export function jobScope(job) {
  if (job?.runScope) return 'task:' + job.task_id + ':' + job.runScope;
  if (!job) return null;
  if (job.task_id) return `task:${job.task_id}`;
  return job.channel ? String(job.channel) : null;
}

export function antigravityScope(jobs) {
  const first = Array.isArray(jobs) ? jobs.find(Boolean) : null;
  return jobScope(first);
}

export function antigravityTitle(agent, scope) {
  const name = agent?.name || 'Agent';
  if (!scope) return cleanLine(`鲸桥唤醒 · ${name}`, 60);
  if (scope.startsWith('task:')) return cleanLine(`鲸桥唤醒 · ${scope.slice(5)}`, 60);
  return cleanLine(`鲸桥唤醒 · ${name} · ${scope}`, 60);
}

// Priority: member settings.timeoutMs → runtime env → global env (sync runtimes
// only) → adapter default. Invalid values are ignored and fall through.
export function resolveTimeoutFor(adapter, settings = {}, env = process.env) {
  const raw = Number(settings?.timeoutMs);
  if (Number.isFinite(raw) && raw >= MIN_TIMEOUT_MS) return Math.min(Math.floor(raw), MAX_TIMEOUT_MS);
  const candidates = [];
  if (adapter?.timeoutEnv) candidates.push(env[adapter.timeoutEnv]);
  if (adapter?.globalTimeout !== false) candidates.push(env.WHALE_WAKE_TIMEOUT_MS);
  for (const value of candidates) {
    if (value === undefined || value === null || value === '') continue;
    const n = Number(value);
    if (Number.isFinite(n) && n >= MIN_TIMEOUT_MS) return Math.min(Math.floor(n), MAX_TIMEOUT_MS);
  }
  return adapter?.defaultTimeoutMs ?? DEFAULT_WAKE_TIMEOUT_MS;
}

export function parseAgentSettings(agent) {
  try {
    const value = JSON.parse(agent?.settings || '{}');
    return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  } catch { return {}; }
}

export function resolveAgentTimeout(adapter, agent, env = process.env, extra = null) {
  const settings = { ...parseAgentSettings(agent), ...(extra && typeof extra === 'object' ? extra : {}) };
  return resolveTimeoutFor(adapter, settings, env);
}
