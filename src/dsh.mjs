import {HubError} from './errors.mjs';

export function installDshSchema(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS dsh_links(
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
    session_id TEXT NOT NULL,
    source_id TEXT NOT NULL DEFAULT '',
    snapshot TEXT,
    updated_at TEXT NOT NULL,
    UNIQUE(task_id,session_id,source_id)
  );
  CREATE UNIQUE INDEX IF NOT EXISTS dsh_import_idx ON dsh_links(project_id,session_id,source_id) WHERE source_id!='';
  CREATE INDEX IF NOT EXISTS dsh_task_idx ON dsh_links(task_id);`);
}
const stamp=()=>new Date().toISOString();
const idPattern=/^[A-Za-z0-9_.:~@-]{1,180}$/;
function requireValue(ok,msg,status=400){
  if(!ok)throw new HubError(msg,status,'dsh');
}
function validId(s){
  requireValue(typeof s==='string'&&idPattern.test(s),'无效的 DSH 会话或任务编号。');
  return s;
}
function attach(db,taskId,sessionId){
  const result=db.prepare("INSERT OR IGNORE INTO dsh_links(project_id,task_id,session_id,updated_at) SELECT project_id,id,?,? FROM tasks WHERE id=?")
    .run(sessionId,stamp(),taskId);
  return result.changes===1;
}
// Only bind a session reported by the actual task wake, never guess from timestamps.
export function recordDshWake(db,taskId,sessionId){
  if(!taskId||typeof sessionId!=='string'||!idPattern.test(sessionId))return false;
  return attach(db,taskId,sessionId);
}

function normalizeTask(task){
  requireValue(task&&typeof task.subject==='string'&&task.subject.trim()&&task.subject.length<=200 &&
    typeof task.description==='string'&&task.description.length<=12000 &&
    Number.isSafeInteger(task.revision)&&task.revision>0 &&
    ['pending','in_progress','completed','deleted'].includes(task.status),'DSH 任务标题、说明、版本或状态无效。');
  requireValue(Array.isArray(task.blockedBy)&&task.blockedBy.length<=40&&Array.isArray(task.writeScopes)&&task.writeScopes.length<=40,'每项最多 40 个依赖和 40 个写入范围。');
  requireValue(task.writeScopes.every(p=>typeof p==='string'&&p.length<=400),'DSH 写入范围无效。');
  return {id:validId(task.id),revision:task.revision,subject:task.subject.trim(),description:task.description.trim(),
    status:task.status,blockedBy:[...new Set(task.blockedBy.map(validId))],writeScopes:task.writeScopes,
    ownerName:typeof task.ownerName==='string'?task.ownerName.slice(0,120):null};
}
function sortedTasks(input){
  requireValue(Array.isArray(input)&&input.length>0&&input.length<=200,'请一次同步 1–200 个 DSH 任务。');
  const tasks=input.map(normalizeTask);
  const byId=new Map(tasks.map(t=>[t.id,t]));
  requireValue(byId.size===tasks.length,'DSH 任务编号重复。');
  const done=new Set(),visiting=new Set(),result=[];
  function visit(id){
    const t=byId.get(id);
    if(done.has(id)||!t)return;
    requireValue(!visiting.has(id),'DSH 任务存在循环依赖。',409);
    visiting.add(id);
    t.blockedBy.forEach(visit);
    visiting.delete(id);
    done.add(id);
    result.push(t);
  }
  tasks.forEach(t=>visit(t.id));
  return result;
}
function localFields(row){
  const {writePaths=[],blockedBy=[]}=JSON.parse(row.plan||'{}');
  return {title:row.title,description:row.description,blockedBy,writePaths};
}
const same=(a,b)=>JSON.stringify(a)===JSON.stringify(b);

export function createDsh(db,domain) {
  const lookup=id=>db.prepare('SELECT * FROM tasks WHERE id=?').get(id);
  function read({taskId,sessionId,projectId}={}){
    if(sessionId)validId(sessionId);
    const projects=taskId?[]:db.prepare("SELECT id,name,key FROM projects WHERE status='active' ORDER BY name").all();
    const selected=projectId||projects[0]?.id||null;
    if(!taskId&&selected)requireValue(projects.some(p=>p.id===selected),'项目不存在或已归档。',404);
    const where=taskId?'task_id=?':'project_id=? AND session_id=?';
    const links=db.prepare('SELECT * FROM dsh_links WHERE '+where+' ORDER BY id DESC')
      .all(...(taskId?[taskId]:[selected,sessionId||''])).map(r=>{
        const snap=JSON.parse(r.snapshot||'{}');
        return {id:r.id,sessionId:r.session_id,taskId:r.task_id,sourceId:r.source_id,source:snap.source,
          updatedAt:r.updated_at,retained:snap.retained||false,unmapped:snap.unmapped||[]};
      });
    if(taskId)return {links};
    const tasks=db.prepare("SELECT t.id,t.title,t.status,t.progress,r.branch,r.id runId,r.merged_sha mergedSha FROM tasks t LEFT JOIN runs r ON t.active_run_id=r.id WHERE t.project_id=? ORDER BY t.updated_at DESC").all(selected);
    const proofs=db.prepare("SELECT c.role,c.status,c.sha,a.name FROM check_runs c JOIN agents a ON a.id=c.actor_id WHERE c.run_id=? ORDER BY c.id DESC LIMIT 4");
    for(const task of tasks)task.evidence=task.runId?proofs.all(task.runId):[];
    return {projects,projectId:selected,links,tasks};
  }

  const write=domain.transaction((human,input)=>{
    requireValue(human?.kind==='human','DSH 同步仅供工作台用户使用。',403);
    const {taskId,action,projectId}=input||{};
    if(action==='link'||action==='unlink'){
      requireValue(typeof taskId==='string'&&lookup(taskId),'任务不存在。',404);
      if(action==='link')attach(db,taskId,validId(input.sessionId));
      else {
        requireValue(Number.isSafeInteger(input.id),'缺少关联编号。');
        requireValue(db.prepare('DELETE FROM dsh_links WHERE task_id=? AND id=?').run(taskId,input.id).changes,'关联已变化，请刷新。',409);
      }
      domain.emit({type:'task.updated',taskId});
      return {ok:true};
    }
    requireValue(action==='sync','不支持的 DSH 操作。');
    const sessionId=validId(input.sessionId);
    requireValue(typeof projectId==='string'&&db.prepare("SELECT 1 FROM projects WHERE id=? AND status='active'").get(projectId),'项目不存在或已归档。',404);
    const stats={created:0,updated:0,retained:0,skipped:0};
    const mapped=new Map(db.prepare("SELECT * FROM dsh_links WHERE project_id=? AND session_id=? AND source_id<>''")
      .all(projectId,sessionId).map(r=>[r.source_id,r]));
    for(const source of sortedTasks(input.tasks)){
      const link=mapped.get(source.id);
      const prev=JSON.parse(link?.snapshot||'{}');
      if((!link&&source.status==='deleted')||source.revision<=prev.source?.revision){stats.skipped++;continue;}
      const blockedBy=source.blockedBy.map(id=>mapped.get(id)?.task_id);
      requireValue(blockedBy.every(Boolean),'前置任务未导入，请一并选择依赖项。',409);
      const writePaths=[],unmapped=[];
      // Native teams allow arbitrary scope labels. Do not turn wildcards into broad file claims.
      for(const scope of source.writeScopes){
        const s=scope.trim().replaceAll('\\','/').replace(/^\.\//,'').replace(/\/+$/,'');
        if(!s||/[:*?"<>|\x00-\x1f]/.test(s)||s.split('/').some(p=>!p||/[. ]$/.test(p)||p.toLowerCase()==='.git'))unmapped.push(scope);
        else writePaths.push(s);
      }
      const patch={title:source.subject,description:source.description,blockedBy,writePaths};
      let taskId=link?.task_id,retained=false;
      if(!link){
        taskId=domain.createTaskImpl(human,{projectId,...patch,status:'backlog',labels:['DSH']}).id;
        stats.created++;
      }else{
        const row=lookup(taskId);
        // A local edit, dispatch, or deletion upstream makes the snapshot read-only.
        retained=row.status!=='backlog'||source.status==='deleted'||!same(localFields(row),prev.local);
        if(retained)stats.retained++;
        else {domain.updateTask(human,taskId,patch);stats.updated++;}
      }
      const local=retained?prev.local:localFields(lookup(taskId));
      const snapshot=JSON.stringify({source,local,retained,unmapped});
      if(!link){
        db.prepare('INSERT INTO dsh_links(project_id,task_id,session_id,source_id,snapshot,updated_at) VALUES(?,?,?,?,?,?)')
          .run(projectId,taskId,sessionId,source.id,snapshot,stamp());
        mapped.set(source.id,{task_id:taskId});
      }else db.prepare('UPDATE dsh_links SET snapshot=?,updated_at=? WHERE id=?').run(snapshot,stamp(),link.id);
      domain.emit({type:'task.updated',taskId,projectId});
    }
    return stats;
  });
  return {read,write};
}
