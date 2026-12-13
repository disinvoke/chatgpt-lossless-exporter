// Standalone, self-contained HTML rendering of a conversation or research report.
// No external resources: CSS and the tiny interaction script are inline; math is MathML;
// images are relative links into the archive (or data: URLs when embedding is requested).
// A strict CSP prevents any network access from the page itself.

import type { CompletenessReport, NormConversation, ResearchRun } from '../model/types.ts';
import { renderBlocks, renderMarkdownText, newMdContext, type MdContext } from './markdown.ts';
import { buildTurns, orphanResearch, pathForBranch, type RenderItem } from './turns.ts';
import { markdownToHtml, webHref } from './mdhtml.ts';
import { BASE_CSS } from './styles.ts';
import type { RenderOptions } from './options.ts';
import { escapeHtml, formatDateTime } from '../shared/util.ts';
import { statusLabel } from '../validate/completeness.ts';
import { escapeLinkText } from '../model/citations.ts';

export const PAGE_CSP = "default-src 'none'; img-src 'self' data: blob: file:; media-src 'self' data: blob: file:; style-src 'unsafe-inline'; script-src 'unsafe-inline'; font-src data:; base-uri 'none'; form-action 'none'";

const PAGE_JS = String.raw`
(function(){
  document.addEventListener('click', function(e){
    var b = e.target.closest && e.target.closest('.copy-code');
    if (b) { var code = b.parentNode.querySelector('code'); if (code && navigator.clipboard) navigator.clipboard.writeText(code.innerText).then(function(){ b.textContent='Copied'; setTimeout(function(){ b.textContent='Copy'; }, 1200); }); return; }
    var t = e.target.closest && e.target.closest('[data-action=theme]');
    if (t) { var r = document.documentElement; var cur = r.getAttribute('data-theme'); var next = cur === 'dark' ? 'light' : cur === 'light' ? 'auto' : 'dark'; if (next === 'auto') r.removeAttribute('data-theme'); else r.setAttribute('data-theme', next); t.textContent = 'Theme: ' + next; return; }
    var x = e.target.closest && e.target.closest('[data-action=expand]');
    if (x) { var open = x.getAttribute('data-open') !== '1'; document.querySelectorAll('details.fold').forEach(function(d){ d.open = open; }); x.setAttribute('data-open', open ? '1' : '0'); x.textContent = open ? 'Collapse all' : 'Expand all'; return; }
    var w = e.target.closest && e.target.closest('[data-action=wrap]');
    if (w) { document.body.classList.toggle('wrap-code'); return; }
  });
})();
`;

export interface HtmlPageOptions {
  title: string;
  body: string;
  lang?: string;
  theme?: 'light' | 'dark' | 'auto';
  extraHead?: string;
}

export function htmlPage(o: HtmlPageOptions): string {
  const theme = o.theme && o.theme !== 'auto' ? ` data-theme="${o.theme}"` : '';
  return `<!DOCTYPE html>
<html lang="${escapeHtml(o.lang ?? 'en')}"${theme}>
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="${PAGE_CSP}">
<meta name="referrer" content="no-referrer">
<meta name="generator" content="ChatGPT Lossless Exporter">
<title>${escapeHtml(o.title)}</title>
<style>${BASE_CSS}</style>
${o.extraHead ?? ''}
</head>
<body>
${o.body}
<script>${PAGE_JS}</script>
</body>
</html>
`;
}

function md2html(ctx: MdContext, md: string): string { return markdownToHtml(md, { remoteImages: false }); }

function fold(summary: string, bodyHtml: string, cls = '', open = false): string {
  return `<details class="fold ${cls}"${open ? ' open' : ''}><summary>${summary}</summary><div class="fold-body">${bodyHtml}</div></details>`;
}

