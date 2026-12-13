// Markdown renderer (GFM / Obsidian-compatible). Derived purely from the normalized conversation.

import type { AssetRecord, NormConversation, ResearchRun, SourceRecord } from '../model/types.ts';
import type { Block } from '../model/content.ts';
import { SourceRegistry, processCitations, escapeLinkText, escapeUrl } from '../model/citations.ts';
import { parseWritingBlocks } from '../model/canvas.ts';
import { RefResolver, needsGenUi, renderGenUi } from '../model/genui.ts';
import { buildTurns, orphanResearch, pathForBranch, type RenderItem, type Turn } from './turns.ts';
import { DEFAULT_RENDER, type RenderOptions } from './options.ts';
import { fenceFor, formatDateTime, jsonStringify } from '../shared/util.ts';
import { fileIdFromPointer } from '../provider/assets.ts';

export interface MdContext {
  conv: NormConversation;
  opts: RenderOptions;
  registry: SourceRegistry;
  footnotes: Map<number, SourceRecord>;
  assetByPointer: Map<string, AssetRecord>;
  /** HTML mode: avoid raw-HTML constructs (comments/details) that the safe HTML renderer would escape. */
  htmlMode?: boolean;
  /** Resolves generative-UI citation ref ids against search results in the conversation (lazy). */
  refs?: RefResolver;
}

export function assetIndex(conv: NormConversation): Map<string, AssetRecord> {
  const m = new Map<string, AssetRecord>();
  for (const a of conv.assets) {
    if (a.pointer) m.set(a.pointer, a);
    if (a.server_id) m.set(a.server_id, a);
    if (a.sandbox_path && a.message_id) m.set(`sandbox:${a.message_id}:${a.sandbox_path}`, a);
    if (a.library_file_id) m.set(a.library_file_id, a);
  }
  return m;
}

