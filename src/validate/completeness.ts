// Completeness verification for one conversation export.
//
// Status is computed from evidence, never from "no exception was thrown". Each check records
// pass/warn/fail with detail. Limitations that come from the platform (e.g. a deleted backing
// conversation) are distinguished from exporter failures.

import type { CompletenessReport, CompletenessStatus, Issue, NormConversation } from '../model/types.ts';
import { nowIso } from '../shared/util.ts';
import { mergedInto, reportNodeIds } from '../model/fragments.ts';

export interface ValidationContext {
  /** Representations requested (so a disabled representation is not reported as missing). */
  requested: { batch: boolean; classic: boolean; paged: boolean; files: boolean };
  pagedComplete: boolean | null;
  assetsRequested: boolean;
  researchRequested: boolean;
  /** Conversation was streaming / in progress at capture time. */
  inProgress?: boolean;
}

export function validateConversation(conv: NormConversation, ctx: ValidationContext): CompletenessReport {
  const checks: CompletenessReport['checks'] = [];
  const missing: CompletenessReport['missing'] = [];
  const issues: Issue[] = [...conv.issues];
  const ck = (id: string, label: string, result: 'pass' | 'warn' | 'fail' | 'n/a', detail?: string) => checks.push({ id, label, result, detail });

  const repOk = (k: string) => conv.representations.find(r => r.kind === k)?.ok ?? false;
  const nodeCount = Object.keys(conv.nodes).length;

  // --- representation coverage ---
  const imported = repOk('import') || repOk('share');
  const got = (['batch', 'classic', 'paged', 'share', 'import'] as const).filter(k => repOk(k));
  const wanted = imported ? got : (['batch', 'classic', 'paged'] as const).filter(k => ctx.requested[k]);
  const lacking = wanted.filter(k => !(got as readonly string[]).includes(k));
  ck('reps', 'Conversation representations retrieved', !got.length ? 'fail' : lacking.length ? 'warn' : 'pass', imported ? `${got.join(', ')} (from an existing export file)` : `${got.join(', ') || 'none'} of ${wanted.join(', ')}${lacking.length ? ` (missing: ${lacking.join(', ')})` : ''}`);
  if (!got.length) {
    return finalize(conv, 'extraction-failed', 'No conversation data could be retrieved', checks, missing, issues);
  }

  // --- graph integrity ---
  ck('root', 'Graph has exactly one root', conv.roots.length === 1 ? 'pass' : conv.roots.length ? 'warn' : 'fail', `${conv.roots.length} root(s)`);
  const missingParents = issues.filter(i => i.code === 'graph.missing_parent');
  ck('parents', 'All parent references resolve', missingParents.length ? 'fail' : 'pass', missingParents.length ? `${missingParents.length} dangling` : undefined);
  for (const i of missingParents) missing.push({ kind: 'node', ref: String((i.message.match(/parent (\S+)/) ?? [])[1] ?? i.ref), reason: 'referenced parent node not returned by any representation' });
  const cycles = issues.filter(i => i.code === 'graph.cycle');
  ck('cycles', 'No cycles', cycles.length ? 'fail' : 'pass');
  ck('current', 'Current node present', conv.current_node ? 'pass' : 'fail', conv.current_node ?? 'missing');
  const unreachable = issues.find(i => i.code === 'graph.unreachable');
  ck('reach', 'All nodes reachable from root', unreachable ? 'warn' : 'pass', unreachable?.message);

  // representation agreement: every classic/paged node must exist in the merged graph (always true by construction),
  // and the batch graph should be a superset of classic.
  const tlClassic = conv.top_level.classic as any;
  const tlBatch = conv.top_level.batch as any;
  if (repOk('batch') && repOk('classic')) {
    const notInBatch = Object.values(conv.nodes).filter(n => n.present_in.includes('classic') && !n.present_in.includes('batch') && n.message).length;
    ck('superset', 'Full-history graph contains every visible node', notInBatch ? 'warn' : 'pass', notInBatch ? `${notInBatch} node(s) only in classic representation` : `batch ${Object.values(conv.nodes).filter(n => n.present_in.includes('batch')).length} ⊇ classic ${Object.values(conv.nodes).filter(n => n.present_in.includes('classic')).length}`);
  }
  if (repOk('paged')) ck('paged', 'Paged history fully paginated', ctx.pagedComplete === false ? 'warn' : 'pass', ctx.pagedComplete === false ? 'pagination stopped before the first message' : undefined);
  if (tlClassic && tlBatch && tlClassic.update_time && tlBatch.update_time && Math.abs(Number(new Date(tlClassic.update_time)) - Number(new Date(tlBatch.update_time))) > 2000 && typeof tlClassic.update_time === 'string') {
    ck('stable', 'Conversation unchanged during capture', 'warn', 'update_time differs between representations');
  }

  // --- messages ---
  const msgs = Object.values(conv.nodes).filter(n => n.message);
  const emptyVisible = msgs.filter(n => !n.derived.hidden && (n.derived.kind === 'assistant' || n.derived.kind === 'user') && !n.derived.text.trim() && !(n.message.content?.parts ?? []).some((p: any) => p && typeof p === 'object'));
  ck('content', 'Visible messages have content', emptyVisible.length ? 'warn' : 'pass', emptyVisible.length ? `${emptyVisible.length} visible message(s) are empty (may be tool-only turns)` : undefined);
  const unfinished = msgs.filter(n => n.derived.role === 'assistant' && n.derived.status && !['finished_successfully', 'finished_partial_completion'].includes(n.derived.status));
  // A message still marked in_progress long after it was written is an interrupted response
  // (generation stopped and never finished), not a live one: the capture is not a snapshot of it.
  const captured = Date.parse(conv.captured_at ?? '') / 1000;
  const lastTouch = (n: typeof msgs[number]) => Math.max(Number(n.message.update_time) || 0, Number(n.message.create_time) || 0);
  const live = unfinished.filter(n => n.derived.status === 'in_progress' && (!Number.isFinite(captured) || !lastTouch(n) || captured - lastTouch(n) < 15 * 60));
  const interrupted = unfinished.filter(n => n.derived.status === 'in_progress' && !live.includes(n));
  const inProgress = ctx.inProgress || live.length > 0;
  ck('status', 'Assistant messages finished', unfinished.length ? 'warn' : 'pass', unfinished.length
    ? [live.length ? `${live.length} still generating at capture time` : '', interrupted.length ? `${interrupted.length} interrupted (marked in progress, last updated ${Math.round((captured - Math.max(...interrupted.map(lastTouch))) / 60)}+ min before capture; kept exactly as ChatGPT stored them)` : '',
      ...Object.entries(unfinished.filter(n => n.derived.status !== 'in_progress').reduce((acc: Record<string, number>, n) => { acc[n.derived.status!] = (acc[n.derived.status!] ?? 0) + 1; return acc; }, {})).map(([k, v]) => `${v} with status ${k}`)].filter(Boolean).join('; ')
    : undefined);
  const truncated = msgs.filter(n => n.message.metadata?.finish_details?.type === 'max_tokens' || n.message.metadata?.is_complete === false);
  if (truncated.length) ck('truncation', 'No responses cut off by the model', 'warn', `${truncated.length} response(s) ended early (max_tokens / is_complete=false) — this is how ChatGPT stored them`);
  const unknownTypes = Object.keys(conv.stats.content_types).filter(t => !KNOWN_CONTENT_TYPES.has(t));
  ck('types', 'All content types recognized', unknownTypes.length ? 'warn' : 'pass', unknownTypes.length ? `Preserved raw: ${unknownTypes.join(', ')}` : undefined);

  // --- research ---
  let researchIncomplete = 0;
  if (conv.research.length) {
    for (const r of conv.research) {
      const ok = !!r.report.markdown && r.report.chars > 0;
      const expected = r.status === 'completed' || r.status === 'unknown';
      if (!ok && expected) {
        researchIncomplete++;
        missing.push({ kind: 'research-report', ref: r.id, reason: r.issues.map(i => i.message).join('; ') || 'report body not found' });
      }
    }
    const withActivity = conv.research.filter(r => r.activity.length > 0).length;
    const notStarted = conv.research.filter(r => r.status === 'not_started' && !r.report.markdown).length;
    const needed = conv.research.length - notStarted;
    ck('research', 'Deep Research reports retrieved', researchIncomplete ? 'fail' : 'pass', `${needed - researchIncomplete}/${needed} reports${notStarted ? ` (+${notStarted} research plan(s) that never started: the task conversation ends at the plan; plan kept)` : ''}; ${withActivity} with activity timeline; sources: ${conv.research.reduce((a, r) => a + r.sources.length, 0)}`);
    // Report versions: compared on content, structure and citation targets (model/reportcompare.ts).
    const compared = conv.research.filter(r => r.consistency.length);
    if (compared.length) {
      const differing = compared.filter(r => r.consistency.some(c => c.canonical_equal === false || c.citation_targets_equal === false || c.citation_markers_equal === false || c.equal === false));
      ck('research-consistency', 'Report versions agree (content, headings, tables, citations)', differing.length ? 'warn' : 'pass',
        compared.map(r => r.consistency.map(c => `${c.compared.join(' vs ')}: ${c.detail}`).join('; ')).join(' | '));
    } else if (conv.research.some(r => r.report.markdown)) {
      ck('research-consistency', 'Report versions agree (content, headings, tables, citations)', 'n/a', 'only one version of each report was retrieved, so there was nothing to compare');
    }
    // Activity: every raw activity record must be accounted for (step, merged duplicate, or excluded with a reason).
    const recs = conv.research.flatMap(r => r.activity_reconciliation ?? []);
    if (recs.length) {
      const bad = recs.filter(x => Object.values(x.categories).reduce((a, b) => a + b, 0) !== x.messages);
      ck('research-activity', 'Every research activity record accounted for', bad.length ? 'warn' : 'pass', recs.map(x => {
        const cats = Object.entries(x.categories).map(([k, v]) => `${v} ${k}`).join(', ');
        return `${x.source}${x.used ? '' : ' (not shown; another version was fuller)'}: ${x.messages} record(s) → ${x.events} step(s) [${cats}]${x.sources_listed != null ? `; ${x.sources_listed} sources listed, ${x.sources_distinct} distinct, ${x.sources_new} not already known` : ''}`;
      }).join(' | '));
    } else if (conv.research.length) {
      ck('research-activity', 'Every research activity record accounted for', 'n/a', 'no activity records were retrieved');
    }
  } else {
    ck('research', 'Deep Research reports retrieved', 'n/a', 'no research runs detected');
  }

  // --- canvases ---
  const canvasIssues = conv.canvases.flatMap(c => c.issues.filter(i => i.severity !== 'info'));
  ck('canvas', 'Canvas / writing blocks reconstructed', conv.canvases.length ? (canvasIssues.length ? 'warn' : 'pass') : 'n/a', conv.canvases.length ? `${conv.canvases.length} document(s)${canvasIssues.length ? `, ${canvasIssues.length} issue(s)` : ''}` : undefined);

  // --- assets ---
  const realAssets = conv.assets.filter(a => a.category !== 'citation-file');
  let assetsMissing = 0;
  if (ctx.assetsRequested && realAssets.length) {
    const copies = realAssets.filter(a => a.copy_of && realAssets.some(b => b.id === a.copy_of!.asset_id && b.status === 'downloaded'));
    for (const a of realAssets) {
      if (copies.includes(a)) continue; // the file it copies is archived (checked above)
      if (a.status !== 'downloaded' && a.status !== 'skipped') {
        assetsMissing++;
        missing.push({ kind: 'asset', ref: a.name ?? a.server_id ?? a.id, reason: `${a.status}${a.status_detail ? `: ${a.status_detail}` : ''}` });
      }
    }
    const subs = realAssets.filter(a => a.is_substitute).length;
    ck('assets', 'Original files downloaded', assetsMissing ? 'warn' : 'pass', `${realAssets.length - assetsMissing - copies.length}/${realAssets.length} downloaded${copies.length ? `, ${copies.length} sandbox cop${copies.length === 1 ? 'y' : 'ies'} of archived files (same name and byte size; the copy itself returned ${[...new Set(copies.map(c => c.status))].join('/')})` : ''}${subs ? `, ${subs} substitutes` : ''}; ${new Set(realAssets.filter(a => a.sha256).map(a => a.sha256)).size} distinct file(s) by SHA-256`);
    const conflicts = realAssets.filter(a => a.mime_conflict).length;
    if (conflicts) ck('asset-types', 'File types match declarations', 'warn', `${conflicts} mismatch(es) recorded`);
  } else {
    ck('assets', 'Original files downloaded', realAssets.length ? 'warn' : 'n/a', realAssets.length ? `${realAssets.length} file(s) referenced; downloading was disabled` : 'no files referenced');
    if (realAssets.length && !ctx.assetsRequested) for (const a of realAssets) missing.push({ kind: 'asset', ref: a.name ?? a.server_id ?? a.id, reason: 'not requested (file download disabled)' });
  }

  // --- citations ---
  // Measured coverage: every citation marker in the text must map to at least one source.
  const cov = citationCoverage(conv);
  const frac = (x: { found: number; mapped: number; hidden: number }) => `${x.mapped}/${x.found - x.hidden}`;
  const rc = conv.stats.cite_ref_check;
  const hiddenCites = conv.citations.filter(o => o.hidden);
  const hiddenProducts = hiddenCites.reduce((n, o) => n + (o.products?.length ?? 0), 0);
  ck('citations', 'Every citation marker maps to a source', cov.all.found === cov.all.mapped + cov.all.hidden && !rc?.mismatched ? 'pass' : 'warn',
    cov.all.found
      ? `${frac(cov.all)} markers mapped (answers ${frac(cov.answers)}, Deep Research ${frac(cov.research)})${cov.all.hidden ? `; ${cov.all.hidden} more ChatGPT marked invalid and does not display (kept in the data with their ref ids${hiddenProducts ? `, naming ${hiddenProducts} product(s) from the answer's own product list` : ''}; not rendered, as in ChatGPT)` : ''}; ${conv.sources.length} sources indexed${conv.stats.fragments_merged ? `; ${conv.stats.fragments_merged} hidden answer fragment(s) not double-counted (their text is in the merged answer)` : ''}${rc ? `; ${rc.confirmed}/${rc.refs} <Cite> refs confirmed against the URLs ChatGPT recorded${rc.from_chatgpt ? `, ${rc.from_chatgpt} taken from ChatGPT's record` : ''}${rc.mismatched ? `, ${rc.mismatched} MISMATCHED` : ''}` : ''}${cov.unmapped.length ? `; unmapped: ${cov.unmapped.slice(0, 5).join(', ')}` : ''}`
      : `no citation markers in the text; ${conv.sources.length} sources indexed`);

  // --- status ---
  let status: CompletenessStatus;
  let summary: string;
  const graphBroken = checks.some(c => ['root', 'parents', 'cycles', 'current'].includes(c.id) && c.result === 'fail');
  const repsPartial = checks.find(c => c.id === 'reps')?.result !== 'pass';
  if (inProgress) { status = 'in-progress-snapshot'; summary = 'Conversation was still generating at capture time; this is a snapshot.'; }
  else if (graphBroken) { status = 'partial-graph'; summary = 'The conversation graph has gaps (see missing nodes).'; }
  else if (researchIncomplete) { status = 'complete-messages-incomplete-research'; summary = `All messages captured, but ${researchIncomplete} Deep Research report(s) could not be retrieved.`; }
  else if (assetsMissing) { status = 'complete-with-partial-assets'; summary = `Conversation and reports complete; ${assetsMissing} file(s) could not be downloaded.`; }
  else if (repsPartial) { status = 'partial-supplemental'; summary = 'Conversation captured, but not every requested representation was retrievable.'; }
  else if (!ctx.assetsRequested && realAssets.length) { status = 'complete-with-partial-assets'; summary = 'Conversation complete; referenced files were not downloaded (disabled in settings).'; }
  else { status = 'verified-complete'; summary = `Verified complete for the requested accessible scope (${nodeCount} nodes, ${conv.branches.length} branch(es), ${conv.research.length} research run(s), ${realAssets.length} file(s)).`; }

  return finalize(conv, status, summary, checks, missing, issues);
}

