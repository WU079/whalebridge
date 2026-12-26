import {beforeUpgrade,createBackups} from './backups.mjs';
import {randomBytes} from 'node:crypto';
import {createDsh} from './dsh.mjs';
import {createWorkspace} from './workspace.mjs';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ACTORS, openDatabase, seedStarterContent } from './db.mjs';
import { ensureSecrets, sha256Hex } from './secrets.mjs';
import { createDomain, HubError } from './domain.mjs';
import { TOOL_DEFINITIONS, SERVER_INSTRUCTIONS } from './tool-definitions.mjs';
import { createWakeManager } from './wake.mjs';
import { runtimeCatalog, probeRuntime } from './adapters/index.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PUBLIC_DIR = path.join(ROOT, 'public');
const VERSION = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
};

const SECURITY_HEADERS = {
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'x-frame-options': 'DENY',
};

function sendJson(res, status, payload) {
  if (res.headersSent) return;
  res.writeHead(status, {
    ...SECURITY_HEADERS,
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  });
  res.end(JSON.stringify(payload));
}

async function readJsonBody(req, limit = 2_000_000) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(new HubError('请求体太大了。', 413, 'payload_too_large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (size === 0) return resolve({});
      const raw = Buffer.concat(chunks).toString('utf8');
      try {
        const parsed = JSON.parse(raw);
        if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
          return reject(new HubError('请求体需要是 JSON 对象。', 400, 'invalid_json'));
        }
        resolve(parsed);
      } catch {
        reject(new HubError('请求体不是合法的 JSON。', 400, 'invalid_json'));
      }
    });
    req.on('error', reject);
  });
}

function boolParam(value, fallback = null) {
  if (value === '1' || value === 'true') return true;
  if (value === '0' || value === 'false') return false;
  return fallback;
}

