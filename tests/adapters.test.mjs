import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHub } from '../src/app.mjs';
import { openDatabase, SCHEMA_VERSION } from '../src/db.mjs';
import { sha256Hex } from '../src/secrets.mjs';
import { getAdapter, runtimeCatalog, resolveWakeTimeoutMs, probeRuntime } from '../src/adapters/index.mjs';
import { buildHeadlessMcpPatch } from '../src/wake.mjs';
import { opencodeMeter } from '../src/adapters/opencode.mjs';
import { workbuddyMeter } from '../src/adapters/workbuddy.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test('runtime registry: built-ins are metadata-driven and timeout precedence is settings → env → default', () => {
  assert.deepEqual(runtimeCatalog().map((r) => r.id), ['dsh', 'codex', 'antigravity', 'opencode', 'workbuddy']);
  assert.equal(getAdapter('nope'), null);
  assert.equal(getAdapter('dsh').mode, 'sync');
  assert.equal(getAdapter('codex').usage, true);
  assert.equal(getAdapter('antigravity').mode, 'dispatch');
  assert.equal(getAdapter('antigravity').usage, false);
  assert.deepEqual(getAdapter('antigravity').toolModes, ['host']);
  assert.ok(getAdapter('codex').toolModes.includes('workspace-write'));
  assert.equal(getAdapter('opencode').mode, 'sync');
  assert.equal(getAdapter('opencode').usage, true);
  assert.deepEqual(getAdapter('opencode').toolModes, ['workspace-write', 'read-only']);
  assert.equal(getAdapter('workbuddy').mode, 'sync');
  assert.equal(getAdapter('workbuddy').usage, true);
  assert.deepEqual(getAdapter('workbuddy').toolModes, ['workspace-write', 'read-only']);
  assert.equal(probeRuntime('nope').ready, null);

  // Legacy call shapes keep working.
  assert.equal(resolveWakeTimeoutMs('dsh', {}), 600000);
  assert.equal(resolveWakeTimeoutMs('antigravity', { WHALE_WAKE_TIMEOUT_MS: '900000' }), 25000);
  assert.equal(resolveWakeTimeoutMs('dsh', { WHALE_WAKE_TIMEOUT_MS: '900000' }), 900000);
  assert.equal(resolveWakeTimeoutMs('dsh', { WHALE_WAKE_DSH_TIMEOUT_MS: '300000', WHALE_WAKE_TIMEOUT_MS: '900000' }), 300000);
  assert.equal(resolveWakeTimeoutMs('codex', { WHALE_WAKE_CODEX_TIMEOUT_MS: 'nope', WHALE_WAKE_TIMEOUT_MS: '900000' }), 900000);
  assert.equal(resolveWakeTimeoutMs('opencode', {}), 600000);
  assert.equal(resolveWakeTimeoutMs('opencode', { WHALE_WAKE_OPENCODE_TIMEOUT_MS: '120000', WHALE_WAKE_TIMEOUT_MS: '900000' }), 120000);
  assert.equal(resolveWakeTimeoutMs('opencode', { WHALE_WAKE_TIMEOUT_MS: '900000' }), 900000);
  assert.equal(resolveWakeTimeoutMs('workbuddy', {}), 600000);
  assert.equal(resolveWakeTimeoutMs('workbuddy', { WHALE_WAKE_WORKBUDDY_TIMEOUT_MS: '150000', WHALE_WAKE_TIMEOUT_MS: '900000' }), 150000);

  // A member's own settings win over env, and a runtime-agnostic agent id can share an adapter.
  const member = { id: 'dsh2', runtime: 'dsh', settings: JSON.stringify({ timeoutMs: 42000 }) };
  assert.equal(resolveWakeTimeoutMs(member, { WHALE_WAKE_DSH_TIMEOUT_MS: '300000' }), 42000);
  assert.equal(resolveWakeTimeoutMs('dsh', { WHALE_WAKE_DSH_TIMEOUT_MS: '300000' }, { timeoutMs: 120000 }), 120000);

  const patch = buildHeadlessMcpPatch({ model: 'm-test', agentId: 'dsh2' });
  assert.match(patch, /model: "m-test"/);
  assert.match(patch, /- "--agent"\n\s+- "dsh2"/);
});

