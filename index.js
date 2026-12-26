// DSH bundle entry for WhaleBridge (鲸桥).
// Starts a local, loopback-only WhaleBridge hub and registers its MCP tools
// through the Host mcpManager. Everything stays on this machine.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHub } from './src/app.mjs';

export const name = 'whalebridge';
export const inject = ['mcpManager'];
export const Config = undefined;

function dshHome() {
  return process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
}

export async function apply(ctx, rawConfig = {}) {
  const config = rawConfig && typeof rawConfig === 'object' ? rawConfig : {};
  if (config.enabled === false) return;

  const dataDir = path.resolve(config.dataDir || process.env.WHALE_HUB_DATA || path.join(dshHome(), 'whalebridge'));
  const port = Number(config.port || process.env.WHALE_HUB_PORT || 8790);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(`WhaleBridge: invalid port ${config.port ?? process.env.WHALE_HUB_PORT}`);
  const host = '127.0.0.1';
  const autoStart = config.autoStart !== false;
  fs.mkdirSync(dataDir, { recursive: true });

  let hub = null;
  let hubUrl = config.hubUrl || process.env.WHALE_HUB_URL || `http://${host}:${port}`;
  if (autoStart) {
    hub = await createHub({ dataDir, port, host });
    try {
      hubUrl = (await hub.start()).url;
      fs.writeFileSync(path.join(dataDir,'entry-url.txt'),hubUrl+'/?key='+hub.secrets.humanToken+'\n',{mode:0o600});
    } catch (err) {
      try { await hub.close(); } catch { /* ignore */ }
      const reason = err?.code === 'EADDRINUSE'
        ? `port ${port} is already in use; stop the other WhaleBridge instance or set WHALE_HUB_PORT`
        : (err?.message || String(err));
      throw new Error(`WhaleBridge: could not start the local workbench on ${host}:${port} (${reason}).`);
    }
    ctx.effect(() => async () => { try { await hub.close(); } catch { /* ignore */ } }, 'whalebridge.hub');
    ctx.logger?.info?.(`WhaleBridge: workbench running at ${hubUrl} (data: ${dataDir})`);
  }

  try {
    ctx.mcpManager.register('whalebridge', {
      transport: 'stdio',
      // On DSH Desktop process.execPath is the Electron host; ELECTRON_RUN_AS_NODE turns it into Node.
      command: process.execPath,
      args: [path.join(import.meta.dirname, 'src', 'mcp.mjs'), '--agent', 'dsh', '--data-dir', dataDir],
      env: {
        ELECTRON_RUN_AS_NODE: '1',
        WHALE_HUB_URL: hubUrl,
        WHALE_HUB_DATA: dataDir,
      },
      cwd: import.meta.dirname,
      toolCallTimeoutMs: 180000,
      failOnStartupError: false,
    });
  } catch (err) {
    if (hub) { try { await hub.close(); } catch { /* ignore */ } }
    throw err;
  }
}
