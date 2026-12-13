// Offline archive viewer: index.html + JSONP data files (works from file:// without a server).
// Browse, filter, sort and full-text search every conversation in the archive.

import { BASE_CSS } from '../render/styles.ts';
import { escapeHtml } from '../shared/util.ts';

export interface ViewerEntry {
  id: string; title: string | null; folder: string; create_time: string | null; update_time: string | null;
  status: string; summary: string; project_id: string | null; project_name?: string | null; gizmo_id: string | null;
  is_archived: boolean | null; counts: Record<string, number>; models: string[]; html: string | null; md: string | null; error?: string;
}

export interface ViewerOptions { title: string; generatedAt: string; totals: Record<string, number> }

const CHUNK_CHARS = 4_000_000;

/** JSON for embedding in a <script> (escapes </script and U+2028/2029). */
export function scriptJson(v: unknown): string {
  return JSON.stringify(v).replace(/</g, '\\u003c').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
}

export function buildViewerFiles(entries: ViewerEntry[], search: { id: string; text: string }[], o: ViewerOptions): { path: string; content: string }[] {
  const files: { path: string; content: string }[] = [];
  const chunks: { id: string; text: string }[][] = [];
  let cur: { id: string; text: string }[] = [];
  let size = 0;
  for (const s of search) {
    if (size + s.text.length > CHUNK_CHARS && cur.length) { chunks.push(cur); cur = []; size = 0; }
    cur.push(s); size += s.text.length;
  }
  if (cur.length) chunks.push(cur);
  chunks.forEach((c, i) => files.push({ path: `viewer-data/search-${String(i).padStart(3, '0')}.js`, content: `(window.CLX_SEARCH=window.CLX_SEARCH||[]).push(${scriptJson(c)});\n` }));
  const index = { title: o.title, generated_at: o.generatedAt, totals: o.totals, search_chunks: chunks.length, conversations: entries };
  files.push({ path: 'viewer-data/index.js', content: `window.CLX_INDEX=${scriptJson(index)};\n` });
  files.push({ path: 'index.html', content: viewerHtml(o.title) });
  return files;
}

const VIEWER_CSP = "default-src 'none'; script-src 'self' 'unsafe-inline' file:; style-src 'unsafe-inline'; img-src 'self' data: file:; base-uri 'none'; form-action 'none'";

const VIEWER_CSS = `
.top{display:flex;flex-wrap:wrap;gap:.6rem;align-items:center;margin:1rem 0}
.top input[type=search]{flex:1 1 280px;padding:.55rem .8rem;border:1px solid var(--border);border-radius:10px;background:var(--bg);color:var(--fg);font-size:.95rem}
.top select,.top button{padding:.5rem .7rem;border:1px solid var(--border);border-radius:10px;background:var(--soft);color:var(--fg);font-size:.88rem;cursor:pointer}
.stats{display:flex;flex-wrap:wrap;gap:.4rem;margin:.4rem 0 1rem}
.list{display:flex;flex-direction:column;gap:.5rem}
.item{border:1px solid var(--border);border-radius:12px;padding:.65rem .9rem;display:grid;grid-template-columns:1fr auto;gap:.2rem .8rem}
.item:hover{background:var(--soft)}
.item .t{font-weight:600;overflow-wrap:anywhere}
.item .m{color:var(--muted);font-size:.8rem;display:flex;flex-wrap:wrap;gap:.3rem .8rem}
.item .s{grid-row:span 2;align-self:center;text-align:right}
.snip{grid-column:1/-1;font-size:.85rem;color:var(--muted);margin-top:.2rem}
.empty{color:var(--muted);padding:2rem;text-align:center}
.wide{max-width:1100px}
`;