test('opencode adapter: the ndjson event parser sums token usage and keeps text, session and error messages', () => {
  const m = opencodeMeter();
  m.push('{"type":"step_start","sessionID":"ses_a","part":{}}\n');
  m.push('{"type":"text","sessionID":"ses_a","part":{"text":"第一段"}}\n');
  m.push('{"type":"step_finish","sessionID":"ses_a","part":{"tokens":{"input":100,"output":5,"reasoning":3,"cache":{"read":7,"write":0}}}}\n');
  m.push('{"type":"text","sessionID":"ses_a","part":{"text":"第二段"}}\n');
  m.push('{"type":"step_finish","sessionID":"ses_a","part":{"tokens":{"input":50,"output":8}}}\n');
  const r = m.finish();
  assert.equal(r.sessionId, 'ses_a');
  assert.deepEqual(r.usage, { tokensIn: 150, tokensOut: 13 });
  assert.match(r.text, /第一段\n第二段/);
  // A stream can be cut mid-line; malformed fragments are ignored safely.
  const cut = opencodeMeter();
  cut.push('{"type":"text","part":{"text":"前半');
  cut.push('"}}\n');
  assert.match(cut.finish().text, /前半/);
  // Negative / missing token counters never become usage.
  const bad = opencodeMeter();
  bad.push('{"type":"step_finish","part":{"tokens":{"input":-1,"output":2}}}\n');
  assert.equal(bad.finish().usage, undefined);
  // Error events carry a readable message without needing stderr.
  const e = opencodeMeter();
  e.push('{"type":"error","error":{"type":"unknown","message":"Agent not found: \\"does-not-exist\\""}}\n');
  assert.match(e.finish().error, /Agent not found/);
});

test('workbuddy adapter: stream-json parser trusts only the final result (no double counting of usage stages)', () => {
  const m = workbuddyMeter();
  m.push('{"type":"system","subtype":"init","session_id":"s-1"}\n');
  m.push('{"type":"assistant","message":{"content":[{"type":"text","text":"partial"}]}}\n');
  m.push('{"type":"system","subtype":"usage_update","session_id":"s-1","_meta":{"codebuddy.ai/turnUsage":{"kind":"stage","total":{"usage":{"input_tokens":999,"output_tokens":999}}}}}\n');
  m.push('{"type":"result","subtype":"success","is_error":false,"result":"最终回答","session_id":"s-1","usage":{"input_tokens":100,"output_tokens":10,"cache_read_input_tokens":20}}\n');
  const r = m.finish();
  assert.equal(r.sessionId, 's-1');
  assert.equal(r.text, '最终回答');
  assert.equal(r.error, undefined);
  assert.deepEqual(r.usage, { tokensIn: 100, tokensOut: 10 });
  // is_error results become a readable failure.
  const e = workbuddyMeter();
  e.push('{"type":"result","subtype":"error_during_execution","is_error":true,"result":"额度不足","session_id":"s-2","usage":{"input_tokens":3,"output_tokens":0}}\n');
  const er = e.finish();
  assert.equal(er.error, '额度不足');
  assert.deepEqual(er.usage, { tokensIn: 3, tokensOut: 0 });
  // Real error results put the reason in errors[] and report a zero usage that is not recorded.
  const auth = workbuddyMeter();
  auth.push('{"type":"result","subtype":"error_during_execution","is_error":true,"errors":["Authentication required. Please use /login command to sign in to your account"],"usage":{"input_tokens":0,"output_tokens":0}}\n');
  const ar = auth.finish();
  assert.match(ar.error, /Authentication required/);
  assert.equal(ar.usage, undefined);
  // No usage in the result means no fabricated number.
  const n = workbuddyMeter();
  n.push('{"type":"result","result":"ok","is_error":false}\n');
  assert.equal(n.finish().usage, undefined);
});

