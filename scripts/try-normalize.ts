import { readFileSync } from 'node:fs';
import { normalizeConversation } from '../src/model/normalize.ts';
import { validateConversation } from '../src/validate/completeness.ts';
import { renderConversationMarkdown } from '../src/render/markdown.ts';
import { applyLibraryJson, applyMcpState, applyTaskStream, finalizeRun } from '../src/provider/research.ts';
import { SourceRegistry } from '../src/model/citations.ts';

const which = process.argv[2] ?? 'baseline';
const fx = JSON.parse(readFileSync(`test/fixtures/local/${which}.json`, 'utf8'));
const id = fx.batch.id ?? fx.classic?.conversation_id;
const paged = fx.paged ? { messages: fx.paged.messages, top: (({ messages, page_info, ...r }) => r)(fx.paged), complete: true } : null;
const conv = normalizeConversation({ conversationId: id, batch: fx.batch, classic: fx.classic, paged, files: fx.files ?? null,
  representations: [{ kind: 'batch', ok: !!fx.batch, node_count: null, raw_path: null }, { kind: 'classic', ok: !!fx.classic, node_count: null, raw_path: null }, { kind: 'paged', ok: !!paged, node_count: null, raw_path: null }] });
for (const r of conv.research) {
  const reg = new SourceRegistry();
  if (r.library_file_id && fx.library?.[r.library_file_id]) applyLibraryJson(r, fx.library[r.library_file_id], 'x', reg);
  if (fx.getState && r.session_id) applyMcpState(r, fx.getState, 'y', reg);
  if (fx.stream && r.task_id) applyTaskStream(r, fx.stream, true, 'z', reg);
  finalizeRun(r, reg);
}
console.log('nodes', conv.stats.nodes, 'msgs', conv.stats.messages, 'visible', conv.stats.visible_messages, 'branches', conv.branches.length, 'active', conv.active_path.length);
console.log('research', conv.research.map(r => ({ id: r.id, flavor: r.flavor, status: r.status, title: r.title, chars: r.report.chars, src: r.report.source_of_truth, acts: r.activity.length, sources: r.sources.length, reps: r.representations.map(x => `${x.source}:${x.ok}:${x.report_chars}`), issues: r.issues.map(i => i.code) })));
console.log('assets', conv.assets.map(a => `${a.category}|${a.name}|${a.server_id}|${a.status}`));
console.log('canvases', conv.canvases.map(c => `${c.id}|${c.versions.length}|${c.title}`));
console.log('citations', conv.citations.length, 'sources', conv.sources.length);
console.log('issues', conv.issues.map(i => i.code));
const v = validateConversation(conv, { requested: { batch: true, classic: true, paged: true, files: true }, pagedComplete: true, assetsRequested: false, researchRequested: true });
console.log('STATUS', v.status, '-', v.summary);
for (const c of v.checks) console.log('  ', c.result.padEnd(4), c.label, c.detail ?? '');
const md = renderConversationMarkdown(conv, { includeResearchActivity: true });
(await import('node:fs')).writeFileSync(`out/${which}.md`, md);
console.log('md chars', md.length);