function whoLine(ctx: MdContext, item: RenderItem, extra = ''): string {
  const d = item.node.derived;
  const name = item.role === 'user' ? ctx.opts.speakerUser : item.role === 'assistant' ? ctx.opts.speakerAssistant : item.role === 'tool' ? `Tool${d.author_name ? ` · ${d.author_name}` : ''}` : (d.role ?? 'Message');
  const bits: string[] = [`<span class="who">${escapeHtml(name)}</span>`];
  if (ctx.opts.modelLabels && d.model && item.role === 'assistant') bits.push(`<span class="badge">${escapeHtml(d.model)}</span>`);
  if (ctx.opts.timestamps && d.create_time) bits.push(`<time datetime="${escapeHtml(d.create_time)}">${escapeHtml(formatDateTime(d.create_time))}</time>`);
  if (extra) bits.push(extra);
  return `<div class="msg-head">${bits.join(' ')}</div>`;
}

function userBodyHtml(ctx: MdContext, item: RenderItem): string {
  const out: string[] = [];
  for (const b of item.blocks) {
    if (b.type === 'markdown') out.push(`<div class="bubble" dir="auto">${escapeHtml(b.text)}</div>`);
    else out.push(`<div class="body">${md2html(ctx, renderBlocks(ctx, [b], item.node.id, item.node.message?.metadata))}</div>`);
  }
  return out.join('');
}

