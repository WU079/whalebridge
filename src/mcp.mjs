#!/usr/bin/env node
// WhaleBridge MCP bridge (stdio). One tiny process per agent platform; all of them talk to the same local hub.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { TOOL_DEFINITIONS, SERVER_INSTRUCTIONS } from './tool-definitions.mjs';
import { getAdapter } from './adapters/index.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const VERSION = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const key = a.slice(2);
      const val = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : 'true';
      out[key] = val;
    }
  }
  return out;
}

const args = parseArgs(process.argv.slice(2));
const agent = args.agent || process.env.WHALE_AGENT || 'dsh';
const dataDir = args['data-dir'] || process.env.WHALE_HUB_DATA || path.join(ROOT, 'data');

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

const secrets = readJson(path.join(dataDir, 'secrets.json'));
const token = args.token || process.env.WHALE_HUB_TOKEN || secrets?.agents?.[agent] || null;
if (!token) {
  process.stderr.write(`[whalebridge-mcp] 没找到 Agent「${agent}」的令牌。先启动一次鲸桥服务生成 data/secrets.json，并确认 --agent 用的是已添加的成员 id。\n`);
  process.exit(1);
}

let hubUrl = args.url || process.env.WHALE_HUB_URL || readJson(path.join(dataDir, 'server.json'))?.url || 'http://127.0.0.1:8790';
hubUrl = hubUrl.replace(/\/+$/, '');
const agentLabel = getAdapter(agent)?.mcpLabel || agent;

function send(obj) {
  process.stdout.write(JSON.stringify(obj) + '\n');
}

async function callHub(name, input) {
  let res;
  try {
    res = await fetch(`${hubUrl}/api/tools/call`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}`, 'x-whale-agent': agent },
      body: JSON.stringify({ name, arguments: input && typeof input === 'object' && !Array.isArray(input) ? input : {} }),
      signal: AbortSignal.timeout(name==='run_checks'?180000:20000),
    });
  } catch (err) {
    const reason = err?.cause?.code || err?.name || err?.message || String(err);
    throw new Error(`鲸桥服务连不上（${hubUrl}，${reason}）。先确认鲸桥已启动：双击项目目录的 start.cmd，或运行 npm start。`);
  }
  const raw = await res.text();
  let payload = null;
  try { payload = JSON.parse(raw); } catch { /* handled below */ }
  if (!res.ok) {
    const msg = payload?.error?.message || raw.slice(0, 300) || `HTTP ${res.status}`;
    throw new Error(msg);
  }
  if (!payload || typeof payload !== 'object') throw new Error('鲸桥返回了无法解析的响应。');
  return payload.result;
}

async function handleRequest(msg) {
  const { id, method, params } = msg;
  const isNotification = id === undefined || id === null;
  const ok = (result) => { if (!isNotification) send({ jsonrpc: '2.0', id, result }); };
  const fail = (code, message) => { if (!isNotification) send({ jsonrpc: '2.0', id, error: { code, message } }); };

  if (!method) return; // a response to something we never asked; ignore
  if (isNotification) return; // notifications/initialized, notifications/cancelled, ...

  try {
    switch (method) {
      case 'initialize': {
        const requested = params?.protocolVersion;
        ok({
          protocolVersion: requested || '2025-06-18',
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: 'whalebridge', version: VERSION },
          instructions: SERVER_INSTRUCTIONS,
        });
        return;
      }
      case 'ping': ok({}); return;
      case 'tools/list': ok({ tools: TOOL_DEFINITIONS }); return;
      case 'tools/call': {
        const name = params?.name;
        const input = params?.arguments ?? {};
        if (!TOOL_DEFINITIONS.some((t) => t.name === name)) {
          ok({ content: [{ type: 'text', text: `未知工具：${name}` }], isError: true });
          return;
        }
        try {
          const result = await callHub(name, input);
          if (name === 'read_attachment' && result.type === 'image') { ok({content:[result]}); return; }
          ok({ content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] });
        } catch (err) {
          ok({ content: [{ type: 'text', text: `鲸桥工具 ${name} 失败：${err?.message || String(err)}` }], isError: true });
        }
        return;
      }
      case 'resources/list': ok({ resources: [] }); return;
      case 'resources/templates/list': ok({ resourceTemplates: [] }); return;
      case 'prompts/list': ok({ prompts: [] }); return;
      case 'logging/setLevel': ok({}); return;
      default:
        fail(-32601, `Method not found: ${method}`);
    }
  } catch (err) {
    process.stderr.write(`[whalebridge-mcp] ${err?.stack || err}\n`);
    fail(-32603, err?.message || 'Internal error');
  }
}

let buffer = '';
const inflight = new Set();

process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buffer += chunk;
  let nl;
  while ((nl = buffer.indexOf('\n')) >= 0) {
    const line = buffer.slice(0, nl).replace(/\r$/, '').trim();
    buffer = buffer.slice(nl + 1);
    if (!line) continue;
    let msg;
    try { msg = JSON.parse(line); } catch {
      send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
      continue;
    }
    const task = handleRequest(msg).catch((err) => {
      process.stderr.write(`[whalebridge-mcp] unhandled: ${err?.stack || err}\n`);
    });
    inflight.add(task);
    task.finally(() => inflight.delete(task));
  }
});
process.stdin.on('end', async () => {
  await Promise.allSettled([...inflight]);
  process.exit(0);
});
process.stdin.on('error', () => process.exit(0));
process.on('SIGINT', () => process.exit(0));
process.on('SIGTERM', () => process.exit(0));
process.stderr.write(`[whalebridge-mcp] ready as ${agentLabel} → ${hubUrl}\n`);
