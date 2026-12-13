// Builds the canonical NormConversation from a capture bundle (or imported data).
// Pure function of its inputs: rerunning it on preserved raw data reproduces the same output,
// which is what makes archives re-processable by future exporter versions.

import { buildGraph, type GraphInput } from './graph.ts';
import { compareRunReports, detectResearchRuns } from '../provider/research.ts';
import { discoverAssets } from '../provider/assets.ts';
import { extractCanvases } from './canvas.ts';
import { SourceRegistry, collectMessageSources, processCitations } from './citations.ts';
import { RefResolver, needsGenUi, renderGenUi, type LiveImage } from './genui.ts';
import { mergedInto, reportNodeIds } from './fragments.ts';
import type { CitationOccurrence, ConversationStats, NormConversation, RepresentationKind, Issue, ResearchRun } from './types.ts';
import { EXPORTER_NAME, EXPORTER_VERSION, estimateTokens, isProjectGizmo, nowIso, toIso } from '../shared/util.ts';

export interface NormalizeInput {
  conversationId: string;
  batch?: any | null;
  classic?: any | null;
  paged?: { messages: any[]; top: any; complete?: boolean } | null;
  share?: any | null;
  imported?: any | null;
  files?: any[] | null;
  textdocs?: any | null;
  representations?: NormConversation['representations'];
  captureIssues?: Issue[];
  /** Research runs already detected and enriched by retrieval (skips re-detection). */
  research?: ResearchRun[];
  capturedAt?: string;
  origin?: string;
}

function topLevel(obj: any): Record<string, unknown> | undefined {
  if (!obj || typeof obj !== 'object') return undefined;
  const { mapping, messages, page_info, ...rest } = obj;
  return rest;
}

function firstDefined<T>(...v: (T | null | undefined)[]): T | null {
  for (const x of v) if (x !== undefined && x !== null) return x;
  return null;
}

