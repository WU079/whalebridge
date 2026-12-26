import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { DatabaseSync, backup } from 'node:sqlite';
import { openDatabase, SCHEMA_VERSION } from './db.mjs';
import { HubError } from './errors.mjs';

const tables=['meta','agents','projects','tasks','messages','workflows','runs','run_steps','check_runs','team_templates','team_usage','activities',
  'integrations','wake_jobs','wake_conversations','avatars','attachments','file_claims','claim_notices','memories','meetings','meeting_turns','dsh_links'];
const pattern=/^(daily|manual|safety|upgrade)-(\d+)-[a-f0-9]{8}\.sqlite$/;
const nameFor=kind=>kind+'-'+Date.now()+'-'+crypto.randomBytes(4).toString('hex')+'.sqlite';
const folder=dir=>path.join(dir,'backups');
const day=n=>new Date(n).toLocaleDateString('sv-SE');
function inspect(db) {
  if (db.prepare('PRAGMA integrity_check').get().integrity_check!=='ok' || db.prepare('PRAGMA foreign_key_check').get())
    throw new HubError('数据库完整性校验失败',409);
  const version=db.prepare("SELECT value FROM meta WHERE key='schemaVersion'").get()?.value;
  const counts={};
  for(const name of ['projects','tasks','messages','attachments','memories','meetings']) {
    counts[name]=db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name)
      ? db.prepare('SELECT count(*) AS n FROM '+name).get().n : 0;
  }
  return {version,counts};
}
function verify(file) {
  const db=new DatabaseSync(file,{readOnly:true});
  try {return inspect(db);} finally {db.close();}
}
function prepare(dir) { fs.mkdirSync(folder(dir),{recursive:true,mode:0o700}); }
function snapshot(db,dir,kind) {
  prepare(dir);
  const name=nameFor(kind), target=path.join(folder(dir),name);
  db.prepare('VACUUM INTO ?').run(target+'.tmp');
  try {
    verify(target+'.tmp');
    fs.renameSync(target+'.tmp',target);
  } finally {fs.rmSync(target+'.tmp',{force:true});}
  return name;
}
export function beforeUpgrade(dir) {
  const file=path.join(dir,'hub.sqlite');
  if(!fs.existsSync(file)||!fs.statSync(file).size) return;
  const source=new DatabaseSync(file,{readOnly:true});
  try {
    const version=source.prepare("SELECT value FROM meta WHERE key='schemaVersion'").get()?.value;
    if (Number(version)>Number(SCHEMA_VERSION)) throw new Error('数据来自更新版本，请先升级鲸桥。');
    if(version!==SCHEMA_VERSION) snapshot(source,dir,'upgrade');
  } finally {source.close();}
}