const CITE_SITES = /\ue200cite\ue202[^\ue201]*\ue201|\u3010\d+\u2020[^\u3011]*\u3011|<Cite\b[^>]*>/g;

/**
 * Counts citation markers in assistant text and Deep Research reports (PUA markers, legacy
 * 【n†…】 markers, generative-UI <Cite> tags) and how many map to a source in conv.citations.
 */
export function citationCoverage(conv: NormConversation) {
  const mapped = new Map<string, number>(), hidden = new Map<string, number>();
  for (const o of conv.citations) {
    if (!o.marker) continue;
    const k = `${o.research_id ?? o.node_id}\u0000${o.marker}`;
    if (o.source_ids.length) mapped.set(k, (mapped.get(k) ?? 0) + 1);
    else if (o.hidden) hidden.set(k, (hidden.get(k) ?? 0) + 1);
  }
  const answers = { found: 0, mapped: 0, hidden: 0 }, research = { found: 0, mapped: 0, hidden: 0 };
  const reportNodes = reportNodeIds(conv.nodes, conv.research);
  const unmapped: string[] = [];
  const scan = (scope: string, text: string, acc: { found: number; mapped: number; hidden: number }, where: string) => {
    // A <Cite> tag inside a code block or inline code is literal text, not a citation.
    const code: [number, number][] = [];
    for (const m of text.matchAll(/(^|\n)(```|~~~)[^\n]*\n[\s\S]*?(\n\2[^\n]*|$)|`[^`\n]+`/g)) code.push([m.index!, m.index! + m[0].length]);
    const inCode = (i: number) => code.some(([a, b]) => i >= a && i < b);
    for (const m of text.matchAll(CITE_SITES)) {
      if (m[0].startsWith('<') && inCode(m.index!)) continue;
      acc.found++;
      const k = `${scope}\u0000${m[0]}`;
      const n = mapped.get(k) ?? 0;
      const h = hidden.get(k) ?? 0;
      // ChatGPT's own record says this citation is not displayed (e.g. flagged invalid): accounted for, not lost.
      if (n > 0) { acc.mapped++; mapped.set(k, n - 1); } else if (h > 0) { acc.hidden++; hidden.set(k, h - 1); } else unmapped.push(`${where}: ${m[0].replace(/[\ue200-\ue2ff]/g, '|').slice(0, 80)}`);
    }
  };
  for (const id of conv.order) {
    const m = conv.nodes[id]?.message;
    if (!m || m.author?.role !== 'assistant' || mergedInto(conv.nodes, id) || reportNodes.has(id)) continue;
    const text = (m.content?.parts ?? []).filter((p: unknown) => typeof p === 'string').join('');
    if (text) scan(id, text, answers, `message ${id.slice(0, 8)}`);
  }
  for (const r of conv.research) if (r.report.markdown) scan(r.id, r.report.markdown, research, `report ${r.id}`);
  return { answers, research, all: { found: answers.found + research.found, mapped: answers.mapped + research.mapped, hidden: answers.hidden + research.hidden }, unmapped };
}

function finalize(conv: NormConversation, status: CompletenessStatus, summary: string, checks: CompletenessReport['checks'], missing: CompletenessReport['missing'], issues: Issue[]): CompletenessReport {
  const known: string[] = [];
  if (conv.research.some(r => r.backing_conversation_id)) known.push('Deep Research backing conversations are deleted by ChatGPT after the run; their internal transcripts are not retrievable. Reports, plans, activity and sources are captured from the widget state, Library file and app state instead.');
  if (conv.research.some(r => r.flavor === 'legacy-inline')) known.push('Legacy (2025) Deep Research activity comes from the task stream; ChatGPT may expire these streams.');
  known.push('Private model reasoning is not exposed by ChatGPT; only the reasoning summaries ChatGPT shows are archived.');
  return {
    schema: 'clx.completeness/1',
    conversation_id: conv.id,
    status, summary, checks,
    counts: {
      nodes: conv.stats.nodes, messages: conv.stats.messages, visible_messages: conv.stats.visible_messages, hidden_messages: conv.stats.hidden_messages,
      branches: conv.stats.branches, research_runs: conv.stats.research_runs, canvases: conv.stats.canvases, assets: conv.stats.assets,
      assets_downloaded: conv.assets.filter(a => a.status === 'downloaded').length, citations: conv.stats.citations, sources: conv.stats.sources,
      ...(() => { const c = citationCoverage(conv); return { citation_markers: c.all.found, citation_markers_mapped: c.all.mapped, citation_markers_hidden_by_chatgpt: c.all.hidden }; })(),
    },
    missing,
    issues,
    known_limitations: known,
    generated_at: nowIso(),
  };
}

export const KNOWN_CONTENT_TYPES = new Set([
  'text', 'multimodal_text', 'code', 'execution_output', 'thoughts', 'reasoning_recap', 'tether_quote', 'tether_browsing_display',
  'sonic_webpage', 'system_error', 'model_editable_context', 'user_editable_context', 'computer_output',
]);

export function statusLabel(s: CompletenessStatus): string {
  return ({
    'verified-complete': 'Verified complete',
    'complete-with-partial-assets': 'Complete (some files unavailable)',
    'complete-messages-incomplete-research': 'Messages complete — research incomplete',
    'partial-graph': 'Partial conversation graph',
    'partial-supplemental': 'Partial supplemental content',
    'in-progress-snapshot': 'In-progress snapshot',
    'inaccessible': 'Not accessible',
    'extraction-failed': 'Extraction failed',
    'verification-inconclusive': 'Verification inconclusive',
  } as Record<CompletenessStatus, string>)[s];
}
