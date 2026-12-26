import {escapeHtml as esc} from './markdown.js';
import {icon} from './icons.js';

export function teamViews({state,ui,api,agentList,actorById,avatar,agentOptions,workflowName,
  openModal,closeModal,wireModalForm,toast,renderView}) {
  let current, group='agent';
  const number=n=>Number(n).toLocaleString(state.lang==='zh'?'zh-CN':'en-US');
  const name=id=>esc(actorById(id)?.name||id);
  const toolName=mode=>({
    'workspace-write':ui('工作区读写','Workspace write'),
    'read-only':ui('只读','Read only'),
    host:ui('宿主默认','Host default')
  })[mode]||ui('宿主默认','Host default');
  const button=(op,title,id='',primary=false)=>`<button type="button" class="btn btn-sm ${primary?'btn-primary':'btn-ghost'}"
    data-action="team" data-op="${op}" data-id="${esc(id)}">${title}</button>`;

  function roster(team) {
    const member=(role,id)=>{
      const config=team.agents?.[id] || {};
      return `<div class="crew-member">
        ${avatar(actorById(id),'sm')}
        <div><b>${name(id)}</b><span class="crew-role">${role}</span>
          <small>${esc(config.model||ui('默认模型','Default model'))} · ${toolName(config.tools)}</small></div>
      </div>`;
    };
    return `<div class="crew-roster">${member(ui('执行','Implement'),team.assignee)}
      ${team.reviewer?member(ui('评审','Review'),team.reviewer):''}</div>`;
  }

  function templateCard(team) {
    return `<article class="crew-template">
      <header><b>${esc(team.name)}</b><small>${esc(workflowName(team))} · v${esc(team.revision)}</small></header>
      ${roster(team)}
      <footer>${button('edit',icon('edit',13)+ui('编辑','Edit'),team.id)}
        ${button('copy',ui('另存为','Duplicate'),team.id)}
        ${button('delete',ui('删除','Delete'),team.id)}</footer>
    </article>`;
  }

  function score(row) {
    const agent=group==='agent'?actorById(row.agentId):null;
    const pct=row.reviewed?Math.round(row.firstPass/row.reviewed*1000)/10:null;
    const cost=row.priced?'¥'+row.costCny.toLocaleString('zh-CN',{minimumFractionDigits:2,maximumFractionDigits:6}):'—';
    const total=row.metered?number(row.tokensIn+row.tokensOut):'—';
    return `<article class="crew-result">
      <header>${agent?avatar(agent,'sm'):icon('users',16)} <b>${agent?name(agent.id):esc(row.name)}</b>${row.deleted?`<small>${ui('已删除','Deleted')}</small>`:''}</header>
      <div class="crew-stats">
        <span>${ui('已派活','Assigned')} <b>${number(row.assigned)}</b></span>
        <span>${ui('已提交','Submitted')} <b>${number(row.submitted)}</b></span>
        <span>${ui('验收通过','Accepted')} <b>${number(row.accepted)}</b></span>
      </div>
      <div class="crew-rate"><b>${pct===null?'—':pct+'%'}</b>
        ${ui('一次通过率','First-pass rate')} <span>${number(row.firstPass)} / ${number(row.reviewed)}</span></div>
      <div class="progress mint"><i style="width:${pct??0}%"></i></div>
      <div class="crew-rate"><b>${total}</b> tokens</div>
      <div class="crew-rate">${ui('预估费用','Est. cost')} <b>${cost}</b></div>
      <small>${row.metered?ui('输入 ','In ')+number(row.tokensIn)+ui(' · 输出 ',' · Out ')+number(row.tokensOut)+
        ui(' · 有记录的运行 ',' · Metered runs ')+number(row.metered):ui('尚未收到用量','No usage data yet')}</small>
    </article>`;
  }

  function panel(data) {
    current=data;
    if(!data) return '';
    const scores=group==='agent'?data.scores:data.teamScores;
    const toggle=(key,label)=>`<button type="button" data-action="team" data-op="scores" data-id="${key}"
      aria-pressed="${key===group}" class="tab ${key===group?'active':''}">${label}</button>`;
    return `<section class="card card-pad crew-panel">
      <div class="section-head"><h2 class="section-title">${icon('users',17)}${ui('团队模板','Team templates')}<span class="count">${data.teams.length}</span></h2>
      <button type="button" class="btn btn-sm" data-action="dsh-link" data-op="key">${ui('连接 DSH 侧栏','Connect DSH')}</button>
      ${button('new',icon('plus',14)+ui('新建模板','New template'),'',true)}</div>
      ${data.teams.length?`<div class="crew-list">${data.teams.map(templateCard).join('')}</div>`:
        `<p>${ui('保存常用的执行人、评审人和模型配置，在任务派活时一键套用。','Save roles, models and tool settings to reuse at dispatch.')}</p>`}
      <div class="section-head crew-score-head"><h2 class="section-title">${icon('activity',17)}${ui('用量与质量记分卡','Usage & quality')}</h2>
        <div class="tabs">${toggle('agent',ui('按成员','Agents'))}${toggle('team',ui('按模板','Templates'))}</div></div>
      <div class="crew-scores">${scores.map(score).join('')}</div>
      ${!scores.length?`<p>${ui('用模板派活后，这里会显示各队伍的结果。','Dispatch with a template to compare teams here.')}</p>`:''}
      <p class="crew-hint">${ui('一次通过率按首次同行评审通过的运行数计算，排除未评审和快速交付。用量仅汇总有记录的步骤。预估费用只含已填单价的部分，不折算缓存或套餐优惠。',
        'First-pass rate counts runs that passed the first peer review, excluding direct and unreviewed runs. Usage includes recorded steps only. Estimates use saved rates and exclude unpriced steps and discounts.')}</p>
    </section>`;
  }

  async function save(payload) {
    await api('/api/teams',{method:'POST',body:payload});
    closeModal();
    toast(payload.action==='delete'?ui('模板已删除','Template deleted'):ui('模板已保存','Template saved'),'success');
    await renderView({silent:true,keepScroll:true});
  }

  function edit(team,copy=false) {
    const agents=agentList();
    const assignee=team?.assignee||agents[0].id;
    const member=agent=>{
      const id=agent.id,config=team?.agents?.[id];
      const rt=(state.runtimes||[]).find(r=>r.id===(agent.runtime||id));
      const modes=rt?.toolModes?.length?rt.toolModes:['host'];
      const options=modes.map(mode=>`<option value="${mode}" ${mode===config?.tools?'selected':''}>${toolName(mode)}</option>`).join('');
      return `<div class="crew-agent">
        <div class="crew-identity">${avatar(agent,'sm')}<div><b>${name(id)}</b><small>${esc(agent.handle)}</small></div></div>
        <div class="field"><label for="model-${id}">${ui('模型 ID','Model ID')}</label>
          <input class="input" id="model-${id}" value="${esc(config?.model||'')}" maxlength="120" autocomplete="off" spellcheck="false"
            placeholder="${ui('沿用默认模型','Default model')}"></div>
        <div class="field"><label for="tools-${id}">${ui('工具权限','Tool access')}</label>
          <select class="select" id="tools-${id}" ${modes.length===1?'disabled':''}>${options}</select></div>
        ${rt?.usage===false?'':`<div class="crew-cost"><small>${ui('可选单价 · 元 / 百万 tokens','Optional CNY / 1M tokens')}</small>
          ${['input','output'].map((k,i)=>`<label>${i?ui('输出','Out'):ui('输入','In')}
            <input class="input" id="rate-${k}-${id}" type="number" min="0" step="any" value="${esc(String(config?.rates?.[k]??''))}"></label>`).join('')}</div>`}
      </div>`;
    };
    const title=team&&!copy?ui('编辑团队模板','Edit team template'):ui('新建团队模板','New team template');
    const workflows=state.workflows.map(w=>`<option value="${esc(w.id)}" ${w.id===(team?.workflowId||'standard')?'selected':''}>${esc(workflowName(w))}</option>`).join('');
    const body=`<div class="form-error" role="alert"></div>
      <div class="field"><label for="crew-name">${ui('模板名称','Template name')}</label>
        <input id="crew-name" class="input" maxlength="60" autocomplete="off" placeholder="${ui('例如，接口修复与复验','e.g. API fixes and review')}"
        value="${esc((team?.name||'')+(copy?ui(' 副本',' copy'):''))}"></div>
      <div class="form-row-3">
        <div class="field"><label for="crew-flow">${ui('交付流程','Workflow')}</label><select class="select" id="crew-flow">${workflows}</select></div>
        <div class="field"><label for="crew-owner">${ui('执行人','Assignee')}</label><select class="select" id="crew-owner">${agentOptions(assignee)}</select></div>
        <div class="field" id="crew-review-field"><label for="crew-review">${ui('评审人','Reviewer')}</label><select class="select" id="crew-review"></select></div>
      </div>
      <p class="crew-hint">${ui('模型名称需由对应客户端支持。宿主默认沿用现有工具权限；只支持 host 的运行时（如 Antigravity 桌面端）由客户端自己管控。',
        'Use model IDs supported by each client. Host default keeps the existing permissions; runtimes with only host mode (such as Antigravity desktop) manage access in their own client.')}</p>
      ${agents.map(member).join('')}`;
    const footer=`<button type="button" class="btn btn-ghost" data-action="close-modal">${ui('取消','Cancel')}</button>
      <button class="btn btn-primary" type="submit">${ui('保存模板','Save template')}</button>`;
    const modal=openModal({title,body,footer,width:'720px'});
    const get=id=>modal.querySelector('#'+id);
    const owner=get('crew-owner'),review=get('crew-review'),flow=get('crew-flow');
    function sync(){
      const selected=review.value||team?.reviewer;
      review.innerHTML=agentOptions(selected,{excludeId:owner.value});
      review.disabled=flow.value==='direct';
      get('crew-review-field').hidden=review.disabled;
    }
    owner.addEventListener('change',sync);
    flow.addEventListener('change',sync);
    sync();
    wireModalForm(get('modal-form'),async()=>{
      const name=get('crew-name').value.trim();
      if(!name)throw Error(ui('请输入模板名称','Enter a template name'));
      const configs=Object.fromEntries(agents.map(({id})=>{
        const model=get('model-'+id).value.trim();
        if(model&&!/^[A-Za-z0-9][A-Za-z0-9._:/-]*$/.test(model))throw Error(ui('请检查模型 ID','Check the model ID')+' · '+id);
        const input=get('rate-input-'+id),output=get('rate-output-'+id);
        let rates;
        if(input&&(input.value||output.value||input.validity.badInput||output.validity.badInput)){
          if(!input.value||!output.value||!input.validity.valid||!output.validity.valid)
            throw Error(ui('请同时填写两项非负单价','Enter both non-negative rates'));
          rates={input:Number(input.value),output:Number(output.value)};
        }
        return [id,{model,tools:get('tools-'+id).value,rates}];
      }));
      await save({action:'save',name,assignee:owner.value,reviewer:review.disabled?null:review.value,
        workflowId:flow.value,agents:configs,...(team&&!copy?{id:team.id,revision:team.revision}:{})});
    });
  }

  async function action(el) {
    const {op,id}=el.dataset;
    if(op==='scores'){
      group=id;
      return renderView({silent:true,keepScroll:true});
    }
    if(op==='new')return edit();
    const team=current?.teams.find(t=>String(t.id)===id);
    if(!team)throw Error(ui('模板已更新，请刷新','Refresh the template list'));
    if(op==='delete'){
      if(confirm(ui('删除模板「','Delete template “')+team.name+ui('」？历史运行仍保留派活时的配置。','”? Previous runs keep their original settings.')))
        await save({action:'delete',id:team.id,revision:team.revision});
    }else edit(team,op==='copy');
  }

  function selector(teams,workflows){
    if(!teams.length)return '';
    const options=teams.map(team=>{
      const allowed=workflows.some(w=>w.id===team.workflowId);
      return `<option value="${esc(team.id)}" ${allowed?'':'disabled'}>${esc(team.name)}${allowed?'':ui(' · 本任务需复验',' · Review required')}</option>`;
    });
    return `<div class="field"><label for="dispatch-team">${ui('团队模板','Team template')}</label>
      <select id="dispatch-team" class="select"><option value="">${ui('手动配置','Manual setup')}</option>${options.join('')}</select>
      <div id="dispatch-roster"></div></div>`;
  }

  function bindDispatch(form,teams,sync) {
    const selector=form.querySelector('#dispatch-team');
    if(!selector)return ()=>({});
    const owner=form.querySelector('#dispatch-assignee'),review=form.querySelector('#dispatch-reviewer'),flow=form.querySelector('#dispatch-workflow');
    let active=null,manual;
    selector.addEventListener('change',()=>{
      if(!active) manual={assignee:owner.value,workflowId:flow.value,reviewer:review.value};
      active=teams.find(t=>String(t.id)===selector.value);
      const chosen=active||manual;
      owner.value=chosen.assignee;
      flow.value=chosen.workflowId;
      sync();
      if(chosen.reviewer)review.value=chosen.reviewer;
      owner.disabled=flow.disabled=Boolean(active);
      review.disabled=Boolean(active)||flow.value==='direct';
      form.querySelector('#dispatch-roster').innerHTML=active?roster(active):'';
    });
    return ()=>active?{teamId:active.id,teamRevision:active.revision}:{};
  }

  function snapshot(run) {
    const team=run.team;
    const rows=(run.usage||[]).map(r=>`<div class="crew-use">
      <b>${name(r.agentId)} · #${esc(r.stepId)}</b>
      <small>${r.source==='cli'?ui('客户端采集','CLI'):ui('上报','Reported')} · ${esc(r.model||ui('模型未知','Unknown model'))}</small>
      <span>${ui('输入 ','In ')}${number(r.tokensIn)} · ${ui('输出 ','Out ')}${number(r.tokensOut)}</span></div>`).join('');
    if(!team&&!rows)return '';
    return `<section class="crew-snapshot">
      ${team?`<b>${ui('派活模板','Dispatched with')} · ${esc(team.name)} · v${esc(team.revision)}</b>${roster(team)}`:''}
      ${rows?`<small>${ui('步骤用量 · 仅含有记录的步骤','Token usage · recorded steps only')}</small>${rows}`:''}
    </section>`;
  }

  return {panel,action,selector,bindDispatch,snapshot};
}