const VIEWER_JS = String.raw`
(function(){
  var D = window.CLX_INDEX || { conversations: [], totals: {} };
  var $ = function(s){ return document.querySelector(s); };
  var esc = function(s){ return String(s == null ? '' : s).replace(/[&<>"']/g, function(c){ return {'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]; }); };
  var href = function(p){ return p.split('/').map(encodeURIComponent).join('/'); };
  var label = { 'verified-complete':'Verified complete','complete-with-partial-assets':'Some files unavailable','complete-messages-incomplete-research':'Research incomplete','partial-graph':'Partial graph','partial-supplemental':'Partial supplemental','in-progress-snapshot':'In progress','inaccessible':'Not accessible','extraction-failed':'Failed','verification-inconclusive':'Inconclusive' };
  var cls = function(s){ return s === 'verified-complete' ? 'ok' : (s === 'extraction-failed' || s === 'inaccessible' || s === 'partial-graph') ? 'err' : 'warn'; };
  document.title = D.title || 'ChatGPT archive';
  $('#title').textContent = D.title || 'ChatGPT archive';
  var t = D.totals || {};
  var st = [ (t.conversations||0) + ' conversations', (t.visible_messages||0) + ' messages', (t.research_runs||0) + ' research reports', (t.assets_downloaded||0) + ' files' ];
  Object.keys(t).filter(function(k){ return k.indexOf('status:') === 0; }).forEach(function(k){ st.push(label[k.slice(7)] + ': ' + t[k]); });
  $('#stats').innerHTML = st.map(function(s){ return '<span class="badge">' + esc(s) + '</span>'; }).join('') + '<span class="badge">generated ' + esc((D.generated_at||'').slice(0,16).replace('T',' ')) + '</span>';
  var projects = {};
  D.conversations.forEach(function(c){ if (c.project_id) projects[c.project_id] = c.project_name || c.project_id; });
  var ps = $('#project');
  Object.keys(projects).sort(function(a,b){ return String(projects[a]).localeCompare(projects[b]); }).forEach(function(p){ var o = document.createElement('option'); o.value = p; o.textContent = projects[p]; ps.appendChild(o); });
  var statuses = {}; D.conversations.forEach(function(c){ statuses[c.status] = 1; });
  var ss = $('#status');
  Object.keys(statuses).forEach(function(s){ var o = document.createElement('option'); o.value = s; o.textContent = label[s] || s; ss.appendChild(o); });
  var searchIndex = null, hits = null, snippets = {};
  function loadSearch(cb){
    if (searchIndex) return cb();
    var n = D.search_chunks || 0, done = 0;
    window.CLX_SEARCH = window.CLX_SEARCH || [];
    if (!n) { searchIndex = {}; return cb(); }
    $('#note').textContent = 'Loading search index…';
    for (var i = 0; i < n; i++) {
      var s = document.createElement('script');
      s.src = 'viewer-data/search-' + String(i).padStart(3,'0') + '.js';
      s.onload = s.onerror = function(){ if (++done === n) { searchIndex = {}; window.CLX_SEARCH.forEach(function(chunk){ chunk.forEach(function(e){ searchIndex[e.id] = e.text; }); }); $('#note').textContent = ''; cb(); } };
      document.head.appendChild(s);
    }
  }
  function render(){
    var q = $('#q').value.trim().toLowerCase();
    var terms = q ? q.split(/\s+/) : [];
    var p = ps.value, s = ss.value, sort = $('#sort').value;
    var list = D.conversations.filter(function(c){
      if (p && c.project_id !== p) return false;
      if (s && c.status !== s) return false;
      if (!terms.length) return true;
      var title = (c.title || '').toLowerCase();
      if (terms.every(function(t){ return title.indexOf(t) >= 0; })) return true;
      return !!(hits && hits[c.id]);
    });
    list.sort(function(a,b){
      if (sort === 'title') return String(a.title||'').localeCompare(String(b.title||''));
      var k = sort === 'created' ? 'create_time' : 'update_time';
      return String(b[k]||'').localeCompare(String(a[k]||''));
    });
    $('#count').textContent = list.length + ' shown';
    $('#list').innerHTML = list.length ? list.slice(0, 2000).map(function(c){
      var link = c.html || c.md;
      var title = esc(c.title || 'Untitled');
      var meta = [ (c.update_time||'').slice(0,10), c.project_name ? '📁 ' + c.project_name : '', c.counts && c.counts.visible_messages ? c.counts.visible_messages + ' msgs' : '', c.counts && c.counts.research_runs ? '🔬 ' + c.counts.research_runs : '', c.counts && c.counts.branches > 1 ? '🌿 ' + c.counts.branches + ' branches' : '', c.counts && c.counts.assets ? '📎 ' + (c.counts.assets_downloaded||0) + '/' + c.counts.assets : '', (c.models||[]).join(', ') ].filter(Boolean).map(function(x){ return '<span>' + esc(String(x)) + '</span>'; }).join('');
      var snip = snippets[c.id] ? '<div class="snip">' + snippets[c.id] + '</div>' : '';
      return '<div class="item"><div class="t">' + (link ? '<a href="' + href(link) + '">' + title + '</a>' : title) + '</div><div class="s"><span class="badge ' + cls(c.status) + '" title="' + esc(c.summary) + '">' + esc(label[c.status] || c.status) + '</span>' + (c.md && c.html ? ' <a class="badge" href="' + href(c.md) + '">md</a>' : '') + '</div><div class="m">' + meta + '</div>' + snip + '</div>';
    }).join('') : '<div class="empty">No conversations match.</div>';
  }
  function fullText(){
    var q = $('#q').value.trim().toLowerCase();
    if (!q) { hits = null; snippets = {}; render(); return; }
    loadSearch(function(){
      var terms = q.split(/\s+/);
      hits = {}; snippets = {};
      Object.keys(searchIndex).forEach(function(id){
        var text = searchIndex[id], low = text.toLowerCase();
        if (terms.every(function(t){ return low.indexOf(t) >= 0; })) {
          hits[id] = 1;
          var i = low.indexOf(terms[0]);
          var a = Math.max(0, i - 80), b = Math.min(text.length, i + 160);
          var sn = esc(text.slice(a, b).replace(/\s+/g, ' '));
          terms.forEach(function(t){ sn = sn.replace(new RegExp(t.replace(/[.*+?^$(){}|[\]\\]/g, '\\$&').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;'), 'gi'), function(m){ return '<mark>' + m + '</mark>'; }); });
          snippets[id] = (a ? '…' : '') + sn + (b < text.length ? '…' : '');
        }
      });
      render();
    });
  }
  var timer;
  $('#q').addEventListener('input', function(){ clearTimeout(timer); timer = setTimeout(fullText, 250); });
  ['#project','#status','#sort'].forEach(function(s){ $(s).addEventListener('change', render); });
  document.addEventListener('click', function(e){ var t = e.target.closest && e.target.closest('[data-action=theme]'); if (t) { e.preventDefault(); var r = document.documentElement, c = r.getAttribute('data-theme'), n = c === 'dark' ? 'light' : c === 'light' ? 'auto' : 'dark'; if (n === 'auto') r.removeAttribute('data-theme'); else r.setAttribute('data-theme', n); t.textContent = 'Theme: ' + n; } });
  render();
})();
`;

export function viewerHtml(title: string): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="${VIEWER_CSP}">
<meta name="referrer" content="no-referrer">
<title>${escapeHtml(title)}</title>
<style>${BASE_CSS}${VIEWER_CSS}</style>
</head>
<body>
<main class="doc wide">
<header class="doc-header"><h1 id="title">${escapeHtml(title)}</h1><div class="stats" id="stats"></div></header>
<div class="top">
<input type="search" id="q" placeholder="Search titles and full text…" autocomplete="off">
<select id="project"><option value="">All projects</option></select>
<select id="status"><option value="">Any status</option></select>
<select id="sort"><option value="updated">Recently updated</option><option value="created">Recently created</option><option value="title">Title</option></select>
<a href="#" data-action="theme" class="badge">Theme: auto</a>
<span id="count" class="badge"></span><span id="note" class="badge" style="border:none;background:none"></span>
</div>
<div class="list" id="list"></div>
<footer class="footer">Offline archive created by ChatGPT Lossless Exporter. Everything here is local; nothing is loaded from the internet.</footer>
</main>
<script src="viewer-data/index.js"></script>
<script>${VIEWER_JS}</script>
</body>
</html>
`;
}