/** Converts \( \) and \[ \] math delimiters to $ / $$ outside code. */
export function normalizeMath(text: string): string {
  const parts = text.split(/(```[\s\S]*?(?:```|$)|~~~[\s\S]*?(?:~~~|$)|`[^`\n]+`)/);
  return parts.map((p, i) => {
    if (i % 2 === 1) return p;
    return p
      .replace(/(^|\n)([ \t]*)\\\[([\s\S]+?)\\\][ \t]*(?=\n|$)/g, (_m, a, ind, body) => `${a}${ind}$$\n${body.trim()}\n${ind}$$`)
      .replace(/\\\[([\s\S]+?)\\\]/g, (_m, body) => `$$${body}$$`)
      .replace(/\\\(([\s\S]+?)\\\)/g, (_m, body) => `$${body.trim()}$`);
  }).join('');
}

function assetLink(ctx: MdContext, pointer: string | null, nodeId?: string): { href: string | null; asset: AssetRecord | null } {
  if (!pointer) return { href: null, asset: null };
  const a = ctx.assetByPointer.get(pointer) ?? ctx.assetByPointer.get(fileIdFromPointer(pointer) ?? '') ?? (nodeId ? ctx.assetByPointer.get(`sandbox:${nodeId}:${pointer.replace(/^sandbox:/, '')}`) : undefined) ?? null;
  if (a?.archive_path) return { href: archiveHref(ctx, a.archive_path), asset: a };
  return { href: null, asset: a };
}

/** Link to an archived file; data: URLs (embedded single-file exports) are used as-is. */
function archiveHref(ctx: MdContext, p: string): string {
  if (/^data:/.test(p)) return p;
  return ctx.opts.rootPrefix + p.split('/').map(encodeURIComponent).join('/');
}

function quoteLines(s: string): string { return s.split('\n').map(l => (l ? `> ${l}` : '>')).join('\n'); }

export function renderMarkdownText(ctx: MdContext, text: string, nodeId: string, metadata: any, researchId?: string): string {
  let out = text;
  if (metadata && (metadata.content_references?.length || metadata.citations?.length || /[-]|【\d+†/.test(text))) {
    const res = processCitations(text, metadata, ctx.registry, { style: ctx.opts.citationStyle, nodeId, researchId });
    out = res.text;
    for (const [n, s] of res.footnotes) ctx.footnotes.set(n, s);
    for (const ex of res.extras) {
      if (ex.kind === 'images' && ctx.opts.images !== 'omit') {
        out += '\n\n' + (ex.items as any[]).map(im => im.thumbnail ? `[![${escapeLinkText(im.title ?? 'image')}](${escapeUrl(im.thumbnail)})](${escapeUrl(im.page ?? im.thumbnail)})` : '').filter(Boolean).join(' ');
      } else if (ex.kind === 'products' || ex.kind === 'navlist') {
        out += '\n\n' + (ex.items as any[]).map(it => `- ${it.url ? `[${escapeLinkText(it.title ?? it.name ?? it.url)}](${escapeUrl(it.url)})` : escapeLinkText(it.title ?? it.name ?? '')}${it.price ? ` — ${it.price}` : ''}`).join('\n');
      }
    }
  }
  // generative-UI components (<Cite>, <Link>, <CodeBlock>, layout tags …) -> Markdown
  const role = researchId ? 'assistant' : ctx.conv.nodes[nodeId]?.derived.role;
  // What a user typed or a tool returned is verbatim: keep tag-like text visible instead of letting a
  // Markdown viewer treat it as HTML and hide it.
  if (role === 'user' || role === 'tool') out = escapeRawTags(out);
  if (needsGenUi(out, metadata, role)) {
    ctx.refs ??= new RefResolver(ctx.conv.nodes);
    const g = renderGenUi(out, { style: ctx.opts.citationStyle, nodeId, researchId, registry: ctx.registry, resolver: ctx.refs, images: ctx.opts.images, genui: { source: text, components: metadata?.genui_components, dil: metadata?.model_dil_v2 } });
    out = g.text;
    for (const [n, s] of g.footnotes) ctx.footnotes.set(n, s);
  }
  // sandbox links -> archived files
  out = out.replace(/\]\((sandbox:[^)\s]+)\)/g, (m, link: string) => {
    let path = link.replace(/^sandbox:/, '');
    try { path = decodeURIComponent(path); } catch { /* keep */ }
    const a = ctx.assetByPointer.get(`sandbox:${nodeId}:${path}`);
    return a?.archive_path ? `](${archiveHref(ctx, a.archive_path)})` : m;
  });
  // writing blocks -> fenced sections that survive any Markdown viewer
  if (out.includes('<WritingBlock') || out.includes(':::writing')) {
    const blocks = parseWritingBlocks(out);
    for (const wb of [...blocks].reverse()) {
      const label = wb.attrs.title ?? wb.attrs.subject ?? `Writing block ${wb.id}`;
      const edited = metadata?.writing_blocks?.[wb.id]?.content;
      const body = typeof edited === 'string' && edited !== wb.content ? edited : wb.content;
      const note = `${body !== wb.content ? ' (user-edited version)' : ''}${wb.closed ? '' : ' (unclosed in source)'}`;
      const replacement = ctx.htmlMode
        ? `\n\n**✍️ ${escapeLinkText(label)}**${note ? ` *${note.trim()}*` : ''}\n\n${quoteLines(body.trim())}\n\n`
        : `\n\n<!-- writing-block id=${wb.id} variant=${wb.attrs.variant ?? ''}${note} -->\n**✍️ ${escapeLinkText(label)}**\n\n${quoteLines(body.trim())}\n\n`;
      out = out.slice(0, wb.start) + replacement + out.slice(wb.end);
    }
  }
  // Markdown viewers want $ / $$; the HTML renderer reads \( \) and \[ \] itself (a single $ would misread prices).
  return ctx.htmlMode ? out : normalizeMath(out);
}

/** Backslash-escapes `<` that would open an HTML tag, outside code fences and inline code. */
export function escapeRawTags(text: string): string {
  if (!/<[A-Za-z!/?]/.test(text)) return text;
  return text.split(/(^ {0,3}(?:`{3,}|~{3,})[^\n]*\n[\s\S]*?(?:\n {0,3}(?:`{3,}|~{3,})[ \t]*(?=\n|$)|$))/m).map((seg, i) => {
    if (i % 2) return seg; // fenced code
    return seg.split(/(`+[^`]*?`+)/).map((s, j) => (j % 2 ? s : s.replace(/(^|[^\\])<(?=[A-Za-z!/?])/g, '$1\\<'))).join('');
  }).join('');
}

