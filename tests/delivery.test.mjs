import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createHub} from '../src/app.mjs';
import {git} from '../src/worktrees.mjs';

function commit(dir,body,file='hello.txt'){
  fs.writeFileSync(path.join(dir,file),body);
  git(dir,'add','--',file);
  git(dir,'commit','-qm','fixture');
  return git(dir,'rev-parse','HEAD');
}

async function fixture(t,runner){
  const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'鲸桥 qa-'));
  const root=path.join(tmp,'demo');
  fs.mkdirSync(root);
  git(root,'init','-q','-b','main');
  git(root,'config','user.name','Tester');
  git(root,'config','user.email','test@example.org');
  const base=commit(root,'BASE');
  const hub=await createHub({dataDir:path.join(tmp,'data'),port:0,
    wakeConfig:{enabled:!!runner,coordinator:'',agentWake:true},wakeRunner:runner});
  t.after(async()=>{await hub.close();fs.rmSync(tmp,{recursive:true,force:true});});
  await hub.start();
  const d=hub.domain,user=d.actorRow('human'),worker=d.actorRow('dsh'),reviewer=d.actorRow('codex');
  const projectId=d.createProject(user,{name:'Demo',key:'QA',repoPath:root}).id;
  const task=(input={})=>d.createTask(user,{projectId,title:'demo',...input}).id;
  const dispatch=(id,input={})=>d.dispatchTask(user,id,{assignee:'dsh',reviewer:'codex',...input});
  const info=id=>d.getTaskDetail(user,id).task;
  const submit=id=>d.submitForReview(worker,id,{summary:'ready',stepId:info(id).next.stepId});
  const pass=id=>d.submitReview(reviewer,id,{verdict:'pass',summary:'ok',stepId:info(id).next.stepId});
  return {root,hub,base,d,user,worker,reviewer,task,dispatch,info,submit,pass};
}

test('parallel branches, owner-only merge and conflict preflight preserve both trees',async t=>{
  const {root,base,d,user,worker,task,dispatch,submit,pass,info}=await fixture(t);
  const ids=[task(),task(),task()];
  const [a,b,c]=ids.map(id=>dispatch(id));
  assert.notEqual(a.worktreePath,b.worktreePath);
  commit(a.worktreePath,'A');
  assert.equal(fs.readFileSync(path.join(b.worktreePath,'hello.txt'),'utf8'),'BASE');
  fs.writeFileSync(path.join(b.worktreePath,'hello.txt'),'B');
  await d.plans.scan();
  assert.equal(info(ids[0]).overlaps[0].source,'git');
  assert.equal(info(ids[1]).overlaps[0].taskId,ids[0]);
  commit(b.worktreePath,'B');
  commit(c.worktreePath,'C','c.txt');
  for(const id of ids){
    submit(id);pass(id);
    assert.throws(()=>d.previewMerge(user,d.getTaskDetail(user,id).task.activeRunId));
    d.approveTask(user,id);
  }
  assert.equal(git(root,'rev-parse','HEAD'),base);
  const dependent=task({blockedBy:[a.taskId]});
  assert.deepEqual(info(dependent).unmerged,[a.taskId]);
  const pa=d.previewMerge(user,a.id),pc=d.previewMerge(user,c.id);
  assert.throws(()=>d.mergeRun(worker,a.id,pa));
  fs.writeFileSync(path.join(root,'local.txt'),'untracked');
  assert.throws(()=>d.mergeRun(user,a.id,pa),/未提交/);
  assert.equal(fs.readFileSync(path.join(root,'local.txt'),'utf8'),'untracked');
  fs.unlinkSync(path.join(root,'local.txt'));
  d.mergeRun(user,a.id,pa);
  assert.deepEqual(info(dependent).unmerged,[]);
  assert.throws(()=>d.mergeRun(user,a.id,pa));
  assert.throws(()=>d.mergeRun(user,c.id,pc),/版本已变化/);
  assert.throws(()=>d.mergeRun(user,b.id,d.previewMerge(user,b.id)),/CONFLICT|冲突/);
  assert.equal(git(root,'status','--porcelain'),'');
  assert.equal(d.previewMerge(user,c.id).diverged,true);
  d.mergeRun(user,c.id,d.previewMerge(user,c.id));
  assert.equal(fs.readFileSync(path.join(root,'hello.txt'),'utf8'),'A');
  assert.equal(fs.readFileSync(path.join(root,'c.txt'),'utf8'),'C');
});

test('wake uses assigned worktree, dirty or replaced delivery cannot pass',async t=>{
  const calls=[];
  const {root,d,user,task,dispatch,submit,pass}=await fixture(t,async(id,prompt,ctx)=>{
    calls.push(ctx.workspace);return {status:'done'};
  });
  const id=task(),run=dispatch(id);
  await new Promise(r=>setImmediate(r));
  assert.deepEqual(calls,[run.worktreePath]);
  fs.writeFileSync(path.join(run.worktreePath,'hello.txt'),'draft');
  assert.throws(()=>submit(id),/未提交/);
  commit(run.worktreePath,'one');submit(id);
  await new Promise(r=>setImmediate(r));
  assert.equal(calls[1],run.worktreePath);
  commit(run.worktreePath,'two');
  assert.throws(()=>pass(id),/提交已变化/);
  d.cancelRun(user,id);
  assert.equal(git(root,'status','--porcelain'),'');
  assert.ok(fs.existsSync(run.worktreePath));
});

