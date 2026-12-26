import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createHub } from '../src/app.mjs';

async function fixture(t, runner, enabled=true) {
  const dataDir=fs.mkdtempSync(path.join(os.tmpdir(),'wb-reliability-'));
  let hub;
  t.after(async()=>{ await hub?.close(); fs.rmSync(dataDir,{recursive:true,force:true}); });
  async function open() {
    if (hub) await hub.close();
    hub=await createHub({dataDir,port:0,wakeConfig:{enabled,agentWake:true,coordinator:''},
      wakeRunner:runner || (async()=>({status:'done'}))});
    await hub.start();
    const d=hub.domain;
    hub.db.exec("UPDATE projects SET repo_path=NULL WHERE id='whalebridge'");
    return {hub,d,user:d.actorRow('human'),worker:d.actorRow('dsh'),reviewer:d.actorRow('codex'),
      id:hub.db.prepare("SELECT id FROM tasks WHERE status='ready' LIMIT 1").get().id,open};
  }
  return open();
}
const tick=()=>new Promise(r=>setImmediate(r));
const dispatch={assignee:'dsh',reviewer:'codex'};

test('unread pages are independent of presence and durable across restarts',async t=>{
  const {d,user,reviewer,open}=await fixture(t,null,false);
  const read=()=>d.callTool(reviewer,'get_inbox');
  read();
  const ids=Array.from({length:25},(_,i)=>d.postMessage(user,{channel:'lobby',body:'@codex '+i}).id);
  d.callTool(reviewer,'list_projects');
  const a=read();
  assert.equal(a.hasMore,true);
  assert.deepEqual(a.mentions.map(m=>m.id),ids.slice(0,20));
  const next=await open();
  const b=next.d.callTool(next.reviewer,'get_inbox');
  assert.equal(b.hasMore,false);
  assert.deepEqual(b.mentions.map(m=>m.id),ids.slice(20));
  assert.equal(next.d.callTool(next.reviewer,'get_inbox').mentions.length,0);
});

test('dispatch rolls back invalid note, then each stage wakes just its owner',async t=>{
  const calls=[];
  const {d,user,worker,reviewer,id,hub}=await fixture(t,async (agent,prompt,ctx)=>{
    calls.push(agent);
    d.postMessage(d.actorRow(agent),{channel:ctx.jobs[0].channel,body:'working'});
    return {status:'done'};
  });
  assert.throws(()=>d.dispatchTask(user,id,{...dispatch,note:'x'.repeat(8001)}));
  assert.equal(d.getTaskDetail(user,id).task.status,'ready');
  assert.equal(hub.wake.getState().queued,0);
  d.dispatchTask(user,id,{...dispatch,note:'@codex later'});
  await tick();
  assert.deepEqual(calls,['dsh']);
  d.submitForReview(worker,id,{summary:'first'});
  await tick();
  d.submitReview(reviewer,id,{verdict:'changes',summary:'fix'});
  await tick();
  assert.throws(()=>d.submitForReview(worker,id,{summary:'stale'}),/stepId/);
  d.submitForReview(worker,id,{summary:'WB-STEP '+d.getTaskDetail(user,id).task.next.stepId+'\nrevised'});
  await tick();
  d.submitReview(reviewer,id,{stepId:d.getTaskDetail(user,id).task.next.stepId,verdict:'pass',summary:'ok'});
  await tick();
  assert.deepEqual(calls,['dsh','codex','dsh','codex']);
  assert.equal(d.getTaskDetail(user,id).task.activeRun.status,'awaiting_human');
  const gate=d.getTaskDetail(user,id).task.next.stepId;
  assert.throws(()=>d.approveTask(user,id,{stepId:gate+1}),/轮次已变化/);
  d.requestChangesHuman(user,id,{note:'one more',stepId:gate});
  assert.equal(d.getTaskDetail(user,id).history[0].round,2);
  await tick();
  assert.equal(calls.at(-1),'dsh');
});

test('cancelled queued workflow cannot execute',async t=>{
  const {d,user,id,hub}=await fixture(t);
  d.dispatchTask(user,id,dispatch);
  d.cancelRun(user,id,{note:'cancel'});
  await tick();
  assert.equal(hub.wake.getState().jobs[0].detail,'step_changed');
});