export function researchHtml(ctx: MdContext, r: ResearchRun, opts: { activityOpen?: boolean } = {}): string {
  const st = r.status === 'completed' ? 'ok' : r.status === 'in_progress' ? 'warn' : r.report.markdown || r.status === 'not_started' ? '' : 'err';
  const meta = [
    `<span class="badge ${st}">${escapeHtml(r.status)}</span>`,
    r.version ? `<span class="badge">${escapeHtml(r.version)}</span>` : '',
    r.started_at ? `<span class="badge">started ${escapeHtml(formatDateTime(r.started_at))}</span>` : '',
    r.finished_at ? `<span class="badge">finished ${escapeHtml(formatDateTime(r.finished_at))}</span>` : '',
    `<span class="badge">${r.sources.length} sources</span>`,
    r.activity.length ? `<span class="badge">${r.activity.length} activity steps</span>` : '',
  ].filter(Boolean).join('');
  const parts: string[] = [];
  if (r.prompt) parts.push(fold('Research request', `<div style="white-space:pre-wrap">${escapeHtml(r.prompt)}</div>`));
  const plan = (r.plan as any)?.plan;
  if (plan?.steps?.length) parts.push(fold(`Research plan${plan.title ? `: ${escapeHtml(plan.title)}` : ''}`, `<ul>${plan.steps.map((s: any) => `<li>${s.status === 'completed' ? '✅' : '⏳'} ${escapeHtml(s.text ?? s.title ?? '')}</li>`).join('')}</ul>`));
  const planText = (r.plan as any)?.plan_text;
  if (typeof planText === 'string' && planText.trim()) parts.push(fold('Plan as ChatGPT proposed it', `<div style="white-space:pre-wrap">${escapeHtml(planText.trim())}</div>`));
  if (r.report.markdown) {
    parts.push(`<div class="body report">${md2html(ctx, renderMarkdownText(ctx, r.report.markdown, r.result_node ?? r.kickoff_node ?? r.id, r.report.message?.metadata, r.id))}</div>`);
  } else if (r.status === 'not_started') {
    parts.push(`<p class="note">ℹ️ Research never started. ChatGPT proposed the plan above, but its task conversation ends there: there are no research steps and no report.</p>`);
  } else {
    parts.push(`<p class="missing">⚠️ Report not available. ${escapeHtml(r.issues.map(i => i.message).join(' '))}</p>`);
  }
  if (r.activity.length && ctx.opts.includeResearchActivity) {
    const items = r.activity.map(a => {
      const t = a.time ? `<time>${escapeHtml(formatDateTime(a.time))}</time>` : '';
      let body = '';
      if (a.kind === 'search') body = `🔍 ${(Array.isArray(a.query) ? a.query : [a.query]).filter(Boolean).map(q => `“${escapeHtml(String(q))}”`).join(', ')}`;
      else if (a.kind === 'website_open') body = `🌐 ${webHref(a.url) ? `<a href="${escapeHtml(webHref(a.url)!)}" target="_blank" rel="noopener noreferrer nofollow">${escapeHtml(a.title ?? a.url!)}</a>` : escapeHtml(a.title ?? a.url ?? '')}${a.text ? ` — ${escapeHtml(a.text.slice(0, 400))}` : ''}`;
      else if (a.kind === 'summary' || a.kind === 'thought') body = `💭 ${a.title ? `<b>${escapeHtml(a.title)}</b> ` : ''}${escapeHtml(a.text ?? '')}`;
      else if (a.kind === 'search_results') {
        const rs = a.results ?? [];
        body = `📄 ${a.title ? `${escapeHtml(a.title)}: ` : ''}${rs.length} result(s)${a.domains?.length ? ` from ${escapeHtml(a.domains.join(', '))}` : ''}`
          + (rs.length ? `<details><summary>Show results</summary><ul>${rs.map(x => `<li>${webHref(x.url) ? `<a href="${escapeHtml(webHref(x.url)!)}" target="_blank" rel="noopener noreferrer nofollow">${escapeHtml(x.title ?? x.url)}</a>` : escapeHtml(x.title ?? x.url)}</li>`).join('')}</ul></details>` : '');
      }
      else if (a.kind === 'reasoning_recap') body = `⏱ ${escapeHtml(a.text ?? a.title ?? '')}`;
      else if (a.kind === 'status') body = escapeHtml(a.title ?? '');
      else body = `${escapeHtml(a.kind)}: ${escapeHtml(a.title ?? '')} ${escapeHtml((a.text ?? '').slice(0, 600))}`;
      return `<li>${t}${body}</li>`;
    }).join('');
    parts.push(fold(`Research activity (${r.activity.length})`, `<ul class="timeline">${items}</ul>`, '', opts.activityOpen));
  }
  if (r.sources.length && ctx.opts.includeSources) {
    parts.push(fold(`Sources consulted (${r.sources.length})`, `<ol>${r.sources.map(s => `<li>${webHref(s.url) ? `<a href="${escapeHtml(webHref(s.url)!)}" target="_blank" rel="noopener noreferrer nofollow">${escapeHtml(s.title ?? s.domain ?? s.url!)}</a>${s.domain && s.title ? ` <span class="badge">${escapeHtml(s.domain)}</span>` : ''}` : escapeHtml(s.title ?? s.url ?? '')}</li>`).join('')}</ol>`));
  }
  const issues = r.issues.filter(i => i.severity !== 'info');
  if (issues.length) parts.push(`<div class="notice warn">${issues.map(i => escapeHtml(i.message)).join('<br>')}</div>`);
  return `<section class="research" id="research-${escapeHtml(r.id)}"><div class="r-head"><div class="msg-head"><span class="who">🔬 Deep Research</span></div><h3>${escapeHtml(r.title ?? 'Research report')}</h3><div class="r-meta">${meta}</div></div><div class="r-body">${parts.join('\n')}</div></section>`;
}

function itemHtml(ctx: MdContext, item: RenderItem): string {
  if (item.kind === 'research' && item.research) return researchHtml(ctx, item.research);
  const md = renderBlocks(ctx, item.blocks, item.node.id, item.node.message?.metadata);
  if (!md.trim()) return '';
  const body = md2html(ctx, md);
  const d = item.node.derived;
  switch (item.kind) {
    case 'reasoning': {
      const m = item.node.message?.metadata ?? {};
      if (d.content_type === 'reasoning_recap') return `<div class="msg-head">💭 ${escapeHtml((item.blocks[0] as any)?.text ?? 'Reasoning')}</div>`;
      return fold(`💭 ${escapeHtml(m.reasoning_title ?? 'Reasoning summary')}`, body, 'reasoning');
    }
    case 'tool-call': return fold(`🛠️ ${d.recipient && d.recipient !== 'all' ? `Call → ${escapeHtml(d.recipient)}` : 'Tool activity'}`, body, 'tool');
    case 'tool-result': return fold(`🧰 Result${d.author_name ? ` from ${escapeHtml(d.author_name)}` : ''}`, body, 'tool');
    case 'context': return fold(`⚙️ ${escapeHtml(d.content_type ?? d.role ?? 'context')}`, body);
    case 'hidden': return fold(`👁️ Hidden ${escapeHtml(d.role ?? '')} message`, body);
    default: return `<div class="body" dir="auto">${body}</div>`;
  }
}