export async function createHub({ dataDir = path.join(ROOT, 'data'), port = 8790, host = '127.0.0.1', seed = true, wakeRunner = null, wakeConfig = null } = {}) {
  const dataAbs = path.resolve(dataDir);
  fs.mkdirSync(dataAbs, { recursive: true });
  beforeUpgrade(dataAbs);
  const db = openDatabase(path.join(dataAbs, 'hub.sqlite'));
  if (seed) seedStarterContent(db, { projectRoot: fs.existsSync(path.join(ROOT,'.git'))?ROOT:null });
  const secrets = ensureSecrets(dataAbs, db);
  const domain = createDomain(db, { projectRoot: ROOT, dataDir:dataAbs });
  const wake = createWakeManager({ db, domain, projectRoot: ROOT, runner: wakeRunner, dataDir: dataAbs });
  const backups=createBackups(db,dataAbs,domain,wake);
  const dsh=createDsh(db,domain);
  // A rotating capability for just the sidebar. Never share an owner login with the host.
  let sidebarKey=null,sidebarExpires=0;
  const workspace=createWorkspace(db,domain,wake);
  domain.setWorkspace(workspace);
  wake.setWorkspace(workspace);
  if (wakeConfig && typeof wakeConfig === 'object') wake.setConfig(wakeConfig);
  domain.setWorkflowHook(wake.enqueueStep);
  domain.setOnMention((actor, message, info) => wake.enqueue(actor, message, info));
  const sseClientSet = new Set();
  const startedAt = new Date().toISOString();

  domain.on('change', (event) => {
    const frame = `event: change\ndata: ${JSON.stringify(event)}\n\n`;
    for (const client of [...sseClientSet]) {
      try { client.write(frame); } catch { sseClientSet.delete(client); }
    }
  });

  function authenticate(req, url) {
    const header = req.headers.authorization || '';
    let token = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
    if (!token) token = url.searchParams.get('token') || '';
    if (!token) throw new HubError('缺少访问令牌。', 401, 'unauthorized');
    const row = db.prepare('SELECT * FROM agents WHERE token_hash = ?').get(sha256Hex(token));
    if (!row) throw new HubError('访问令牌无效。', 401, 'unauthorized');
    return row;
  }

  function serveStatic(req, res, pathname) {
    let rel = pathname;
    if (rel === '/' || rel === '') rel = '/index.html';
    const abs = path.resolve(PUBLIC_DIR, '.' + rel);
    if (!abs.startsWith(PUBLIC_DIR + path.sep) && abs !== PUBLIC_DIR) { res.writeHead(403); res.end('Forbidden'); return; }
    if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) { res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' }); res.end('404 · 找不到这个页面'); return; }
    const ext = path.extname(abs).toLowerCase();
    const headers = {
      ...SECURITY_HEADERS,
      'content-type': MIME[ext] || 'application/octet-stream',
      'cache-control': ext === '.html' ? 'no-store' : 'no-cache',
    };
    res.writeHead(200, headers);
    fs.createReadStream(abs).pipe(res);
  }

  function openEventStream(req, res, url) {
    authenticate(req, url);
    res.writeHead(200, {
      ...SECURITY_HEADERS,
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    });
    res.write(`retry: 2000\n\n: connected ${startedAt}\n\n`);
    sseClientSet.add(res);
    const heartbeat = setInterval(() => {
      try { res.write(`: ping ${Date.now()}\n\n`); } catch { /* closed */ }
    }, 20000);
    heartbeat.unref?.();
    req.on('close', () => { clearInterval(heartbeat); sseClientSet.delete(res); });
  }

  async function route(req, res) {
    const url = new URL(req.url || '/', 'http://localhost');
    let segs;
    try { segs = url.pathname.split('/').filter(Boolean).map(decodeURIComponent); }
    catch { throw new HubError('URL 格式不对。', 400, 'bad_url'); }
    const method = req.method || 'GET';

    if (!segs[0] || segs[0] !== 'api') {
      if (method !== 'GET' && method !== 'HEAD') { sendJson(res, 405, { error: { code: 'method_not_allowed', message: '只支持 GET。' } }); return; }
      serveStatic(req, res, url.pathname);
      return;
    }

    if (segs[1] === 'health' && segs.length === 2 && method === 'GET') {
      sendJson(res, 200, { ok: true, name: 'whalebridge', version: VERSION, startedAt, time: new Date().toISOString() });
      return;
    }

    if (segs[1] === 'events' && segs.length === 2 && method === 'GET') {
      openEventStream(req, res, url);
      return;
    }

    const sidebar=segs.length===2&&segs[1]==='dsh';
    if(sidebar){
      const origin=req.headers.origin;
      if(origin && origin!=='http://'+req.headers.host){
        if(!/^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d{1,5})?$/.test(origin))
          throw new HubError('仅支持本机 DSH 客户端。',403,'origin');
        res.setHeader('Vary','Origin');
        res.setHeader('Access-Control-Allow-Origin',origin);
        res.setHeader('Access-Control-Allow-Headers','Authorization, Content-Type');
        res.setHeader('Access-Control-Allow-Methods','GET, POST, OPTIONS');
        res.setHeader('Access-Control-Allow-Private-Network','true');
        if(method==='OPTIONS'){res.writeHead(204);res.end();return;}
        if(!sidebarKey||Date.now()>=sidebarExpires||req.headers.authorization!=='Bearer '+sidebarKey)
          throw new HubError('请从鲸桥重新复制侧栏连接码。',401,'unauthorized');
      }
      if(sidebarKey&&Date.now()<sidebarExpires&&req.headers.authorization==='Bearer '+sidebarKey){
        if(method==='GET')return sendJson(res,200,dsh.read(Object.fromEntries(url.searchParams)));
        if(method==='POST')return sendJson(res,200,dsh.write(domain.actorRow('human'),await readJsonBody(req,1000000)));
      }
    }

    const actorRow = authenticate(req, url);
    const actor = domain.actorOut(actorRow);
    const actorId = actorRow.id;

    if (segs[1] === 'auth' && segs[2] === 'whoami' && method === 'GET') {
      sendJson(res, 200, { actor });
      return;
    }

    if (segs[1] === 'tools' && segs[2] === 'call' && method === 'POST') {
      const body = await readJsonBody(req,14500000);
      const result = await domain.callTool(actor, String(body.name || ''), body.arguments ?? body.args ?? {});
      sendJson(res, 200, { ok: true, result });
      return;
    }

    if (actorRow.kind !== 'human') {
      throw new HubError('这个接口只给工作台界面（用户）用；Agent 请调用 MCP 工具或 POST /api/tools/call。', 403, 'human_only');
    }
    const human = actor;
    if(segs[1]==='dsh-key'&&segs.length===2&&method==='POST'){
      const {revoke}=await readJsonBody(req);
      sidebarKey=revoke?null:randomBytes(32).toString('base64url');
      sidebarExpires=revoke?0:Date.now()+8*60*60*1000;
      return sendJson(res,200,{key:sidebarKey,expires:sidebarExpires});
    }
    if(sidebar){
      if(method==='GET') return sendJson(res,200,await dsh.read(Object.fromEntries(url.searchParams)));
      if(method==='POST') return sendJson(res,200,await dsh.write(human,await readJsonBody(req,1000000)));
    }
    if(segs[1]==='teams' && segs.length===2){
      if(method==='GET') return sendJson(res,200,domain.teams.view(human));
      if(method==='POST') return sendJson(res,200,domain.teams.save(human,await readJsonBody(req)));
    }
    if(segs[1]==='backups'){
      if(method==='GET' && segs.length===2) return sendJson(res,200,backups.state());
      if(method==='GET' && segs[2]==='preview') return sendJson(res,200,backups.preview(url.searchParams.get('name')));
      if(method==='POST' && segs.length===2) return sendJson(res,201,await backups.manual());
      if(method==='PATCH' && segs.length===2) return sendJson(res,200,backups.configure(await readJsonBody(req)));
      if(method==='POST' && segs[2]==='restore'){
        const {name,confirmation}=await readJsonBody(req);
        return sendJson(res,200,backups.restore(name,confirmation));
      }
    }
    if(segs[1]==='memories'||segs[1]==='meetings'){
      const memory=segs[1]==='memories';
      if(method==='GET'){
        const projectId=url.searchParams.get('projectId');
        return sendJson(res,200,memory ? workspace.memory(human,{action:'list',projectId}) : {rooms:workspace.rooms(projectId)});
      }
      if(method==='POST'){
        const input=await readJsonBody(req);
        return sendJson(res,200,memory?workspace.memory(human,input):workspace.meeting(input));
      }
    }
    if (segs[1]==='monitor' && segs.length===2 && method==='GET') {
      sendJson(res,200,wake.monitor());
      return;
    }
    if (segs[1]==='claims' && segs.length===2 && method==='POST') {
      sendJson(res,200,domain.claims.manage(human,await readJsonBody(req)));
      return;
    }
    if (segs[1]==='wake' && segs[2]==='stop' && segs.length===3 && method==='POST') {
      const {id}=await readJsonBody(req);
      if (!Number.isSafeInteger(id)) throw new HubError('无效的唤醒编号');
      sendJson(res,200,wake.stop(id));
      return;
    }
    if (segs[1] === 'attachments' && segs.length === 3 && method === 'GET') {
      const file = domain.attachments.read(Number(segs[2]));
      res.writeHead(200,{...SECURITY_HEADERS,'cache-control':'private, no-store',
        'content-type':file.mime,'content-length':file.data.length,
        'content-disposition':"attachment; filename*=UTF-8''"+encodeURIComponent(file.name)});
      res.end(file.data);
      return;
    }

    if (segs[1] === 'profiles' && segs.length === 3 && method === 'PATCH') {
      const row = domain.actorRow(segs[2]);
      if (!row || row.kind === 'system') throw new HubError('成员不存在', 404, 'not_found');
      const profile = ACTORS.find(a => a.id === row.id) || row;
      const input = await readJsonBody(req);
      const { color, image } = input.reset === true ? { ...profile, image: '' } : input;
      const name = input.reset === true ? profile.name : String(typeof input.name === 'string' ? input.name : '').trim().normalize('NFKC');
      const invalid = msg => { throw new HubError(msg, 400, 'validation_error'); };
      if (!/^[\p{L}\p{N}_-]{1,20}$/u.test(name)) invalid('昵称限 1–20 个文字、数字、下划线或短横线');
      if (db.prepare('SELECT id, name, handle FROM agents').all().some(a => a.id !== profile.id &&
        [a.id, a.name, a.handle.slice(1)].some(v => v.toLowerCase() === name.toLowerCase()))) invalid('昵称与其他成员的名称或固定标识重复');
      if (typeof color !== 'string' || !/^#[a-f0-9]{6}$/i.test(color)) invalid('颜色无效');
      if (image !== undefined && (typeof image !== 'string' || image.length > 90000 ||
          (image && !/^data:image\/jpeg;base64,\/9j\/[a-zA-Z0-9+/]+=*$/.test(image)))) invalid('头像格式或大小无效');
      db.exec('BEGIN');
      try {
        db.prepare('UPDATE agents SET name=?, color=?, glyph=? WHERE id=?').run(name, color, name === profile.name ? profile.glyph : [...name][0], row.id);
        if (image === '') db.prepare('DELETE FROM avatars WHERE actor_id=?').run(profile.id);
        else if (image) db.prepare('INSERT OR REPLACE INTO avatars VALUES (?,?)').run(row.id, image);
        db.exec('COMMIT');
      } catch (err) { db.exec('ROLLBACK'); throw err; }
      domain.emit({ type: 'profile.updated', actorId: row.id });
      sendJson(res, 200, { ok: true });
      return;
    }

    if (segs[1] === 'bootstrap' && segs.length === 2 && method === 'GET') {
      const all = domain.listAgents();
      const summary = domain.dashboardSummary(all);
      sendJson(res, 200, {
        me: human,
        avatars: Object.fromEntries(db.prepare('SELECT actor_id, image FROM avatars').all().map(a => [a.actor_id, a.image])),
        agentJobs: wake.agentJobs(),
        workspace: { name: '鲸桥', englishName: 'WhaleBridge', tagline: '让每个 agent，都在同一条洋流里。', version: VERSION, local: true },
        actors: all.filter((a) => a.kind === 'human' || a.kind === 'agent'),
        agents: all.filter((a) => a.kind === 'agent'),
        projects: domain.listProjects(),
        workflows: domain.listWorkflows(),
        toolCount: TOOL_DEFINITIONS.length,
        counts: summary.counts,
        stats: summary.stats,
        wake: wake.getConfig(),
        wakeConversations: wake.listConversations(50),
        paths: { root: ROOT, mcpScript: path.join(ROOT, 'src', 'mcp.mjs'), dshBundle: path.join(ROOT, 'integrations', 'dsh-mcp'), dataDir: dataAbs },
        runtimes: runtimeCatalog(),
      });
      return;
    }

    if (segs[1] === 'overview' && segs.length === 2 && method === 'GET') {
      sendJson(res, 200, domain.getOverview());
      return;
    }

    if (segs[1] === 'studio' && segs.length === 2 && method === 'GET') {
      sendJson(res, 200, { tools: TOOL_DEFINITIONS, instructions: SERVER_INSTRUCTIONS });
      return;
    }

    if (segs[1] === 'wake' && segs.length === 2 && method === 'GET') {
      sendJson(res, 200, wake.getState());
      return;
    }
    if (segs[1] === 'wake' && segs[2] === 'conversations' && segs.length === 3 && method === 'GET') {
      sendJson(res,200,{conversations:wake.listConversations(50,Number(url.searchParams.get('offset')))});
      return;
    }
    if (segs[1] === 'wake' && segs[2] === 'retry' && segs.length === 3 && method === 'POST') {
      const { id } = await readJsonBody(req);
      if (!Number.isSafeInteger(id)) throw new HubError('无效的唤醒编号',400,'validation_error');
      sendJson(res,200,wake.retry(id));
      return;
    }
    if (segs[1] === 'wake' && segs[2] === 'config' && segs.length === 3 && method === 'PATCH') {
      const body = await readJsonBody(req);
      const patch = {};
      for (const key of ['enabled', 'coordinator', 'agentWake']) if (Object.prototype.hasOwnProperty.call(body, key)) patch[key] = body[key];
      if (!Object.keys(patch).length) throw new HubError('至少要提供 enabled / coordinator / agentWake 之一。', 400, 'validation_error');
      sendJson(res, 200, wake.setConfig(patch));
      return;
    }
    if (segs[1] === 'wake' && segs[2] === 'conversations' && segs[3] === 'reset' && segs.length === 4 && method === 'POST') {
      const body = await readJsonBody(req);
      sendJson(res, 200, wake.resetConversations({ all: body.all === true, agentId: body.agentId, scope: body.scope }));
      return;
    }

    if (segs[1] === 'activities' && segs.length === 2 && method === 'GET') {
      sendJson(res, 200, { activities: domain.listActivities(Number(url.searchParams.get('limit')) || 30) });
      return;
    }

    if (segs[1] === 'projects') {
      if (segs.length === 2 && method === 'GET') { sendJson(res, 200, { projects: domain.listProjects() }); return; }
      if (segs.length === 2 && method === 'POST') { sendJson(res, 201, { project: domain.createProject(human, await readJsonBody(req)) }); return; }
      if (segs.length === 3 && method === 'PATCH') { sendJson(res, 200, { project: domain.updateProject(human, segs[2], await readJsonBody(req)) }); return; }
    }

    if (segs[1] === 'tasks') {
      if (segs.length === 2 && method === 'GET') {
        const sp = url.searchParams;
        const tasks = domain.listTasks(human, {
          projectId: sp.get('projectId') || undefined, status: sp.get('status') || undefined,
          assignee: sp.get('assignee') || undefined, reviewer: sp.get('reviewer') || undefined,
          q: sp.get('q') || undefined, offset:sp.get('offset'), limit: sp.get('limit') || undefined,
        });
        sendJson(res, 200, { tasks });
        return;
      }
      if (segs.length === 2 && method === 'POST') {
        sendJson(res, 201, { task: domain.createTask(human, await readJsonBody(req)) });
        return;
      }
      if (segs.length === 3 && method === 'GET') {
        sendJson(res, 200, domain.getTaskDetail(human, segs[2]));
        return;
      }
      if (segs.length === 3 && method === 'PATCH') {
        sendJson(res, 200, { task: domain.updateTask(human, segs[2], await readJsonBody(req)) });
        return;
      }
      if (segs.length === 4 && segs[3] === 'action' && method === 'POST') {
        const body = await readJsonBody(req);
        const id = segs[2];
        const action = String(body.action || '');
        let detail;
        switch (action) {
          case 'ready': domain.setTaskStatus(human, id, 'ready'); detail = domain.getTaskDetail(human, id); break;
          case 'backlog': domain.setTaskStatus(human, id, 'backlog'); detail = domain.getTaskDetail(human, id); break;
          case 'done': domain.setTaskStatus(human, id, 'done'); detail = domain.getTaskDetail(human, id); break;
          case 'reopen': domain.setTaskStatus(human, id, 'ready'); detail = domain.getTaskDetail(human, id); break;
          case 'dispatch': domain.dispatchTask(human, id, body); detail = domain.getTaskDetail(human, id); break;
          case 'approve': detail = domain.approveTask(human, id, body); break;
          case 'request_changes': detail = domain.requestChangesHuman(human, id, body); break;
          case 'cancel': detail = domain.cancelRun(human, id, body); break;
          default: throw new HubError('不认识这个任务动作。', 400, 'unknown_action');
        }
        sendJson(res, 200, { detail, task: detail.task });
        return;
      }
      if (segs.length === 4 && segs[3] === 'comments' && method === 'POST') {
        const body = await readJsonBody(req, 14500000);
        const message = domain.postMessage(human, { attachments: body.attachments, channel: `task:${segs[2]}`, body: body.body, mentions: body.mentions });
        sendJson(res, 201, { message });
        return;
      }
    }

    if (segs[1] === 'channels' && segs.length === 2 && method === 'GET') {
      sendJson(res, 200, { channels: domain.listChannels() });
      return;
    }

    if (segs[1] === 'messages' && segs[2] === 'search' && method === 'GET') {
      sendJson(res,200,domain.searchMessages(url.searchParams.get('q'),url.searchParams.get('beforeId')));
      return;
    }

    if (segs[1] === 'messages') {
      if (segs.length === 2 && method === 'GET') {
        const sp = url.searchParams;
        sendJson(res, 200, domain.listMessages(sp.get('channel') || 'lobby', {
          limit: Number(sp.get('limit')) || 50, afterId: Number(sp.get('afterId')) || 0, beforeId: Number(sp.get('beforeId')) || 0,
        }));
        return;
      }
      if (segs.length === 2 && method === 'POST') {
        const body = await readJsonBody(req, 14500000);
        const message = domain.postMessage(human, { attachments: body.attachments, channel: body.channel, body: body.body, mentions: body.mentions, replyTo: body.replyTo });
        sendJson(res, 201, { message });
        return;
      }
    }

    if (segs[1] === 'workflows' && segs.length === 2 && method === 'GET') {
      sendJson(res, 200, { workflows: domain.listWorkflows() });
      return;
    }

    if (segs[1] === 'runs') {
      if (segs.length === 2 && method === 'GET') {
        const sp = url.searchParams;
        sendJson(res, 200, { runs: domain.listRuns({ offset:sp.get('offset'), taskId: sp.get('taskId') || undefined, projectId: sp.get('projectId') || undefined, status: sp.get('status') || undefined, limit: Number(sp.get('limit')) || 100 }) });
        return;
      }
      if(segs.length===4 && segs[3]==='merge' && ['GET','POST'].includes(method)){
        const result=method==='GET'?domain.previewMerge(human,segs[2]):domain.mergeRun(human,segs[2],await readJsonBody(req));
        return sendJson(res,200,result);
      }
      if (segs.length === 3 && method === 'GET') {
        const row = domain.db.prepare('SELECT * FROM runs WHERE id = ?').get(segs[2]);
        if (!row) throw new HubError('找不到这条运行记录。', 404, 'not_found');
        sendJson(res, 200, { run: domain.getRun(human, segs[2]) });
        return;
      }
    }

    if (segs[1] === 'runtimes' && segs.length === 2 && method === 'GET') {
      sendJson(res, 200, { runtimes: runtimeCatalog().map((r) => ({ ...r, probe: probeRuntime(r.id, { root: ROOT, dataDir: dataAbs }) })) });
      return;
    }

    if (segs[1] === 'agents') {
      if (segs.length === 2 && method === 'GET') {
        sendJson(res, 200, { agents: domain.listAgents() });
        return;
      }
      if (segs.length === 2 && method === 'POST') {
        const agent = domain.createAgent(human, await readJsonBody(req));
        // Issue the new member's own MCP token (secrets.json only; DB keeps the hash).
        Object.assign(secrets, ensureSecrets(dataAbs, db));
        const token = secrets.agents?.[agent.id] || null;
        sendJson(res, 201, { agent, token });
        return;
      }
      if (segs.length === 3 && method === 'PATCH') {
        const agent = domain.updateAgent(human, segs[2], await readJsonBody(req));
        sendJson(res, 200, { agent });
        return;
      }
    }

    if (segs[1] === 'integrations' && segs.length === 3 && method === 'POST') {
      const agent = domain.setIntegration(human, segs[2], await readJsonBody(req));
      sendJson(res, 200, { agent });
      return;
    }

    throw new HubError('找不到这个 API。', 404, 'not_found');
  }

  const server = http.createServer((req, res) => {
    route(req, res).catch((err) => {
      if (err instanceof HubError) {
        sendJson(res, err.status, { error: { code: err.code, message: err.message } });
      } else {
        console.error('[whalebridge] request failed:', err);
        sendJson(res, 500, { error: { code: 'internal_error', message: `平台内部出错了：${err?.message || err}` } });
      }
    });
  });

  let boundInfo = null;
  let claimTimer,scanTimer;
  async function start() {
    if (boundInfo) return boundInfo;
    await new Promise((resolve, reject) => {
      const onError = (err) => { server.off('listening', onListening); reject(err); };
      const onListening = () => { server.off('error', onError); resolve(); };
      server.once('error', onError);
      server.once('listening', onListening);
      server.listen(port, host);
    });
    const address = server.address();
    const actualPort = typeof address === 'object' && address ? address.port : port;
    boundInfo = { pid: process.pid, host, port: actualPort, url: `http://${host}:${actualPort}`, startedAt, version: VERSION };
    try { fs.writeFileSync(path.join(dataAbs, 'server.json'), JSON.stringify(boundInfo, null, 2) + '\n'); } catch { /* non-fatal */ }
    claimTimer=setInterval(domain.claims.tick,15000);
    claimTimer.unref();
    const scan=()=>domain.plans.scan().catch(e=>console.warn('Git scan failed',e.message));
    scanTimer=setInterval(scan,12000);
    scanTimer.unref();
    scan();
    workspace.start();
    wake.recover();
    await backups.start();
    return boundInfo;
  }

  async function close() {
    clearInterval(claimTimer);
    clearInterval(scanTimer);
    await domain.plans.close();
    workspace.close();
    await domain.checks.close();
    await backups.close();
    try { await wake.close(); } catch { /* ignore */ }
    for (const client of [...sseClientSet]) { try { client.end(); } catch { /* ignore */ } }
    sseClientSet.clear();
    await new Promise((resolve) => server.close(() => resolve()));
    try { db.close(); } catch { /* ignore */ }
  }

  return { server, db, domain, secrets, wake, backups, workspace, dataDir: dataAbs, start, close, get info() { return boundInfo; } };
}