export function createBackups(db,dir,domain,wake) {
  prepare(dir);
  let timer, running, lastError='';
  const get=(key,fallback)=>db.prepare('SELECT value FROM meta WHERE key=?').get(key)?.value??fallback;
  function file(name) {
    if(typeof name!=='string'||!pattern.test(name)) throw new HubError('无效的备份编号');
    const full=path.join(folder(dir),name);
    if(!fs.lstatSync(full,{throwIfNoEntry:false})?.isFile()) throw new HubError('备份不存在',404);
    return full;
  }
  function state() {
    const entries=fs.readdirSync(folder(dir),{withFileTypes:true}).filter(f=>f.isFile()&&pattern.test(f.name))
      .map(({name})=>{
        const [,kind,stamp]=pattern.exec(name);
        return {name,kind,time:Number(stamp),bytes:fs.statSync(file(name)).size};
      }).sort((a,b)=>b.time-a.time);
    return {entries,enabled:get('dailyEnabled','1')==='1',keep:Number(get('dailyKeep','7')),lastError,folder:folder(dir)};
  }
  async function create(kind) {
    if (running) throw new HubError('已有备份正在进行',409);
    const name=nameFor(kind),target=path.join(folder(dir),name);
    running=(async()=>{
      try {
        await backup(db,target+'.tmp');
        verify(target+'.tmp');
        fs.renameSync(target+'.tmp',target);
        if(kind==='daily') {
          const {entries,keep}=state();
          for(const old of entries.filter(e=>e.kind==='daily').slice(keep)) fs.unlinkSync(file(old.name));
        }
        lastError='';
      } finally {fs.rmSync(target+'.tmp',{force:true});}
    })();
    try {await running;} finally {running=null;}
    domain.emit({type:'backups.updated'});
    return state();
  }
  async function daily() {
    try {
      const {enabled,entries}=state();
      if(enabled&&!running&&!entries.some(e=>e.kind==='daily'&&day(e.time)===day(Date.now()))) await create('daily');
    } catch(err){lastError=err.message;console.warn('[backup]',lastError);}
  }
  function restore(name,confirmation) {
    if(confirmation!==name) throw new HubError('请确认要恢复的快照',409);
    if(domain.checks.busy()||running||wake.monitor().active.length||db.prepare("SELECT 1 FROM meetings WHERE status='running'").get())
      throw new HubError('请先结束正在运行的会议、唤醒和备份，清空队列再恢复。',409);
    const source=file(name);
    const preview=verify(source);
    if (!preview.version||Number(preview.version)>Number(SCHEMA_VERSION)) throw new HubError('不兼容的备份版本',409);
    const scratch=path.join(folder(dir),nameFor('safety')+'.restore');
    fs.copyFileSync(source,scratch,fs.constants.COPYFILE_EXCL);
    let attached=false;
    try {
      const temp=openDatabase(scratch);
      try {inspect(temp);} finally {temp.close();}
      const safety=snapshot(db,dir,'safety');
      const tokens=db.prepare('SELECT id,token_hash FROM agents').all();
      db.prepare('ATTACH DATABASE ? AS snap').run(scratch);
      attached=true;
      db.exec('BEGIN IMMEDIATE; PRAGMA defer_foreign_keys=ON;');
      try {
        for (const table of [...tables].reverse()) db.exec('DELETE FROM main.'+table);
        for (const table of tables) {
          if(table==='file_claims'||table==='claim_notices') continue;
          const cols=db.prepare('PRAGMA main.table_info('+table+')').all().map(c=>'"'+c.name+'"').join(',');
          db.exec('INSERT INTO main.'+table+' ('+cols+') SELECT '+cols+' FROM snap.'+table);
        }
        for (const a of tokens) db.prepare('UPDATE agents SET token_hash=? WHERE id=?').run(a.token_hash,a.id);
        db.exec("UPDATE check_runs SET status='interrupted' WHERE status='running'; UPDATE wake_jobs SET status='interrupted',detail='已恢复历史快照，未重新执行' WHERE status IN ('running','queued','dispatched'); UPDATE meetings SET status='paused',turn_key=NULL,reason='恢复后请手动继续' WHERE status='running';");
        inspect(db);
        db.exec('COMMIT');
      } catch(err){db.exec('ROLLBACK');throw err;}
      domain.plans.reset();
      wake.resetTransient();
      domain.emit({type:'workspace.restored'});
      return {ok:true,safety};
    } finally {
      if(attached) db.exec('DETACH DATABASE snap');
      fs.rmSync(scratch,{force:true});
    }
  }
  return {state,restore,preview:name=>verify(file(name)),manual:()=>create('manual'),
    configure({enabled,keep}) {
      if(typeof enabled!=='boolean'||!Number.isInteger(keep)||keep<1||keep>90) throw new HubError('保留数量应在 1–90 之间');
      const set=db.prepare('INSERT OR REPLACE INTO meta(key,value) VALUES(?,?)');
      set.run('dailyEnabled',enabled?'1':'0');set.run('dailyKeep',String(keep));
      domain.emit({type:'backups.updated'});
      return state();
    },
    async start(){await daily();timer=setInterval(daily,15*60*1000);timer.unref();},
    async close(){clearInterval(timer);await running?.catch(()=>{});}
  };
}
