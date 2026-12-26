#!/usr/bin/env node
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createHub } from './app.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const VERSION = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;
const dataDir = process.env.WHALE_DATA_DIR ? path.resolve(process.env.WHALE_DATA_DIR) : path.join(ROOT, 'data');
const port = Number(process.env.WHALE_PORT || 8790);

let hub;
try {
  hub = await createHub({ dataDir, port, seed: true });
  const info = await hub.start();
  const humanToken = hub.secrets.humanToken;
  try {
    fs.writeFileSync(path.join(dataDir, 'entry-url.txt'), `${info.url}/?key=${humanToken}\n`, { encoding: 'utf8', mode: 0o600 });
  } catch { /* the console link still works */ }
  console.log('');
  console.log('  ╭──────────────────────────────────────────────────────────────╮');
  console.log(`  │  鲸桥 WhaleBridge v${VERSION} · 本地多 Agent 协作工作台          │`);
  console.log('  ╰──────────────────────────────────────────────────────────────╯');
  console.log(`  服务地址  ${info.url}`);
  console.log(`  健康检查  ${info.url}/api/health`);
  console.log(`  用户入口  ${info.url}/?key=${humanToken}`);
  console.log(`  数据目录  ${dataDir}`);
  console.log(`  PID       ${process.pid}`);
  console.log('');
} catch (err) {
  if (err?.code === 'EADDRINUSE') {
    console.error(`端口 ${port} 已经被占用了。可能鲸桥已经在运行；如果不是，请设置环境变量 WHALE_PORT 换一个端口。`);
  } else {
    console.error('鲸桥启动失败：', err);
  }
  process.exit(1);
}

let closing = false;
async function shutdown(signal) {
  if (closing) return;
  closing = true;
  console.log(`\n收到 ${signal}，鲸桥收工……`);
  try { await hub.close(); } catch { /* ignore */ }
  process.exit(0);
}
process.on('SIGINT', () => { shutdown('SIGINT'); });
process.on('SIGTERM', () => { shutdown('SIGTERM'); });
