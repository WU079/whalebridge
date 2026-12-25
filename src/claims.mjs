import fs from 'node:fs';
import path from 'node:path';
import {HubError} from './errors.mjs';

// Resolve aliases of existing parents as well as new files. No file contents are read.
function keyFor(root,relative) {
  if (typeof relative !== 'string' || !relative.trim() || relative.length>400 ||
      /[:\x00-\x1f]/.test(relative) || /^[\\/]/.test(relative)) throw new HubError('仅允许项目内相对路径');
  const parts=relative.split(/[\\/]+/).filter(s=>s && s!=='.');
  if (!parts.length || parts.some(p=>p==='..'||/[. ]$/.test(p))) throw new HubError('文件路径无效');
  let file=root;
  for (const part of parts) {
    file=path.join(file,part);
    if (fs.existsSync(file)) file=fs.realpathSync.native(file);
    const rel=path.relative(root,file);
    if (!rel || rel==='..'||rel.startsWith('..'+path.sep)||path.isAbsolute(rel)) throw new HubError('路径不在项目内');
  }
  if (fs.existsSync(file)&&fs.statSync(file).isDirectory()) throw new HubError('请指定文件，不能占用整个目录');
  return process.platform==='win32'?file.toLowerCase():file;
}

export function createClaims(db,projectRoot,emit) {
  const ttl=30*60*1000;
  const list=()=>db.prepare(`SELECT id,actor_id AS actorId,project_id AS projectId,task_id AS taskId,
    relative_path AS path, expires_at AS expiresAt FROM file_claims WHERE expires_at>? ORDER BY expires_at`).all(Date.now());
  function changed() { emit({type:'claims.updated'}); }
  const warning=5*60000;
  function alerts(taskId,actorId) {
    const now=Date.now();
    return db.prepare(`SELECT relative_path AS path,expires_at AS expiresAt,
      CASE WHEN expires_at<=? THEN 'expired' ELSE 'expiring' END AS state,NULL AS holder
      FROM file_claims WHERE task_id=? AND actor_id=? AND expires_at<=?
      UNION ALL SELECT n.relative_path,c.expires_at,
      CASE WHEN c.id IS NULL THEN 'expired' ELSE 'conflict' END,c.actor_id
      FROM claim_notices n LEFT JOIN file_claims c ON c.file_key=n.file_key AND c.expires_at>?
      WHERE n.task_id=? AND n.actor_id=?`).all(now,taskId,actorId,now+warning,now,taskId,actorId);
  }
  let checked=Date.now();
  function tick(){
    const now=Date.now();
    const due=db.prepare(`SELECT 1 FROM file_claims WHERE (expires_at>? AND expires_at<=?)
      OR (expires_at>? AND expires_at<=?) LIMIT 1`).get(checked,now,checked+warning,now+warning);
    checked=now;
    if(due) changed();
  }
  function releaseTask(taskId,actorId=null) {
    db.prepare('DELETE FROM claim_notices WHERE task_id=? AND (? IS NULL OR actor_id=?)').run(taskId,actorId,actorId);
    if(db.prepare('DELETE FROM file_claims WHERE task_id=? AND (? IS NULL OR actor_id=?)').run(taskId,actorId,actorId).changes) changed();
  }
  function manage(actor,{action='list',projectId,taskId,paths,id}) {
    if(action==='list') return {claims:list()};
    if(action==='release' && actor.kind==='human' && Number.isSafeInteger(id)) {
      if(!db.prepare('DELETE FROM file_claims WHERE id=?').run(id).changes) throw new HubError('记录已释放',409);
      changed();
      return {claims:list()};
    }
    if (!['claim','release'].includes(action) || !Array.isArray(paths) || !paths.length || paths.length>40)
      throw new HubError('每次请指定 1–40 个文件');
    if (taskId) {
      const task=db.prepare('SELECT * FROM tasks WHERE id=?').get(taskId);
      if (!task || (projectId && task.project_id!==projectId)) throw new HubError('任务与项目不匹配');
      projectId=task.project_id;
    }
    const project=projectId && db.prepare('SELECT * FROM projects WHERE id=?').get(projectId);
    if (projectId && !project) throw new HubError('项目不存在');
    const dir=project?.repo_path || projectRoot;
    if(!dir || !fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) throw new HubError('项目目录不可用，请检查仓库路径');
    const root=fs.realpathSync.native(dir);
    const files=new Map(paths.map(p=>[keyFor(root,p),p]));
    const now=Date.now();
    db.exec('BEGIN IMMEDIATE');
    let conflicts;
    try {
      db.prepare(`INSERT OR REPLACE INTO claim_notices
        SELECT task_id,actor_id,file_key,relative_path FROM file_claims WHERE expires_at<=? AND task_id IS NOT NULL`).run(now);
      db.prepare('DELETE FROM file_claims WHERE expires_at<=?').run(now);
      const lookup=db.prepare('SELECT * FROM file_claims WHERE file_key=?');
      conflicts=[];
      for(const [key,file] of files) {
        const held=lookup.get(key);
        if(held && (held.actor_id!==actor.id || held.task_id!==(taskId||null) || held.project_id!==(projectId||null)))
          conflicts.push({path:file,actorId:held.actor_id,taskId:held.task_id,expiresAt:held.expires_at});
      }
      if(taskId && action==='claim' && conflicts.length){
        const save=db.prepare('INSERT OR REPLACE INTO claim_notices VALUES(?,?,?,?)');
        for(const [key,file] of files) if(conflicts.some(c=>c.path===file)) save.run(taskId,actor.id,key,file);
      }
      if (!conflicts.length) {
        const write=db.prepare(`INSERT INTO file_claims(file_key,relative_path,actor_id,project_id,task_id,expires_at)
          VALUES(?,?,?,?,?,?) ON CONFLICT(file_key) DO UPDATE SET expires_at=excluded.expires_at`);
        for(const [key,file] of files) {
          if(taskId) db.prepare('DELETE FROM claim_notices WHERE task_id=? AND actor_id=? AND file_key=?').run(taskId,actor.id,key);
          if(action==='claim') write.run(key,file,actor.id,projectId||null,taskId||null,now+ttl);
          else db.prepare('DELETE FROM file_claims WHERE file_key=? AND actor_id=?').run(key,actor.id);
        }
      }
      db.exec('COMMIT');
    } catch(err) { db.exec('ROLLBACK'); throw err; }
    if(conflicts.length) {
      emit({type:'claims.conflict',actorId:actor.id,conflicts});
      return {ok:false,conflicts,hint:'整批未变更。暂缓编辑，先与占用者协调。'};
    }
    changed();
    return {ok:true,claims:list()};
  }
  return {list,manage,releaseTask,alerts,tick};
}