test('partial batch reply is checked separately in each channel',async t=>{
  const {d,user,reviewer,hub}=await fixture(t,async()=>{
    d.postMessage(reviewer,{channel:'lobby',body:'reply'});
    return {status:'done'};
  });
  for (const channel of ['lobby','project:whalebridge']) d.postMessage(user,{channel,body:'@codex hi'});
  await tick();
  await tick();
  const jobs=hub.wake.getState().jobs;
  assert.equal(jobs.find(j=>j.channel==='lobby').status,'done');
  assert.equal(jobs.find(j=>j.channel!=='lobby').status,'no_reply');
});

test('restart interrupts running jobs and drains only pending jobs once',async t=>{
  let calls=0;
  const {hub,d,user,open}=await fixture(t,async()=>{calls++;return {status:'done'}});
  d.postMessage(user,{channel:'lobby',body:'@codex @dsh hi'});
  hub.db.exec("UPDATE wake_jobs SET status='running' WHERE agent_id='codex'");
  const next=await open();
  await tick();
  const jobs=next.hub.wake.getState().jobs;
  assert.equal(jobs.find(j=>j.agentId==='codex').status,'interrupted');
  assert.equal(jobs.find(j=>j.agentId==='dsh').status,'no_reply');
  assert.equal(calls,1);
});

test('async delivery is confirmed when a channel reply arrives',async t=>{
  const {hub,d,user}=await fixture(t,async()=>({status:'dispatched'}));
  d.postMessage(user,{channel:'lobby',body:'@antigravity hi'});
  await tick();
  assert.equal(hub.wake.getState().jobs[0].status,'dispatched');
  d.postMessage(d.actorRow('antigravity'),{channel:'lobby',body:'hello'});
  await tick();
  assert.equal(hub.wake.getState().jobs[0].status,'done');
});

test('manual retry requires an eligible job and refuses duplicate or late replies',async t=>{
  const {hub,d,user,reviewer}=await fixture(t);
  d.postMessage(user,{channel:'lobby',body:'@codex retry'});
  await tick();
  const job=hub.wake.getState().jobs[0];
  assert.equal(job.status,'no_reply');
  const response=await fetch(hub.info.url+'/api/wake/retry',{method:'POST',
    headers:{authorization:'Bearer '+hub.secrets.agents.codex,'content-type':'application/json'},
    body:JSON.stringify({id:job.id})});
  assert.equal(response.status,403);
  assert.ok(hub.wake.retry(job.id).ok);
  assert.throws(()=>hub.wake.retry(job.id));
  await tick();
  d.postMessage(reviewer,{channel:'lobby',body:'finished'});
  assert.throws(()=>hub.wake.retry(job.id),/已有后续回复/);
});

test('task and run pages have stable offsets and summary totals', async t=>{
  const {d,user,id}=await fixture(t,null,false);
  const page=n=>d.listTasks(user,{offset:n,limit:2});
  assert.equal(new Set([...page(0),...page(2)].map(task=>task.id)).size,4);
  for(let i=0;i<3;i++){
    d.dispatchTask(user,id,dispatch);
    d.cancelRun(user,id,{note:'test'});
  }
  assert.deepEqual(d.listRuns({limit:2,offset:1}).map(r=>r.id),d.listRuns().slice(1,3).map(r=>r.id));
  assert.deepEqual(d.dashboardSummary(d.listAgents()).counts,d.getOverview().counts);
});

test('agent handoff respects the operator switch; human dispatch still wakes',async t=>{
  const {hub,d,user,id,worker}=await fixture(t);
  hub.wake.setConfig({agentWake:false});
  d.dispatchTask(user,id,dispatch);
  await tick();
  d.submitForReview(worker,id,{summary:'test'});
  await tick();
  assert.deepEqual(hub.wake.getState().jobs.map(j=>j.agentId),['dsh']);
});

