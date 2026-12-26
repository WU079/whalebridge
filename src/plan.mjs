import path from 'node:path';
import fs from 'node:fs';
import {changes} from './worktrees.mjs';
import {normalizeChecks} from './checks.mjs';
import {HubError} from './errors.mjs';

function list(a,label) {
  if(!Array.isArray(a)||a.length>40||a.some(v=>typeof v!=='string'||!v.trim()||v.length>400))
    throw new HubError(label+'应为最多 40 项的文本列表。');
  return a.map(v=>v.trim());
}
function relative(p) {
  const s=p.replaceAll('\\','/').replace(/^\.\//,'').replace(/\/+$/,'');
  if(!s||/[:*?"<>|\x00-\x1f]/.test(s)||s.split('/').some(part=>!part||/[. ]$/.test(part)||part.toLowerCase()==='.git'))
    throw new HubError('写入范围请填项目内文件或目录，相对路径不支持通配符。');
  return s;
}
const unique=a=>[...new Set(a)];
const parse=row=>({checks:[],blockedBy:[],writePaths:[],...JSON.parse(row?.plan||'{}')});
const fold=p=>process.platform==='win32'?p.toLowerCase():p;
function scope(root,p) {
  let file=path.resolve(root,p);
  const parts=[];
  while(!fs.existsSync(file)&&path.dirname(file)!==file){
    parts.unshift(path.basename(file));file=path.dirname(file);
  }
  try{return fold(path.join(fs.realpathSync.native(file),...parts));}
  catch{return fold(path.resolve(root,p));}
}
function overlap(a,b) {
  return a===b || a.startsWith(b+path.sep) || b.startsWith(a+path.sep);
}

export function planning(db,projectRoot,emit) {
  const scans=new Map();
  let running=null;
  async function refresh(){
    const runs=db.prepare(`SELECT r.* FROM runs r JOIN tasks t ON t.active_run_id=r.id
      WHERE r.branch IS NOT NULL AND r.status IN ('running','awaiting_human')`).all();
    for(const id of scans.keys())if(!runs.some(run=>run.id===id))scans.delete(id);
    for(const run of runs){
      let state;
      try{
        const paths=await changes(run);
        state={paths:paths.slice(0,500),limited:paths.length>500};
      }catch{state={paths:scans.get(run.id)?.paths||[],limited:true};}
      if(JSON.stringify(scans.get(run.id))!==JSON.stringify(state)){
        scans.set(run.id,state);
        emit({type:'task.updated',taskId:run.task_id});
      }
    }
  }
  function scan(){
    if(!running)running=refresh().finally(()=>{running=null;});
    return running;
  }
  function actual(row){
    return row.status==='done'?[]:scans.get(row.active_run_id)?.paths||[];
  }
  const find=id=>db.prepare(`SELECT t.id,t.project_id,t.plan,t.status,t.title,
    r.branch,r.submitted_sha,r.merged_sha,r.isolation FROM tasks t LEFT JOIN runs r ON r.id=t.active_run_id WHERE t.id=?`).get(id);
  function normalize(row,input,actor){
    const old=parse(row);
    const checks=input.checks===undefined?old.checks:normalizeChecks(input.checks);
    if(actor.kind!=='human' && input.checks!==undefined)throw new HubError('只有用户能配置本机命令',403);
    const blockedBy=unique(list(input.blockedBy??old.blockedBy,'依赖').map(s=>s.toUpperCase()));
    const writePaths=unique(list(input.writePaths??old.writePaths,'写入范围').map(relative));
    const seen=new Set();
    function visit(id) {
      if(id===row.id) throw new HubError('任务依赖形成循环，不能依赖自身。',409);
      if(seen.has(id))return;
      seen.add(id);
      const other=find(id);
      if(!other||other.project_id!==row.project_id) throw new HubError('依赖必须是同项目已有任务 · '+id);
      parse(other).blockedBy.forEach(visit);
    }
    blockedBy.forEach(visit);
    const plan={checks,blockedBy,writePaths};
    if(['done','review','in_progress'].includes(row.status)&&JSON.stringify(old)!==JSON.stringify(plan))
      throw new HubError('运行中和已完成任务的命令、依赖与写入范围已锁定，请先撤回或重开。',409);
    return JSON.stringify(plan);
  }

  function blockers(row,unmerged=[]){
    const seen=new Set(),result=[];
    function visit(id,chain){
      if(seen.has(id))return;
      seen.add(id);
      const dep=find(id);
      const next=[...chain,id];
      if(dep?.status!=='done') result.push({id,title:dep?.title,status:dep?.status||'missing',chain:next});
      if(dep?.status==='done' && dep.branch && !dep.merged_sha && dep.submitted_sha!==JSON.parse(dep.isolation).base)
        unmerged.push(id);
      parse(dep).blockedBy.forEach(child=>visit(child,next));
    }
    parse(row).blockedBy.forEach(id=>visit(id,[row.id]));
    return result;
  }
  function ready(row){
    const pending=blockers(row);
    if(pending.length)throw new HubError('前置任务尚未完成 · '+pending.map(p=>p.chain.join(' → ')).join(' / '),409,'blocked');
  }

  // Compare logical repo paths across worktrees, including active claims from project aliases.
  function conflicts(row,paths) {
    if(row.status==='done')return [];
    const root=id=>db.prepare('SELECT repo_path FROM projects WHERE id=?').get(id)?.repo_path||projectRoot;
    const claims=db.prepare('SELECT task_id,actor_id,file_key,relative_path FROM file_claims WHERE expires_at>?').all(Date.now());
    const dir=root(row.project_id);
    const mine=[...paths,...actual(row)].map(p=>scope(dir,p));
    for(const c of claims)if(c.task_id===row.id)mine.push(c.file_key);
    if(!mine.length)return [];
    const result=[];
    for(const other of db.prepare("SELECT id,project_id,plan,status,active_run_id FROM tasks WHERE id<>? AND status<>'done'").all(row.id)){
      const otherDir=root(other.project_id);
      const changed=new Set(actual(other));
      for(const p of unique([...parse(other).writePaths,...changed])){
        const key=scope(otherDir,p);
        if(mine.some(k=>overlap(k,key)))result.push({taskId:other.id,path:p,source:changed.has(p)?'git':'plan',status:other.status});
      }
    }
    for(const c of claims)if(c.task_id!==row.id&&mine.some(k=>overlap(k,c.file_key)))
      result.push({taskId:c.task_id,actorId:c.actor_id,path:c.relative_path,source:'claim'});
    return result;
  }
  function describe(row) {
    const plan=parse(row);
    const unmerged=[];
    return {...plan,scanLimited:!!scans.get(row.active_run_id)?.limited,blockers:blockers(row,unmerged),unmerged,overlaps:conflicts(row,plan.writePaths)};
  }
  return {describe,normalize,ready,parse,blockers,scan,close:()=>running,reset:()=>scans.clear()};
}
