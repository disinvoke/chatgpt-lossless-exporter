// Deep Research activity accounting and report comparison (synthetic data, real structure).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildActivity, emptyRun, applyMcpState, applyBackingConversation } from '../../src/provider/research.ts';
import { compareReports, canonicalReport } from '../../src/model/reportcompare.ts';
import { SourceRegistry } from '../../src/model/citations.ts';

const t0 = 1_800_000_000;
const search = (i: number, qs: string[], title = `Step ${i}`) => ({ author: { role: 'assistant' }, create_time: t0 + i, content: { content_type: 'text', parts: [''] }, metadata: { search_queries: qs.map(q => ({ type: 'search', q })), reasoning_title: title } });
const echo = (i: number, qs: string[]) => ({ author: { role: 'tool', name: 'web.run' }, create_time: t0 + i, content: { content_type: 'text', parts: [''] }, metadata: { search_model_queries: { type: 'search_model_queries', queries: qs } } });
const results = (i: number, urls: string[]) => ({ author: { role: 'tool', name: 'web.run' }, create_time: t0 + i, content: { content_type: 'text', parts: [''] }, metadata: { search_result_groups: [{ domain: 'example.com', entries: urls.map(url => ({ url, title: url.slice(-3) })) }] } });
const recap = (i: number, text: string) => ({ author: { role: 'assistant' }, create_time: t0 + i, content: { content_type: 'reasoning_recap', content: text }, metadata: {} });

test('activity: every record is a step, a merged duplicate, or excluded with a reason', () => {
  const msgs = [
    search(1, ['roblox inventory', 'roblox quests']),
    echo(2, ['roblox quests', 'roblox inventory']), // same set, different order → merged
    results(3, ['https://example.com/aaa', 'https://example.com/bbb']),
    search(4, ['roblox pets']),
    echo(5, ['roblox pets']),
    echo(6, ['orphan echo query']), // no matching search → kept as a search
    recap(7, 'Thought for 12m 46s'),
    recap(8, ''), // empty → excluded
    { author: { role: 'assistant' }, create_time: t0 + 9, content: { content_type: 'text', parts: [''] }, metadata: {} }, // empty → excluded
    { author: { role: 'assistant' }, create_time: t0 + 10, content: { content_type: 'thoughts', thoughts: [{ summary: 'A', content: 'one' }, { summary: 'B', content: 'two' }] }, metadata: {} }, // two steps, one record
  ];
  const { events, reconciliation: r } = buildActivity(msgs, 'mcp-get-state', 'raw.json');
  assert.equal(r.messages, 10);
  assert.equal(Object.values(r.categories).reduce((a, b) => a + b, 0), 10, 'categories count records, not steps');
  assert.equal(r.categories.search, 3);
  assert.equal(r.categories['search echo (merged)'], 2);
  assert.equal(r.categories.search_results, 1);
  assert.equal(r.categories.reasoning_recap, 1);
  assert.equal(r.categories['empty (excluded)'], 2);
  assert.deepEqual(r.merged.map(m => [m.index, m.into]), [[1, 0], [4, 3]]);
  assert.deepEqual(r.excluded.map(x => x.index), [7, 8]);
  assert.equal(r.events, events.length);
  assert.equal(events.length, 7);
  assert.deepEqual(events.map(e => e.kind), ['search', 'search_results', 'search', 'search', 'reasoning_recap', 'thought', 'thought'], 'chronological');
  assert.equal(r.categories['thought (2 steps in one record)'], 1);
  assert.equal(events[0].title, 'Step 1', 'step title kept');
  assert.deepEqual(events[1].results?.map(x => x.url), ['https://example.com/aaa', 'https://example.com/bbb']);
  assert.deepEqual(events[3].query, ['orphan echo query']);
});

const REPORT = [
  '# Title',
  '',
  'Intro with a claim.citeturn1search0',
  '',
  '## Section',
  '',
  '| A | B |',
  '|---|---|',
  '| 1 | 2 |',
  '',
  'More text.citeturn1search1',
].join('\n');
const msgFor = (text: string, urls: string[]) => ({
  content: { parts: [text] },
  metadata: { content_references: [
    { matched_text: 'citeturn1search0', items: [{ url: urls[0] }] },
    { matched_text: 'citeturn1search1', items: [{ url: urls[1] }] },
  ] },
});