export function normalizeConversation(input: NormalizeInput): NormConversation {
  const graphInput: GraphInput = {
    batch: input.batch, classic: input.classic, share: input.share, imported: input.imported,
    paged: input.paged ? { messages: input.paged.messages, top: input.paged.top, complete: input.paged.complete } : null,
  };
  const g = buildGraph(graphInput);
  const issues: Issue[] = [...(input.captureIssues ?? []), ...g.issues];

  const tops: Partial<Record<RepresentationKind, Record<string, unknown>>> = {};
  if (input.batch) tops.batch = topLevel(input.batch);
  if (input.classic) tops.classic = topLevel(input.classic);
  if (input.paged?.top) tops.paged = input.paged.top;
  if (input.share) tops.share = topLevel(input.share);
  if (input.imported) tops.import = topLevel(input.imported);
  const t = (k: string) => firstDefined<any>((input.classic as any)?.[k], input.paged?.top?.[k], (input.batch as any)?.[k], (input.share as any)?.[k], (input.imported as any)?.[k]);

  const gizmoId: string | null = t('gizmo_id');
  const research = input.research ?? detectResearchRuns(g.nodes, g.order, g.active_path, input.files ?? null);
  if (!input.research) for (const r of research) compareRunReports(r);
  const canvases = extractCanvases(g.nodes, g.order, input.textdocs);
  const assets = discoverAssets(g.nodes, g.order, input.files ?? null);

  // Citations & sources (all branches)
  const registry = new SourceRegistry();
  const refs = new RefResolver(g.nodes);
  const citations: CitationOccurrence[] = [];
  const unresolvedRefs: { node_id: string; ref: string }[] = [];
  const unknownComponents: Record<string, number> = {};
  const components: Record<string, number> = {};
  const liveImages: (LiveImage & { node_id: string })[] = [];
  let fragmentsMerged = 0;
  const fileCites: { node_id: string; ref: string; file: string | null; file_id: string | null; lines: string | null }[] = [];
  const reportNodes = reportNodeIds(g.nodes, research);
  const refCheck = { refs: 0, confirmed: 0, from_chatgpt: 0, mismatched: [] as { node_id: string; ref: string; resolved: string; chatgpt: string[] }[] };
  for (const id of g.order) {
    const m = g.nodes[id].message;
    if (!m) continue;
    const md = m.metadata ?? {};
    if (md && typeof md === 'object' && Object.keys(md).length) collectMessageSources(md, registry);
    const text = (m.content?.parts ?? []).filter((p: unknown) => typeof p === 'string').join('');
    if (!text) continue;
    // Duplicate of a merged message (see model/fragments.ts): its citations are counted there.
    if (mergedInto(g.nodes, id)) { fragmentsMerged++; continue; }
    if (reportNodes.has(id)) continue; // a Deep Research report: processed with the research run below
    if (md.content_references?.length || md.citations?.length || /[\ue200-\ue2ff]|【\d+†/.test(text)) citations.push(...processCitations(text, md, registry, { style: 'numeric', nodeId: id }).occurrences);
    // Generative-UI markup (<Cite refs=…/>, <Link/>, …): citations resolve through search-result ref ids.
    if (needsGenUi(text, md, m.author?.role)) {
      const r = renderGenUi(text, { style: 'numeric', nodeId: id, registry, resolver: refs, genui: { source: text, components: md.genui_components, dil: md.model_dil_v2 } });
      citations.push(...r.occurrences);
      for (const ref of r.unresolved) unresolvedRefs.push({ node_id: id, ref });
      for (const u of r.unknown) unknownComponents[u] = (unknownComponents[u] ?? 0) + 1;
      for (const [k, v] of Object.entries(r.components)) components[k] = (components[k] ?? 0) + v;
      for (const im of r.liveImages) liveImages.push({ node_id: id, ...im });
      for (const fc of r.fileCites) fileCites.push({ node_id: id, ...fc });
      refCheck.refs += r.refCheck.refs; refCheck.confirmed += r.refCheck.confirmed; refCheck.from_chatgpt += r.refCheck.from_chatgpt;
      for (const mm of r.refCheck.mismatched) refCheck.mismatched.push({ node_id: id, ...mm });
    }
  }
  if (unresolvedRefs.length) issues.push({ severity: 'warning', code: 'citations.unresolved_refs', message: `${unresolvedRefs.length} citation reference(s) in ${new Set(unresolvedRefs.map(u => u.node_id)).size} message(s) match no search result recorded in the conversation; they are listed here and left out of the rendered text`, scope: 'citation', detail: unresolvedRefs.slice(0, 50) });
  if (Object.keys(unknownComponents).length) issues.push({ severity: 'warning', code: 'content.unknown_component', message: `Unrecognised ChatGPT component(s) kept as literal text: ${Object.entries(unknownComponents).map(([k, v]) => `${k} ×${v}`).join(', ')}`, scope: 'conversation', detail: unknownComponents });
  if (liveImages.length) {
    const withPage = liveImages.filter(i => i.page).length, imgs = liveImages.reduce((a, i) => a + i.images.length, 0);
    issues.push({ severity: 'info', code: 'content.live_images', message: `${liveImages.length} image(s) in answers come from a live web image search; ${withPage} are archived as links to their source page${imgs ? ` and ${imgs} image URL(s)` : ''} (the images themselves are third-party content and are not downloaded)`, scope: 'conversation', detail: liveImages });
  }
  if (fileCites.length) {
    const unknown = fileCites.filter(f => !f.file);
    issues.push({ severity: unknown.length ? 'warning' : 'info', code: 'citations.file_cites', message: `${fileCites.length} citation(s) of uploaded files${unknown.length ? `; ${unknown.length} could not be matched to a specific file and are shown by their reference id` : ', each matched to the attached file it names'}`, scope: 'citation', detail: fileCites.slice(0, 50) });
  }
  if (refCheck.mismatched.length) issues.push({ severity: 'warning', code: 'citations.ref_mismatch', message: `${refCheck.mismatched.length} citation(s) resolved to a different page than the one ChatGPT recorded for them`, scope: 'citation', detail: refCheck.mismatched.slice(0, 50) });
  for (const r of research) {
    if (r.report.markdown && r.report.message?.metadata) {
      const res = processCitations(r.report.markdown, r.report.message.metadata, registry, { style: 'numeric', nodeId: r.result_node ?? r.kickoff_node ?? r.id, researchId: r.id });
      citations.push(...res.occurrences);
      r.report.citations = res.occurrences.filter(o => o.source_ids.length).length;
      r.issues = r.issues.filter(i => i.code !== 'research.unresolved_citations');
      if (res.unresolved.length) r.issues.push({ severity: 'info', code: 'research.unresolved_citations', message: `${res.unresolved.length} citation marker(s) in the report had no matching reference metadata`, scope: 'citation', ref: r.id, detail: res.unresolved.slice(0, 20) });
    }
  }

  // One source namespace per conversation: research runs list the same records (same ids) as the
  // conversation-wide index, so an id means the same URL in every file and renderer.
  for (const r of research) {
    r.sources = r.sources.map(s => {
      const rec = registry.add({ url: s.url, title: s.title, snippet: s.snippet, attribution: s.attribution, pub_date: s.pub_date, kind: s.kind });
      for (const a of [...(s.aliases ?? []), ...(s.url && s.url !== rec.url ? [s.url] : [])]) { rec.aliases ??= []; if (a !== rec.url && !rec.aliases.includes(a)) rec.aliases.push(a); }
      for (const x of s.refs ?? []) { rec.refs ??= []; if (!rec.refs.includes(x)) rec.refs.push(x); }
      return rec;
    }).filter((rec, i, arr) => arr.indexOf(rec) === i);
    // Sources the report cites belong to the run even when no search listing mentions them.
    const have = new Set(r.sources.map(s => s.id));
    const byId = new Map(registry.list.map(s => [s.id, s]));
    for (const o of citations) if (o.research_id === r.id) for (const id of o.source_ids) {
      if (have.has(id)) continue;
      const rec = byId.get(id);
      if (rec) { r.sources.push(rec); have.add(id); }
    }
  }

  const nodesArr = Object.values(g.nodes);
  const msgs = nodesArr.filter(n => n.message);
  const visible = msgs.filter(n => !n.derived.hidden && (n.derived.kind === 'user' || n.derived.kind === 'assistant' || n.derived.kind === 'research-report'));
  const models: Record<string, number> = {};
  const cts: Record<string, number> = {};
  let chars = 0;
  for (const n of msgs) {
    if (n.derived.model && n.derived.role === 'assistant') models[n.derived.model] = (models[n.derived.model] ?? 0) + 1;
    if (n.derived.content_type) cts[n.derived.content_type] = (cts[n.derived.content_type] ?? 0) + 1;
    chars += n.derived.text.length;
  }
  for (const r of research) chars += r.report.chars;
  const stats: ConversationStats = {
    nodes: nodesArr.length,
    messages: msgs.length,
    visible_messages: visible.length,
    user_messages: msgs.filter(n => n.derived.role === 'user').length,
    assistant_messages: msgs.filter(n => n.derived.role === 'assistant').length,
    tool_messages: msgs.filter(n => n.derived.role === 'tool').length,
    hidden_messages: msgs.filter(n => n.derived.hidden).length,
    branches: g.branches.length,
    branch_points: nodesArr.filter(n => n.children.length > 1).length,
    models, content_types: cts,
    components,
    fragments_merged: fragmentsMerged || undefined,
    cite_ref_check: refCheck.refs ? { refs: refCheck.refs, confirmed: refCheck.confirmed, from_chatgpt: refCheck.from_chatgpt, mismatched: refCheck.mismatched.length } : undefined,
    research_runs: research.length,
    canvases: canvases.length,
    assets: assets.filter(a => a.category !== 'citation-file').length,
    citations: citations.length,
    sources: registry.list.length,
    chars,
    est_tokens: estimateTokens(msgs.map(n => n.derived.text).join('\n')) + research.reduce((a, r) => a + estimateTokens(r.report.markdown ?? ''), 0),
  };

  const id = input.conversationId;
  const origin = input.origin ?? 'https://chatgpt.com';
  const url = gizmoId ? `${origin}/g/${gizmoId}/c/${id}` : `${origin}/c/${id}`;

  for (const c of canvases) issues.push(...c.issues);

  return {
    schema: 'clx.conversation/1',
    id,
    title: t('title'),
    create_time: toIso(t('create_time')),
    update_time: toIso(t('update_time')),
    workspace_id: t('workspace_id'),
    gizmo_id: gizmoId,
    gizmo_type: t('gizmo_type'),
    project_id: isProjectGizmo(gizmoId) ? gizmoId : null,
    is_archived: t('is_archived'),
    is_temporary_chat: t('is_temporary_chat'),
    default_model_slug: t('default_model_slug'),
    conversation_origin: t('conversation_origin'),
    url,
    top_level: tops,
    current_node: g.current_node,
    visible_current_node: g.visible_current_node,
    roots: g.roots,
    nodes: g.nodes,
    order: g.order,
    active_path: g.active_path,
    branches: g.branches,
    research,
    canvases,
    assets,
    citations,
    sources: registry.list,
    stats,
    representations: input.representations ?? [],
    issues,
    captured_at: input.capturedAt ?? nowIso(),
    exporter: { name: EXPORTER_NAME, version: EXPORTER_VERSION },
  };
}
