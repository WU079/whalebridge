import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {createHub} from '../src/app.mjs';

async function fixture(t,handler=async()=>({status:'done'})){
  const dataDir=fs.mkdtempSync(path.join(os.tmpdir(),'wb-workspace-'));
  let hub;
  const start=async()=>{
    if(hub)await hub.close();
    hub=await createHub({dataDir,port:0,wakeConfig:{enabled:true,coordinator:''},wakeRunner:handler});
    await hub.start();
    return hub;
  };
  t.after(async()=>{await hub.close();fs.rmSync(dataDir,{recursive:true,force:true});});
  await start();
  const api=async (route,body,token=hub.secrets.humanToken)=>fetch(hub.info.url+'/api/'+route,{
    method:body?'POST':'GET',headers:{authorization:'Bearer '+token,'content-type':'application/json'},body:body?JSON.stringify(body):undefined});
  return {start,hub,api,user:hub.domain.actorRow('human'),agent:hub.domain.actorRow('codex')};
}
const projectId='whalebridge';
const item={projectId,action:'create',title:'test',category:'decision',body:'context 0123',source:'test',pinned:true};
const create={action:'create',projectId,topic:'topic',host:'dsh',participants:['dsh','codex'],rounds:1,minutes:5};
const tick=()=>new Promise(r=>setImmediate(r));

test('automatic, manual and safety snapshots restore messages, memory and attachments with permission checks',async t=>{
  const {hub,api,user,start}=await fixture(t);
  const b=hub.backups;
  assert.equal(b.state().entries.filter(x=>x.kind==='daily').length,1);
  assert.equal((await api('backups',null,hub.secrets.agents.dsh)).status,403);
  assert.equal((await api('backups/preview?name=../hub.sqlite')).status,400);
  const msg=hub.domain.postMessage(user,{body:'file',channel:'lobby',attachments:[{name:'t.txt',data:'YWJj'}]});
  const {entries}=await b.manual();
  const name=entries.find(x=>x.kind==='manual').name;
  hub.workspace.memory(user,item);
  hub.db.prepare('DELETE FROM attachments WHERE message_id=?').run(msg.id);
  assert.equal(b.preview(name).counts.memories,0);
  assert.throws(()=>b.restore(name,'typo'));
  const {safety}=b.restore(name,name);
  assert.equal(hub.domain.attachments.list(msg.id).length,1);
  assert.equal(hub.workspace.memory(user,{projectId,action:'list'}).total,0);
  assert.ok((await api('bootstrap')).ok);
  assert.equal(b.preview(safety).counts.memories,1);
  b.restore(safety,safety);
  assert.equal(hub.workspace.memory(user,{projectId,action:'list'}).total,1);
  const h=await start();
  assert.equal(h.backups.state().entries.filter(x=>x.kind==='daily').length,1);
});

test('memory proposals require approval, enforce revision and isolate project context',async t=>{
  const prompts=[];
  const {hub,user,agent}=await fixture(t,async (a,p)=>{prompts.push(p);return {status:'done'}});
  const {workspace:w,domain:d}=hub;
  const other=d.createProject(user,{key:'AB',name:'other'});
  const query={projectId,action:'list'};
  const tool=a=>d.callTool(agent,'project_memory',a);
  assert.throws(()=>tool(item));
  const {id}=tool({...item,action:'propose'});
  assert.equal(tool(query).total,0);
  w.memory(user,{id,projectId,action:'approve',revision:1});
  assert.equal(tool(query).total,1);
  assert.throws(()=>w.memory(user,{...item,action:'edit',id,revision:1}));
  w.memory(user,{id,projectId,action:'pin',revision:2});
  assert.equal(tool({...query,projectId:other.id}).total,0);
  for (const channel of ['project:'+projectId,'project:'+other.id]) d.postMessage(user,{channel,body:'@codex hi'});
  await tick();await tick();await tick();
  assert.equal(prompts.length,2);
  assert.ok(prompts[0].includes(item.body));
  assert.ok(!prompts[1].includes(item.body));
  w.memory(user,{id,projectId,action:'archive',revision:3});
  assert.equal(w.context(projectId).includes(item.body),false);
});

test('meeting rotates participants once then host, ignores mentions, rejects duplicate or wrong actor',async t=>{
  const calls=[];
  const {hub,api}=await fixture(t,async (agent,prompt,ctx)=>{
    const key=prompt.match(/key=([\da-f-]+)/)?.[1];
    calls.push([agent,ctx.jobs.length,!!key]);
    const data={id:1,key,body:'@codex @dsh response '+calls.length};
    const submit=id=>hub.domain.callTool(hub.domain.actorRow(id),'meeting_reply',data);
    assert.throws(()=>submit('antigravity'));
    submit(agent);
    assert.throws(()=>submit(agent));
    return {status:'done'};
  });
  assert.equal((await api('meetings',create,hub.secrets.agents.dsh)).status,403);
  assert.throws(()=>hub.workspace.meeting({...create,rounds:10}));
  hub.workspace.meeting(create);
  for(let i=0;i<10;i++)await tick();
  const [room]=hub.workspace.rooms(projectId);
  assert.deepEqual(calls,[['dsh',1,true],['codex',1,true],['dsh',1,true]]);
  assert.equal(room.status,'done');
  assert.equal(room.turns.length,3);
  assert.ok(!('turn_key' in room));
  assert.equal(hub.wake.getState().jobs.length,3);
  assert.equal(hub.domain.listTasks(hub.domain.actorRow('human')).length,5);
});