test('report comparison: identical versions agree on text, structure and citation targets', () => {
  const c = compareReports({ source: 'library-file', text: REPORT, message: msgFor(REPORT, ['https://a.example/', 'https://b.example/']) }, { source: 'widget-state', text: REPORT, message: msgFor(REPORT, ['https://a.example/', 'https://b.example/']) });
  assert.equal(c.equal, true);
  assert.equal(c.identical_text, true);
  assert.equal(c.fingerprints[0].headings.length, 2);
  assert.equal(c.fingerprints[0].tables, 1);
  assert.equal(c.fingerprints[0].table_rows, 2);
  assert.equal(c.fingerprints[0].citation_markers, 2);
  assert.match(c.detail, /byte-identical/);
  assert.match(c.detail, /same sources \(2 markers\)/);
});

test('report comparison: same length but different content is a difference, with its location', () => {
  const other = REPORT.replace('claim', 'CLAIM'); // same length
  assert.equal(other.length, REPORT.length);
  const c = compareReports({ source: 'a', text: REPORT }, { source: 'b', text: other });
  assert.equal(c.equal, false);
  assert.equal(c.canonical_equal, false);
  assert.equal(c.first_difference?.line, 3);
  assert.equal(c.lines_added, 1);
  assert.equal(c.lines_removed, 1);
});

test('report comparison: a citation pointing to a different source is caught', () => {
  const c = compareReports({ source: 'a', text: REPORT, message: msgFor(REPORT, ['https://a.example/', 'https://b.example/']) }, { source: 'b', text: REPORT, message: msgFor(REPORT, ['https://a.example/', 'https://WRONG.example/']) });
  assert.equal(c.identical_text, true);
  assert.equal(c.citation_targets_equal, false);
  assert.equal(c.equal, false);
  assert.equal(c.citation_target_differences?.length, 1);
});

test('report comparison: whitespace / line-ending differences are formatting only', () => {
  const crlf = REPORT.replace(/\n/g, '\r\n') + '   \r\n';
  const c = compareReports({ source: 'a', text: REPORT }, { source: 'b', text: crlf });
  assert.equal(c.identical_text, false);
  assert.equal(c.canonical_equal, true);
  assert.equal(c.equal, true);
  assert.equal(canonicalReport(crlf), canonicalReport(REPORT));
});

test('legacy citations with shifted offsets map to their own marker and never delete text', async () => {
  const { processCitations, SourceRegistry } = await import('../../src/model/citations.ts');
  const text = 'Alpha PovaLorocAwaf【31†L1378-L1381】 and beta【25†L603-L611】.';
  const m1 = text.indexOf('【31'), m2 = text.indexOf('【25');
  const md = { citations: [
    // offsets 8 characters early (as left by a length-changing rewrite of earlier text)
    { start_ix: m1 - 8, end_ix: m1 - 8 + 16, metadata: { url: 'https://a.example/', title: 'A', extra: { cited_message_idx: 31, start_line_num: 1378, end_line_num: 1381 } } },
    // exact offsets
    { start_ix: m2, end_ix: m2 + '【25†L603-L611】'.length, metadata: { url: 'https://b.example/', title: 'B', extra: { cited_message_idx: 25, start_line_num: 603, end_line_num: 611 } } },
    // offsets pointing at plain words, no way to tell its marker → recorded, nothing replaced
    { start_ix: 0, end_ix: 5, metadata: { url: 'https://c.example/', title: 'C' } },
  ] };
  const r = processCitations(text, md, new SourceRegistry(), { style: 'numeric', nodeId: 'n' });
  assert.match(r.text, /^Alpha PovaLorocAwaf\[\[1\]\]\(https:\/\/a\.example\/\) and beta\[\[2\]\]\(https:\/\/b\.example\/\)\.$/);
  assert.equal(r.occurrences.length, 2);
  assert.equal(r.occurrences[0].marker, '【31†L1378-L1381】');
  assert.ok(r.unresolved.some(u => /does not point at a marker/.test(u)));
});