test('attachments are durable, authenticated and accessible to MCP without embedding bytes in history',async t=>{
  const {d,user,reviewer,open,hub}=await fixture(t,null,false);
  const payload=Buffer.from('鲸桥 '.repeat(10000));
  const file={name:'说明.txt',data:payload.toString('base64')};
  const m=d.postMessage(user,{channel:'lobby',attachments:[file]});
  const [{id,size}]=m.attachments;
  assert.equal(size,payload.length);
  assert.ok(!('data' in m.attachments[0]));
  assert.equal((await fetch(hub.info.url+'/api/attachments/'+id)).status,401);
  const parts=[];
  let offset=0;
  do {
    const part=d.callTool(reviewer,'read_attachment',{id,offset});
    parts.push(part.data);
    offset=part.nextOffset;
  } while(offset);
  assert.equal(parts.join(''),payload.toString());
  const count=hub.db.prepare('SELECT count(*) n FROM messages').get().n;
  for(const attachments of [[{...file,name:'../a'}],[{...file,data:'bad'}],Array(6).fill(file),
    [{...file,data:Buffer.alloc(10*1024*1024+1).toString('base64')}]])
    assert.throws(()=>d.postMessage(user,{channel:'lobby',attachments}));
  assert.equal(hub.db.prepare('SELECT count(*) n FROM messages').get().n,count);
  const next=await open();
  const res=await fetch(next.hub.info.url+'/api/attachments/'+id,{headers:{authorization:'Bearer '+next.hub.secrets.humanToken}});
  assert.deepEqual(Buffer.from(await res.arrayBuffer()),payload);
});

test('file claims are atomic across agents and project aliases and expire',async t=>{
  const {d,user,worker,reviewer,hub,id}=await fixture(t,null,false);
  const claim=(actor,options)=>d.callTool(actor,'file_claims',{action:'claim',...options});
  const project=d.createProject(user,{key:'ALT',name:'Shared',repoPath:process.cwd()});
  assert.equal(claim(worker,{taskId:id,paths:['src/app.mjs']}).ok,true);
  const result=claim(reviewer,{projectId:project.id,paths:['new.txt','./src/app.mjs']});
  assert.equal(result.ok,false);
  assert.equal(result.conflicts[0].actorId,'dsh');
  assert.equal(d.claims.list().length,1);
  assert.equal(claim(reviewer,{action:'release',paths:['src/app.mjs']}).ok,false);
  assert.throws(()=>claim(worker,{paths:['../outside']}));
  assert.throws(()=>claim(worker,{paths:['C:/outside']}));
  assert.throws(()=>claim(worker,{paths:['src']}));
  hub.db.exec('UPDATE file_claims SET expires_at=1');
  assert.equal(claim(reviewer,{paths:['src/app.mjs']}).ok,true);
  assert.equal(claim(reviewer,{action:'release',paths:['src/app.mjs']}).ok,true);
  assert.equal(d.claims.list().length,0);
});

test('handoff releases only the submitting actor’s task claims',async t=>{
  const {d,user,worker,reviewer,id}=await fixture(t,null,false);
  d.dispatchTask(user,id,dispatch);
  for(const a of [worker,reviewer]) d.callTool(a,'file_claims',{action:'claim',taskId:id,paths:[a.id+'.txt']});
  d.submitForReview(worker,id,{summary:'done'});
  assert.deepEqual(d.claims.list().map(c=>c.actorId),['codex']);
  d.cancelRun(user,id,{note:'end'});
  assert.deepEqual(d.claims.list(),[]);
});

test('monitor exposes active work and only user can stop local or queued jobs',async t=>{
  const {hub,d,user}=await fixture(t,async (_id,_prompt,ctx)=>new Promise(resolve=>{
    ctx.signal.addEventListener('abort',()=>resolve({status:'failed'}),{once:true});
  }));
  const send=()=>d.postMessage(user,{channel:'lobby',body:'@codex hi'});
  send(); await tick(); send();
  const request=(route,token=hub.secrets.humanToken,id)=>fetch(hub.info.url+'/api/'+route,{
    headers:{authorization:'Bearer '+token,'content-type':'application/json'},method:id?'POST':'GET',body:id?JSON.stringify({id}):undefined});
  const [first,next]=(await (await request('monitor')).json()).active;
  assert.equal(first.status,'running');
  assert.equal(next.status,'queued');
  assert.equal((await request('wake/stop',hub.secrets.agents.dsh,first.id)).status,403);
  assert.ok((await request('wake/stop',undefined,next.id)).ok);
  assert.ok((await request('wake/stop',undefined,first.id)).ok);
  await tick();
  assert.equal(hub.wake.monitor().active.length,0);
  assert.deepEqual(hub.wake.monitor().recent.map(j=>j.status),['cancelled','cancelled']);
});

