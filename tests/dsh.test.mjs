import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import {createHub} from '../src/app.mjs';

async function fixture(t){
  const dataDir=fs.mkdtempSync(path.join(os.tmpdir(),'wb-dsh-'));
  const hub=await createHub({port:0,dataDir,seed:false,wakeConfig:{enabled:false}});
  const {url}=await hub.start();
  t.after(async()=>{await hub.close();fs.rmSync(dataDir,{recursive:true,force:true,maxRetries:3});});
  const d=hub.domain,h=d.actorRow('human');
  const projectId=d.createProject(h,{name:'项目',key:'APP'}).id;
  async function req(route,body,token=hub.secrets.humanToken,origin){
    const res=await fetch(url+'/api/'+route,{method:body?'POST':'GET',
      headers:{authorization:'Bearer '+token,...(origin?{origin}:{})},body:body?JSON.stringify(body):undefined});
    return {status:res.status,data:await res.json(),origin:res.headers.get('access-control-allow-origin')};
  }
  const sync=tasks=>req('dsh',{action:'sync',projectId,sessionId:'session-a',tasks});
  return {hub,d,h,projectId,req,sync};
}
const native=(id,fields={})=>({id,subject:'原生 '+id,description:'输入',status:'pending',blockedBy:[],writeScopes:[],revision:1,...fields});

test('sidebar grant limited to local DSH endpoint, revocation and human boundary',async t=>{
  const {req,hub,projectId}=await fixture(t);
  const origin='http://127.0.0.1:5763';
  const agent=hub.secrets.agents.dsh;
  assert.equal((await req('dsh-key',{},agent)).status,403);
  assert.equal((await req('dsh',null,agent)).status,403);
  const {key}=(await req('dsh-key',{})).data;
  assert.ok(key);
  const response=await req('dsh?sessionId=1',null,key,origin);
  assert.equal(response.origin,origin);
  assert.equal(response.data.projectId,projectId);
  assert.equal((await req('dsh',null,key,'https://example.org')).status,403);
  assert.equal((await req('dsh',null,hub.secrets.humanToken,origin)).status,401);
  assert.equal((await req('teams',null,key)).status,401);
  assert.equal((await req('tasks',{title:'test',projectId},key)).status,401);
  assert.equal((await req('dsh',{action:'sync',projectId,sessionId:'a',tasks:[native('1')]},key,origin)).data.created,1);
  await req('dsh-key',{revoke:true});
  assert.equal((await req('dsh',null,key,origin)).status,401);
});

test('native tasks import in dependency order and preserve edits, approvals and deletion history',async t=>{
  const {d,h,req,sync}=await fixture(t);
  const batch=[native('2',{blockedBy:['1'],writeScopes:['src/a','../ignore','**/*.js']}),native('1')];
  assert.equal((await sync(batch)).data.created,2);
  assert.equal((await sync(batch)).data.skipped,2);
  const info=id=>d.getTaskDetail(h,'APP-'+id).task;
  assert.deepEqual(info(2).blockedBy,['APP-1']);
  assert.deepEqual(info(2).writePaths,['src/a']);
  assert.equal((await req('dsh?taskId=APP-2')).data.links[0].unmapped.length,2);
  const updated=native('1',{subject:'改名',revision:2,status:'completed'});
  assert.equal((await sync([updated])).data.updated,1);
  assert.equal(info(1).title,'改名');
  assert.equal(info(1).status,'backlog');
  d.updateTask(h,'APP-1',{title:'本地'});
  assert.equal((await sync([{...updated,revision:3}])).data.retained,1);
  assert.equal(info(1).title,'本地');
  assert.equal((await sync([native('2',{revision:2,status:'deleted'})])).data.retained,1);
  assert.equal(info(2).status,'backlog');
  assert.equal((await sync([native('3'),native('4',{blockedBy:['404']})])).status,409);
  assert.equal((await sync([native('3',{blockedBy:['4']}),native('4',{blockedBy:['3']})])).status,409);
  assert.equal((await req('dsh?sessionId=session-a')).data.tasks.length,2);
  const link={action:'link',taskId:'APP-1',sessionId:'session-b'};
  await req('dsh',link);await req('dsh',link);
  const links=(await req('dsh?taskId=APP-1')).data.links;
  assert.equal(links.length,2);
  await req('dsh',{...link,action:'unlink',id:links[0].id});
  assert.equal((await req('dsh?taskId=APP-1')).data.links.length,1);
});

test('host client registers tab, guide, session projection and shortcut lifecycle',()=>{
  let pkg,cmd,tab,opened;
  const components={};
  vm.runInNewContext(fs.readFileSync(new URL('../public/dsh-client.js',import.meta.url),'utf8'),
    {window:{__ModuleLoader__:{load:x=>pkg=x}}});
  const client=pkg.factory(id=>{assert.equal(id,'react');return {createElement:(type,props)=>({type,props})};});
  client.apply({effect:fn=>fn(),slots:{inject:(_key,fn)=>fn(),register:({name},component)=>components[name]=component},
    sidebarRightTabs:{register:d=>tab=d},shortcuts:{register:d=>cmd=d},
    sidebarRight:{commandTarget:x=>x,isExpanded:()=>true,openTabFromTarget:kind=>opened=kind}});
  assert.equal(tab.id,pkg.id);
  assert.equal(tab.guide[0].commandId,cmd.id);
  cmd.resolve({target:{}}).run();
  assert.equal(opened,tab.kind);
  const content=components['sidebar.right.pane.tab']({sessionId:'s',useProjection:key=>{assert.equal(key,'agentTeam');return {tasks:[native('ab')]};}});
  assert.equal(content.props.tasks[0].id,'ab');
});
