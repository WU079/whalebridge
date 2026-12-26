import {randomUUID} from 'node:crypto';
import {HubError} from './errors.mjs';

const members=['dsh','codex','antigravity'];
function check(condition,message,status=400){
  if(!condition)throw new HubError(message,status,'teams');
}
function human(actor){check(actor?.kind==='human','仅用户可以管理团队模板。',403);}
function model(value){
  check(typeof value==='string'&&(!value||/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,119}$/.test(value)),'模型 ID 无效，请检查格式和长度。');
  return value;
}
function settings(input){
  const {assignee,workflowId}=input;
  const reviewer=workflowId==='direct'?null:input.reviewer;
  check(['standard','direct'].includes(workflowId)&&members.includes(assignee),'请选择有效工作流和执行者。');
  check(workflowId==='direct'||(members.includes(reviewer)&&reviewer!==assignee),'评审人与执行者必须不同。');
  const agents={};
  for(const id of members){
    const entry=input.agents?.[id]||{};
    const tools=entry.tools??'host';
    check(tools==='host'||(id!=='antigravity'&&['read-only','workspace-write'].includes(tools)),'不支持该权限设置。');
    const rates=entry.rates??null;
    if(rates!==null)check(['input','output'].every(k=>Number.isFinite(rates[k])&&rates[k]>=0&&rates[k]<=1e6),'请同时填写有效的输入、输出单价。');
    agents[id]={tools,model:model(entry.model??''),...(rates?{rates:{input:rates.input,output:rates.output}}:{})};
  }
  return {assignee,reviewer,workflowId,agents};
}
function decode(row){
  return {id:row.id,name:row.name,revision:row.revision,updatedAt:row.updated_at,...JSON.parse(row.config)};
}
function empty(){
  return {assigned:0,accepted:0,submitted:0,reviewed:0,firstPass:0,tokensIn:0,tokensOut:0,metered:0,costCny:0,priced:0};
}

export function estimateCny(policy,i,o){
  const rates=policy?.rates;
  return rates?(rates.input*i+rates.output*o)/1e6:null;
}

export function createTeams(db,emit){
  function snapshot(id,revision){
    check(typeof id==='string','团队模板编号无效。');
    const row=db.prepare('SELECT * FROM team_templates WHERE id=?').get(id);
    check(row&&row.revision===revision,'团队模板已变化，请刷新后重试。',409);
    return decode(row);
  }
  function view(actor){
    human(actor);
    const teams=db.prepare('SELECT * FROM team_templates ORDER BY updated_at DESC,id').all().map(decode);
    const agents=new Map(members.map(agentId=>[agentId,{agentId,...empty()}]));
    const groups=new Map(teams.map(t=>[t.id,{teamId:t.id,name:t.name,...empty()}]));
    const tally=new Map();
    for(const u of db.prepare('SELECT run_id,agent_id,SUM(tokens_in) i,SUM(tokens_out) o FROM team_usage GROUP BY run_id,agent_id').all()){
      if(!tally.has(u.run_id))tally.set(u.run_id,[]);
      tally.get(u.run_id).push(u);
      const score=agents.get(u.agent_id);
      if(score){score.tokensIn+=u.i;score.tokensOut+=u.o;score.metered++;}
    }
    // A denominator is a first peer decision, never a pending step or direct assignment.
    for(const row of db.prepare(`SELECT r.id,r.status,r.tokens_in,r.tokens_out,r.team_snapshot,
      (SELECT assignee FROM run_steps WHERE run_id=r.id AND key='implement' ORDER BY position LIMIT 1) AS worker,
      EXISTS(SELECT 1 FROM run_steps WHERE run_id=r.id AND key='implement' AND status='done') AS submitted,
      (SELECT verdict FROM run_steps WHERE run_id=r.id AND key='review' ORDER BY position LIMIT 1) AS verdict
      FROM runs r ORDER BY r.rowid DESC`).all()){
      const saved=JSON.parse(row.team_snapshot||'null');
      if(saved&&!groups.has(saved.id))groups.set(saved.id,{teamId:saved.id,name:saved.name,deleted:true,...empty()});
      const group=saved&&groups.get(saved.id);
      if(group&&tally.has(row.id)){group.metered++;group.tokensIn+=row.tokens_in;group.tokensOut+=row.tokens_out;}
      let priced=false;
      for(const u of tally.get(row.id)||[]){
        const amount=estimateCny(saved?.agents?.[u.agent_id],u.i,u.o);
        if(amount===null)continue;
        const s=agents.get(u.agent_id);
        if(s){s.costCny+=amount;s.priced++;}
        if(group){group.costCny+=amount;priced=true;}
      }
      if(priced)group.priced++;
      for(const s of [agents.get(row.worker),group].filter(Boolean)){
        s.assigned++;s.accepted+=Number(row.status==='completed');s.submitted+=row.submitted;
        s.reviewed+=Number(['pass','changes'].includes(row.verdict));s.firstPass+=Number(row.verdict==='pass');
      }
    }
    return {teams,scores:[...agents.values()],teamScores:[...groups.values()]};
  }
  function save(actor,input={}){
    human(actor);
    check(input&&['save','delete'].includes(input.action),'团队操作无效。');
    const old=input.id?snapshot(input.id,input.revision):null;
    const id=old?.id||randomUUID();
    if(input.action==='delete'){
      check(old,'模板不存在。',404);
      db.prepare('DELETE FROM team_templates WHERE id=?').run(id);
    }else{
      const name=typeof input.name==='string'?input.name.trim():'';
      check(name&&name.length<=60,'模板名称限 1 到 60 字。');
      check(!db.prepare('SELECT 1 FROM team_templates WHERE name=? COLLATE NOCASE AND id<>?').get(name,id),'模板名称重复。',409);
      db.prepare(`INSERT INTO team_templates(id,name,config,revision,updated_at) VALUES(?,?,?,1,?)
        ON CONFLICT(id) DO UPDATE SET name=excluded.name, config=excluded.config,
        revision=revision+1,updated_at=excluded.updated_at`).run(id,name,JSON.stringify(settings(input)),new Date().toISOString());
    }
    emit({type:'team.updated',id});
    return view(actor);
  }
  return {view,save,snapshot};
}