export function renderBlocks(ctx: MdContext, blocks: Block[], nodeId: string, metadata: any): string {
  const out: string[] = [];
  for (const b of blocks) {
    switch (b.type) {
      case 'markdown': out.push(renderMarkdownText(ctx, b.text, nodeId, metadata)); break;
      case 'code': {
        const f = fenceFor(b.text);
        out.push(`${b.label ? `*${b.label}*\n\n` : ''}${f}${b.language ?? ''}\n${b.text}\n${f}`);
        break;
      }
      case 'output': {
        const f = fenceFor(b.text);
        out.push(`*${b.label ?? 'Output'}*\n\n${f}text\n${b.text}\n${f}`);
        break;
      }
      case 'image': {
        if (ctx.opts.images === 'omit') { out.push(`*[image omitted${b.alt ? `: ${b.alt}` : ''}]*`); break; }
        const { href, asset } = assetLink(ctx, b.pointer, nodeId);
        const alt = escapeLinkText((b.alt || 'image').slice(0, 200));
        if (href) out.push(`![${alt}](${href})`);
        else out.push(`*[image not archived: ${b.pointer ?? 'unknown'}${asset?.status ? ` — ${asset.status}` : ''}]*`);
        break;
      }
      case 'audio': {
        const { href, asset } = assetLink(ctx, b.pointer, nodeId);
        const parts: string[] = [];
        if (b.pointer) parts.push(href ? `🔊 [audio${b.format ? ` (${b.format})` : ''}](${href})` : `🔊 *audio not archived${asset?.status ? ` — ${asset.status}` : ''}*`);
        if (b.transcript) parts.push(`🎙️ ${b.transcript}`);
        out.push(parts.join('\n\n'));
        break;
      }
      case 'video': {
        const { href } = assetLink(ctx, b.pointer, nodeId);
        out.push(href ? `🎞️ [video](${href})` : `🎞️ *video not archived (${b.pointer ?? 'unknown'})*`);
        break;
      }
      case 'file': {
        const { href } = assetLink(ctx, b.pointer, nodeId);
        out.push(href ? `📎 [${escapeLinkText(b.name ?? 'file')}](${href})` : `📎 ${escapeLinkText(b.name ?? b.pointer ?? 'file')} *(not archived)*`);
        break;
      }
      case 'quote': out.push(`${b.title || b.url ? `> **${b.url ? `[${escapeLinkText(b.title ?? b.url)}](${escapeUrl(b.url)})` : escapeLinkText(b.title ?? '')}**\n>\n` : ''}${quoteLines(b.text)}`); break;
      case 'browsing': {
        const lines = b.items.map(i => `> - ${i.url ? `[${escapeLinkText(i.title ?? i.url)}](${escapeUrl(i.url)})` : escapeLinkText(i.title ?? '')}`);
        out.push([b.text ? quoteLines(b.text) : '', ...lines].filter(Boolean).join('\n'));
        break;
      }
      case 'thoughts': {
        const body = b.items.map(t => `${t.summary ? `**${t.summary}**\n\n` : ''}${t.content ?? ''}`).join('\n\n');
        out.push(body);
        break;
      }
      case 'recap': out.push(`*${b.text}*`); break;
      case 'error': out.push(`> ⚠️ **${b.name ?? 'Error'}**: ${b.text}`); break;
      case 'context': out.push(b.text ? `${fenceFor(b.text)}text\n${b.text}\n${fenceFor(b.text)}` : ''); break;
      case 'raw': {
        const j = jsonStringify(b.json);
        const f = fenceFor(j);
        out.push(`*Unrendered content (${b.label}) — preserved as data:*\n\n${f}json\n${j}\n${f}`);
        break;
      }
    }
  }
  return out.filter(s => s !== '').join('\n\n');
}

