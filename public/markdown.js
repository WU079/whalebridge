// Small, dependency-free Markdown renderer that escapes all input first. Safe for agent-authored messages.
export function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function escapeRegExp(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

const DEFAULT_HANDLES = [
  { handle: '@DSH', human: false },
  { handle: '@Codex', human: false },
  { handle: '@Antigravity', human: false },
  { handle: '@用户', human: true },
];

export function renderInline(raw, handles = DEFAULT_HANDLES) {
  let text = escapeHtml(raw);
  const tokens = [];
  const stash = (html) => {
    tokens.push(html);
    return `\u0001${tokens.length - 1}\u0002`;
  };
  // inline code first so nothing inside it gets decorated
  text = text.replace(/`([^`\n]+)`/g, (_, code) => stash(`<code class="md-inline">${code}</code>`));
  // safe links only
  text = text.replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, (_, label, url) => stash(`<a href="${url}" target="_blank" rel="noopener noreferrer">${label}</a>`));
  // bold + strikethrough
  text = text.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
  text = text.replace(/~~([^~]+)~~/g, '<del>$1</del>');
  // @mentions
  const sorted = [...handles].sort((a, b) => b.handle.length - a.handle.length);
  for (const h of sorted) {
    const handle = escapeHtml(h.handle);
    if (!handle) continue;
    const re = new RegExp(escapeRegExp(handle), 'g');
    text = text.replace(re, () => stash(`<span class="mention${h.human ? ' mention-human' : ''}">${handle}</span>`));
  }
  // task references like WB-12 or QLB-3
  text = text.replace(/(^|[^\w-])([A-Z][A-Z0-9]{1,5}-\d{1,5})\b/g, (_, pre, id) => `${pre}${stash(`<button type="button" class="task-ref" data-action="open-task" data-task-id="${id}">${id}</button>`)}`);
  // restore placeholders (repeat in case one placeholder sat inside another, though we avoid that)
  for (let pass = 0; pass < 2; pass++) {
    text = text.replace(/\u0001(\d+)\u0002/g, (_, i) => tokens[Number(i)] ?? '');
  }
  return text;
}

function splitBlocks(text) {
  const lines = String(text ?? '').replace(/\r\n?/g, '\n').split('\n');
  const blocks = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (/^```/.test(line.trim())) {
      const lang = line.trim().slice(3).trim();
      const code = [];
      i++;
      while (i < lines.length && !/^```/.test(lines[i].trim())) { code.push(lines[i]); i++; }
      i++;
      blocks.push({ type: 'code', lang, text: code.join('\n') });
      continue;
    }
    if (!line.trim()) { i++; continue; }
    const heading = /^(#{1,4})\s+(.*)$/.exec(line);
    if (heading) { blocks.push({ type: 'heading', level: heading[1].length, text: heading[2] }); i++; continue; }
    if (/^\s*>\s?/.test(line)) {
      const buf = [];
      while (i < lines.length && /^\s*>\s?/.test(lines[i])) { buf.push(lines[i].replace(/^\s*>\s?/, '')); i++; }
      blocks.push({ type: 'quote', text: buf.join('\n') });
      continue;
    }
    if (/^(-{3,}|\*{3,}|_{3,})\s*$/.test(line.trim())) { blocks.push({ type: 'hr' }); i++; continue; }
    const check = /^\s*[-*]\s+\[([ xX])\]\s+(.*)$/.exec(line);
    if (check) {
      const items = [];
      while (i < lines.length) {
        const m = /^\s*[-*]\s+\[([ xX])\]\s+(.*)$/.exec(lines[i]);
        if (!m) break;
        items.push({ done: m[1].toLowerCase() === 'x', text: m[2] });
        i++;
      }
      blocks.push({ type: 'checks', items });
      continue;
    }
    if (/^\s*[-*]\s+/.test(line)) {
      const items = [];
      while (i < lines.length) {
        const m = /^\s*[-*]\s+(.*)$/.exec(lines[i]);
        if (!m || /^\s*[-*]\s+\[[ xX]\]\s+/.test(lines[i])) break;
        items.push(m[1]);
        i++;
      }
      blocks.push({ type: 'ul', items });
      continue;
    }
    if (/^\s*\d+[.)]\s+/.test(line)) {
      const items = [];
      while (i < lines.length) {
        const m = /^\s*\d+[.)]\s+(.*)$/.exec(lines[i]);
        if (!m) break;
        items.push(m[1]);
        i++;
      }
      blocks.push({ type: 'ol', items });
      continue;
    }
    const buf = [];
    while (i < lines.length && lines[i].trim() && !/^(#{1,4})\s+|^```|^\s*>\s?|^\s*[-*]\s+|^\s*\d+[.)]\s+|^(-{3,}|\*{3,}|_{3,})\s*$/.test(lines[i])) {
      buf.push(lines[i]);
      i++;
    }
    if (buf.length === 0) { buf.push(lines[i]); i++; }
    blocks.push({ type: 'p', text: buf.join('\n') });
  }
  return blocks;
}

export function renderMarkdown(raw, handles = DEFAULT_HANDLES) {
  const input = String(raw ?? '');
  if (!input.trim()) return '<p class="md-empty">—</p>';
  const blocks = splitBlocks(input);
  const out = blocks.map((b) => {
    switch (b.type) {
      case 'code': {
        const langAttr = b.lang ? ` data-lang="${escapeHtml(b.lang)}"` : '';
        return `<pre class="md-code"${langAttr}><code>${escapeHtml(b.text)}</code></pre>`;
      }
      case 'heading': {
        const lvl = Math.min(6, b.level + 2);
        return `<h${lvl} class="md-h">${renderInline(b.text, handles)}</h${lvl}>`;
      }
      case 'quote':
        return `<blockquote class="md-quote">${renderInline(b.text, handles).replace(/\n/g, '<br>')}</blockquote>`;
      case 'hr': return '<hr class="md-hr">';
      case 'checks':
        return `<ul class="md-checks">${b.items.map((it) => `<li class="md-check${it.done ? ' done' : ''}"><span class="md-box">${it.done ? '<svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3.2" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12.5l4.2 4L19 7"/></svg>' : ''}</span><span>${renderInline(it.text, handles)}</span></li>`).join('')}</ul>`;
      case 'ul':
        return `<ul>${b.items.map((it) => `<li>${renderInline(it, handles)}</li>`).join('')}</ul>`;
      case 'ol':
        return `<ol>${b.items.map((it) => `<li>${renderInline(it, handles)}</li>`).join('')}</ol>`;
      case 'p':
      default:
        return `<p>${renderInline(b.text, handles).replace(/\n/g, '<br>')}</p>`;
    }
  }).join('');
  return `<div class="md">${out}</div>`;
}