function validCount(n){return Number.isSafeInteger(n)&&n>=0&&n<=1e12;}

// Parse only known machine events. Discard message contents, tool responses and oversized lines.
export function cliMeter(agentId){
  let pending='',discard=false,sessionId,usage;
  function consume(line){
    let e;
    try{ e=JSON.parse(line); }catch{return;}
    const dsh=agentId==='dsh';
    if(dsh&&e?.type==='session'&&typeof e.sessionId==='string')sessionId=e.sessionId;
    if(dsh?!(e?.type==='status'&&e.phase==='step_end'):agentId!=='codex'||e?.type!=='turn.completed')return;
    const i=dsh?e.usage?.inputTokens:e.usage?.input_tokens;
    const o=dsh?e.usage?.outputTokens:e.usage?.output_tokens;
    if(!validCount(i)||!validCount(o))return;
    usage={tokensIn:(usage?.tokensIn||0)+i,tokensOut:(usage?.tokensOut||0)+o};
  }
  function push(chunk){
    const parts=chunk.split('\n');
    for(let i=0;i<parts.length;i++){
      if(!discard)pending+=parts[i];
      if(pending.length>524288){discard=true;pending='';}
      if(i===parts.length-1)break;
      if(!discard)consume(pending);
      pending='';discard=false;
    }
  }
  return {push,finish(){push('\n');return {sessionId,usage};}};
}

export function saveUsage(db,job,agentId,model,usage){
  if(!job.step_id||!validCount(usage?.tokensIn)||!validCount(usage.tokensOut))return;
  const step=db.prepare('SELECT run_id FROM run_steps WHERE id=? AND assignee=?').get(job.step_id,agentId);
  if(!step)return;
  const inserted=db.prepare(`INSERT OR IGNORE INTO team_usage
    (run_id,step_id,agent_id,source,record_id,model,tokens_in,tokens_out,updated_at)
    VALUES(?,?,?,'cli',?,?,?,?,?)`).run(step.run_id,job.step_id,agentId,String(job.id),model||null,
    usage.tokensIn,usage.tokensOut,new Date().toISOString());
  if(inserted.changes){
    db.prepare('UPDATE runs SET tokens_in=coalesce(tokens_in,0)+?,tokens_out=coalesce(tokens_out,0)+? WHERE id=?')
      .run(usage.tokensIn,usage.tokensOut,step.run_id);
    return step.run_id;
  }
}