function speaker(ctx: MdContext, item: RenderItem): string {
  const d = item.node.derived;
  const parts: string[] = [];
  if (item.role === 'user') parts.push(ctx.opts.speakerUser);
  else if (item.role === 'assistant') parts.push(ctx.opts.speakerAssistant);
  else if (item.role === 'tool') parts.push(`Tool${d.author_name ? ` (${d.author_name})` : ''}`);
  else parts.push(d.role ?? 'Other');
  const meta: string[] = [];
  if (ctx.opts.modelLabels && d.model && item.role === 'assistant') meta.push(d.model);
  if (ctx.opts.timestamps && d.create_time) meta.push(formatDateTime(d.create_time));
  return `${parts.join(' ')}${meta.length ? ` · ${meta.join(' · ')}` : ''}`;
}

function details(summary: string, body: string): string {
  return `<details>\n<summary>${summary.replace(/</g, '&lt;')}</summary>\n\n${body}\n\n</details>`;
}

export function renderResearchMd(ctx: MdContext, r: ResearchRun, headingLevel = 3): string {
  const h = '#'.repeat(headingLevel);
  const lines: string[] = [];
  lines.push(`${h} 🔬 Deep Research: ${r.title ?? 'Research report'}`);
  const meta = [`status: **${r.status}**`, r.version ? `mode: ${r.version}` : '', r.started_at ? `started ${formatDateTime(r.started_at)}` : '', r.finished_at ? `finished ${formatDateTime(r.finished_at)}` : '', `${r.sources.length} sources`].filter(Boolean);
  lines.push(`*${meta.join(' · ')}*`);
  if (r.prompt) lines.push(details('Research request', quoteLines(r.prompt)));
  const plan = (r.plan as any)?.plan;
  if (plan?.steps?.length) lines.push(details(`Research plan${plan.title ? `: ${plan.title}` : ''}`, plan.steps.map((s: any) => `- [${s.status === 'completed' ? 'x' : ' '}] ${s.text ?? s.title ?? ''}${s.status && s.status !== 'completed' ? ` *(${s.status})*` : ''}`).join('\n')));
  const planText = (r.plan as any)?.plan_text;
  if (typeof planText === 'string' && planText.trim()) lines.push(details('Plan as ChatGPT proposed it', planText.trim()));
  if (r.report.markdown) {
    lines.push(renderMarkdownText(ctx, r.report.markdown, r.result_node ?? r.kickoff_node ?? r.id, r.report.message?.metadata, r.id));
  } else if (r.status === 'not_started') {
    lines.push('> ℹ️ **Research never started.** ChatGPT proposed the plan above, but its task conversation ends there: there are no research steps and no report.');
  } else {
    lines.push(`> ⚠️ **Report not available.** ${r.issues.map(i => i.message).join(' ')}`);
  }
  if (ctx.opts.includeResearchActivity && r.activity.length) {
    lines.push(details(`Research activity (${r.activity.length} steps)`, r.activity.map(a => {
      const t = a.time ? `\`${formatDateTime(a.time)}\` ` : '';
      if (a.kind === 'search') return `- ${t}🔍 ${(Array.isArray(a.query) ? a.query : [a.query]).filter(Boolean).map(q => `“${q}”`).join(', ')}`;
      if (a.kind === 'website_open') return `- ${t}🌐 ${a.url ? `[${escapeLinkText(a.title ?? a.url)}](${escapeUrl(a.url)})` : (a.title ?? '')}${a.text ? ` — ${a.text}` : ''}`;
      if (a.kind === 'summary' || a.kind === 'thought') return `- ${t}💭 ${a.title ? `**${a.title}** ` : ''}${(a.text ?? '').replace(/\n+/g, ' ')}`;
      if (a.kind === 'search_results') {
        const rs = a.results ?? [];
        return `- ${t}📄 ${a.title ? `${a.title}: ` : ''}${rs.length} result(s)${a.domains?.length ? ` from ${a.domains.join(', ')}` : ''}${rs.length ? '\n' + rs.map(x => `  - [${escapeLinkText(x.title ?? x.url)}](${escapeUrl(x.url)})`).join('\n') : ''}`;
      }
      if (a.kind === 'reasoning_recap') return `- ${t}⏱ ${a.text ?? a.title ?? ''}`;
      if (a.kind === 'status') return `- ${t}${a.title ?? ''}`;
      return `- ${t}${a.kind}: ${a.title ?? ''} ${(a.text ?? '').replace(/\n+/g, ' ').slice(0, 500)}`;
    }).join('\n')));
  }
  if (ctx.opts.includeSources && r.sources.length) {
    lines.push(details(`Sources consulted (${r.sources.length})`, r.sources.map(s => `- ${s.url ? `[${escapeLinkText(s.title ?? s.domain ?? s.url)}](${escapeUrl(s.url)})` : escapeLinkText(s.title ?? '')}`).join('\n')));
  }
  return lines.join('\n\n');
}