function sourcesHtml(ctx: MdContext): string {
  if (!ctx.opts.includeSources) return '';
  const numbered = ctx.registry.numbered();
  if (!numbered.length) return '';
  return `<section class="sources"><h2>Sources</h2><ol>${numbered.map(s => `<li value="${s.numbers[0]}" id="src-${s.numbers[0]}">${webHref(s.url) ? `<a href="${escapeHtml(webHref(s.url)!)}" target="_blank" rel="noopener noreferrer nofollow">${escapeHtml(s.title ?? s.domain ?? s.url!)}</a>` : escapeHtml(s.title ?? s.url ?? 'source')}${s.domain && s.title ? ` — ${escapeHtml(s.domain)}` : ''}</li>`).join('')}</ol></section>`;
}

function completenessBadge(c: CompletenessReport | undefined): string {
  if (!c) return '';
  const cls = c.status === 'verified-complete' ? 'ok' : c.status.startsWith('complete') || c.status === 'partial-supplemental' || c.status === 'in-progress-snapshot' ? 'warn' : 'err';
  return `<span class="badge ${cls}" title="${escapeHtml(c.summary)}">${cls === 'ok' ? '✔' : '⚠'} ${escapeHtml(statusLabel(c.status))}</span>`;
}

export interface ConversationHtmlOptions {
  render?: Partial<RenderOptions>;
  branch?: number | 'active';
  completeness?: CompletenessReport;
  /** Link back to the archive index (offline viewer). */
  backLink?: string | null;
}

export function renderConversationBodyHtml(conv: NormConversation, o: ConversationHtmlOptions = {}): { html: string; ctx: MdContext } {
  const ctx = newMdContext(conv, { ...(o.render ?? {}) });
  ctx.htmlMode = true;
  const branch = o.branch ?? 'active';
  const path = pathForBranch(conv, branch);
  const turns = buildTurns(conv, path, ctx.opts);
  const out: string[] = [];
  for (const t of turns) {
    const parts: string[] = [];
    if (t.user) {
      const alt = t.alternatives.find(a => a.at === t.user!.node.id);
      const altBadge = alt ? `<span class="alt-nav">‹ ${alt.siblings.indexOf(t.user.node.id) + 1} / ${alt.siblings.length} ›</span>` : '';
      parts.push(`<div class="msg user" id="m-${escapeHtml(t.user.node.id)}">${whoLine(ctx, t.user, altBadge)}${userBodyHtml(ctx, t.user)}</div>`);
    }
    if (t.items.length) {
      const answer = t.items.find(i => i.kind === 'answer' || i.kind === 'research');
      const alt = answer ? t.alternatives.find(a => a.at === answer.node.id) : undefined;
      const altBadge = alt ? `<span class="alt-nav">‹ ${alt.siblings.indexOf(answer!.node.id) + 1} / ${alt.siblings.length} ›</span>` : '';
      const head = answer ? whoLine(ctx, answer, altBadge) : `<div class="msg-head"><span class="who">${escapeHtml(ctx.opts.speakerAssistant)}</span></div>`;
      const items = t.items.map(it => itemHtml(ctx, it)).filter(Boolean).join('\n');
      parts.push(`<div class="msg assistant" id="m-${escapeHtml((answer ?? t.items[0]).node.id)}">${head}${items}</div>`);
    }
    out.push(`<article class="turn">${parts.join('\n')}</article>`);
  }
  const unplaced = orphanResearch(conv, path).filter(r => !r.result_node && !r.kickoff_node);
  if (unplaced.length) out.push(`<h2>Additional Deep Research reports (Library)</h2>${unplaced.map(r => researchHtml(ctx, r)).join('')}`);
  out.push(sourcesHtml(ctx));
  return { html: out.join('\n'), ctx };
}

