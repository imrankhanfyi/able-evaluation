// Minimal markdown → HTML, shared by build-docx.mjs and build-crib-html.mjs. Handles headings,
// paragraphs, bold/italic/code, fenced code, tables, lists (with continuation lines),
// blockquotes and rules. Nothing else; the packet uses nothing else.
export const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
export const inline = (s) =>
  esc(s)
    .replace(/\*\*(.+?)\*\*/g, '<b>$1</b>')
    .replace(/\*(.+?)\*/g, '<i>$1</i>')
    .replace(/`(.+?)`/g, '<code>$1</code>');

export function mdToHtmlBody(md) {
  const out = [];
  const lines = md.split('\n');
  let i = 0;
  let para = [];
  const flush = () => { if (para.length) { out.push(`<p>${inline(para.join(' '))}</p>`); para = []; } };
  while (i < lines.length) {
    const l = lines[i];
    if (/^```/.test(l)) { flush(); const buf = []; i++; while (i < lines.length && !/^```/.test(lines[i])) buf.push(lines[i++]); i++; out.push(`<pre>${esc(buf.join('\n'))}</pre>`); continue; }
    const h = /^(#{1,6})\s+(.*)/.exec(l);
    if (h) { flush(); out.push(`<h${h[1].length}>${inline(h[2])}</h${h[1].length}>`); i++; continue; }
    if (/^\|/.test(l)) { flush(); const rows = []; while (i < lines.length && /^\|/.test(lines[i])) rows.push(lines[i++]);
      const cells = (r) => r.replace(/^\||\|$/g, '').split('|').map((c) => inline(c.trim()));
      const body = rows.filter((r) => !/^\|\s*-+/.test(r));
      out.push('<table>' + body.map((r, k) => `<tr>${cells(r).map((c) => (k === 0 ? `<th>${c}</th>` : `<td>${c}</td>`)).join('')}</tr>`).join('') + '</table>'); continue; }
    if (/^\s*[-*]\s+/.test(l) || /^\s*\d+\.\s+/.test(l)) { flush(); const items = [];
      const marker = (s) => /^\s*[-*]\s+/.test(s) || /^\s*\d+\.\s+/.test(s);
      while (i < lines.length && (marker(lines[i]) || /^\s{2,}\S/.test(lines[i]))) {
        if (marker(lines[i])) items.push({ indent: /^\s*/.exec(lines[i])[0].length, ordered: /^\s*\d+\./.test(lines[i]), text: lines[i].replace(/^\s*([-*]|\d+\.)\s+/, '') });
        else items[items.length - 1].text += ' ' + lines[i].trim(); i++; }
      // nested lists: an item indented deeper than the list's first item starts a child list
      const render = (start, base) => { const tag = items[start].ordered ? 'ol' : 'ul'; let html = `<${tag}>`; let k = start;
        while (k < items.length && items[k].indent >= base) {
          if (items[k].indent > base) { const [child, next] = render(k, items[k].indent); html = html.replace(/<\/li>$/, child + '</li>'); k = next; continue; }
          html += `<li>${inline(items[k].text)}</li>`; k++; }
        return [html + `</${tag}>`, k]; };
      out.push(render(0, items[0].indent)[0]); continue; }
    if (/^>\s?/.test(l)) { flush(); const buf = []; while (i < lines.length && /^>\s?/.test(lines[i])) buf.push(lines[i++].replace(/^>\s?/, '')); out.push(`<blockquote><p>${inline(buf.join(' '))}</p></blockquote>`); continue; }
    if (/^---+$/.test(l)) { flush(); out.push('<hr/>'); i++; continue; }
    if (l.trim() === '') { flush(); i++; continue; }
    para.push(l.trim()); i++;
  }
  flush();
  return out.join('\n');
}

export function mdToHtml(md) {
  return `<!DOCTYPE html><html><head><meta charset="utf-8"><style>body{font-family:Georgia,serif;font-size:11pt;line-height:1.4}code,pre{font-family:Menlo,monospace;font-size:9.5pt}table{border-collapse:collapse;margin:8px 0}th{background:#eee}td,th{border:1px solid #999;padding:4px}</style></head><body>${mdToHtmlBody(md)}</body></html>`;
}
