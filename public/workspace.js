import {escapeHtml as esc} from './markdown.js';
import {icon} from './icons.js';

export function workspaceViews({state,ui,api,openModal,closeModal,wireModalForm,renderView,toast,agentList,actorById,avatar,fmtDateTime,openNewTaskModal,navigate}) {
  let projectId='',entries=[],rooms=[],filter='active',query='';
  const name=id=>esc(actorById(id)?.name||id);
  const stamp=t=>esc(fmtDateTime(new Date(t).toISOString()));
  const button=(act,text,id='',primary=false)=>`<button type="button" class="btn btn-sm ${primary?'btn-primary':'btn-soft'}" data-action="workspace" data-op="${act}" data-ref="${esc(String(id))}">${esc(text)}</button>`;
  const cats=()=>({project:ui('项目资料','Project'),decision:ui('决策','Decision'),preference:ui('偏好','Preference'),handoff:ui('交接','Handoff')});
  const opts=(map,key)=>Object.entries(map).map(([v,t])=>`<option value="${esc(v)}" ${key===v?'selected':''}>${esc(t)}</option>`).join('');
  const projects=()=>`<select class="select-inline" id="space-project" aria-label="${ui('项目','Project')}">${opts(Object.fromEntries(state.projects.map(p=>[p.id,p.name])),projectId)}</select>`;
  const blank=text=>`<div class="card space-blank">${icon('layers',24)}<p>${esc(text)}</p></div>`;
  const hero=(symbol,title,desc,controls)=>`<header class="space-head card"><div><strong>${icon(symbol,20)} ${esc(title)}</strong><p>${esc(desc)}</p></div><div class="space-actions">${controls}</div></header>`;
  const send=(route,body,method='POST')=>api('/api/'+route,{method,body});
  const refresh=()=>renderView({silent:true,keepScroll:true});
  const dialog=(title,body,submit,handler,subtitle='')=>{
    const modal=openModal({title,subtitle,body:`<div class="space-fields">${body}<div role="alert" class="form-error"></div></div>`,
      footer:`<button type="button" class="btn btn-ghost" data-action="close-modal">${ui('取消','Cancel')}</button><button type="submit" class="btn btn-primary">${submit}</button>`});
    wireModalForm(modal.querySelector('form'),async form=>{
      const data=new FormData(form);
      await handler(Object.fromEntries(data),data);
      if (modal.isConnected) closeModal();
      await refresh();
    });
  };
  function backupsHTML(data) {
    const types={daily:ui('每日自动','Daily'),safety:ui('恢复前','Before restore'),manual:ui('手动','Manual'),upgrade:ui('升级前','Before upgrade')};
    const size=n=>n<1048576?Math.ceil(n/1024)+' KiB':(n/1048576).toFixed(1)+' MiB';
    const total=data.entries.reduce((n,e)=>n+e.bytes,0);
    return hero('shield',data.enabled?ui('每日备份已开启','Daily backups on'):ui('每日备份已暂停','Daily backups off'),
      ui('服务运行时每天备份一次，仅轮换自动备份。手动及保护性备份单独保留。','Daily while running. Only daily snapshots rotate.'),
      button('policy',ui('保留策略','Retention'))+button('snapshot',ui('立即备份','Back up now'),'',true))+
      `<section class="space-stats card">${[[ui('本地快照','Snapshots'),data.entries.length],[ui('占用空间','Storage'),size(total)],[ui('自动保留','Daily retention'),data.keep],[ui('最近备份','Last backup'),data.entries[0]?stamp(data.entries[0].time):'—']].map(([t,v])=>`<div><small>${t}</small><b>${v}</b></div>`).join('')}</section>
      <p class="space-note">${esc(data.folder)}</p>${data.lastError?`<p class="form-error">${esc(data.lastError)}</p>`:''}
      <div class="space-list">${data.entries.map(e=>`<article class="card snapshot"><span class="space-tag">${types[e.kind]}</span><div><b>${stamp(e.time)}</b><small>${esc(e.name)}</small></div><span>${size(e.bytes)}</span>${button('preview',ui('校验与恢复','Verify & restore'),e.name)}</article>`).join('')||blank(ui('还没有备份','No snapshots'))}</div>`;
  }
  function memoryCard(m) {
    const btn=(action,label)=>button('mem-'+action,label,m.id);
    const pending=m.status==='pending', archived=m.status==='archived';
    return `<article class="card space-entry" data-memory="${m.id}">
      <div class="space-actions"><span class="space-tag">${cats()[m.category]}</span>${m.pinned?ui('★ 已置顶','★ Pinned'):''}</div>
      <h3>${esc(m.title)}</h3><p>${esc(m.body)}</p>
      <small>${ui('来源','Source')} · ${esc(m.source)} · ${name(m.author_id)}</small>
      <small>${name(m.editor_id)} · ${stamp(m.updated_at)} · v${m.revision}</small>
      <div class="space-actions">${archived ? btn('restore',ui('恢复并确认','Restore & confirm'))+btn('delete',ui('永久删除','Delete')) :
        (pending?btn('approve',ui('确认共享','Approve')):btn('pin',m.pinned?ui('取消置顶','Unpin'):ui('置顶','Pin')))+
        btn('edit',ui('编辑','Edit'))+btn('archive',ui('归档','Archive'))}</div>
    </article>`;
  }
  function memoryGrid(){
    return entries.filter(m=>m.status===filter && [m.title,m.body,m.source,cats()[m.category]].join(' ').toLowerCase().includes(query.trim().toLowerCase())).map(memoryCard).join('')||blank(ui('当前筛选下还没有记忆','No matching memories'));
  }
  function memoryHTML(){
    const tabs={active:ui('已共享','Shared'),pending:ui('待确认','Proposals'),archived:ui('已归档','Archived')};
    return hero('layers',ui('项目共享记忆','Shared project memory'),ui('Agent 可提议，由你确认。唤醒时自动引用本项目最近更新的 5 条置顶记忆，每条最多 800 字。','Approve agent proposals here. Wakes include the five latest pins, up to 800 characters each.'),projects()+button('add-memory',ui('新增记忆','New memory'),'',true))+
    `<div class="space-bar"><div class="space-actions">${Object.entries(tabs).map(([k,v])=>button('filter',v+' · '+entries.filter(m=>m.status===k).length,k,k===filter)).join('')}</div>
    <input type="search" class="input" id="space-search" placeholder="${ui('搜索内容、分类或来源','Search notes, categories or sources')}" value="${esc(query)}"></div>
    <div id="memory-grid" class="space-grid">${memoryGrid()}</div>`;
  }
  function editMemory(m={}) {
    const pid=projectId;
    dialog(m.id?ui('编辑记忆','Edit memory'):ui('新增记忆','New memory'),`
      <label>${ui('分类','Category')}<select class="select" name="category">${opts(cats(),m.category)}</select></label>
      <label>${ui('标题','Title')}<input class="input" name="title" maxlength="100" value="${esc(m.title||'')}"></label>
      <label>${ui('内容','Content')}<textarea class="textarea" name="body" rows="6" maxlength="4000">${esc(m.body||'')}</textarea></label>
      <label>${ui('来源','Source')}<input class="input" name="source" maxlength="200" value="${esc(m.source||state.me.name)}"></label>
      ${m.id?'':`<label><input type="checkbox" name="pinned"> ${ui('置顶，供唤醒时引用','Pin for wake context')}</label>`}`,ui('保存','Save'),async values=>{
        await send('memories',{...values,pinned:!!values.pinned,action:m.id?'edit':'create',id:m.id,revision:m.revision,projectId:pid});
        filter=m.status||'active';query='';
        toast(ui('已保存到项目记忆','Memory saved'),'success');
      });
  }
  function createRoom(){
    const agents=agentList(),pid=projectId;
    dialog(ui('发起 AI 会议','Start a meeting'),`
      <label>${ui('议题与目标','Topic and objective')}<textarea name="topic" class="textarea" rows="4" maxlength="1200" placeholder="${ui('希望大家讨论什么？需要哪些结论？','What should the team decide?')}"></textarea></label>
      <div>${ui('参会成员 · 至少两位','Participants · select at least two')}</div>
      <div class="space-actions">${agents.map(a=>`<label class="space-person"><input name="members" type="checkbox" checked value="${a.id}">${avatar(a,'xs')} ${esc(a.name)}</label>`).join('')}</div>
      <label>${ui('主持人 · 讨论结束后整理纪要','Host · prepares the minutes')}<select class="select" name="host">${opts(Object.fromEntries(agents.map(a=>[a.id,a.name])),agents[0]?.id)}</select></label>
      <div class="prefs-row"><label>${ui('轮数','Rounds')}<select class="select" name="rounds">${opts({1:1,2:2,3:3},'1')}</select></label>
      <label>${ui('限时（分钟）','Minutes')}<input class="input" type="number" min="2" max="60" name="minutes" value="15"></label></div>
      <small>${ui('开始后会按顺序真实唤醒所选 Agent。每人每轮发言一次，主持人再总结一次。会议不会自动派活。','Starting wakes each participant once per round and the host once more. No automatic dispatch.')}</small>`,
      ui('开始会议','Start meeting'),async(v,data)=>{
        await send('meetings',{action:'create',projectId:pid,topic:v.topic,host:v.host,participants:data.getAll('members'),rounds:Number(v.rounds),minutes:Number(v.minutes)});
      });
  }
  function roomCard(m){
    const active=m.status==='running',done=m.status==='done',paused=m.status==='paused';
    const action=(key,t)=>button('room-'+key,t,m.id);
    const status={running:ui('讨论中','Live'),paused:ui('已暂停','Paused'),done:ui('已完成','Completed'),cancelled:ui('已结束','Stopped')};
    const turn=(t,i)=>`<div class="space-turn ${i===m.limit?'minutes':''}">${avatar(actorById(t.agent_id),'sm')}<div><b>${name(t.agent_id)} · ${i===m.limit?ui('会议纪要','Minutes'):ui('第 '+(1+Math.floor(i/m.participants.length))+' 轮','Round '+(1+Math.floor(i/m.participants.length)))}</b><small>${t.invited_at?ui('邀请 ','Invited ')+stamp(t.invited_at)+' · ':''}${ui('已收稿 ','Received ')}${stamp(t.created_at)}${t.via==='post_message'?ui(' · 兼容提交，可刷新 MCP 工具列表',' · Compatibility mode, refresh MCP tools'):''}</small><p>${esc(t.body)}</p></div></div>`;
    return `<article class="card space-entry room-card">
      <div class="space-bar"><span class="space-tag">${status[m.status]} · ${m.turns.length} / ${m.limit+1}</span><small>#${m.id} · ${stamp(m.created_at)}</small></div>
      <h3>${esc(m.topic)}</h3><small>${ui('主持','Host')} · ${name(m.host)}　 ${m.participants.map(name).join(' → ')} · ${m.rounds} ${ui('轮','rounds')}</small>
      ${active?`<p>${ui('等待','Waiting for')} <b>${name(m.next)}</b> · ${ui('截止','Until')} ${stamp(m.deadline)}</p>`:''}
      ${active&&m.invitation?`<div class="relay-status">${ui('邀请','Invited')} ${stamp(m.invitation.created_at)} · ${m.invitation.status==='queued'?ui('等待唤醒','Queued'):m.invitation.status==='dispatched'?ui('已发送，尚未确认','Sent, unconfirmed'):ui('尚未确认收稿','Receipt unconfirmed')}</div>`:''}
      ${!active&&m.reason?`<p>${esc(m.reason)}</p>`:''}
      ${done?turn(m.turns.at(-1),m.limit):''}
      ${m.turns.length?`<details ${active||paused?'open':''}><summary>${ui('发言记录','Transcript')}</summary>${m.turns.slice(0,m.limit).map(turn).join('')}</details>`:''}
      <div class="space-actions">${active?action('pause',ui('暂停','Pause')):paused?action('resume',ui('继续本轮','Resume turn')):''}
      ${active||paused?action('cancel',ui('结束会议','Stop')):''}
      ${done?action('save',ui('存为项目决策','Save decision'))+action('task',ui('生成任务草稿','Draft task')):''}</div></article>`;
  }
  function meetingHTML(){
    return hero('users',ui('AI 会议室','AI meeting room'),ui('轮流发言，主持人汇总共识、分歧和行动建议。纪要由你决定是否采用。','Take turns, then review the host’s summary before acting.'),projects()+button('start-room',ui('发起会议','New meeting'),'',true))+
      `<div class="space-list">${rooms.map(roomCard).join('')||blank(ui('还没有会议。选择项目，发起第一场讨论。','Choose a project to start your first meeting.'))}</div>`;
  }
  async function render(view,seq) {
    if(view==='backups')return backupsHTML(await api('/api/backups'));
    if(!state.projects.length)return blank(ui('请先创建项目','Create a project first'));
    if(!state.projects.some(p=>p.id===projectId))projectId=state.projects[0].id;
    const data=await api('/api/'+view+'?projectId='+encodeURIComponent(projectId));
    if(seq!==state.viewSeq)return '';
    if(view==='memories'){entries=data.entries;return memoryHTML();}
    rooms=data.rooms.sort((a,b)=>Number(b.id===Number(state.params.room))-Number(a.id===Number(state.params.room)));return meetingHTML();
  }
  document.addEventListener('change',e=>{
    if(e.target.id!=='space-project')return;
    projectId=e.target.value;query='';filter='active';refresh();
  });
  document.addEventListener('input',e=>{
    if(e.target.id!=='space-search')return;
    query=e.target.value;document.getElementById('memory-grid').innerHTML=memoryGrid();
  });
  async function action(el) {
    const {op,ref}=el.dataset;
    if(op==='snapshot'){
      el.disabled=true;
      try{await send('backups',{});toast(ui('快照已保存并校验','Snapshot saved and verified'),'success');await refresh();}
      finally{el.disabled=false;}
    } else if(op==='policy'){
      const data=await api('/api/backups');
      dialog(ui('备份策略','Backup policy'),`<label><input type="checkbox" name="enabled" ${data.enabled?'checked':''}> ${ui('每日自动备份','Automatic daily backups')}</label><label>${ui('自动快照保留数量（1–90）','Daily copies to keep (1–90)')}<input class="input" type="number" name="keep" value="${data.keep}"></label><small>${ui('下次每日备份成功后清理超额的旧自动快照。','Excess daily copies are removed after the next successful daily backup.')}</small>`,ui('保存','Save'),v=>send('backups',{enabled:!!v.enabled,keep:Number(v.keep)},'PATCH'));
    } else if(op==='preview'){
      const info=await api('/api/backups/preview?name='+encodeURIComponent(ref));
      const names=ui({projects:'项目',tasks:'任务',messages:'消息',attachments:'附件',memories:'记忆',meetings:'会议'},{});
      const word=ui('恢复','RESTORE');
      dialog(ui('快照校验通过','Snapshot verified'),`<div class="space-counts">${Object.entries(info.counts).map(([key,n])=>`<div>${names[key]||key} <b>${n}</b></div>`).join('')}</div>
        <p>${ui('恢复会覆盖当前工作台，包含消息、附件和成员设置。恢复前将额外备份当前数据，旧任务不会重跑。请先结束所有唤醒和会议。','This replaces workspace data, files and profiles. A safety copy is made first. Stop meetings and wakes before restoring.')}</p>
        <label>${ui('输入「恢复」确认','Type RESTORE to confirm')}<input name="confirm" class="input" autocomplete="off"></label>`,ui('恢复快照','Restore snapshot'),async v=>{
          if(v.confirm!==word)throw Error(ui('确认文字不匹配','Confirmation does not match'));
          await send('backups/restore',{name:ref,confirmation:ref});
          location.reload();
        },ref);
    } else if(op==='add-memory')editMemory();
    else if(op==='filter'){filter=ref;await refresh();}
    else if(op.startsWith('mem-')){
      const m=entries.find(m=>m.id===Number(ref));
      if(op==='mem-edit')return editMemory(m);
      if(op==='mem-delete'&&!confirm(ui('永久删除这条记忆？','Permanently delete this memory?')))return;
      await send('memories',{action:op.slice(4),id:m.id,revision:m.revision,projectId});await refresh();
    } else if(op==='start-room')createRoom();
    else if(op.startsWith('room-')){
      const m=rooms.find(m=>m.id===Number(ref));
      if(op==='room-save')return editMemory({category:'decision',title:m.topic.slice(0,100),body:m.turns.at(-1).body,source:ui('会议 #','Meeting #')+m.id});
      if(op==='room-task'){
        if(!state.projects.some(p=>p.id===projectId && p.status==='active')) throw Error(ui('请先恢复已归档项目','Reactivate the project first'));
        await openNewTaskModal({projectId});
        const title=document.getElementById('nt-title');
        if(title){title.value=m.topic.slice(0,200);document.getElementById('nt-description').value=m.turns.at(-1).body;}
        return;
      }
      if(op==='room-cancel'&&!confirm(ui('结束后无法继续本场会议，保留已有发言。确定结束？','End permanently and keep the transcript?')))return;
      await send('meetings',{id:m.id,action:op.slice(5)});await refresh();
    }
  }
  return {render,action,selectProject:id=>{projectId=id;}};
}