function renderItem(ctx: MdContext, item: RenderItem): string {
  if (item.kind === 'research' && item.research) return renderResearchMd(ctx, item.research);
  const body = renderBlocks(ctx, item.blocks, item.node.id, item.node.message?.metadata);
  if (!body.trim()) return '';
  switch (item.kind) {
    case 'reasoning': {
      const md = item.node.message?.metadata ?? {};
      const dur = md.finished_duration_sec ? `Thought for ${md.finished_duration_sec}s` : item.node.derived.content_type === 'reasoning_recap' ? body.replace(/^\*|\*$/g, '') : 'Reasoning';
      return item.node.derived.content_type === 'reasoning_recap' ? `*💭 ${dur}*` : details(`💭 ${md.reasoning_title ?? 'Reasoning summary'}`, body);
    }
    case 'tool-call': return details(`🛠️ ${item.node.derived.recipient && item.node.derived.recipient !== 'all' ? `Call → ${item.node.derived.recipient}` : 'Tool activity'}`, body);
    case 'tool-result': return details(`🧰 Result${item.node.derived.author_name ? ` from ${item.node.derived.author_name}` : ''}`, body);
    case 'context': return details(`⚙️ ${item.node.derived.content_type ?? item.node.derived.role}`, body);
    case 'hidden': return details(`👁️‍🗨️ Hidden ${item.node.derived.role} message`, body);
    default: return body;
  }
}

export function renderTurnsMd(ctx: MdContext, turns: Turn[], headingLevel = 2): string {
  const out: string[] = [];
  const h = '#'.repeat(headingLevel);
  for (const t of turns) {
    if (t.user) {
      const alt = t.alternatives.find(a => a.at === t.user!.node.id);
      out.push(`${h} 👤 ${speaker(ctx, t.user)}${alt ? ` · version ${alt.siblings.indexOf(t.user.node.id) + 1}/${alt.siblings.length}` : ''}`);
      out.push(renderBlocks(ctx, t.user.blocks, t.user.node.id, t.user.node.message?.metadata));
    }
    const answer = t.items.find(i => i.kind === 'answer' || i.kind === 'research');
    if (t.items.length) {
      const alt = answer ? t.alternatives.find(a => a.at === answer.node.id) : undefined;
      out.push(`${h} 🤖 ${answer ? speaker(ctx, answer) : ctx.opts.speakerAssistant}${alt ? ` · response ${alt.siblings.indexOf(answer!.node.id) + 1}/${alt.siblings.length}` : ''}`);
      for (const it of t.items) { const s = renderItem(ctx, it); if (s.trim()) out.push(s); }
    }
  }
  return out.join('\n\n');
}

function yamlStr(s: unknown): string { return JSON.stringify(s ?? null); }

export function frontmatter(conv: NormConversation, extra: Record<string, unknown> = {}): string {
  const fm: Record<string, unknown> = {
    title: conv.title, conversation_id: conv.id, url: conv.url, created: conv.create_time, updated: conv.update_time,
    models: Object.keys(conv.stats.models), project: conv.project_id, gizmo: conv.gizmo_id && !conv.project_id ? conv.gizmo_id : null,
    archived: conv.is_archived, messages: conv.stats.visible_messages, branches: conv.stats.branches, research_reports: conv.stats.research_runs,
    exported: conv.captured_at, exporter: `${conv.exporter.name} ${conv.exporter.version}`, ...extra,
  };
  const lines = Object.entries(fm).filter(([, v]) => v !== null && v !== undefined && !(Array.isArray(v) && !v.length)).map(([k, v]) => Array.isArray(v) ? `${k}:\n${v.map(x => `  - ${yamlStr(x)}`).join('\n')}` : `${k}: ${yamlStr(v)}`);
  return `---\n${lines.join('\n')}\n---\n`;
}

