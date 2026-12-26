import {installDshSchema} from './dsh.mjs';
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';

export const SCHEMA_VERSION = '12';

export const ACTORS = [
  {
    id: 'human', name: '用户', handle: '@用户', kind: 'human',
    role: '项目负责人 · 最终验收',
    description: '派活、拍板、验收。鲸桥的每一项决定都从这里发出。',
    color: '#ffb866', glyph: '用', capabilities: ['派活', '拍板', '验收'],
  },
  {
    id: 'dsh', name: 'DSH', handle: '@DSH', kind: 'agent',
    role: 'DeepSeek Harness · 全栈实现 / 评审',
    description: '由 DeepSeek Harness 驱动的协作 Agent：写代码、审代码，也会认真留下工作记录。',
    color: '#59d6e6', glyph: 'D', capabilities: ['实现', '评审', '文档', '值守'],
  },
  {
    id: 'codex', name: 'Codex', handle: '@Codex', kind: 'agent',
    role: 'Codex · 架构实现 / 代码评审',
    description: '擅长拆仓库、动手改代码，也能在验收前认真挑毛病。',
    color: '#65e0a5', glyph: 'C', capabilities: ['实现', '评审', '重构'],
  },
  {
    id: 'antigravity', name: 'Antigravity', handle: '@Antigravity', kind: 'agent',
    role: 'Antigravity · 界面实现 / 原型',
    description: '把想法很快做成看得见、点得动的界面。',
    color: '#c49bff', glyph: 'A', capabilities: ['界面', '原型', '评审'],
  },
  {
    id: 'system', name: '鲸桥', handle: '@鲸桥', kind: 'system',
    role: '系统',
    description: '平台自己。负责把每一步记在账本上。',
    color: '#8fa8c2', glyph: '桥', capabilities: [],
  },
];

export const WORKFLOWS = [
  {
    id: 'standard',
    name: '标准交付流',
    description: '实施 → 同行评审 → 用户验收。像 Cezar 一样留下每一步的账。',
    steps: [
      { key: 'implement', name: '实施', kind: 'agent', assigneeRole: 'implementer' },
      { key: 'review', name: '同行评审', kind: 'agent', assigneeRole: 'reviewer' },
      { key: 'human_gate', name: '用户验收', kind: 'human', assigneeRole: null },
    ],
  },
  {
    id: 'direct',
    name: '快速交付流',
    description: '实施 → 用户验收。适合小改动和一句话就能验收的任务。',
    steps: [
      { key: 'implement', name: '实施', kind: 'agent', assigneeRole: 'implementer' },
      { key: 'human_gate', name: '用户验收', kind: 'human', assigneeRole: null },
    ],
  },
];

function dayString(offsetDays = 0) {
  return new Date(Date.now() + offsetDays * 86400000).toISOString().slice(0, 10);
}

export function openDatabase(dbPath) {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
  migrate(db);
  return db;
}

