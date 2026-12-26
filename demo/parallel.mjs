// Reproducible offline demo. No cloud agents, billing, or user repositories involved.
// Run with Node 22.5+ and Git. Stops at the owner's acceptance gate.
import {createHub} from '../src/app.mjs';
import {git} from '../src/worktrees.mjs';
import {backup} from 'node:sqlite';
import {promisify} from 'node:util';
import {execFile} from 'node:child_process';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';

const root=fs.mkdtempSync(path.join(process.argv[2]||os.tmpdir(),'wb-demo-'));
console.log(root);
const repo=path.join(root,'shop');
fs.mkdirSync(repo);
git(repo,'init','-q','-b','main');
git(repo,'config','user.name','WhaleBridge Demo');
git(repo,'config','user.email','demo@localhost');
const specs=[
  {name:'price',title:'折扣金额少算一分',example:'199 分打八五折，应收 169 分。半分按四舍五入计。',scope:'price.mjs',
   code:'export const price = (cents, pct) => Math.floor(cents * (100 - pct) / 100);',
   cases:[[[199,15],169],[[99,50],50],[[101,10],91],[[101,0],101]],
   candidates:['ceil','round'],match:'floor',summary:'将向下取整改为四舍五入，覆盖半分边界。'},
  {name:'pages',title:'末页漏掉最后一条订单',example:'每页 10 单，21 单需显示 3 页。整页不多算。',scope:'pages.mjs',
   code:'export const pages = (count, size) => Math.floor(count / size);',
   cases:[[[21,10],3],[[20,10],2],[[0,10],0],[[1,10],1]],
   candidates:['round','ceil'],match:'floor',summary:'向上取整计算页数，覆盖空列表、整页和余数。'}
];
for(const s of specs){
  fs.writeFileSync(path.join(repo,s.scope),s.code+'\n');
  fs.writeFileSync(path.join(repo,s.name+'.test.mjs'),[
    "import assert from 'node:assert/strict';","import {test} from 'node:test';",
    "import {"+s.name+"} from './"+s.scope+"';",
    ...s.cases.map(([args,v])=>"test('"+s.name+"("+args+") = "+v+"',()=>assert.equal("+s.name+"("+args+"),"+v+"));"),''
  ].join('\n'));
}
git(repo,'add','.');
git(repo,'commit','-qm','shop baseline');
const dataDir=path.join(root,'hub');
const hub=await createHub({dataDir,seed:false,port:0,wakeConfig:{enabled:false}});
const d=hub.domain,owner=d.actorRow('human');
await hub.start();
try{
  const snapshot=name=>backup(hub.db,path.join(root,name+'.sqlite'));
  const projectId=d.createProject(owner,{name:'小店 · 订单中心',key:'SHOP',repoPath:repo}).id;
  for(const [id,name] of [['codex','脚本 B'],['dsh','脚本 A'],['human','演示负责人']])
    hub.db.prepare('UPDATE agents SET name=? WHERE id=?').run(name,id);
  for(const [i,s] of specs.entries()){
    const template=d.teams.save(owner,{action:'save',name:i?'订单分页 · 交叉复验':'金额计算 · 交叉复验',
      workflowId:'standard',assignee:i?'codex':'dsh',reviewer:i?'dsh':'codex'}).teams.find(t=>t.assignee===(i?'codex':'dsh'));
    s.worker=d.actorRow(template.assignee);
    s.reviewer=d.actorRow(template.reviewer);
    s.template=template;
    s.id=d.createTask(owner,{projectId,title:s.title,description:s.example,status:'ready',
      acceptance:s.example,priority:'high',writePaths:[s.scope],checks:['node --test '+s.name+'.test.mjs']}).id;
  }
  await snapshot('ready');
  for(const s of specs){
    s.run=d.dispatchTask(owner,s.id,{teamId:s.template.id,teamRevision:s.template.revision});
    s.step=()=>d.getRun(owner,s.run.id).currentStep.id;
    s.verify=a=>d.callTool(a,'run_checks',{taskId:s.id,stepId:s.step()});
  }
  const base=git(repo,'rev-parse','HEAD');
  assert.notEqual(specs[0].run.worktreePath,specs[1].run.worktreePath);
  await snapshot('working');
  // Run both suites against the untouched baseline. Both must actually fail.
  await Promise.all(specs.map(async s=>{
    try{await promisify(execFile)(process.execPath,['--test',s.name+'.test.mjs'],{cwd:s.run.worktreePath,windowsHide:true});}
    catch(e){assert.match(e.stdout,/ERR_ASSERTION/);fs.writeFileSync(path.join(root,s.name+'-before.txt'),e.stdout);return;}
    assert.fail('Unexpected green baseline');
  }));
  await Promise.all(specs.map(async s=>{
    const cwd=s.run.worktreePath;
    s.started=Date.now();
    for(const candidate of s.candidates){
      fs.writeFileSync(path.join(cwd,s.scope),s.code.replace(s.match,candidate)+'\n');
      try{await promisify(execFile)(process.execPath,['--test',s.name+'.test.mjs'],{cwd,windowsHide:true});}
      catch(e){assert.match(e.stdout,/ERR_ASSERTION/);continue;}
      git(cwd,'add','--',s.scope);
      git(cwd,'commit','-qm','Fix '+s.name+' rounding');
      s.finished=Date.now();
      assert.equal(git(cwd,'diff','--name-only',base),s.scope);
      s.proof=await s.verify(s.worker);
      assert.equal(s.proof.status,'passed',JSON.stringify(s.proof.results));
      d.submitForReview(s.worker,s.id,{stepId:s.step(),summary:s.summary,verification:'4 项回归测试通过。'});
      return;
    }
    assert.fail('No candidate works');
  }));
  assert.ok(Math.max(...specs.map(s=>s.started))<Math.min(...specs.map(s=>s.finished)));
  await snapshot('submitted');
  await Promise.all(specs.map(async s=>{
    const proof=await s.verify(s.reviewer);
    assert.equal(proof.sha,s.proof.sha);
    assert.equal(proof.status,'passed');
    d.submitReview(s.reviewer,s.id,{stepId:s.step(),summary:'独立副本复跑通过，提交 '+proof.sha.slice(0,10)+'，仅改动 '+s.scope+'。',verdict:'pass'});
    assert.equal(d.getRun(owner,s.run.id).status,'awaiting_human');
  }));
  assert.equal(git(repo,'rev-parse','HEAD'),base);
  await snapshot('reviewed');
  const evidence=specs.map(s=>({id:s.id,run:s.run.id,branch:s.run.branch,base,
    started:s.started,finished:s.finished,diff:git(s.run.worktreePath,'diff',base,'--',s.scope),
    evidence:d.getRun(owner,s.run.id).evidence}));
  fs.writeFileSync(path.join(root,'proof.json'),JSON.stringify(evidence,null,2));
  console.log(evidence.map(row=>[row.id,row.run,row.diff,row.evidence.map(p=>[p.actor_id,p.sha.slice(0,10),p.status].join(' '))]));
  console.log('Waiting for owner acceptance. To open this isolated workbench run:');
  console.log('node src/cli.mjs --port 8796 --data-dir "'+dataDir+'"');
}finally{await hub.close();}