test('handoff survives 35 comments, rework, cancellation and reassignment without consuming pending work',async t=>{
  const {d,user,worker,reviewer,hub}=await fixture(t,null,false);
  for(let n=0;n<3;n++){
    const {id:taskId}=d.createTask(user,{title:'relay '+n,projectId:'whalebridge'});
    const read=()=>d.callTool(worker,'get_task',{taskId});
    const inbox=a=>d.callTool(a,'get_inbox');
    d.dispatchTask(user,taskId,dispatch);
    const stepId=read().task.next.stepId;
    d.callTool(worker,'submit_for_review',{taskId,stepId,summary:'first',verification:'report/'+n,changes:'a.js',openIssues:'bug',nextSteps:'review'});
    const review=inbox(reviewer).reviews.find(r=>r.id===taskId);
    assert.equal(inbox(reviewer).reviews.find(r=>r.id===taskId).next.stepId,review.next.stepId);
    d.callTool(reviewer,'submit_review',{taskId,stepId:review.next.stepId,verdict:'changes',summary:'fix '+n});
    assert.throws(()=>d.callTool(worker,'submit_for_review',{taskId,stepId,summary:'late'}),/轮次已变化/);
    assert.equal(read().task.next.round,2);
    d.cancelRun(user,taskId);
    assert.ok(d.getOverview().followUp.some(t=>t.id===taskId));
    d.dispatchTask(user,taskId,{assignee:'codex',reviewer:'dsh'});
    for(let i=0;i<35;i++)d.postMessage(user,{channel:'task:'+taskId,body:'noise '+i});
    const snapshot=d.callTool(reviewer,'get_task',{taskId});
    assert.equal(snapshot.comments.length,30);
    assert.equal(snapshot.handoff.latest.delivery.verification,'report/'+n);
    assert.equal(snapshot.handoff.lastReturn.summary,'fix '+n);
    assert.equal(snapshot.task.next.owner,'codex');
    assert.ok(!inbox(worker).tasks.some(t=>t.id===taskId));
    assert.ok(inbox(reviewer).tasks.some(t=>t.id===taskId));
  }
  const backup=await hub.backups.manual();
  const name=backup.entries.find(x=>x.kind==='manual').name;
  hub.backups.restore(name,name);
  assert.equal(hub.db.prepare('SELECT count(*) n FROM run_steps WHERE delivery IS NOT NULL').get().n,3);
});

test('file alerts follow renewal, expiry, takeover and release without treating claims as edits',async t=>{
  const {d,user,worker,reviewer,id,hub}=await fixture(t,null,false);
  d.dispatchTask(user,id,dispatch);
  const claim=(a,taskId)=>d.callTool(a,'file_claims',{action:'claim',taskId,paths:['sample.txt']});
  const alerts=()=>d.callTool(worker,'get_inbox').tasks.find(x=>x.id===id).next.files;
  claim(worker,id);
  hub.db.prepare('UPDATE file_claims SET expires_at=?').run(Date.now()+10000);
  assert.equal(alerts()[0].state,'expiring');
  claim(worker,id);
  assert.deepEqual(alerts(),[]);
  hub.db.exec('UPDATE file_claims SET expires_at=1');
  assert.equal(alerts()[0].state,'expired');
  claim(reviewer);
  assert.equal(alerts()[0].holder,'codex');
  assert.equal(alerts()[0].state,'conflict');
  d.cancelRun(user,id);
  assert.equal(hub.db.prepare('SELECT count(*) n FROM claim_notices').get().n,0);
});