test('schema v11 → v12 is additive and preserves user-edited names, handles and integration notes', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-migrate-'));
  const file = path.join(dir, 'hub.sqlite');
  let db = openDatabase(file);
  db.prepare("UPDATE agents SET name = '自定义名', handle = '@自定义', role = '自定义角色' WHERE id = 'codex'").run();
  db.prepare("UPDATE integrations SET configured = 1, notes = '手写备注' WHERE agent_id = 'codex'").run();
  // Simulate a v11 database: the three v12 columns do not exist yet.
  db.exec('ALTER TABLE agents DROP COLUMN runtime; ALTER TABLE agents DROP COLUMN enabled; ALTER TABLE agents DROP COLUMN settings;');
  db.prepare("UPDATE meta SET value = '11' WHERE key = 'schemaVersion'").run();
  db.close();

  db = openDatabase(file);
  try {
    assert.equal(db.prepare("SELECT value FROM meta WHERE key = 'schemaVersion'").get().value, SCHEMA_VERSION);
    const cols = db.prepare('PRAGMA table_info(agents)').all().map((c) => c.name);
    for (const c of ['runtime', 'enabled', 'settings']) assert.ok(cols.includes(c), `missing ${c}`);
    const codex = db.prepare("SELECT * FROM agents WHERE id = 'codex'").get();
    assert.equal(codex.name, '自定义名');
    assert.equal(codex.handle, '@自定义');
    assert.equal(codex.role, '自定义角色');
    assert.equal(codex.runtime, 'codex');
    assert.equal(codex.enabled, 1);
    assert.equal(codex.settings, '{}');
    assert.equal(db.prepare("SELECT notes FROM integrations WHERE agent_id = 'codex'").get().notes, '手写备注');
    assert.equal(db.prepare("SELECT runtime FROM agents WHERE id = 'dsh'").get().runtime, 'dsh');
    assert.equal(db.prepare("SELECT runtime FROM agents WHERE id = 'system'").get().runtime, null);
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  }
});

