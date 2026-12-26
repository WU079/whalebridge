// Runtime adapter registry. The code-side map is the single source of truth for
// "which runtimes exist"; member identity lives in the agents table.
import dsh from './dsh.mjs';
import codex from './codex.mjs';
import antigravity from './antigravity.mjs';
import opencode from './opencode.mjs';
import workbuddy from './workbuddy.mjs';
import { parseAgentSettings, resolveTimeoutFor, DEFAULT_WAKE_TIMEOUT_MS } from './common.mjs';

export const ADAPTER_LIST = [dsh, codex, antigravity, opencode, workbuddy];
const BY_ID = new Map(ADAPTER_LIST.map((a) => [a.id, a]));

export function getAdapter(id) { return BY_ID.get(String(id ?? '')) || null; }

export function agentRuntime(agent) { return String(agent?.runtime || agent?.id || ''); }

export function adapterForAgent(agent) { return getAdapter(agentRuntime(agent)); }

export function runtimeCatalog() {
  return ADAPTER_LIST.map((a) => ({
    id: a.id, name: a.name, short: a.short || a.name, summary: a.summary || '',
    mode: a.mode, usage: Boolean(a.usage), session: Boolean(a.session),
    toolModes: [...(a.toolModes || ['host'])], defaultTimeoutMs: a.defaultTimeoutMs,
    timeoutEnv: a.timeoutEnv || null, globalTimeout: a.globalTimeout !== false, setup: a.setup || 'stdio',
    role: a.role || a.name, description: a.description || a.summary || '', capabilities: a.capabilities || [],
  }));
}

// Kept as an export from wake.mjs for compatibility with existing tests/docs.
// Accepts a runtime id or a full agents row; an optional settings object (e.g. a
// team policy) is merged on top when resolving the timeout.
export function resolveWakeTimeoutMs(agentOrRuntime, env = process.env, settings = null) {
  const extra = settings && typeof settings === 'object' ? settings : {};
  if (agentOrRuntime && typeof agentOrRuntime === 'object') {
    const adapter = adapterForAgent(agentOrRuntime);
    return resolveTimeoutFor(adapter || {}, { ...parseAgentSettings(agentOrRuntime), ...extra }, env);
  }
  const adapter = getAdapter(agentOrRuntime);
  return resolveTimeoutFor(adapter || { defaultTimeoutMs: DEFAULT_WAKE_TIMEOUT_MS, globalTimeout: true }, extra, env);
}

export function probeRuntime(runtimeId, ctx = {}) {
  const adapter = getAdapter(runtimeId);
  if (!adapter?.probe) return { ready: null, detail: '这个运行时不提供探测。' };
  try { return adapter.probe(null, ctx); }
  catch (err) { return { ready: false, detail: `探测失败：${err?.message || err}` }; }
}