test('executor and reviewer independently verify exact commit, evidence persists through restore',async t=>{
  const {d,user,worker,reviewer,task,info,submit,pass,dispatch,hub}=await fixture(t);
  const id=task({checks:['node verify.js','node --version','npm --version']});
  assert.throws(()=>dispatch(id,{workflowId:'direct'}));
  assert.throws(()=>d.setTaskStatus(user,id,'done'));
  const run=dispatch(id);
  const step=()=>info(id).next.stepId;
  const check=a=>d.callTool(a,'run_checks',{taskId:id,stepId:step()});
  await assert.rejects(check(reviewer));
  assert.throws(()=>d.updateTask(user,id,{checks:[]}));
  assert.throws(()=>submit(id));
  commit(run.worktreePath,'console.error("failed test");process.exit(4)','verify.js');
  const failed=await check(worker);
  assert.equal(failed.status,'failed');
  assert.equal(failed.results[0].code,4);
  assert.throws(()=>submit(id));
  commit(run.worktreePath,'console.log(process.cwd());','verify.js');
  const p=check(worker);
  await assert.rejects(check(worker),/仍在执行/);
  const first=await p;
  assert.equal(first.status,'passed',JSON.stringify(first.results));
  commit(run.worktreePath,'new version');
  assert.throws(()=>submit(id),/run_checks/);
  const next=await check(worker);
  submit(id);
  await assert.rejects(check(worker));
  assert.throws(()=>pass(id),/run_checks/);
  const result=await check(reviewer);
  assert.equal(next.sha,result.sha);
  assert.notEqual(next.results[0].log,result.results[0].log);
  pass(id);
  d.approveTask(user,id);
  const saved=await hub.backups.manual();
  const name=saved.entries.find(e=>e.kind==='manual').name;
  hub.backups.restore(name,name);
  const proof=d.getRun(user,run.id).evidence;
  assert.equal(proof.length,4);
  assert.equal(proof[0].actor_id,reviewer.id);
  assert.match(proof.at(-1).results[0].log,/failed test/);
});

test('dependency DAG, reopened blockers and live path overlap across claims',async t=>{
  const {task,dispatch,info,d,user,worker}=await fixture(t);
  const a=task({writePaths:['src']});
  const b=task({blockedBy:[a],writePaths:['src/a.js']});
  const c=task({blockedBy:[b],writePaths:['src2']});
  assert.deepEqual(info(c).blockers[1].chain,[c,b,a]);
  assert.throws(()=>dispatch(c),/前置任务/);
  assert.throws(()=>d.setTaskStatus(user,c,'done'));
  assert.throws(()=>d.updateTask(user,a,{blockedBy:[c]}),/循环/);
  assert.throws(()=>task({blockedBy:['WB-1']}));
  assert.throws(()=>task({writePaths:['../secret']}));
  assert.throws(()=>d.callTool(worker,'create_task',{projectId:info(a).projectId,title:'bad',checks:['node -v']}));
  assert.equal(info(a).overlaps[0].taskId,b);
  assert.equal(info(c).overlaps.length,0);
  d.claims.manage(worker,{taskId:a,action:'claim',paths:['src2/readme.md']});
  assert.equal(info(c).overlaps[0].source,'claim');
  d.claims.manage(worker,{taskId:a,action:'release',paths:['src2/readme.md']});
  assert.equal(info(c).overlaps.length,0);
  d.setTaskStatus(user,a,'done');
  d.setTaskStatus(user,b,'done');
  assert.equal(info(c).blockers.length,0);
  d.setTaskStatus(user,a,'ready');
  assert.equal(info(c).blockers[0].id,a);
});

test('a missing worktree never falls back to the main repo or an old conversation',async t=>{
  const calls=[];
  const {hub,task,dispatch,d,user}=await fixture(t,async(id,p,ctx)=>{
    calls.push(ctx.jobs[0].runScope);
    return {status:'done'};
  });
  const id=task(),run=dispatch(id);
  fs.renameSync(run.worktreePath,run.worktreePath+'-moved');
  await new Promise(r=>setImmediate(r));
  assert.deepEqual(calls,[]);
  assert.equal(hub.wake.getState().jobs[0].status,'failed');
  d.cancelRun(user,id);
  const second=dispatch(id);
  await new Promise(r=>setImmediate(r));
  assert.deepEqual(calls,[second.id]);
  assert.notEqual(second.worktreePath,run.worktreePath);
});

test('new commits after human acceptance cannot be merged, even with the previous preview',async t=>{
  const {root,base,d,user,task,dispatch,submit,pass,hub}=await fixture(t);
  const id=task(),run=dispatch(id);
  commit(run.worktreePath,'approved');
  submit(id);pass(id);d.approveTask(user,id);
  const preview=d.previewMerge(user,run.id);
  const res=await fetch(hub.info.url+'/api/runs/'+run.id+'/merge',{method:'POST',
    headers:{authorization:'Bearer '+hub.secrets.agents.codex,'content-type':'application/json'},body:JSON.stringify(preview)});
  assert.equal(res.status,403);
  commit(run.worktreePath,'not approved');
  assert.throws(()=>d.mergeRun(user,run.id,preview),/新提交/);
  assert.equal(git(root,'rev-parse','HEAD'),base);
});