export function sourcesSection(ctx: MdContext): string {
  if (!ctx.opts.includeSources) return '';
  if (ctx.opts.citationStyle === 'footnote') {
    if (!ctx.footnotes.size) return '';
    return [...ctx.footnotes.entries()].sort((a, b) => a[0] - b[0]).map(([n, s]) => `[^${n}]: ${s.url ? `[${escapeLinkText(s.title ?? s.domain ?? s.url)}](${escapeUrl(s.url)})` : escapeLinkText(s.title ?? 'source')}`).join('\n');
  }
  const numbered = ctx.registry.numbered();
  if (!numbered.length) return '';
  return `## Sources\n\n${numbered.map(s => `${s.numbers[0]}. ${s.url ? `[${escapeLinkText(s.title ?? s.domain ?? s.url)}](${escapeUrl(s.url)})` : escapeLinkText(s.title ?? 'source')}${s.domain && s.title ? ` — ${s.domain}` : ''}`).join('\n')}`;
}

export function newMdContext(conv: NormConversation, opts: Partial<RenderOptions> = {}): MdContext {
  return { conv, opts: { ...DEFAULT_RENDER, ...opts }, registry: new SourceRegistry(), footnotes: new Map(), assetByPointer: assetIndex(conv) };
}

/** Full conversation Markdown for a branch. */
export function renderConversationMarkdown(conv: NormConversation, opts: Partial<RenderOptions> = {}, branch: number | 'active' = 'active'): string {
  const ctx = newMdContext(conv, opts);
  const o = ctx.opts;
  const out: string[] = [];
  if (o.frontmatter) out.push(frontmatter(conv));
  out.push(`# ${conv.title ?? 'Untitled conversation'}`);
  const meta = [conv.create_time ? `Created ${formatDateTime(conv.create_time)}` : '', conv.update_time ? `Updated ${formatDateTime(conv.update_time)}` : '', `[Open in ChatGPT](${conv.url})`].filter(Boolean);
  out.push(`*${meta.join(' · ')}*`);
  if (conv.branches.length > 1) out.push(`> This conversation has **${conv.branches.length} branches** (edits/regenerations). ${branch === 'active' ? 'Showing the active branch.' : `Showing branch ${Number(branch) + 1}.`} All branches are preserved in the archive.`);
  const path = pathForBranch(conv, branch);
  const turns = buildTurns(conv, path, o);
  out.push(renderTurnsMd(ctx, turns));
  const orphans = orphanResearch(conv, path).filter(r => r.report.markdown && (branch === 'active' ? !r.on_active_branch || (!r.result_node && !r.kickoff_node) : true));
  const unplaced = orphans.filter(r => !r.result_node && !r.kickoff_node);
  if (unplaced.length) {
    out.push('## Additional Deep Research reports (Library)');
    for (const r of unplaced) out.push(renderResearchMd(ctx, r, 3));
  }
  const src = sourcesSection(ctx);
  if (src) out.push(src);
  return out.join('\n\n').replace(/\n{4,}/g, '\n\n\n') + '\n';
}

/** Single research report as a standalone Markdown document. */
export function renderResearchDocument(conv: NormConversation, r: ResearchRun, opts: Partial<RenderOptions> = {}): string {
  const ctx = newMdContext(conv, { ...opts, includeResearchActivity: opts.includeResearchActivity ?? true });
  const out: string[] = [];
  if (ctx.opts.frontmatter) out.push(frontmatter(conv, { research_title: r.title, research_id: r.id, research_status: r.status, research_sources: r.sources.length }));
  out.push(renderResearchMd(ctx, r, 1));
  const src = sourcesSection(ctx);
  if (src) out.push(src);
  return out.join('\n\n') + '\n';
}

/** A subset of messages (selection / single message) as Markdown. */
export function renderMessagesMarkdown(conv: NormConversation, ids: string[], opts: Partial<RenderOptions> = {}): string {
  const ctx = newMdContext(conv, { ...opts, messageFilter: new Set(ids), frontmatter: false });
  const path = conv.order.filter(id => ids.includes(id));
  const turns = buildTurns(conv, path, ctx.opts);
  const body = renderTurnsMd(ctx, turns, 3);
  const src = sourcesSection(ctx);
  return [body, src].filter(Boolean).join('\n\n') + '\n';
}
