import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createHub} from '../src/app.mjs';
import {cliMeter,saveUsage} from '../src/teams.mjs';
import {toolMode,buildHeadlessMcpPatch,wakeBridgeArgs} from '../src/wake.mjs';

test('meter discards content, truncated events and unrecognized token shapes',()=>{
  const m=cliMeter('codex');
  m.push('x'.repeat(530000));
  m.push('{"type":"turn.completed","usage":{"input_tokens":123,"output_tokens":3}}\n');
  m.push('{"type":"turn.completed","usage":{"input_tokens":-1,"output_tokens":3}}\n');
  m.push('{"type":"turn.comp');
  m.push('leted","usage":{"input_tokens":12,"cached_input_tokens":6,"output_tokens":3}}');
  assert.deepEqual(m.finish().usage,{tokensIn:12,tokensOut:3});
  const d=cliMeter('dsh');
  for(let i=0;i<2;i++)d.push('{"type":"status","phase":"step_end","usage":{"inputTokens":50,"outputTokens":8}}\n');
  assert.deepEqual(d.finish().usage,{tokensIn:100,tokensOut:16});
  assert.equal(cliMeter('antigravity').finish().usage,undefined);
  assert.equal(toolMode({jobs:[{role:'meeting'}],policy:{tools:'workspace-write'}},'host'),'read-only');
  assert.equal(toolMode({policy:{tools:'read-only'}},'workspace-write'),'read-only');
  assert.match(buildHeadlessMcpPatch({model:'v-test'}),/model: "v-test"/);
});

async function fixture(t,runner){
  const dataDir=fs.mkdtempSync(path.join(os.tmpdir(),'wb-test-'));
  const hub=await createHub({port:0,dataDir,seed:false,wakeRunner:runner,wakeConfig:{enabled:!!runner,agentWake:true}});
  await hub.start();
  t.after(async()=>{await hub.close();fs.rmSync(dataDir,{recursive:true,force:true,maxRetries:3});});
  const d=hub.domain,h=d.actorRow('human'),a=d.actorRow('dsh'),b=d.actorRow('codex');
  const projectId=d.createProject(h,{name:'团队',key:'APP'}).id;
  const draft={action:'save',name:'T',workflowId:'standard',assignee:a.id,reviewer:b.id,
    agents:{dsh:{model:'v-test',tools:'workspace-write',rates:{input:1,output:4}},codex:{tools:'read-only'}}};
  const task=()=>d.createTask(h,{projectId,title:'复验'}).id;
  return {hub,d,h,a,b,draft,task};
}
test('versioned templates and workflow steps use frozen policies, tokens and reported session',async t=>{
  const calls=[];
  const {hub,d,h,a,b,draft,task}=await fixture(t,async(id,prompt,ctx)=>{
    calls.push(ctx);
    if(id==='dsh')ctx.meter.push('{"type":"session","sessionId":"hello-1"}\n{"type":"status","phase":"step_end","usage":{"inputTokens":10,"outputTokens":5}}\n');
    else ctx.meter.push('{"type":"turn.completed","usage":{"input_tokens":4,"output_tokens":2}}\n');
    return {status:'done'};
  });
  const team=d.teams.save(h,draft).teams[0];
  const id=task(),args={teamId:team.id,teamRevision:team.revision};
  const run=d.dispatchTask(h,id,args);
  const changed=d.teams.save(h,{...draft,id:team.id,revision:1,agents:{}}).teams[0];
  assert.throws(()=>d.dispatchTask(h,task(),args),/刷新/);
  assert.throws(()=>d.teams.save(h,{...draft,id:team.id,revision:1}),/刷新/);
  await new Promise(r=>setTimeout(r,60));
  assert.equal(calls[0].policy.model,'v-test');
  assert.equal(wakeBridgeArgs(calls[0],'dsh').at(-1),hub.info.url);
  assert.equal(hub.db.prepare('SELECT session_id FROM dsh_links WHERE task_id=?').get(id).session_id,'hello-1');
  assert.equal(saveUsage(hub.db,calls[0].jobs[0],'dsh','v-test',{tokensIn:10,tokensOut:5}),undefined);
  assert.throws(()=>d.submitForReview(a,id,{summary:'ok',reviewer:'antigravity'}),/派活模板/);
  d.submitForReview(a,id,{summary:'ok'});
  await new Promise(r=>setTimeout(r,60));
  assert.equal(calls[1].policy.tools,'read-only');
  d.submitReview(b,id,{verdict:'pass',summary:'verified'});
  d.approveTask(h,id);
  const r=d.getRun(h,run.id);
  assert.equal(r.tokensTotal,21);
  assert.equal(r.usage.length,2);
  assert.equal(r.team.revision,1);
  const scores=d.teams.save(h,{action:'delete',id:changed.id,revision:2});
  const s=scores.teamScores[0];
  assert.deepEqual([s.deleted,s.accepted,s.firstPass,s.reviewed,s.tokensIn,s.tokensOut],[true,1,1,1,14,7]);
  assert.equal(s.costCny,30/1e6);
  assert.equal(s.priced,1);
  assert.equal(scores.scores.find(s=>s.agentId==='codex').tokensIn,4);
  assert.equal(d.getRun(h,run.id).team.name,'T');
});
test('quality scores count first review only and exclude direct and pending work',async t=>{
  const {d,h,a,b,draft,task}=await fixture(t);
  assert.throws(()=>d.teams.save(a,draft));
  assert.throws(()=>d.teams.save(h,{...draft,reviewer:'dsh'}));
  assert.throws(()=>d.teams.save(h,{...draft,agents:{dsh:{model:'--invalid'}}}));
  assert.throws(()=>d.teams.save(h,{...draft,agents:{antigravity:{tools:'read-only'}}}));
  const team=d.teams.save(h,draft).teams[0];
  const id=task();
  d.dispatchTask(h,id,{teamId:team.id,teamRevision:1});
  for(const verdict of ['changes','pass']){
    d.submitForReview(a,id,{summary:'ready',stepId:d.getTaskDetail(h,id).task.next.stepId});
    d.submitReview(b,id,{verdict,summary:'verify',stepId:d.getTaskDetail(h,id).task.next.stepId});
  }
  d.dispatchTask(h,task(),{teamId:team.id,teamRevision:1});
  d.dispatchTask(h,task(),{assignee:'dsh',workflowId:'direct'});
  const s=d.teams.view(h).scores.find(s=>s.agentId==='dsh');
  assert.deepEqual([s.assigned,s.reviewed,s.firstPass,s.metered],[3,1,0,0]);
});
