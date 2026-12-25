import { HubError } from './errors.mjs';

const MAX_BYTES = 10 * 1024 * 1024;

function mediaType(data) {
  const head = data.subarray(0,12).toString('hex');
  if (head.startsWith('89504e470d0a1a0a')) return 'image/png';
  if (head.startsWith('ffd8ff')) return 'image/jpeg';
  if (/^52494646.{8}57454250/.test(head)) return 'image/webp';
  if (/^474946383[79]61/.test(head)) return 'image/gif';
  return 'application/octet-stream';
}

export function decodeFiles(items = []) {
  if (!Array.isArray(items) || items.length > 5) throw new HubError('每条消息最多 5 个附件');
  let total = 0;
  return items.map(f => {
    if (typeof f?.name !== 'string' || !f.name.trim() || f.name.length > 180 ||
        /[\\/\x00-\x1f:\u202a-\u202e\u2066-\u2069]/u.test(f.name)) throw new HubError('附件名无效');
    if (typeof f.data !== 'string' || !f.data || f.data.length > 14_000_000) throw new HubError('附件为空或超过限制');
    const data = Buffer.from(f.data,'base64');
    if (!data.length || data.toString('base64') !== f.data) throw new HubError('附件编码无效');
    total += data.length;
    if (total > MAX_BYTES) throw new HubError('附件合计不能超过 10 MiB',413);
    return {name:f.name.trim(),mime:mediaType(data),data};
  });
}

export function attachmentStore(db) {
  const list = db.prepare('SELECT id,name,mime,length(data) AS size FROM attachments WHERE message_id=? ORDER BY id');
  const insert = db.prepare('INSERT INTO attachments(message_id,name,mime,data) VALUES(?,?,?,?)');
  function read(id) {
    if (!Number.isSafeInteger(id)) throw new HubError('附件编号无效');
    const file = db.prepare('SELECT id,name,mime,data FROM attachments WHERE id=?').get(id);
    if (!file) throw new HubError('找不到附件',404);
    return file;
  }
  function readTool({id,format='auto',offset=0}) {
    const file = read(id);
    const buf = Buffer.from(file.data);
    if (!Number.isSafeInteger(offset) || offset < 0 || offset >= buf.length) throw new HubError('附件偏移量无效');
    if (format==='auto' && file.mime.startsWith('image/') && offset===0)
      return {type:'image',mimeType:file.mime,data:buf.toString('base64')};
    let end = Math.min(offset+24576,buf.length);
    const encoding = format==='base64' ? 'base64' : 'utf8';
    if (encoding==='utf8') while (end>offset && end<buf.length && (buf[end]&192)===128) end--;
    if (end===offset) throw new HubError('二进制文件请指定 base64');
    return {id,name:file.name,size:buf.length,encoding,nextOffset:end<buf.length?end:null,
      data:buf.subarray(offset,end).toString(encoding)};
  }
  return {read,readTool,list:id=>list.all(id),save:(id,files)=>{
    for (const f of files) insert.run(id,f.name,f.mime,f.data);
  }};
}