export function renderConversationHtml(conv: NormConversation, o: ConversationHtmlOptions = {}): string {
  const { html } = renderConversationBodyHtml(conv, o);
  const meta = [
    conv.create_time ? `<span>Created ${escapeHtml(formatDateTime(conv.create_time))}</span>` : '',
    conv.update_time ? `<span>Updated ${escapeHtml(formatDateTime(conv.update_time))}</span>` : '',
    Object.keys(conv.stats.models).length ? `<span>${Object.keys(conv.stats.models).map(m => `<span class="badge">${escapeHtml(m)}</span>`).join(' ')}</span>` : '',
    completenessBadge(o.completeness),
    `<a href="${escapeHtml(conv.url)}" target="_blank" rel="noopener noreferrer">Open in ChatGPT ↗</a>`,
  ].filter(Boolean).join('');
  const tools = `<div class="doc-meta no-print" style="margin-top:.5rem">${o.backLink ? `<a href="${escapeHtml(o.backLink)}">← Archive</a>` : ''}<a href="#" data-action="expand">Expand all</a><a href="#" data-action="wrap">Wrap code</a><a href="#" data-action="theme">Theme: auto</a></div>`;
  const notices: string[] = [];
  if (conv.branches.length > 1) notices.push(`<div class="notice">This conversation has <b>${conv.branches.length} branches</b> (edits or regenerations). ${o.branch === undefined || o.branch === 'active' ? 'Showing the active branch.' : `Showing branch ${Number(o.branch) + 1}.`} Every branch is preserved in <code>conversation.json</code>.</div>`);
  if (o.completeness && o.completeness.status !== 'verified-complete') notices.push(`<div class="notice warn">${escapeHtml(o.completeness.summary)}</div>`);
  const body = `<main class="doc"><header class="doc-header"><h1 dir="auto">${escapeHtml(conv.title ?? 'Untitled conversation')}</h1><div class="doc-meta">${meta}</div>${tools}</header>${notices.join('')}${html}<footer class="footer">Exported ${escapeHtml(formatDateTime(conv.captured_at))} by ${escapeHtml(conv.exporter.name)} ${escapeHtml(conv.exporter.version)} · conversation ${escapeHtml(conv.id)}</footer></main>`;
  return htmlPage({ title: conv.title ?? 'ChatGPT conversation', body, theme: o.render?.theme });
}

export function renderResearchHtmlDocument(conv: NormConversation, r: ResearchRun, o: { render?: Partial<RenderOptions>; backLink?: string | null } = {}): string {
  const ctx = newMdContext(conv, { includeResearchActivity: true, ...(o.render ?? {}) });
  ctx.htmlMode = true;
  const card = researchHtml(ctx, r, { activityOpen: false });
  const body = `<main class="doc"><header class="doc-header"><div class="doc-meta">${o.backLink ? `<a href="${escapeHtml(o.backLink)}">← Conversation</a>` : ''}<span>From “${escapeHtml(conv.title ?? conv.id)}”</span><a href="${escapeHtml(conv.url)}" target="_blank" rel="noopener noreferrer">Open in ChatGPT ↗</a></div></header>${card}${sourcesHtml(ctx)}<footer class="footer">Exported ${escapeHtml(formatDateTime(conv.captured_at))} · ${escapeHtml(escapeLinkText(r.id))}</footer></main>`;
  return htmlPage({ title: r.title ?? 'Deep Research report', body, theme: o.render?.theme });
}
