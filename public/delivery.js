import {escapeHtml as esc} from './markdown.js';

export function deliveryViews({ui,actorById,fmtDateTime,api,openModal,closeModal,wireModalForm,refreshAll,toast}) {
  function fields(prefix,task={}){
    const controls=[
      ['blockedBy',ui('前置任务 · 编号用逗号分隔','Depends on · comma-separated IDs'),'WB-1, WB-2'],
      ['writePaths',ui('计划修改的文件或目录 · 每行一项','Files or directories · one per line'),'src/app.mjs\npublic/'],
      ['checks',ui('验收命令 · 每行一条','Acceptance commands · one per line'),'node --test tests/api.test.mjs']
    ];
    return '<fieldset class="delivery-fields"><legend>'+ui('依赖与验收','Dependencies & checks')+'</legend>'+
      controls.map(([key,title,ph])=>{
        const id=prefix+'-'+key;
        const v=esc((task[key]||[]).join(key==='blockedBy'?', ':'\n'));
        return '<div class="field"><label for="'+id+'">'+title+'</label>'+
          (key==='blockedBy'?'<input class="input" id="'+id+'" placeholder="'+ph+'" value="'+v+'">':
          '<textarea class="textarea" rows="2" id="'+id+'" placeholder="'+ph+'">'+v+'</textarea>')+'</div>';
      }).join('')+'<small>'+ui('仅填写可信命令。执行者和评审人将各自在本机干净的 Git 副本中执行，拥有你的系统权限。每条限时 60 秒，不支持管道。日志会保存，请勿输出密钥。',
      'Use trusted commands only. Each role runs a fresh Git copy with your OS permissions. 60s per command, no pipes. Logs are saved. Avoid secrets.')+'</small></fieldset>';
  }
  function read(form,prefix){
    const get=(key,delimiter=/\r?\n/)=>form.querySelector('#'+prefix+'-'+key).value.split(delimiter).map(x=>x.trim()).filter(Boolean);
    return {blockedBy:get('blockedBy',/[,，\s]+/),writePaths:get('writePaths'),checks:get('checks')};
  }
  function warnings(task,compact=false){
    const rows=[];
    if(task.unmerged?.length) rows.push(ui('前置任务已验收，尚未合并','Dependencies awaiting merge')+' · '+task.unmerged.join(', '));
    if(task.scanLimited)rows.push(ui('工作树扫描不完整，请核对文件','Incomplete scan, check files'));
    if(task.blockers?.length) rows.push(ui('阻塞','Blocked')+' · '+(compact?task.blockers.length:task.blockers.map(b=>b.chain.join(' → ')+' '+b.title).join('\n')));
    if(task.overlaps?.length) rows.push(ui('写入重叠','Overlapping writes')+' · '+(compact?task.overlaps.length:
      task.overlaps.map(o=>[o.taskId,actorById(o.actorId)?.name,o.source==='claim'?ui('已登记','Claimed'):o.source==='git'?ui('已修改','Changed'):ui('计划','Planned'),o.path].filter(Boolean).join(' · ')).join('\n')));
    return rows.map(v=>'<div class="delivery-warning">'+esc(v)+'</div>').join('');
  }
  function plan(task){
    const lines=[];
    if(task.blockedBy?.length)lines.push(ui('前置任务','Depends on')+' · '+task.blockedBy.join(', '));
    if(task.writePaths?.length)lines.push(ui('计划写入','Write scope')+' · '+task.writePaths.join(', '));
    if(task.checks?.length)lines.push(ui('验收命令','Checks')+'\n'+task.checks.join('\n'));
    return warnings(task)+(lines.length?'<div class="delivery-plan">'+esc(lines.join('\n'))+'</div>':'');
  }
  function runInfo(run,full=false){
    if(!run.worktreePath)return '';
    const meta=run.isolation;
    const short=sha=>esc(sha.slice(0,10));
    const title=run.branch?esc(run.branch)+' → '+esc(meta.target):ui('独立文件夹','Isolated folder');
    const states={running:ui('执行中','Running'),passed:ui('通过','Passed'),failed:ui('失败','Failed'),interrupted:ui('中断','Interrupted')};
    const proof=run.evidence.map(record=>{
      const label=[record.role==='review'?ui('独立复验','Review'):ui('实施自检','Implementation'),
        actorById(record.actor_id)?.name,'#'+record.step_id,record.sha.slice(0,10),states[record.status],fmtDateTime(record.started_at)].join(' · ');
      const results=record.results.map(r=>'<div class="proof-line">'+esc(r.command)+' · '+(r.timedOut?ui('超时','Timeout'):esc('exit '+(r.code??'—')))+
        ' · '+(r.ms??0)+' ms</div><pre>'+esc(r.log||'')+(r.truncated?ui('\n日志已截断','\nLog truncated'):'')+'</pre>').join('');
      return full?'<details><summary>'+esc(label)+'</summary>'+results+'</details>':'<small>'+esc(label)+'</small>';
    }).join('');
    return '<section class="delivery-run"><b>'+title+'</b><code>'+esc(run.worktreePath)+'</code>'+
      (meta.base?'<small>'+ui('派活基线','Base')+' · '+short(meta.base)+(run.submittedSha?' → '+short(run.submittedSha):'')+'</small>':'')+
      (run.checks.length?'<strong>'+ui('验收证据','Verification evidence')+'</strong>'+
        (full?'<pre>'+esc(run.checks.join('\n'))+'</pre>':'')+(proof||ui('等待实施者运行检查','Waiting for checks')):'')+
      (run.mergedSha?'<b>'+ui('已合并','Merged')+' · '+short(run.mergedSha)+'</b>':
        run.status==='completed' && run.branch?'<button class="btn btn-primary btn-sm" type="button" data-action="merge-preview" data-id="'+esc(run.id)+'">'+ui('预览合并','Preview merge')+'</button>':'')+'</section>';
  }

  async function preview(id){
    const route='/api/runs/'+encodeURIComponent(id)+'/merge';
    const p=await api(route);
    const modal=openModal({title:ui('确认合并到本地分支','Confirm local merge'),subtitle:id+' → '+p.target,
      body:'<div class="form-error" role="alert"></div><div class="delivery-run"><code>'+esc(p.root)+'</code>'+
        ui('目标当前提交','Current target')+'<code>'+esc(p.onto)+'</code>'+ui('已验收提交','Approved commit')+'<code>'+esc(p.sha)+'</code>'+
        ui('相对派活基线的改动','Changes from base')+'<pre>'+esc(p.files||ui('没有文件变化','No file changes'))+'</pre>'+
        (p.diverged?'<div class="delivery-warning">'+ui('目标分支已有新提交。验收证据对应运行提交，尚未验证合并后的组合。','Target advanced. Evidence covers the run commit only.')+'</div>':'')+
        ui('仅更新本地目标分支，保留运行分支和工作区，不推送远端。','Local only. Keeps the run branch and worktree. No push.')+'</div>',
      footer:'<button type="button" class="btn btn-ghost" data-action="close-modal">'+ui('暂不合并','Later')+'</button><button type="submit" class="btn btn-primary">'+ui('确认合并','Merge')+'</button>'});
    wireModalForm(modal.querySelector('form'),async()=>{
      const result=await api(route,{method:'POST',body:{onto:p.onto,sha:p.sha}});
      closeModal();
      toast(ui('已合并到 ','Merged into ')+p.target+' · '+result.sha.slice(0,10),'success');
      await refreshAll();
    });
  }
  return {fields,read,plan,warnings,runInfo,preview};
}
