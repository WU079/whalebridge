// Real-browser end-to-end walkthrough of WhaleBridge (isolated temp hub + headless Edge via Playwright).
// Run from the project root: node tests/ui.e2e.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import {git} from '../src/worktrees.mjs';
import { createHub } from '../src/app.mjs';

const root = path.resolve(import.meta.dirname, '..');
const require = createRequire(process.env.WHALEBRIDGE_PLAYWRIGHT || path.join(root, 'package.json'));
const { chromium } = require('playwright');
const shots = process.env.WB_TEST_SHOTS || path.join(root, 'screenshots'); fs.mkdirSync(shots, { recursive: true });
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-ui-'));
const hub = await createHub({ dataDir, port: 0, wakeConfig: { enabled: true, coordinator: '', agentWake: false }, wakeRunner: async (id,prompt,ctx) => {
  if(ctx.jobs[0].role==='meeting'){
    const [,meeting,key]=prompt.match(/id=(\d+)，key=([a-f0-9-]+)/);
    hub.domain.callTool(hub.domain.actorRow(id),'meeting_reply',{id:Number(meeting),key,
      body:prompt.includes('你是主持人')?'共识：先验证备份可恢复。\n分歧：保留周期。\n行动建议：在隔离数据库里演练恢复。':'建议结合团队工作频率设置备份周期。'});
  }
  return {status:'done', detail:'test stub'};
} });
const info = await hub.start();
hub.db.exec("UPDATE projects SET repo_path=NULL WHERE id='whalebridge'");
const base = info.url;
const humanToken = hub.secrets.humanToken;
const browser = await chromium.launch({ channel: 'msedge', headless: true });
const context = await browser.newContext({ viewport: { width: 1440, height: 1000 }, deviceScaleFactor: 1, locale: 'zh-CN' });
const page = await context.newPage();
const errors = [];
page.on('pageerror', (e) => errors.push('PAGEERROR ' + e.message));
page.on('console', (m) => { if (m.type() === 'error') errors.push('CONSOLE ' + m.text()); });

