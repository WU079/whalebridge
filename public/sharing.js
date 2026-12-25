import {escapeHtml as esc} from './markdown.js';

const selections = new Map();
let ctx;
const label = (zh,en)=>ctx.ui(zh,en);
const size = n=>n<1024 ? n+' B' : n<1048576 ? Math.ceil(n/1024)+' KiB' : (n/1048576).toFixed(1)+' MiB';

export function filesHTML(m) {
  if (!m.attachments?.length) return '';
  return `<div class="shared-files">${m.attachments.map(f=>`<button type="button" class="shared-file" data-download="${f.id}" data-name="${esc(f.name)}">
    ${f.mime.startsWith('image/') ? `<img data-preview="${f.id}" alt="${esc(f.name)}">` : ''}
    <span>↓ ${esc(f.name)} · ${size(f.size)}</span></button>`).join('')}</div>`;
}
export function pickerHTML(target) {
  return `<label class="pick-file" title="${label('最多 5 个文件，共 10 MiB','5 files, 10 MiB total')}">＋ ${label('附件','Attach')}<input type="file" data-pick="${target}" multiple></label>`;
}
export function selectionHTML(key) {
  return (selections.get(key)||[]).map((f,i)=>`<button type="button" class="selected-file" data-remove-file="${i}" title="${label('移除','Remove')}">${esc(f.name)} · ${size(f.size)} ×</button>`).join('');
}
function selected(ta,add=[],remove=null) {
  const key=ctx.key(ta.id);
  const files=[...(selections.get(key)||[]),...add];
  if (remove!==null) files.splice(remove,1);
  if (files.length>5 || files.some(f=>!f.size) || files.reduce((s,f)=>s+f.size,0)>10*1024*1024)
    return ctx.toast(label('请选择非空文件，最多 5 个，合计 10 MiB','Up to 5 nonempty files, 10 MiB total'),'error');
  selections.set(key,files);
  ta.closest('.composer').querySelector('.selected-files').innerHTML=selectionHTML(key);
}
export function pendingFiles(key) { return selections.get(key)||[]; }
export function clearSent(key,files,ta) {
  if (selections.get(key)!==files) return;
  selections.delete(key);
  if (ta.isConnected) ta.closest('.composer').querySelector('.selected-files').replaceChildren();
}
export function encodeFiles(files) {
  return Promise.all(files.map(f=>new Promise((resolve,reject)=>{
    const reader=new FileReader();
    reader.onerror=()=>reject(reader.error);
    reader.onload=()=>resolve({name:f.name,data:reader.result.split(',')[1]});
    reader.readAsDataURL(f);
  })));
}
async function fetchBlob(id) {
  const res=await fetch('/api/attachments/'+id,{headers:{authorization:'Bearer '+ctx.token()}});
  if (!res.ok) throw Error(label('读取附件失败','Could not load attachment'));
  return res.blob();
}
export function initSharing(options) {
  ctx=options;
  document.addEventListener('change',e=>{
    if (!e.target.matches('input[data-pick]')) return;
    selected(document.getElementById(e.target.dataset.pick),e.target.files);
    e.target.value='';
  });
  document.addEventListener('paste',e=>{
    if (e.target.matches('.composer textarea') && e.clipboardData.files.length) {
      e.preventDefault(); selected(e.target,e.clipboardData.files);
    }
  });
  document.addEventListener('dragover',e=>{
    if (e.target.closest('.composer') && e.dataTransfer.types.includes('Files')) e.preventDefault();
  });
  document.addEventListener('drop',e=>{
    const box=e.target.closest('.composer');
    if (box && e.dataTransfer.files.length) { e.preventDefault(); selected(box.querySelector('textarea'),e.dataTransfer.files); }
  });
  document.addEventListener('click',async e=>{
    const remove=e.target.closest('[data-remove-file]');
    if (remove) selected(remove.closest('.composer').querySelector('textarea'),[],Number(remove.dataset.removeFile));
    const btn=e.target.closest('[data-download]');
    if (!btn) return;
    try {
      const a=document.createElement('a');
      a.href=URL.createObjectURL(await fetchBlob(btn.dataset.download));
      a.download=btn.dataset.name;
      a.click();
      setTimeout(()=>URL.revokeObjectURL(a.href),30000);
    } catch (err) {ctx.toast(err.message,'error');}
  });
  const observer=new IntersectionObserver(entries=>{
    for (const {target:img,isIntersecting} of entries) if (isIntersecting) {
      observer.unobserve(img);
      fetchBlob(img.dataset.preview).then(blob=>{
        if (!img.isConnected) return;
        const url=URL.createObjectURL(blob);
        img.onload=img.onerror=()=>URL.revokeObjectURL(url);
        img.src=url;
      }).catch(()=>img.remove());
    }
  });
  function scan(node,add) {
    if (node.nodeType!==1) return;
    for (const img of node.matches('img[data-preview]')?[node]:node.querySelectorAll('img[data-preview]'))
      if (add) observer.observe(img); else observer.unobserve(img);
  }
  new MutationObserver(records=>{
    for (const r of records) {
      for (const n of r.removedNodes) scan(n,false);
      for (const n of r.addedNodes) scan(n,true);
    }
  }).observe(document.body,{childList:true,subtree:true});
}
const notifyKey='wb-notifications';
export function notificationMode() {
  try { return localStorage.getItem(notifyKey)||'off'; } catch {return 'off';}
}
export async function enableNotifications(mode) {
  if (mode!=='off' && (!('Notification' in window) || await Notification.requestPermission()!=='granted'))
    throw Error(label('浏览器未允许桌面通知，可在网站权限中开启。','Allow notifications in browser site permissions.'));
  localStorage.setItem(notifyKey,mode);
}
export function notify(m) {
  const mode=notificationMode();
  if (mode==='off'||!('Notification' in window)||Notification.permission!=='granted'||m.authorId==='human') return;
  const attention=m.mentions?.includes('human');
  if (!attention && (mode!=='all'||m.kind==='system')) return;
  if (!document.hidden && document.hasFocus() && ctx.visible(m)) return;
  try {
    const n=new Notification('鲸桥 · '+ctx.title(m.channel),{
      body:(m.author?.name||m.authorId)+' · '+(attention?label('有消息需要你查看','Needs your attention'):label('发来新消息','New message')),
      tag:'wb-'+m.id,icon:'/favicon.ico'
    });
    n.onclick=()=>{window.focus();n.close();ctx.open(m);};
  } catch { /* Some mobile browsers only support service worker notifications. */ }
}