test('a fourth member is data-driven: own token, dynamic mentions, templates and enable/disable', async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-dynamic-'));
  const calls = [];
  const hub = await createHub({
    dataDir, port: 0, seed: false,
    wakeRunner: async (id, prompt, ctx) => { calls.push({ id, prompt, ctx }); return { status: 'done', detail: 'fake runner ok' }; },
  });
  const info = await hub.start();
  const base = info.url;
  const human = hub.secrets.humanToken;
  async function call(method, route, token, body) {
    const res = await fetch(base + route, {
      method,
      headers: { ...(token ? { authorization: 'Bearer ' + token } : {}), ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    let data = null;
    try { data = await res.json(); } catch { /* ignore */ }
    return { status: res.status, data };
  }
  try {
    const boot0 = await call('GET', '/api/bootstrap', human);
    assert.equal(boot0.status, 200);
    assert.deepEqual(boot0.data.runtimes.map((r) => r.id), ['dsh', 'codex', 'antigravity', 'opencode', 'workbuddy']);
    assert.match(boot0.data.runtimes.find((r) => r.id === 'antigravity').summary, /Antigravity/i);

    // Unknown runtime / duplicate names are rejected; creating a member issues its own MCP token.
    assert.equal((await call('POST', '/api/agents', human, { runtime: 'ghost', id: 'ghost', name: 'Ghost' })).status, 400);
    const made = await call('POST', '/api/agents', human, { runtime: 'codex', id: 'codex2', name: 'Codex2', model: 'gpt-test', timeoutMs: 45000 });
    assert.equal(made.status, 201, JSON.stringify(made.data));
    assert.equal(made.data.agent.id, 'codex2');
    assert.equal(made.data.agent.runtime, 'codex');
    assert.equal(made.data.agent.enabled, true);
    assert.equal(made.data.agent.settings.model, 'gpt-test');
    assert.equal(made.data.agent.settings.timeoutMs, 45000);
    assert.ok(made.data.token);
    assert.equal(hub.secrets.agents.codex2, made.data.token);
    const row = hub.db.prepare('SELECT token_hash, runtime, enabled FROM agents WHERE id = ?').get('codex2');
    assert.equal(row.token_hash, sha256Hex(made.data.token));
    assert.equal(row.runtime, 'codex');
    assert.equal(row.enabled, 1);
    assert.equal((await call('POST', '/api/agents', human, { runtime: 'codex', id: 'codex2', name: 'Other' })).status, 409);
    assert.equal((await call('POST', '/api/agents', human, { runtime: 'codex', id: 'codex3', name: 'Codex2' })).status, 409);

    // OpenCode is registered as a runtime; for now its global MCP identity allows exactly one member with id "opencode".
    assert.equal((await call('POST', '/api/agents', human, { runtime: 'opencode', id: 'oc-1', name: 'OC1' })).status, 400);
    const oc = await call('POST', '/api/agents', human, { runtime: 'opencode', id: 'opencode', name: 'OpenCode' });
    assert.equal(oc.status, 201, JSON.stringify(oc.data));
    assert.equal(oc.data.agent.runtime, 'opencode');
    assert.equal(oc.data.agent.enabled, true);
    assert.ok(oc.data.token);
    assert.equal((await call('POST', '/api/agents', human, { runtime: 'opencode', id: 'opencode', name: 'OpenCode Again' })).status, 409);
    assert.equal((await call('POST', '/api/agents', human, { runtime: 'opencode', id: 'oc-2', name: 'OC2' })).status, 400);

    // Its token is a real identity.
    const who = await call('GET', '/api/auth/whoami', made.data.token);
    assert.equal(who.status, 200);
    assert.equal(who.data.actor.id, 'codex2');
    assert.equal(who.data.actor.runtime, 'codex');

    // Mentions now accept the new member and wake it through its runtime adapter.
    const msg = await call('POST', '/api/messages', human, { channel: 'lobby', body: '@Codex2 hello', mentions: ['codex2'] });
    assert.equal(msg.status, 201, JSON.stringify(msg.data));
    for (let i = 0; i < 150 && !calls.length; i++) await sleep(20);
    assert.equal(calls[0].id, 'codex2');
    assert.equal(calls[0].ctx.runtime, 'codex');
    assert.equal(calls[0].ctx.timeoutMs, 45000);
    assert.equal(calls[0].ctx.agent.settings, JSON.stringify({ model: 'gpt-test', timeoutMs: 45000 }));

    // Unknown mention ids produce a message that lists the currently available members.
    const bad = await call('POST', '/api/messages', human, { channel: 'lobby', body: 'hello', mentions: ['ghost'] });
    assert.equal(bad.status, 400);
    assert.match(bad.data.error.message, /codex2/);

    // Templates validate membership and tool modes against the live table + adapter metadata.
    const team = await call('POST', '/api/teams', human, { action: 'save', name: 'T2', assignee: 'codex2', reviewer: 'dsh', workflowId: 'standard', agents: { codex2: { tools: 'workspace-write', model: 'gpt-test' }, dsh: { tools: 'host' } } });
    assert.equal(team.status, 200, JSON.stringify(team.data));
    assert.ok(team.data.teams[0].agents.codex2);
    assert.ok(team.data.scores.some((s) => s.agentId === 'codex2'));
    const badTools = await call('POST', '/api/teams', human, { action: 'save', name: 'T3', assignee: 'antigravity', reviewer: 'dsh', workflowId: 'standard', agents: { antigravity: { tools: 'read-only' } } });
    assert.equal(badTools.status, 400);

    // Disable: no new templates, mentions or assignments until enabled again; history stays.
    const off = await call('PATCH', '/api/agents/codex2', human, { enabled: false });
    assert.equal(off.status, 200);
    assert.equal(off.data.agent.enabled, false);
    assert.equal((await call('POST', '/api/teams', human, { action: 'save', name: 'T4', assignee: 'codex2', reviewer: 'dsh', workflowId: 'standard', agents: {} })).status, 400);
    assert.equal((await call('POST', '/api/messages', human, { channel: 'lobby', body: 'hello', mentions: ['codex2'] })).status, 400);
    assert.ok((await call('GET', '/api/bootstrap', human)).data.agents.some((a) => a.id === 'codex2' && a.enabled === false));
    const on = await call('PATCH', '/api/agents/codex2', human, { enabled: true });
    assert.equal(on.status, 200);
    assert.equal(on.data.agent.enabled, true);
    assert.equal((await call('PATCH', '/api/agents/codex2', human, { model: '--bad' })).status, 400);
    assert.equal((await call('PATCH', '/api/agents/codex2', human, { timeoutMs: 10 })).status, 400);
    // Member-level env is restricted to the non-secret WorkBuddy routing keys.
    const envSet = await call('PATCH', '/api/agents/codex2', human, { env: { CODEBUDDY_CONFIG_DIR: 'C:/tmp/wb-cn', CODEBUDDY_INTERNET_ENVIRONMENT: 'internal', CODEBUDDY_API_KEY: 'must-not-be-stored' } });
    assert.equal(envSet.status, 200);
    assert.deepEqual(envSet.data.agent.settings.env, { CODEBUDDY_CONFIG_DIR: 'C:/tmp/wb-cn', CODEBUDDY_INTERNET_ENVIRONMENT: 'internal' });
  } finally {
    await hub.close();
    fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 3 });
  }
});