let passed = 0;
function ok(cond, msg) {
  if (!cond) throw new Error('ASSERT FAILED: ' + msg);
  passed += 1; console.log('  ✓ ' + msg);
}
async function waitText(selector, text, timeout = 8000) {
  await page.waitForFunction(({ selector, text }) => [...document.querySelectorAll(selector)].some((el) => el && getComputedStyle(el).display !== 'none' && el.textContent.includes(text)), { selector, text }, { timeout });
}
async function api(method, route, token, body) {
  const res = await fetch(base + route, { method, headers: { authorization: 'Bearer ' + token, ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
  const data = await res.json().catch(() => null);
  if (!res.ok) throw new Error(`API ${method} ${route} -> ${res.status}: ${data?.error?.message || JSON.stringify(data)}`);
  return data;
}
async function tool(agent, name, args = {}) {
  const data = await api('POST', '/api/tools/call', hub.secrets.agents[agent], { name, arguments: args });
  return data.result;
}
async function shot(name) { await page.waitForTimeout(320); await page.screenshot({ path: path.join(shots, name), fullPage: false }); }

try {
  console.log('\n[1] Login & shell');
  await page.goto(base + '/', { waitUntil: 'networkidle' });
  await page.waitForSelector('#login-form');
  ok((await page.locator('h1').first().innerText()).includes('欢迎回到鲸桥'), 'login screen renders in Chinese');
  await page.click('.login-screen [data-action="toggle-lang"]');
  await page.waitForFunction(() => document.querySelector('.login-card h1')?.textContent.includes('Welcome back'));
  ok(true, 'login screen switches to English');
  await page.click('.login-screen [data-action="toggle-lang"]');
  await page.fill('#login-key', humanToken);
  await page.click('#login-form button[type=submit]');
  await page.waitForSelector('#page-title');
  await waitText('#page-title', '总览');
  ok((await page.locator('#topbar .live-badge').innerText()).includes('实时连接'), 'SSE live badge connected');
  ok((await page.locator('.hero h2').innerText()).includes('用户'), 'overview greets owner');
  await shot('e2e-01-overview-start.png');

  console.log('\n[2] Create project via modal');
  await page.click('[data-nav="projects"]');
  await page.waitForSelector('.projects-grid');
  await page.click('.page-intro [data-action="new-project"]');
  await page.waitForSelector('#modal-form');
  await page.fill('#np-name', '测试支流');
  await page.fill('#np-key', 'TT');
  await page.fill('#np-description', '一条用来验证鲸桥全流程的临时项目。');
  await page.locator('.modal .swatch').nth(2).click();
  await page.click('#modal-form button[type=submit]');
  await page.waitForSelector('.modal', { state: 'detached' });
  await waitText('.toast', '项目「测试支流」创建好了');
  await waitText('#page-title', '任务看板');
  await page.waitForSelector('.kanban');
  const projectId = await page.evaluate(() => window.__WB.state.projects.find((p) => p.key === 'TT')?.id);
  ok(Boolean(projectId), 'new project exists and board opened for it');
  ok((await page.locator('#board-tabs .tab.active').innerText()).includes('测试支流'), 'board project tab is active');

  console.log('\n[3] Create task, comment, dispatch through UI');
  await page.click('#topbar [data-action="new-task"]');
  await page.waitForSelector('#nt-title');
  await page.fill('#nt-title', '端到端验收：一条完整的交付流');
  await page.fill('#nt-description', '验证从派活、实施、同行评审到用户验收的完整闭环。\n\n- 由用户派活\n- 两轮评审，一次打回');
  await page.fill('#nt-acceptance', '- [ ] 能查看每一步运行记录\n- [ ] 人工验收通过后状态变为已完成');
  await page.selectOption('#nt-status', 'ready');
  await page.selectOption('#nt-priority', 'high');
  await page.selectOption('#nt-assignee', 'dsh');
  await page.selectOption('#nt-reviewer', 'codex');
  await page.fill('#nt-writePaths','src\npublic/app.js');
  await page.fill('#nt-labels', 'e2e, 流程');
  await page.click('#modal-form button[type=submit]');
  await page.waitForSelector('.drawer');
  await waitText('.drawer-title', '端到端验收：一条完整的交付流');
  await waitText('.toast', '任务 TT-1 已创建');
  ok((await page.locator('.drawer-topline .pill').innerText()).includes('可开工'), 'new task is Ready');
  await shot('e2e-02-drawer-ready.png');

  await page.click('#task-composer-input');
  await page.setInputFiles('[data-pick="task-composer-input"]',{name:'说明.txt',mimeType:'text/plain',buffer:Buffer.from('shared notes')});
  await page.fill('#task-composer-input', '请开始工作，注意保留每一步的证据。');
  await page.keyboard.press('Enter');
  await waitText('#task-thread', '请开始工作，注意保留每一步的证据。');
  await waitText('#task-thread .shared-file','说明.txt');
  const download=page.waitForEvent('download');
  await page.click('#task-thread .shared-file');
  ok(fs.readFileSync(await (await download).path(),'utf8')==='shared notes','task attachment downloads correctly');
  ok(await page.locator('#task-thread .thread-msg.human').count() > 0, 'human comment appears in task room');

  await page.click('[data-task-action="dispatch"]');
  await page.waitForSelector('#dispatch-assignee');
  await page.selectOption('#dispatch-assignee', 'dsh');
  await page.selectOption('#dispatch-reviewer', 'codex');
  await page.selectOption('#dispatch-workflow', 'standard');
  await page.fill('#dispatch-note', '先完成核心实现，再交给 Codex 评审。');
  await page.click('#modal-form button[type=submit]');
  await page.waitForSelector('.modal', { state: 'detached' });
  await waitText('.toast', '已派给 DSH');
  await waitText('.drawer-actions', '撤回派活');
  let detail = await api('GET', '/api/tasks/TT-1', humanToken);
  const runId = detail.task.activeRun.id;
  ok(detail.task.status === 'in_progress' && detail.task.activeRun.status === 'running', 'dispatch started run and moved task to In progress');
  ok(detail.messages.some((m) => m.body.includes('先完成核心实现，再交给 Codex 评审。')), 'dispatch note is posted to the task room');
  ok(detail.task.activeRun.steps.map((s) => `${s.key}:${s.status}`).join(',') === 'implement:in_progress,review:pending,human_gate:pending', 'workflow steps created in standard order');

  console.log('\n[4] DSH → Codex → changes → DSH → Codex → human gate (live via SSE)');
  let inbox = await tool('dsh', 'get_inbox');
  ok(inbox.tasks.some((x) => x.id === 'TT-1'), 'DSH inbox lists assigned task');
  ok(inbox.mentions.some((m) => m.body.includes('先完成核心实现')), 'DSH inbox has the dispatch note mention');
  await page.click('#task-composer-input');
  await page.fill('#task-composer-input', '草稿保留测试');
  await page.evaluate(() => {
    document.querySelector('.overlay-layer')?.classList.remove('enter');
    const sc = document.getElementById('drawer-scroll');
    if (sc) sc.scrollTop = 0;
  });
  await tool('dsh', 'report_progress', { taskId: 'TT-1', message: '核心接口已搭好，接下来补测试。', percent: 40 });
  await waitText('.drawer .thread', '核心接口已搭好，接下来补测试。');
  ok((await page.locator('.drawer .work-pct').innerText()).includes('40%'), 'progress update appears live in drawer');
  ok(!(await page.evaluate(() => Boolean(document.querySelector('.overlay-layer')?.classList.contains('enter')))), 'drawer does not replay enter animation on live SSE update');
  ok((await page.locator('#task-composer-input').inputValue()) === '草稿保留测试', 'task composer draft survives live SSE update');
  ok((await page.evaluate(() => document.getElementById('drawer-scroll')?.scrollTop ?? -1)) === 0, 'drawer scroll position survives live SSE update');
  await page.fill('#task-composer-input', '');
  await tool('dsh', 'submit_for_review', { taskId: 'TT-1', summary: '第一版实现完成，接口和界面都已接通。\n\n- [x] 接口通过\n- [x] 页面可操作', verification:'核心接口单测 12/12', handoff: '改动：src/app.mjs、public/app.js\n验证：自动测试全绿\n待确认：性能指标' });
  await waitText('.drawer', '第一版实现完成，接口和界面都已接通。');
  await waitText('.drawer-actions-hint', 'Codex');
  await waitText('.relay','核心接口单测 12/12');
  const other=await context.newPage();
  await other.goto(base+'/#/overview');
  await other.locator('.relay-link[data-task-id="TT-1"]').waitFor();
  detail = await api('GET', '/api/tasks/TT-1', humanToken);
  ok(detail.task.status === 'review' && detail.task.activeRun.status === 'running', 'submission moved task to Review and is waiting for peer reviewer');
  ok(await page.locator('[data-task-action="approve"]').count() === 0, 'owner cannot accept before peer review passes');

  inbox = await tool('codex', 'get_inbox');
  ok(inbox.reviews.some((x) => x.id === 'TT-1'), 'Codex inbox lists task waiting for review');
  await tool('codex', 'submit_review', { taskId: 'TT-1', verdict: 'changes', summary: '还缺一条性能验证，补上脚本和数值再交。' });
  await waitText('.drawer .thread', '还缺一条性能验证，补上脚本和数值再交。');
  await waitText('.drawer .run-steps', '实施 · 第 2 轮');
  await waitText('.relay','还缺一条性能验证');
  await other.locator('.relay-link[data-task-id="TT-1"]').waitFor({state:'detached'});
  ok((await page.locator('.relay strong').innerText()).includes('第 2 轮'),'return updates the handoff and removes the peer review in a second window');
  await other.close();
  detail = await api('GET', '/api/tasks/TT-1', humanToken);
  ok(detail.task.status === 'in_progress' && detail.task.activeRun.steps.length === 5, 'changes verdict opens round 2 implementation');
  await tool('dsh', 'report_progress', { taskId: 'TT-1', message: '已补齐性能脚本，结果达到预期。', percent: 85 });
  await tool('dsh', 'submit_for_review', { taskId: 'TT-1', stepId:detail.task.next.stepId, summary: '已补充性能验证：p95 120ms，脚本随交接说明给出。', handoff: '性能脚本：scripts/perf.mjs\n复现：node scripts/perf.mjs' });
  await waitText('.drawer .thread', '已补充性能验证：p95 120ms');
  inbox = await tool('codex', 'get_inbox');
  ok(inbox.reviews.some((x) => x.id === 'TT-1'), 'round 2 returns to Codex inbox');
  await tool('codex', 'submit_review', { taskId: 'TT-1', stepId:inbox.reviews.find(t=>t.id==='TT-1').next.stepId, verdict: 'pass', summary: '复查通过：性能指标和复现脚本都齐了。' });
  await waitText('.drawer .attention-banner', '评审已通过');
  await page.waitForSelector('[data-task-action="approve"]');
  detail = await api('GET', '/api/tasks/TT-1', humanToken);
  ok(detail.task.activeRun.status === 'awaiting_human', 'peer review pass leads to Awaiting owner, not Done');
  await shot('e2e-03-drawer-awaiting-owner.png');

  console.log('\n[5] Owner accepts; task becomes Done and run ledger completes');
  await page.click('[data-task-action="approve"]');
  await page.waitForSelector('#approve-note');
  await page.fill('#approve-note', '两轮下来很扎实，验收通过。');
  await page.click('#modal-form button[type=submit]');
  await page.waitForSelector('.modal', { state: 'detached' });
  await waitText('.drawer .attention-banner', '任务已交付');
  detail = await api('GET', '/api/tasks/TT-1', humanToken);
  ok(detail.task.status === 'done' && detail.task.progress === 100, 'owner acceptance marks task Done with 100%');
  ok(detail.task.activeRun.status === 'completed' && detail.task.activeRun.steps.every((s) => s.status === 'done'), 'all run steps are done');
  ok(detail.messages.some((m) => m.authorId === 'human' && m.body.includes('验收通过')), 'acceptance note is recorded in task room');
  await shot('e2e-04-drawer-done.png');

  console.log('\n[5b] Live drawer refresh: no entrance animation replay, draft & scroll survive');
  await page.fill('#task-composer-input', '还没发出去的草稿');
  const beforeScroll = await page.evaluate(() => {
    const sc = document.getElementById('drawer-scroll');
    const range = sc ? Math.max(0, sc.scrollHeight - sc.clientHeight) : 0;
    if (sc && range > 160) sc.scrollTop = 40; // clearly away from the bottom so "stick to bottom" does not apply
    return { top: sc?.scrollTop ?? 0, range };
  });
  await tool('dsh', 'comment_on_task', { taskId: 'TT-1', body: '抽屉刷新回归：新消息到达时不应重播入场动画。' });
  await waitText('.drawer .thread', '抽屉刷新回归');
  const afterRefresh = await page.evaluate(() => {
    const layer = document.querySelector('.overlay-layer');
    const drawer = document.querySelector('.drawer');
    const sc = document.getElementById('drawer-scroll');
    const input = document.getElementById('task-composer-input');
    return {
      enterClass: layer?.classList.contains('enter') ?? false,
      animationName: drawer ? getComputedStyle(drawer).animationName : 'missing',
      scrollTop: sc?.scrollTop ?? -1,
      draft: input?.value ?? '',
    };
  });
  ok(!afterRefresh.enterClass, 'background refresh does not re-add the .enter animation class');
  ok(afterRefresh.animationName === 'none', 'drawer entrance animation does not replay on live updates');
  ok(afterRefresh.draft === '还没发出去的草稿', 'composer draft survives a live drawer refresh');
  if (beforeScroll.range > 160) ok(Math.abs(afterRefresh.scrollTop - beforeScroll.top) <= 2, 'drawer scroll position survives a live refresh');
  else ok(afterRefresh.scrollTop >= 0, 'drawer scroll container remains usable after refresh');
  await page.fill('#task-composer-input', '');
  await page.click('.drawer .drawer-close');
  await page.waitForSelector('.drawer', { state: 'detached' });
  await page.waitForSelector('.kanban-col[data-status="done"] .task-card[data-task-id="TT-1"]');
  ok(true, 'done task appears in Done column after closing drawer');
  await page.locator('.kanban-col[data-status="done"] .task-card[data-task-id="TT-1"]').click();
  await page.waitForSelector('.drawer');
  await waitText('.drawer-title', '端到端验收：一条完整的交付流');
  const reopenedScroll = await page.evaluate(() => {
    const sc = document.getElementById('drawer-scroll');
    return sc ? { top: sc.scrollTop, max: sc.scrollHeight - sc.clientHeight } : null;
  });
  ok(Boolean(reopenedScroll) && reopenedScroll.max > 120 && reopenedScroll.top >= reopenedScroll.max - 2, 'reopened task drawer starts at the bottom so the latest thread is visible');
  await page.click('.drawer .drawer-close');
  await page.waitForSelector('.drawer', { state: 'detached' });

  console.log('\n[6] Overview reflects delivered work');
  await page.click('[data-nav="overview"]');
  await page.waitForSelector('.hero');
  await waitText('#view', '用户验收通过：端到端验收');
  ok((await page.locator('.hero-decision .num').innerText()).trim() === '0', 'no decisions remain waiting');
  await shot('e2e-05-overview-after-flow.png');

  console.log('\n[7] Town hall chat + live mention + channel switch');
  await page.click('[data-nav="chat"]');
  await page.waitForSelector('#chat-composer-input');
  ok((await page.locator('.channel-item').count()) >= 3, 'town hall + project channels are listed');
  await page.setInputFiles('[data-pick="chat-composer-input"]',path.join(shots,'e2e-01-overview-start.png'));
  await page.fill('#chat-composer-input', '大家好，这里是鲸桥的第一次对话。');
  await page.keyboard.press('Enter');
  await waitText('#chat-messages', '大家好，这里是鲸桥的第一次对话。');
  await page.waitForFunction(()=>document.querySelector('#chat-messages .shared-file img')?.naturalWidth>0);
  ok(true,'chat image preview decoded');
  ok(true, 'human chat message appears');
  await page.click('.settings-button:visible');
  await page.fill('#nickname', '海星');
  await page.setInputFiles('#photo-file', path.join(shots,'e2e-01-overview-start.png'));
  await page.waitForSelector('#portrait img');
  await page.click('#modal-form button[type=submit]');
  await waitText('.who-name','海星');
  await page.waitForSelector('.who-row .avatar img');
  await page.click('.reply-link');
  await waitText('#reply-preview', '第一次对话');
  await page.fill('#chat-composer-input', '测试引用');
  await page.keyboard.press('Enter');
  await waitText('.chat-msg .reply-quote', '第一次对话');
  await page.reload();
  await waitText('.chat-msg .reply-quote','第一次对话');
  await page.waitForSelector('.who-row .avatar img');
  await waitText('#job-strip','空闲');
  ok(true,'profile, photo, live status and quoted reply survive reload');
  await page.click('.settings-button:visible');
  page.once('dialog', d => d.accept());
  await page.click('#restore-profile');
  await waitText('.who-name','用户');
  await page.locator('.channel-item', { hasText: '测试支流' }).click();
  await waitText('.chat-head h2', '测试支流');
  // A long project channel must open on the newest message at the bottom, every time it is entered.
  for (let i = 1; i <= 16; i += 1) {
    await tool('codex', 'post_message', { channel: `project:${projectId}`, body: `频道滚动回归 ${i}：这一条用来把项目频道聊天撑得足够长，验证重新进入项目频道时默认停在最底部而不是最顶端；多写几句保证消息会换行，让聊天区稳定出现可滚动的高度，而不是刚好差一点点。` });
  }
  await waitText('#chat-messages', '频道滚动回归 16');
  await page.locator('.channel-item', { hasText: '协作大厅' }).click();
  await waitText('.chat-head h2', '协作大厅');
  await page.locator('.channel-item', { hasText: '测试支流' }).click();
  await waitText('.chat-head h2', '测试支流');
  await waitText('#chat-messages', '频道滚动回归 16');
  await page.waitForFunction(() => {
    const c = document.getElementById('chat-messages');
    return Boolean(c) && c.scrollHeight - c.clientHeight > 200 && c.scrollTop >= c.scrollHeight - c.clientHeight - 2;
  }, { timeout: 4000 });
  ok(true, 'entering a project channel chat lands on the newest (bottom) message');
  await tool('codex', 'post_message', { channel: 'lobby', body: '@用户 你好，Codex 已到达。大厅和任务室都能看到实时消息。' });
  await waitText('.toast', '提到了你');
  ok(true, 'mention toast fires when the mentioned human is in another channel');
  await page.locator('.chat-composer .mention-btn').first().click();
  const val = await page.locator('#chat-composer-input').inputValue();
  ok(val.includes('@DSH'), 'mention chip inserts @DSH into composer');
  await page.fill('#chat-composer-input', '');
  await page.locator('.channel-item', { hasText: '协作大厅' }).click();
  await waitText('.chat-head h2', '协作大厅');
  await waitText('#chat-messages', 'Codex 已到达');
  ok(true, 'agent post appears live in the channel');
  await shot('e2e-06-chat-live.png');

  console.log('\n[8] Workflow runs view & run drawer');
  await page.click('[data-nav="runs"]');
  await page.waitForSelector('.run-row');
  const rows = await page.locator('.run-row').count();
  ok(rows === 1, 'one completed run is listed');
  await waitText('.run-row', '端到端验收：一条完整的交付流');
  await page.locator('.run-row').first().click();
  await page.waitForSelector('.drawer.narrow');
  await waitText('.drawer .drawer-title', '标准交付流');
  const stepCount = await page.locator('.drawer .run-detail-steps .run-step').count();
  ok(stepCount === 5, 'run ledger keeps all five steps across two peer-review rounds and one human gate');
  await waitText('.drawer', '已补充性能验证');
  await waitText('.drawer', '性能脚本：scripts/perf.mjs');
  await shot('e2e-07-run-drawer.png');
  await page.click('.drawer .drawer-close');
  await page.waitForSelector('.drawer', { state: 'detached' });
  await page.click('[data-action="run-filter"][data-filter="cancelled"]');
  await waitText('#view', '还没有运行记录');
  ok(true, 'run filter shows empty state for cancelled');
  await page.click('[data-action="run-filter"][data-filter="all"]');
  await page.waitForSelector('.run-row');
  ok(true, 'run filter back to all restores row');

  console.log('\n[9] Agents page & setup guide');
  await page.click('[data-nav="agents"]');
  await page.waitForSelector('.agent-card');
  await page.waitForSelector('#command-center');
  ok(await page.locator('.ops-card').count()===3,'command center shows three agents');
  await page.click('[data-action="claim-files"]');
  await page.fill('#claim-paths','src/app.mjs');
  await page.click('#modal-form [type="submit"]');
  await waitText('.claim-row','src/app.mjs');
  await shot('e2e-command-center.png');
  page.once('dialog', d=>d.accept());
  await page.click('[data-action="release-file"]');
  await page.waitForSelector('.claim-row',{state:'detached'});
  ok(true,'operator can claim and release a file');
  ok((await page.locator('.agent-card').count()) === 3, 'three agent cards');
  ok((await page.locator('.tool-chip').count()) === 20, '20 MCP tools listed');
  ok((await page.locator('.wake-row').innerText()).includes('自动唤醒'), 'auto-wake control is visible');
  ok((await page.locator('.seg-btn.active[data-key="coordinator"]').innerText()).includes('关闭'), 'coordinator starts off in this isolated fixture');
  await page.click('[data-action="set-wake-config"][data-key="coordinator"][data-value="dsh"]');
  await waitText('.toast', '唤醒设置已更新');
  await page.waitForFunction(() => window.__WB.state.wake?.coordinator === 'dsh');
  ok((await page.locator('.seg-btn.active[data-key="coordinator"]').innerText()).includes('DSH'), 'coordinator selector button switches to DSH');
  await page.click('[data-action="set-wake-config"][data-key="agentWake"][data-value="1"]');
  await page.waitForFunction(() => window.__WB.state.wake?.agentWake === true);
  ok(true, 'Agent互@ selector button turns on');
  await page.click('[data-action="set-wake-config"][data-key="coordinator"][data-value=""]');
  await page.waitForFunction(() => window.__WB.state.wake?.coordinator === '');
  await page.click('[data-action="set-wake-config"][data-key="agentWake"][data-value="0"]');
  await page.waitForFunction(() => window.__WB.state.wake?.agentWake === false);
  ok(true, 'coordinator and Agent互@ selectors can be switched back off');
  await page.click('[data-action="toggle-wake"]');
  await waitText('.toast', '自动唤醒已关闭');
  await waitText('.wake-row', '已关闭');
  ok(await page.evaluate(() => window.__WB.state.wake?.enabled === false), 'only the human toggle switches auto-wake off');
  await page.click('[data-action="toggle-wake"]');
  await waitText('.toast', '自动唤醒已开启');
  await waitText('.wake-row', '关闭唤醒');
  ok(true, 'auto-wake can be switched back on');
  // Wake config changes emit SSE events; syncNow() debounces 200ms and silently re-renders the view.
  // Let that refresh settle so the next click is not swallowed by a DOM swap mid-click.
  await page.waitForTimeout(600);
  await page.locator('.agent-card', { hasText: 'Codex' }).locator('[data-action="agent-setup"]').click();
  await page.waitForSelector('.modal');
  await waitText('.modal-title, .modal-head h3', 'Codex');
  const setupText = await page.locator('.modal').innerText();
  ok(setupText.includes('codex mcp add whalebridge'), 'Codex setup command shown');
  ok(setupText.includes('--agent codex'), 'setup command carries Codex identity');
  await page.locator('.modal [data-action="close-modal"]').last().click();
  await page.waitForSelector('.modal', { state: 'detached' });

  console.log('\n[10] Bilingual + theme + persistence');
  await page.click('#topbar [data-action="toggle-lang"]');
  await waitText('#page-title', 'Agents');
  const navTexts = await page.locator('.nav-item').allInnerTexts();
  ok(navTexts.some((x) => x.includes('Overview')) && navTexts.some((x) => x.includes('Workflows')), 'navigation switches to English');
  await page.click('[data-nav="board"]');
  await waitText('#page-title', 'Task board');
  await waitText('.col-title', 'In progress');
  ok((await page.locator('.page-intro h2').innerText()).includes('One board, every moving part.'), 'board copy switched to English');
  ok((await page.locator('.task-card-title').first().innerText()).includes('端到端验收') || (await page.locator('.task-card-title').first().innerText()).length > 0, 'task content is preserved (not machine-translated)');
  await shot('e2e-08-board-en-dark.png');
  await page.reload({ waitUntil: 'networkidle' });
  await waitText('.page-intro h2, #page-title', 'Task board');
  ok((await page.locator('.nav-item').first().innerText()).includes('Overview'), 'language choice persists across reload');
  await page.click('#topbar [data-action="toggle-lang"]');
  await waitText('#page-title', '任务看板');
  await page.click('[data-nav="overview"]');
  await page.waitForSelector('.hero');
  await page.click('[data-action="toggle-theme"]');
  await page.waitForFunction(() => document.documentElement.dataset.theme === 'light');
  ok(true, 'theme switches to light');
  await page.waitForTimeout(300);
  await shot('e2e-09-overview-zh-light.png');
  await page.click('[data-action="toggle-theme"]');
  await page.waitForFunction(() => document.documentElement.dataset.theme === 'dark');

  console.log('\n[11] Mobile layout');
  await page.setViewportSize({ width: 390, height: 844 });
  await page.click('[data-nav="overview"]');
  await page.waitForSelector('.hero');
  await page.waitForTimeout(400);
  let overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  ok(overflow <= 1, 'overview has no horizontal page overflow at 390px');
  await shot('e2e-10-mobile-overview.png');
  await page.click('[data-nav="board"]');
  await page.waitForSelector('.kanban');
  await page.waitForTimeout(300);
  overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  ok(overflow <= 1, 'board has no horizontal page overflow at 390px');
  await shot('e2e-11-mobile-board.png');
  await page.click('[data-nav="chat"]');
  await page.waitForSelector('.chat-layout');
  await page.waitForTimeout(300);
  overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  ok(overflow <= 1, 'town hall has no horizontal page overflow at 390px');
  await shot('e2e-12-mobile-chat.png');
  await page.click('.settings-button:visible');
  await page.click('[data-person=dsh]');
  await page.waitForSelector('#nickname');
  ok(await page.inputValue('#nickname') === 'DSH','agent profile opens on mobile');
  await shot('e2e-13-mobile-settings.png');
  await page.fill('#nickname','蓝鲸');
  await page.click('#modal-form button[type=submit]');
  await waitText('#job-strip','蓝鲸');
  await page.click('.chat-composer [data-mention="@蓝鲸"]');
  ok((await page.inputValue('#chat-composer-input')).includes('@蓝鲸'), 'new nickname in mention chip');

  await page.click('.settings-button:visible');
  await page.click('.prefs summary');
  await page.click('.prefs [data-action="wake-history"]');
  await page.waitForSelector('.prefs .wake-history details');
  ok(true, 'mobile wake history loads');
  await page.click('.modal-x');
  for (let n=0;n<110;n++) hub.domain.systemMessageTo('lobby','history-probe-'+n);
  await page.goto(base+'/#/chat');
  await page.reload();
  await page.click('[data-action="older"]');
  await waitText('#chat-messages','history-probe-0');
  ok(true,'loads earlier chat history');
  await page.fill('#chat-composer-input','draft-to-keep');
  await page.reload();
  await page.waitForSelector('#chat-composer-input');
  ok((await page.inputValue('#chat-composer-input')) === 'draft-to-keep','chat draft survives refresh');
  await page.click('[data-action="chat-search"]');
  await page.fill('#chat-query','history-probe-');
  await page.keyboard.press('Enter');
  await page.waitForSelector('.chat-hits .search-next');
  await page.click('.chat-hits .search-next');
  await page.waitForFunction(()=>document.querySelectorAll('.chat-hits details').length===60);
  ok(true,'global search pages beyond 30 results');
  await page.click('.modal-x');
  hub.domain.postMessage(hub.domain.actorRow('dsh'), {channel:'project:whalebridge',body:'unread-probe'});
  await page.click('[data-channel="project:whalebridge"] .unread-dot');
  await waitText('#chat-messages','unread-probe');
  await page.waitForSelector('[data-channel="project:whalebridge"] .unread-dot',{state:'hidden'});
  ok(true,'unread dot clears after opening project channel');
  await page.evaluate(()=>{
    window.testAlerts=[];
    window.Notification=class {
      static permission='default';
      static async requestPermission(){this.permission='granted';return this.permission;}
      constructor(title,opts){window.testAlerts.push({title,opts});}
    };
  });
  await page.click('.settings-button:visible');
  await page.selectOption('#desktop-alerts','mentions');
  await page.click('#modal-form button[type=submit]');
  await page.waitForSelector('#modal-form',{state:'detached'});
  hub.domain.postMessage(hub.domain.actorRow('dsh'),{channel:'lobby',body:'@human notify-test'});
  await page.waitForFunction(()=>window.testAlerts.length===1);
  ok(!(await page.evaluate(()=>window.testAlerts[0].opts.body)).includes('notify-test'),'mock desktop mention hides message content');
  await page.click('[data-nav="memories"]');
  await page.click('[data-op="add-memory"]');
  await page.fill('.space-fields [name=title]','每次升级前备份');
  await page.fill('.space-fields [name=body]','迁移数据库前先校验快照完整性。');
  await page.check('.space-fields [name=pinned]');
  await page.click('#modal-form button[type=submit]');
  await waitText('#memory-grid','每次升级前备份');
  ok(await page.locator('#memory-grid').innerText().then(s=>s.includes('已置顶')),'memory created and pinned');
  await page.click('[data-nav="meetings"]');
  await page.click('[data-op="start-room"]');
  await page.fill('.space-fields [name=topic]','如何保障项目数据可恢复？');
  await page.click('#modal-form button[type=submit]');
  await waitText('.minutes','共识');
  await waitText('.minutes small','已收稿');
  ok(await page.locator('.space-turn').count()===4,'three speakers and host minutes');
  ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1),'mobile meeting room fits viewport');
  await page.setViewportSize({width:1440,height:1000});
  await shot('e2e-meetings.png');
  await page.click('[data-op="room-task"]');
  ok((await page.inputValue('#nt-description')).includes('行动建议'),'minutes prefill an editable draft');
  await page.click('.modal-x');
  await page.click('[data-op="room-save"]');
  await page.click('#modal-form button[type=submit]');
  await page.waitForSelector('#modal-form',{state:'detached'});
  await page.click('[data-nav="memories"]');
  await waitText('#memory-grid','行动建议');
  await shot('e2e-memories.png');
  await page.click('[data-nav="backups"]');
  await page.click('[data-op="snapshot"]');
  await page.waitForSelector('[data-ref^="manual-"]');
  await shot('e2e-backups.png');
  await page.click('[data-ref^="manual-"]');
  await page.waitForSelector('.space-counts');
  ok(await page.locator('.space-counts div').count()===6,'restore preview has six counters');
  await page.click('.modal-x');
  await page.setViewportSize({width:390,height:844});
  const ready=hub.db.prepare("SELECT id FROM tasks WHERE status='ready' LIMIT 1").get();
  hub.wake.setEnabled(false);
  hub.domain.dispatchTask(hub.domain.actorRow('human'),ready.id,{assignee:'dsh',reviewer:'codex'});
  await page.click('[data-nav="agents"]');
  await page.waitForSelector('.ops-task');
  ok((await page.locator('.ops-task').first().innerText()).includes(ready.id),'assigned work is visible without a running wake');
  ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1),'mobile command center fits the viewport');
  await page.locator('.ops-task').first().click();
  await page.waitForSelector('.drawer');
  ok(true,'assigned task opens from command center');
  console.log('Git worktree · independent checks · merge');
  const rootRepo=path.join(dataDir,'repo');
  fs.mkdirSync(rootRepo);
  git(rootRepo,'init','-q','-b','main');
  git(rootRepo,'config','user.name','Tester');
  git(rootRepo,'config','user.email','test@example.org');
  fs.writeFileSync(path.join(rootRepo,'demo.js'),'console.log("test passed")');
  git(rootRepo,'add','demo.js');git(rootRepo,'commit','-qm','initial');
  const owner=hub.domain.actorRow('human');
  const qa=hub.domain.createProject(owner,{key:'GC',name:'Git QA',repoPath:rootRepo});
  const dep=hub.domain.createTask(owner,{projectId:qa.id,title:'dependency',writePaths:['demo.js']});
  const testTask=hub.domain.createTask(owner,{projectId:qa.id,title:'git proof',status:'ready',checks:['node demo.js'],blockedBy:[dep.id],writePaths:['demo.js']});
  const taskId=testTask.id;
  await page.goto(base+'/#/board?task='+taskId);
  await waitText('.drawer .delivery-warning','GC-2 → GC-1');
  await waitText('.drawer .delivery-warning','写入重叠');
  ok(!await page.locator('[data-task-action="dispatch"]').count(),'blocked task cannot be dispatched');
  hub.domain.setTaskStatus(owner,dep.id,'done');
  await page.click('[data-task-action="dispatch"]');
  await waitText('.modal-body','node demo.js');
  await page.selectOption('#dispatch-assignee','dsh');
  await page.selectOption('#dispatch-reviewer','codex');
  await page.click('#modal-form button[type=submit]');
  await waitText('.drawer .delivery-run','whalebridge/');
  const taskState=()=>hub.domain.getTaskDetail(owner,taskId).task;
  const isolated=taskState().activeRun;
  fs.writeFileSync(path.join(isolated.worktreePath,'demo.js'),'console.log("independent")');
  git(isolated.worktreePath,'commit','-qam','verified');
  for(const role of ['dsh','codex']){
    const stepId=taskState().next.stepId;
    const result=await tool(role,'run_checks',{taskId,stepId});
    ok(result.status==='passed',role+' ran the saved command');
    await tool(role,role==='dsh'?'submit_for_review':'submit_review',{taskId,stepId,summary:'ok',...(role==='codex'?{verdict:'pass'}:{})});
  }
  await waitText('.delivery-run','独立复验');
  await page.click('[data-task-action="approve"]');
  await page.click('#modal-form button[type=submit]');
  await page.waitForSelector('[data-action="merge-preview"]');
  ok(fs.readFileSync(path.join(rootRepo,'demo.js'),'utf8').includes('test passed'),'approval did not merge');
  await page.goto(base+'/#/runs?run='+isolated.id);
  await waitText('.delivery-run pre','independent');
  ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1),'mobile evidence fits viewport');
  await shot('e2e-verification.png');
  await page.click('[data-action="merge-preview"]');
  await waitText('.modal-body','demo.js');
  await page.click('#modal-form button[type=submit]');
  await waitText('.delivery-run','已合并');
  ok(fs.readFileSync(path.join(rootRepo,'demo.js'),'utf8').includes('independent'),'human merge updated the local branch');
  if (errors.length) throw new Error('Browser console/page errors:\n' + errors.join('\n'));
  ok(true, 'no browser console or page errors throughout');
  console.log(`\nALL UI E2E CHECKS PASSED: ${passed}`);
} catch (err) {
  console.error('\nUI E2E FAILED:', err.message);
  try { await shot('e2e-FAILED.png'); console.error('page text:', (await page.locator('body').innerText()).slice(0, 1200)); } catch { /* ignore */ }
  if (errors.length) console.error('browser errors:', errors);
  process.exitCode = 1;
} finally {
  await browser.close().catch(() => {});
  await hub.close().catch(() => {});
  try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch { /* ignore */ }
}
