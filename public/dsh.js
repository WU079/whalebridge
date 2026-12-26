import {escapeHtml as esc} from './markdown.js';

export function dshCard(task,ui){
  const links=(task.dshLinks||[]).map(l=>`
    <div class="crew-use">
      <b>${esc(l.sessionId)} ${l.sourceId?' · '+esc(l.sourceId):''}</b>
      <small>${l.source?esc([l.source.status,l.source.ownerName,'v'+l.source.revision].filter(Boolean).join(' · ')):''}
      ${l.retained?ui('保留本地修改','Local edits kept'):''}
      ${l.unmapped.length?ui('未映射写域 ','Unmapped paths ')+esc(l.unmapped.join(', ')):''}</small>
      <button type="button" class="btn btn-sm btn-ghost" data-action="dsh-link" data-op="unlink" data-link="${l.id}" data-id="${esc(task.id)}">${ui('解除','Unlink')}</button>
    </div>`).join('');
  return `<section class="crew-snapshot">
    <div class="section-head"><b>${ui('DSH 会话','DSH sessions')}</b>
      <button type="button" class="btn btn-sm" data-action="dsh-link" data-id="${esc(task.id)}">${ui('关联会话','Link session')}</button></div>
    ${links}</section>`;
}
export async function dshLink(el,{ui,api,openModal,closeModal,wireModalForm,refreshAll,toast}){
  const {id:taskId,op,link}=el.dataset;
  const update=async body=>{
    await api('/api/dsh',{method:'POST',body:{...body,taskId}});
    closeModal();
    await refreshAll();
  };
  if(op==='unlink'){
    if(confirm(ui('解除关联后会保留鲸桥任务。再次导入可能新建任务，继续吗？','Keep this task and unlink it? Importing again may create another task.')))
      await update({action:op,id:Number(link)});
    return;
  }
  if(op==='key'){
    const modal=openModal({title:ui('连接 DSH 侧栏','Connect DSH'),subtitle:ui('仅在本机鲸桥标签页使用。连接码可查看看板、关联和同步任务，8 小时后或重启时失效。','For the local WhaleBridge tab only. Board access, linking and sync expire after 8 hours or restart.'),
      body:`<div class="form-error"></div><p>${ui('端口','Port')} ${location.port} · ${ui('重新生成会断开之前的连接。','Generating a code disconnects existing clients.')}</p>
      <input readonly type="password" class="input" id="sidebar-key" autocomplete="off" hidden>`,
      footer:`<button type="submit" class="btn btn-ghost" value="revoke">${ui('撤销','Revoke')}</button>
        <button type="submit" class="btn btn-primary" value="issue">${ui('生成并复制','Generate & copy')}</button>`});
    const form=modal.querySelector('form');
    form.addEventListener('submit',e=>{form.dataset.op=e.submitter?.value;});
    wireModalForm(form,async()=>{
      const {key}=await api('/api/dsh-key',{method:'POST',body:{revoke:form.dataset.op==='revoke'}});
      if(!key){closeModal();return toast(ui('已撤销','Revoked'),'success');}
      try{await navigator.clipboard.writeText(key);closeModal();toast(ui('已复制连接码','Code copied'),'success');}
      catch{const input=form.querySelector('input');input.value=key;input.hidden=false;input.select();toast(ui('请手动复制所选内容','Copy the selected code manually'));}
    });
    return;
  }
  const modal=openModal({title:ui('关联 DSH 会话','Link DSH session'),body:`<div class="form-error"></div>
    <label for="dsh-session">${ui('会话 ID','Session ID')}</label><input class="input" id="dsh-session" maxlength="180" autocomplete="off">`,
    footer:`<button type="submit" class="btn btn-primary">${ui('关联','Link')}</button>`});
  wireModalForm(modal.querySelector('form'),form=>update({action:'link',sessionId:form.querySelector('#dsh-session').value.trim()}));
}