function migrate(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS agents (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      handle TEXT NOT NULL,
      kind TEXT NOT NULL,
      role TEXT NOT NULL DEFAULT '',
      description TEXT NOT NULL DEFAULT '',
      color TEXT NOT NULL DEFAULT '#59d6e6',
      glyph TEXT NOT NULL DEFAULT '?',
      capabilities TEXT NOT NULL DEFAULT '[]',
      runtime TEXT,
      enabled INTEGER NOT NULL DEFAULT 1,
      settings TEXT NOT NULL DEFAULT '{}',
      token_hash TEXT,
      last_seen_at TEXT,
      last_seen_via TEXT,
      created_at TEXT NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_agents_token ON agents(token_hash);
    CREATE TABLE IF NOT EXISTS projects (
      id TEXT PRIMARY KEY,
      key TEXT NOT NULL UNIQUE,
      name TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      color TEXT NOT NULL DEFAULT '#59d6e6',
      status TEXT NOT NULL DEFAULT 'active',
      repo_path TEXT,
      next_task_no INTEGER NOT NULL DEFAULT 1,
      created_by TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS tasks (
      id TEXT PRIMARY KEY,
      seq INTEGER NOT NULL,
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      title TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      acceptance TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'backlog',
      priority TEXT NOT NULL DEFAULT 'medium',
      assignee TEXT REFERENCES agents(id),
      reviewer TEXT REFERENCES agents(id),
      labels TEXT NOT NULL DEFAULT '[]',
      progress INTEGER NOT NULL DEFAULT 0,
      due_date TEXT,
      created_by TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      started_at TEXT,
      completed_at TEXT,
      active_run_id TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_tasks_project ON tasks(project_id, status);
    CREATE TABLE IF NOT EXISTS messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      channel TEXT NOT NULL,
      author_id TEXT NOT NULL,
      kind TEXT NOT NULL DEFAULT 'message',
      body TEXT NOT NULL,
      mentions TEXT NOT NULL DEFAULT '[]',
      task_id TEXT,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_messages_channel ON messages(channel, id);
    CREATE TABLE IF NOT EXISTS workflows (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      steps TEXT NOT NULL,
      builtin INTEGER NOT NULL DEFAULT 1
    );
    CREATE TABLE IF NOT EXISTS runs (
      id TEXT PRIMARY KEY,
      task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
      project_id TEXT NOT NULL,
      workflow_id TEXT NOT NULL,
      workflow_name TEXT NOT NULL,
      status TEXT NOT NULL,
      branch TEXT,
      worktree_path TEXT,
      summary TEXT NOT NULL DEFAULT '',
      handoff TEXT NOT NULL DEFAULT '',
      tokens_in INTEGER NOT NULL DEFAULT 0,
      tokens_out INTEGER NOT NULL DEFAULT 0,
      created_by TEXT NOT NULL,
      created_at TEXT NOT NULL,
      started_at TEXT,
      updated_at TEXT NOT NULL,
      finished_at TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_runs_task ON runs(task_id, created_at);
    CREATE TABLE IF NOT EXISTS run_steps (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
      position INTEGER NOT NULL,
      key TEXT NOT NULL,
      name TEXT NOT NULL,
      kind TEXT NOT NULL,
      assignee TEXT,
      status TEXT NOT NULL DEFAULT 'pending',
      summary TEXT NOT NULL DEFAULT '',
      verdict TEXT,
      started_at TEXT,
      finished_at TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_steps_run ON run_steps(run_id, position);
    CREATE TABLE IF NOT EXISTS activities (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      type TEXT NOT NULL,
      actor_id TEXT,
      project_id TEXT,
      task_id TEXT,
      run_id TEXT,
      message_id INTEGER,
      summary TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_activities_id ON activities(id);
    CREATE TABLE IF NOT EXISTS integrations (
      agent_id TEXT PRIMARY KEY,
      configured INTEGER NOT NULL DEFAULT 0,
      method TEXT NOT NULL DEFAULT 'MCP (stdio)',
      config_path TEXT,
      notes TEXT,
      updated_at TEXT
    );
    CREATE TABLE IF NOT EXISTS wake_jobs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      agent_id TEXT NOT NULL,
      trigger_message_id INTEGER NOT NULL,
      channel TEXT NOT NULL,
      task_id TEXT,
      chain_id TEXT,
      depth INTEGER NOT NULL DEFAULT 0,
      role TEXT NOT NULL DEFAULT 'worker',
      workspace TEXT,
      parent_job_id INTEGER,
      status TEXT NOT NULL DEFAULT 'queued',
      detail TEXT,
      started_at TEXT,
      finished_at TEXT,
      created_at TEXT NOT NULL,
      UNIQUE(trigger_message_id, agent_id)
    );
    CREATE INDEX IF NOT EXISTS idx_wake_agent_status ON wake_jobs(agent_id, status, id);
    CREATE INDEX IF NOT EXISTS idx_wake_created ON wake_jobs(id);
    CREATE TABLE IF NOT EXISTS wake_conversations (
      agent_id TEXT NOT NULL,
      scope TEXT NOT NULL,
      conversation_id TEXT NOT NULL,
      title TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (agent_id, scope)
    );
  `);

  const now = new Date().toISOString();
  db.exec('CREATE TABLE IF NOT EXISTS avatars (actor_id TEXT PRIMARY KEY REFERENCES agents(id), image TEXT NOT NULL)');
  db.exec(`
    CREATE TABLE IF NOT EXISTS memories (
      id INTEGER PRIMARY KEY AUTOINCREMENT, project_id TEXT NOT NULL REFERENCES projects(id),
      category TEXT NOT NULL, title TEXT NOT NULL, body TEXT NOT NULL, source TEXT NOT NULL,
      author_id TEXT NOT NULL REFERENCES agents(id), editor_id TEXT NOT NULL REFERENCES agents(id),
      status TEXT NOT NULL, pinned INTEGER NOT NULL DEFAULT 0, revision INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS memory_project ON memories(project_id,status,pinned,updated_at);
    CREATE TABLE IF NOT EXISTS meetings (
      id INTEGER PRIMARY KEY AUTOINCREMENT, project_id TEXT NOT NULL REFERENCES projects(id),
      topic TEXT NOT NULL, participants TEXT NOT NULL, host TEXT NOT NULL, rounds INTEGER NOT NULL,
      minutes INTEGER NOT NULL, deadline INTEGER NOT NULL, status TEXT NOT NULL, reason TEXT DEFAULT '',
      turn_key TEXT, job_id INTEGER, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS meeting_turns (
      meeting_id INTEGER NOT NULL REFERENCES meetings(id) ON DELETE CASCADE, seq INTEGER NOT NULL,
      agent_id TEXT NOT NULL REFERENCES agents(id), body TEXT NOT NULL, created_at TEXT NOT NULL,
      PRIMARY KEY(meeting_id,seq)
    );
  `);
  installDshSchema(db);
  db.exec(`CREATE TABLE IF NOT EXISTS team_templates(
    id TEXT PRIMARY KEY,name TEXT NOT NULL,config TEXT NOT NULL,revision INTEGER NOT NULL,updated_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS team_usage(
      run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,step_id INTEGER NOT NULL REFERENCES run_steps(id) ON DELETE CASCADE,
      agent_id TEXT NOT NULL,source TEXT NOT NULL,record_id TEXT NOT NULL,model TEXT,tokens_in INTEGER NOT NULL,
      tokens_out INTEGER NOT NULL,updated_at TEXT NOT NULL,PRIMARY KEY(run_id,step_id,source,record_id));`);
  db.exec(`CREATE TABLE IF NOT EXISTS check_runs(
    id INTEGER PRIMARY KEY AUTOINCREMENT, run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
    step_id INTEGER NOT NULL REFERENCES run_steps(id), actor_id TEXT NOT NULL, role TEXT NOT NULL,
    sha TEXT NOT NULL, started_at TEXT NOT NULL, finished_at TEXT, status TEXT NOT NULL, results TEXT NOT NULL DEFAULT '[]');
    CREATE INDEX IF NOT EXISTS idx_checks_step ON check_runs(run_id,step_id,id);`);
  db.exec(`CREATE TABLE IF NOT EXISTS file_claims(
    id INTEGER PRIMARY KEY AUTOINCREMENT, file_key TEXT UNIQUE NOT NULL, relative_path TEXT NOT NULL,
    actor_id TEXT NOT NULL REFERENCES agents(id), project_id TEXT REFERENCES projects(id),
    task_id TEXT REFERENCES tasks(id), expires_at INTEGER NOT NULL);`);
  db.exec(`CREATE TABLE IF NOT EXISTS claim_notices(
    task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE, actor_id TEXT NOT NULL,
    file_key TEXT NOT NULL, relative_path TEXT NOT NULL, PRIMARY KEY(task_id,actor_id,file_key));`);
  db.exec(`CREATE TABLE IF NOT EXISTS attachments(
    id INTEGER PRIMARY KEY AUTOINCREMENT, message_id INTEGER NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
    name TEXT NOT NULL, mime TEXT NOT NULL, data BLOB NOT NULL);
    CREATE INDEX IF NOT EXISTS attachments_message ON attachments(message_id);`);
  for (const [table,column] of [['runs','team_snapshot'],['tasks','plan'],['runs','isolation'],['runs','submitted_sha'],['runs','merged_sha'],['runs','checks'],['run_steps','delivery'],['meeting_turns','invited_at'],['meeting_turns','via']]) {
    if (!db.prepare('PRAGMA table_info('+table+')').all().some(c=>c.name===column))
      db.exec('ALTER TABLE '+table+' ADD COLUMN '+column+' TEXT');
  }
  if (!db.prepare('PRAGMA table_info(messages)').all().some(c => c.name === 'reply_to')) {
    db.exec('ALTER TABLE messages ADD COLUMN reply_to INTEGER REFERENCES messages(id)');
  }
  if (!db.prepare('PRAGMA table_info(agents)').all().some(c => c.name === 'inbox_cursor')) {
    db.exec(`BEGIN IMMEDIATE;
      ALTER TABLE agents ADD COLUMN inbox_cursor INTEGER NOT NULL DEFAULT 0;
      UPDATE agents SET inbox_cursor = COALESCE((SELECT max(id) FROM messages WHERE created_at <= agents.last_seen_at), 0);
      COMMIT;`);
  }
  // v12: member identity and runtime adapter are separate. Additive only; never
  // touch names, handles, notes or any other user-edited field.
  for (const [column, ddl] of [['runtime', 'runtime TEXT'], ['enabled', 'enabled INTEGER NOT NULL DEFAULT 1'], ['settings', "settings TEXT NOT NULL DEFAULT '{}'"]]) {
    if (!db.prepare('PRAGMA table_info(agents)').all().some(c => c.name === column)) db.exec(`ALTER TABLE agents ADD COLUMN ${ddl}`);
  }
  const upsertAgent = db.prepare(`
    INSERT INTO agents (id, name, handle, kind, role, description, color, glyph, capabilities, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO NOTHING
  `);
  for (const a of ACTORS) {
    upsertAgent.run(a.id, a.name, a.handle, a.kind, a.role, a.description, a.color, a.glyph, JSON.stringify(a.capabilities), now);
  }
  const upsertWorkflow = db.prepare(`
    INSERT INTO workflows (id, name, description, steps, builtin) VALUES (?, ?, ?, ?, 1)
    ON CONFLICT(id) DO NOTHING
  `);
  for (const w of WORKFLOWS) {
    upsertWorkflow.run(w.id, w.name, w.description, JSON.stringify(w.steps));
  }
  const upsertIntegration = db.prepare(`
    INSERT INTO integrations (agent_id, configured, method) VALUES (?, 0, 'MCP (stdio)')
    ON CONFLICT(agent_id) DO NOTHING
  `);
  for (const a of ACTORS.filter((x) => x.kind === 'agent')) upsertIntegration.run(a.id);
  // Existing rows keep the three built-in ids as their runtime; user edits to
  // name / handle / notes above are never overwritten (INSERT ... DO NOTHING).
  db.exec("UPDATE agents SET runtime = id WHERE kind = 'agent' AND (runtime IS NULL OR runtime = '')");
  db.prepare(`INSERT INTO meta (key, value) VALUES ('wakeEnabled', '1') ON CONFLICT(key) DO NOTHING`).run();
  db.prepare(`INSERT INTO meta (key, value) VALUES ('wakeCoordinator', 'dsh') ON CONFLICT(key) DO NOTHING`).run();
  db.prepare(`INSERT INTO meta (key, value) VALUES ('wakeAgentWake', '1') ON CONFLICT(key) DO NOTHING`).run();

  // Upgrade wake_jobs created by v1.1 without dropping the existing audit rows.
  const wakeColumns = new Set(db.prepare(`PRAGMA table_info(wake_jobs)`).all().map((c) => c.name));
  const addWakeColumn = (name, ddl) => { if (!wakeColumns.has(name)) db.exec(`ALTER TABLE wake_jobs ADD COLUMN ${ddl}`); };
  addWakeColumn('reply_floor', 'reply_floor INTEGER');
  addWakeColumn('step_id', 'step_id INTEGER');
  addWakeColumn('chain_id', 'chain_id TEXT');
  addWakeColumn('depth', 'depth INTEGER NOT NULL DEFAULT 0');
  addWakeColumn('role', "role TEXT NOT NULL DEFAULT 'worker'");
  addWakeColumn('workspace', 'workspace TEXT');
  addWakeColumn('parent_job_id', 'parent_job_id INTEGER');

  db.prepare(`INSERT INTO meta (key, value) VALUES ('schemaVersion', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`).run(SCHEMA_VERSION);
}

/** Seed a small, real starter project once. Returns true when seeding happened. */
export function seedStarterContent(db, { projectRoot } = {}) {
  const seeded = db.prepare(`SELECT value FROM meta WHERE key = 'seeded'`).get();
  if (seeded) return false;
  const now = new Date().toISOString();
  const p = db.prepare(`
    INSERT INTO projects (id, key, name, description, color, repo_path, next_task_no, created_by, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, 'human', ?, ?)
  `);
  p.run(
    'whalebridge', 'WB', '鲸桥 v1 · 上线冲刺',
    '把 DeepSeek Harness、Codex、Antigravity 放进同一张任务板和同一条消息流。人拍板，Agent 动手。',
    '#59d6e6', projectRoot || null, 6, now, now,
  );
  const t = db.prepare(`
    INSERT INTO tasks (id, seq, project_id, title, description, acceptance, status, priority, assignee, reviewer, labels, progress, due_date, created_by, created_at, updated_at)
    VALUES (?, ?, 'whalebridge', ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, 'human', ?, ?)
  `);
  t.run(
    'WB-1', 1,
    '让三个 Agent 用上同一套 MCP 工具',
    '目标：DeepSeek Harness（DSH）、Codex、Antigravity 都能通过同一个 MCP 服务器，读到同一批项目与任务，并在同一条消息流里说话。\n\n- 统一身份：每个平台启动 MCP 时带上自己的 agent 名。\n- 统一工具：收件箱、读任务、发进度、提交评审、留言都用同一套。\n- 门禁：派活和最终验收只能由用户触发。',
    '- [ ] DSH、Codex、Antigravity 各有一条真实调用记录\n- [ ] 普通 Agent 无法自己派活、无法自己验收通过\n- [ ] 接入方式、命令和验证方法写进 README',
    'ready', 'urgent', 'dsh', 'codex', JSON.stringify(['核心', 'MCP']), dayString(2), now, now,
  );
  t.run(
    'WB-2', 2,
    '把任务抽屉和协作消息流做顺手',
    '要做的不只是能看：任务卡片点开能读背景、看验收标准、跟进工作流；大厅里能 @ 到具体 Agent，消息和任务互相跳转。\n\n视觉方向：深海蓝底、青色洋流、信息密度克制，晚上看久了眼睛不累。',
    '- [ ] 总览、看板、任务抽屉、协作大厅、工作流、Agents 六个视图都能真实读写\n- [ ] 手机宽度也能用\n- [ ] 浏览器里没有控制台报错，关键路径有截图验证',
    'ready', 'high', 'antigravity', 'dsh', JSON.stringify(['体验', '前端']), dayString(3), now, now,
  );
  t.run(
    'WB-3', 3,
    '写一份给 Codex 和 Antigravity 的接入手册',
    '把「怎么接进鲸桥」写成照着敲就能成的步骤：MCP 配置在哪、各平台身份怎么带、怎么确认接通、出错了先看哪里。\n\n不许把密钥写进文档或仓库。',
    '- [ ] Codex 的 `codex mcp add` 或 config.toml 配置写清楚\n- [ ] Antigravity 的 MCP 配置路径与字段写清楚\n- [ ] DSH 的配置式 bundle 安装方式写清楚',
    'ready', 'medium', 'codex', 'dsh', JSON.stringify(['文档']), dayString(4), now, now,
  );
  t.run(
    'WB-4', 4,
    '定下鲸桥的第一条协作约定',
    '每个 Agent 开工前先看收件箱；提交评审时说清楚改了什么、怎么验证；没被用户验收的任务不能算完成。\n\n先写下来，再让它变成平台里的规则。',
    '- [ ] 约定放进任务室或 README\n- [ ] 在流程上真的拦得住越权操作',
    'backlog', 'medium', null, null, JSON.stringify(['协作']), dayString(6), now, now,
  );
  t.run(
    'WB-5', 5,
    '让鲸桥在重启之后也能自己站起来',
    '一键启动脚本、PID 管理、日志落盘；服务只监听 127.0.0.1，不开到公网。',
    '- [ ] 双击启动脚本能拉起服务并打开浏览器\n- [ ] 重复启动不会起第二个实例\n- [ ] 停止只停鲸桥自己的进程',
    'backlog', 'low', null, null, JSON.stringify(['运维']), dayString(7), now, now,
  );

  db.prepare(`
    INSERT INTO messages (channel, author_id, kind, body, mentions, created_at) VALUES
    ('lobby', 'system', 'system', '欢迎来到鲸桥。这里是协作大厅，用户和 Agent 都在这里说话。', '[]', ?),
    ('project:whalebridge', 'system', 'system', '项目「鲸桥 v1 · 上线冲刺」已建立。任务进展和评审讨论会流到这里。', '[]', ?)
  `).run(now, now);
  db.prepare(`
    INSERT INTO activities (type, actor_id, project_id, summary, created_at) VALUES
    ('workspace.created', 'human', 'whalebridge', '建立了工作空间「鲸桥」，并创建项目「鲸桥 v1 · 上线冲刺」', ?),
    ('project.created', 'human', 'whalebridge', '项目「鲸桥 v1 · 上线冲刺」已就绪，5 个任务等待开工', ?)
  `).run(now, now);
  db.prepare(`INSERT INTO meta (key, value) VALUES ('seeded', '1') ON CONFLICT(key) DO UPDATE SET value = excluded.value`).run();
  return true;
}