test('pause invalidates invitations, cancel prevents queued dispatch and restore refuses running rooms',async t=>{
  const {hub}=await fixture(t);
  const {id}=hub.workspace.meeting(create);
  const name=hub.backups.state().entries[0].name;
  assert.throws(()=>hub.backups.restore(name,name));
  const key=hub.db.prepare('SELECT turn_key FROM meetings WHERE id=?').get(id).turn_key;
  hub.workspace.meeting({action:'pause',id});
  hub.workspace.meeting({action:'resume',id});
  assert.throws(()=>hub.workspace.speak(hub.domain.actorRow('dsh'),{id,key,body:'late'}));
  hub.workspace.meeting({action:'cancel',id});
  await tick();
  assert.equal(hub.wake.getState().queued,0);
  assert.equal(hub.workspace.rooms(projectId)[0].status,'cancelled');
});

test('daily retention only prunes daily files after a successful new backup',async t=>{
  const {hub,start}=await fixture(t);
  const {entries,folder}=await hub.backups.manual();
  const daily=entries.find(x=>x.kind==='daily');
  fs.renameSync(path.join(folder,daily.name),path.join(folder,'daily-1000000-aaaaaaaa.sqlite'));
  hub.backups.configure({enabled:true,keep:1});
  const next=await start();
  const files=next.backups.state().entries;
  assert.equal(files.filter(f=>f.kind==='daily').length,1);
  assert.ok(files.some(f=>f.kind==='manual'));
  assert.ok(!files.some(f=>f.time===1000000));
  next.backups.configure({enabled:false,keep:1});
  assert.equal((await start()).backups.state().enabled,false);
});

test('restart pauses a pending meeting without running the old invitation',async t=>{
  let calls=0;
  const {hub,start}=await fixture(t,async()=>{calls++;return {status:'dispatched'}});
  hub.workspace.meeting(create);
  await tick();
  const next=await start();
  assert.equal(next.workspace.rooms(projectId)[0].status,'paused');
  assert.equal(calls,1);
  assert.equal(next.wake.monitor().active.length,0);
});

test('expired room rejects late input and pauses without retry',async t=>{
  const {hub}=await fixture(t,async()=>({status:'dispatched'}));
  hub.workspace.meeting(create);
  await tick();
  hub.db.exec('UPDATE meetings SET deadline=1');
  const row=hub.db.prepare('SELECT id,turn_key FROM meetings').get();
  assert.throws(()=>hub.workspace.speak(hub.domain.actorRow('dsh'),{id:row.id,key:row.turn_key,body:'late'}));
  await new Promise(resolve=>setTimeout(resolve,2100));
  const m=hub.workspace.rooms(projectId)[0];
  assert.equal(m.status,'paused');
  assert.equal(m.turns.length,0);
  assert.equal(hub.wake.getState().jobs.length,1);
});

test('legacy meeting submission is private, single-use and keeps long turns including the last character',async t=>{
  const {hub}=await fixture(t);
  const {workspace:w,domain:d}=hub;
  const {id}=w.meeting(create);
  const channel='meeting:'+id;
  const key=hub.db.prepare('SELECT turn_key FROM meetings WHERE id=?').get(id).turn_key;
  const say=actor=>d.callTool(d.actorRow(actor),'post_message',{channel,body:key+'\n'+'字'.repeat(3997)+'尾声!'});
  assert.throws(()=>say('codex'));
  assert.throws(()=>d.callTool(d.actorRow('dsh'),'post_message',{channel:'lobby',body:key+'\nwrong destination'}),/会议邀请/);
  assert.ok(w.rooms(projectId)[0].invitation.created_at);
  say('dsh');
  assert.throws(()=>say('dsh'));
  const [m]=w.rooms(projectId);
  assert.equal(m.turns.length,1);
  assert.equal(m.turns[0].via,'post_message');
  assert.ok(m.turns[0].invited_at);
  assert.ok(!JSON.stringify(m).includes(key));
  assert.ok(w.prompt({channel,id:m.job_id}).includes('尾声!'));
  assert.throws(()=>d.callTool(d.actorRow('dsh'),'read_messages',{channel}));
  assert.equal(d.callTool(d.actorRow('codex'),'read_messages',{channel}).messages[0].body.length,4000);
  w.meeting({action:'cancel',id});
});

test('very long multi-round Antigravity prompt uses complete ordered pages',async t=>{
  const {hub}=await fixture(t);
  const {workspace:w,domain:d,db}=hub;
  const {id}=w.meeting({...create,participants:['dsh','codex','antigravity'],host:'antigravity',rounds:3});
  const channel='meeting:'+id;
  const expected=[];
  for(let i=0;i<9;i++){
    const [m]=w.rooms(projectId);
    const key=db.prepare('SELECT turn_key FROM meetings WHERE id=?').get(id).turn_key;
    const body='x'.repeat(3997)+'#'+i;
    w.speak(d.actorRow(m.next),{id,key,body});
    expected.push(body);
  }
  const [m]=w.rooms(projectId);
  assert.match(w.prompt({channel,id:m.job_id}),/read_messages/);
  const received=[];
  for(let more=true;more;){
    const page=d.callTool(d.actorRow('antigravity'),'read_messages',{channel,afterId:received.length});
    received.push(...page.messages.map(x=>x.body));
    more=page.hasMore;
  }
  assert.deepEqual(received,expected);
  w.meeting({action:'cancel',id});
});
