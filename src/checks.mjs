import fs from 'node:fs';
import path from 'node:path';
import {spawn,spawnSync} from 'node:child_process';
import {HubError} from './errors.mjs';
import {git,verifyTree} from './worktrees.mjs';

function expect(ok,msg,status=409){
  if(!ok) throw new HubError(msg,status,'check');
}

// A line is an executable plus arguments, never an implicit shell pipeline.
// Quote whole arguments to include spaces. Keep backslashes in Windows paths.
function argv(line) {
  const tokens=line.match(/"[^"]*"|'[^']*'|[^\s"']+/g)||[];
  expect(tokens.length && tokens.join(' ').length<=1000 &&
    /^(?:(?:"[^"]*"|'[^']*'|[^\s"']+)(?:\s+|$))+$/.test(line),'验收命令需要完整参数，含空格时请给整个参数加引号。',400);
  return tokens.map(t=>/^['"]/.test(t)?t.slice(1,-1):t);
}
export function normalizeChecks(value){
  expect(Array.isArray(value)&&value.length<=8,'最多 8 条验收命令',400);
  return value.map(line=>{
    expect(typeof line==='string' && line.trim() && line.length<=1000 && !/[\r\n\0]/.test(line),'每条命令限一行，最多 1000 字。',400);
    expect(argv(line.trim())[0],'缺少可执行程序',400);
    return line.trim();
  });
}

function execute(command,cwd,timeout){
  let [exe,...args]=argv(command);
  const node=process.versions.electron?'node':process.execPath;
  if(exe==='node') exe=node;
  if(exe==='npm' && process.platform==='win32'){
    const npm=process.env.PATH.split(path.delimiter).map(dir=>path.join(dir,'node_modules','npm','bin','npm-cli.js'))
      .find(file=>path.isAbsolute(file)&&fs.existsSync(file));
    expect(npm,'找不到 npm-cli.js，请检查 Node.js 的 PATH');
    args=[npm,...args];
    exe=node;
  }
  const env=Object.fromEntries(Object.entries(process.env).filter(([key])=>
    /^(path|pathext|systemroot|windir|comspec|temp|tmp|home|userprofile|appdata|localappdata|lang)$/i.test(key)));
  const start=Date.now();
  return new Promise(resolve=>{
    const child=spawn(exe,args,{cwd,env:{...env,CI:'1',GIT_TERMINAL_PROMPT:'0'},windowsHide:true,
      detached:process.platform!=='win32',shell:false,stdio:['ignore','pipe','pipe']});
    let log='',truncated=false,timedOut=false;
    function append(s){
      if(log.length+s.length>12000) truncated=true;
      log+=s.slice(0,12000-log.length);
    }
    for(const stream of [child.stdout,child.stderr]) stream.setEncoding('utf8').on('data',append);
    const timer=setTimeout(()=>{
      timedOut=true;
      if(child.pid && process.platform==='win32')
        spawnSync('taskkill',['/pid',String(child.pid),'/t','/f'],{windowsHide:true,timeout:5000});
      else if(child.pid) try{process.kill(-child.pid,'SIGKILL');}catch{}
      child.kill('SIGKILL');
      child.stdout.destroy();child.stderr.destroy();
    },timeout);
    child.once('error',e=>append(e.message));
    child.once('close',(code,signal)=>{
      clearTimeout(timer);
      resolve({command,code,signal,timedOut,log,truncated,ms:Date.now()-start});
    });
  });
}

export function createChecks(db,emit){
  const pending=new Set();
  const now=()=>new Date().toISOString();
  db.prepare("UPDATE check_runs SET status='interrupted',finished_at=? WHERE status='running'").run(now());
  function history(id,logs=false){
    const rows=db.prepare('SELECT * FROM check_runs WHERE run_id=? ORDER BY id DESC').all(id);
    return rows.map(r=>({...r,results:JSON.parse(r.results).map(({log,...meta})=>logs?{...meta,log}:meta)}));
  }
  function gate(run,step,sha){
    if(!JSON.parse(run.checks||'[]').length) return;
    const last=db.prepare('SELECT * FROM check_runs WHERE run_id=? AND step_id=? ORDER BY id DESC LIMIT 1').get(run.id,step.id);
    expect(last?.status==='passed' && last.sha===sha && last.actor_id===step.assignee,
      '当前步骤需要本人对当前提交运行 run_checks 并全部通过。');
  }
  function idle(id){
    expect(!db.prepare("SELECT 1 FROM check_runs WHERE run_id=? AND status='running'").get(id),'本轮验收仍在执行。');
  }
  async function runChecks(actor,{taskId,stepId}){
    const run=db.prepare('SELECT r.* FROM runs r JOIN tasks t ON t.active_run_id=r.id WHERE t.id=?').get(taskId);
    expect(run?.status==='running' && run.branch,'需要正在运行的 Git 任务。');
    const step=db.prepare("SELECT * FROM run_steps WHERE run_id=? AND status='in_progress'").get(run.id);
    expect(step?.id===stepId && step.assignee===actor.id && actor.kind==='agent','只允许当前步骤负责人运行本次检查，请核对 stepId。',403);
    const commands=normalizeChecks(JSON.parse(run.checks||'[]'));
    expect(commands.length,'本轮未配置验收命令。');
    idle(run.id);
    const sha=verifyTree(run,true);
    expect(step.key!=='review'||sha===run.submitted_sha,'版本不符，请退回修改。');
    const id=Number(db.prepare("INSERT INTO check_runs(run_id,step_id,actor_id,role,sha,started_at,status) VALUES(?,?,?,?,?,?,'running')")
      .run(run.id,step.id,actor.id,step.key,sha,now()).lastInsertRowid);
    const update=()=>emit({type:'run.updated',runId:run.id,taskId});
    update();
    const results=[];
    let status='failed',tmp;
    try {
      tmp=fs.mkdtempSync(path.join(path.dirname(run.worktree_path),'verify-'));
      // No shared index, ignored files, hooks or branch refs between the two checks.
      git(tmp,'clone','--quiet','--local','--no-hardlinks','--no-checkout','--',run.worktree_path,'.');
      git(tmp,'checkout','--quiet','--detach',sha);
      const deadline=Date.now()+120000;
      for(const line of commands){
        const remaining=deadline-Date.now();
        expect(remaining>0,'整组检查超过 120 秒');
        const result=await execute(line,tmp,Math.min(60000,remaining));
        results.push(result);
        if(result.code!==0||result.timedOut) break;
      }
      if(results.length===commands.length && results.every(r=>r.code===0&&!r.timedOut)){
        expect(git(tmp,'rev-parse','HEAD')===sha && !git(tmp,'status','--porcelain','--untracked-files=no'),
          '验收命令修改了受控文件或切换了版本。');
        expect(verifyTree(run,true)===sha,'运行期间交付版本已变化。');
        status='passed';
      }
    }catch(err){results.push({command:'Git / verification',code:null,log:err.message.slice(0,2000)});}
    finally{
      if(tmp) try{fs.rmSync(tmp,{recursive:true,force:true,maxRetries:2});}
      catch{results.push({command:'cleanup',code:null,log:'无法清理临时目录 '+tmp});status='failed';}
      db.prepare('UPDATE check_runs SET status=?,finished_at=?,results=? WHERE id=?').run(status,now(),JSON.stringify(results),id);
      update();
    }
    return {id,sha,stepId,status,results};
  }
  function start(actor,input){
    const p=runChecks(actor,input);
    pending.add(p);
    const done=()=>pending.delete(p);
    p.then(done,done);
    return p;
  }
  return {history,gate,idle,start,busy:()=>pending.size>0,close:()=>Promise.allSettled([...pending])};
}
