// DSH web bundle. Consume the host React instance and the session's native projection.
window.__ModuleLoader__.load({
  id:'@qinchengwu/dsh-whalebridge',
  meta:()=>({stylesheets:{}}),
  factory:require=>{
    const {createElement:h,useState,useRef,useEffect}=require('react');
    const key='@qinchengwu/dsh-whalebridge',kind='whalebridge',commandId='whalebridge.open';
    const title=()=> '鲸桥 · WhaleBridge';
    const style={padding:12,display:'grid',gap:10,alignContent:'start',height:'100%',overflow:'auto',overflowWrap:'anywhere',fontSize:13};
    const field={padding:'7px 9px',border:'1px solid #81959b70',borderRadius:8,color:'inherit',background:'transparent',minWidth:0};
    const button=(label,onClick,disabled=false)=>h('button',{type:'button',disabled,onClick,style:{...field,cursor:disabled?'default':'pointer',opacity:disabled ? .55 : 1}},label);
    const tint={backlog:'#869aaa',ready:'#4096e3',in_progress:'#db9328',review:'#9864dc',done:'#139a80'};
    const labels={backlog:'待整理',ready:'可开工',in_progress:'进行中',review:'评审中',awaiting_approval:'待验收',done:'已完成'};
    function Board({sessionId,tasks}){
      const [filter,setFilter]=useState('all');
      const [port,setPort]=useState('8790'),secret=useRef(''),[board,setBoard]=useState(null);
      const [status,setStatus]=useState(''),[busy,setBusy]=useState(false);
      const active=useRef(null);
      useEffect(()=>()=>active.current?.abort(),[]);
      async function load(projectId,action){
        if(!secret.current||!/^\d{1,5}$/.test(port)||+port<1||+port>65535)return setStatus('请填写端口和连接码。');
        active.current?.abort();
        const controller=active.current=new AbortController();
        const api=async(query='',body)=>{
          const res=await fetch('http://127.0.0.1:'+port+'/api/dsh'+query,{signal:controller.signal,
            redirect:'error',credentials:'omit',referrerPolicy:'no-referrer',
            headers:{Authorization:'Bearer '+secret.current,...(body?{'Content-Type':'application/json'}:{})},
            method:body?'POST':'GET',body:body?JSON.stringify(body):undefined});
          const data=await res.json();
          if(!res.ok)throw Error(data.error?.message||'请求失败');
          return data;
        };
        setBusy(true);setStatus('');
        try{
          const result=action&&await api('',{...action,sessionId,projectId});
          const params=new URLSearchParams({sessionId});
          if(projectId)params.set('projectId',projectId);
          const data=await api('?'+params);
          if(controller.signal.aborted)return;
          setBoard(data);
          setStatus(result?.created!==undefined?'新增 '+result.created+' · 更新 '+result.updated+' · 保留本地 '+result.retained+' · 跳过 '+result.skipped:
            (result?'已更新关联':data.projects.length?'':'请在鲸桥创建项目。'));
        }catch(e){if(!controller.signal.aborted)setStatus(e instanceof TypeError?'请检查本地端口及鲸桥服务。':e.message);}
        finally{if(active.current===controller)setBusy(false);}
      }
      const visible=board?.tasks.filter(t=>filter==='all'||(filter==='session'?board.links.some(l=>l.taskId===t.id):filter===t.status));
      const cards=visible?.map(task=>{
        const linked=board.links.filter(l=>l.taskId===task.id);
        return h('section',{key:task.id,style:{...field,display:'grid',gap:7,padding:12,borderLeft:'3px solid '+(tint[task.status]||'#789')}},
          h('div',{style:{display:'flex',gap:6,alignItems:'center'}},h('small',null,task.id),
            h('b',{style:{fontSize:11,color:tint[task.status]}},labels[task.status]||task.status),
            h('small',{style:{marginLeft:'auto'}},task.progress+'%')),
          h('div',{style:{height:3,borderRadius:4,background:'#7797ab22'}},h('div',{style:{height:'100%',background:tint[task.status],width:task.progress+'%'}})),
          h('strong',null,task.title),task.branch&&h('code',null,task.branch),
          ...task.evidence.map((c,i)=>h('small',{key:i},c.name+' · '+c.status+' · '+c.sha.slice(0,8))),
          task.mergedSha&&h('small',null,'已合并 '+task.mergedSha.slice(0,8)),
          linked.length?linked.map(l=>h('small',{key:l.id,style:{color:'#239f91'}},
            '本会话'+(l.source?' · '+l.sourceId+' · '+l.source.status:'')+(l.retained?' · 保留本地内容':'')+
            (l.unmapped.length?' · 未映射 '+l.unmapped.join(', '):''))):
            button('关联当前会话',()=>load(board.projectId,{action:'link',taskId:task.id}),busy));
      });
      return h('div',{style},
        h('div',{style:{display:'flex',alignItems:'center',gap:8}},h('b',{style:{fontSize:16}},'项目看板'),
          h('small',{title:sessionId,style:{opacity:.68,marginLeft:'auto'}},'会话 · '+sessionId.slice(-8))),
        !board&&h('form',{style:{display:'grid',gap:8},onSubmit:e=>{e.preventDefault();load();}},
          h('p',null,'在鲸桥的 Agent 页面点击「连接 DSH 侧栏」，复制临时连接码。'),
          h('input',{style:field,value:port,'aria-label':'端口',onChange:e=>setPort(e.target.value)}),
          h('input',{style:field,type:'password',placeholder:'连接码',autoComplete:'off',onChange:e=>{secret.current=e.target.value.trim();}}),
          h('button',{style:field,disabled:busy,type:'submit'},'连接本机看板')),
        status&&h('p',{role:'status'},status),
        board&&h('select',{style:field,'aria-label':'项目',disabled:busy,value:board.projectId||'',onChange:e=>load(e.target.value)},
          ...board.projects.map(p=>h('option',{value:p.id,key:p.id},p.key+' · '+p.name))),
        board&&h('div',{style:{display:'flex',flexWrap:'wrap',gap:6}},
          button('刷新',()=>load(board.projectId),busy),
          button('同步 Agent Teams ('+tasks.length+')',()=>load(board.projectId,{action:'sync',tasks:tasks.map(
            ({id,subject,description,status,blockedBy,writeScopes,ownerName,revision})=>({id,subject,description,status,blockedBy,writeScopes,ownerName,revision}))}),
            busy||!tasks.length||!board.projectId),
          button('断开',()=>{secret.current='';setBoard(null);setStatus('');},busy)),
        board&&h('small',null,'同步到所选项目。已编辑或已派活的任务保留本地内容。'),
        board&&h('div',{style:{display:'flex',gap:5,flexWrap:'wrap'}},...['all','session','backlog','ready','in_progress','review','done'].map(id=>
          h('button',{key:id,onClick:()=>setFilter(id),'aria-pressed':filter===id,style:{...field,fontSize:12,padding:'5px 8px',cursor:'pointer',
            background:filter===id?'#107f76':'transparent',color:filter===id?'white':'inherit'}},id==='all'?'全部 '+board.tasks.length:id==='session'?'本会话':labels[id]))),
        board&&!cards.length&&h('small',null,'暂无任务'),
        ...(cards||[]));
    }
    function Body({sessionId,useProjection}){
      const team=useProjection('agentTeam');
      return h(Board,{key:sessionId,sessionId,tasks:team?.tasks||[]});
    }
    function apply(ctx){
      ctx.effect(()=>ctx.sidebarRightTabs.register({id:key,kind,title,guide:[{id:kind,commandId,order:65,title,
        description:()=> '项目看板、会话关联和独立复验',icon:()=>h('strong',null,'WB')}]}),'whalebridge.tab');
      ctx.effect(()=>ctx.slots.inject('sidebar.right.pane.tab',()=>ctx.slots.register(
        {name:'sidebar.right.pane.tab',key},Body)),'whalebridge.body');
      ctx.effect(()=>ctx.slots.inject('sidebar.right.pane.tab.title',()=>ctx.slots.register(
        {name:'sidebar.right.pane.tab.title',key},title)),'whalebridge.title');
      ctx.effect(()=>ctx.shortcuts.register({id:commandId,label:title,aliases:['whalebridge','鲸桥'],defaults:{},
        regions:['page','editable','terminal'],modals:[],resolve:({target:element})=>{
          const target=ctx.sidebarRight.commandTarget(element);
          if(target===undefined)return {status:'blocked',reason:'请先打开一个会话'};
          return {status:'handled',run:()=>{
            if(!ctx.sidebarRight.isExpanded())ctx.sidebarRight.toggleExpanded();
            ctx.sidebarRight.openTabFromTarget(kind,target);
          }};
        }}),'whalebridge.open');
    }
    return {inject:['slots','sidebarRightTabs','sidebarRight','shortcuts'],apply};
  }
});