test('get_state that returns another run\'s state (identical message ids) is not merged into this run', () => {
  const owners = new Map<string, string>();
  const state = { _meta: { deep_research_widget_messages: [search(1, ['a']), recap(2, 'Worked for 2m')].map((m, i) => ({ ...m, id: `m${i}` })), source_searches: [] } };
  const a = emptyRun('dr_a', 'app-widget'), b = emptyRun('dr_b', 'app-widget');
  applyMcpState(a, state, 'research/a/mcp-get-state.raw.json', new SourceRegistry(), owners);
  applyMcpState(b, state, 'research/b/mcp-get-state.raw.json', new SourceRegistry(), owners);
  assert.ok(a.activity.length > 0);
  assert.equal(b.activity.length, 0);
  assert.equal(b.representations[0].ok, false);
  assert.match(b.representations[0].note ?? '', /same state as research run dr_a/);
  assert.ok(b.issues.some(i => i.code === 'research.state_duplicate'));
});

test('backing task conversation: supplies a missing report, or shows research never started', () => {
  const conv = (msgs: any[]) => {
    const mapping: Record<string, any> = { root: { id: 'root', message: null, parent: null, children: [] } };
    let prev = 'root';
    msgs.forEach((m, i) => { const id = `n${i}`; mapping[id] = { id, parent: prev, children: [], message: { id, ...m } }; mapping[prev].children.push(id); prev = id; });
    return { mapping, current_node: prev };
  };
  const u = (t: string) => ({ author: { role: 'user' }, content: { content_type: 'text', parts: [t] }, status: 'finished_successfully' });
  const a = (t: string, ct = 'text') => ({ author: { role: 'assistant' }, content: { content_type: ct, parts: [t] }, status: 'finished_successfully' });
  const plan = 'Here is the plan I will follow to research this query:\n- Retrieve pricing\n- Compare providers';
  const report = `# Provider report\n\n${'Findings. '.repeat(80)}`;

  const notStarted = emptyRun('dr_x', 'app-widget');
  applyBackingConversation(notStarted, conv([u('earlier'), a('earlier answer'), u('# Deep Research Task Guidelines ...'), a(plan)]), 'research/x/backing-conversation.raw.json');
  assert.equal(notStarted.status, 'not_started');
  assert.equal(notStarted.report.markdown, null);
  assert.equal((notStarted.plan as any).plan_text, plan);
  assert.ok(notStarted.issues.some(i => i.code === 'research.not_started'));
  assert.match(notStarted.representations[0].note ?? '', /ends at the proposed plan/);

  // A plan proposed moments ago may still start: not concluded.
  const fresh = emptyRun('dr_z', 'app-widget');
  const freshConv = conv([u('# Deep Research Task Guidelines ...'), { ...a(plan), create_time: Date.now() / 1000 - 60 }]);
  applyBackingConversation(fresh, freshConv, 'research/z/backing-conversation.raw.json');
  assert.equal(fresh.status, 'unknown');
  assert.ok(fresh.issues.some(i => i.code === 'research.plan_pending'));

  // A long answer with no research steps before it is not taken as a report.
  const noSteps = emptyRun('dr_w', 'app-widget');
  applyBackingConversation(noSteps, conv([u('# Deep Research Task Guidelines ...'), a(plan), a(report)]), 'research/w/backing-conversation.raw.json');
  assert.equal(noSteps.report.markdown, null);
  assert.notEqual(noSteps.status, 'not_started');

  const done = emptyRun('dr_y', 'app-widget');
  applyBackingConversation(done, conv([u('# Deep Research Task Guidelines ...'), a(plan), a('', 'thoughts'), a(report)]), 'research/y/backing-conversation.raw.json');
  assert.equal(done.status, 'completed');
  assert.equal(done.report.markdown, report);
  assert.equal(done.report.source_of_truth, 'backing-conversation');
});
