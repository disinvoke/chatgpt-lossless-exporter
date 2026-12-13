// Generative-UI markup (<Cite>, <Link>, <CodeBlock>, layout tags) and citation coverage in
// ordinary answers. Structures mirror real 2026 ChatGPT answers (synthetic content).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { renderGenUi, RefResolver, genUiToPlain, collectRefEntries, hasGenUi, needsGenUi } from '../../src/model/genui.ts';
import { SourceRegistry, processCitations } from '../../src/model/citations.ts';
import { normalizeConversation } from '../../src/model/normalize.ts';
import { renderConversationMarkdown } from '../../src/render/markdown.ts';
import { renderConversationHtml } from '../../src/render/html.ts';
import { renderPlainText } from '../../src/render/formats.ts';
import { validateConversation, citationCoverage } from '../../src/validate/completeness.ts';

const entry = (turn: number, type: string, idx: number, url: string, title: string) => ({ type: 'search_result', url, title, snippet: '', ref_id: { turn_index: turn, ref_type: type, ref_index: idx }, attribution: new URL(url).hostname });

function msg(id: string, role: string, text: string, metadata: any = {}, extra: any = {}) {
  return { id, author: { role, name: role === 'tool' ? 'web.run' : null }, content: { content_type: 'text', parts: [text] }, metadata, status: 'finished_successfully', ...extra };
}

/** user → tool (search results) → assistant answer with <Cite> tags; plus a second turn reusing the same ref id. */
function conversation() {
  const toolMd = { search_result_groups: [{ type: 'search_result_group', domain: 'github.com', entries: [entry(111, 'search', 0, 'https://github.com/a/one?utm_source=chatgpt.com', 'One'), entry(111, 'search', 1, 'https://github.com/a/two', 'Two'), entry(111, 'view', 0, 'https://docs.example.com/page', 'Docs page')] }] };
  const answer = [
    'Intro paragraph.',
    '',
    '<row align=start gap={3}>',
    '  <AsyncImage query="Preview of repo one" aspectRatio="1:1" maxWidth="112px"/>',
    '  <box flex="1" gap={1}>',
    '    **<Link url="https://github.com/a/one" title="Repo One"/>**',
    '',
    '    <badge color="success">Best match</badge>',
    '',
    '    Has 6,000 icons. <Cite refs={["turn111search0","turn111search1"]}/>',
    '  </box>',
    '</row>',
    '',
    'Docs say so. <Cite ref="turn111view0"/> And <Entity category="software" value="Scenario" disambig="AI tool"/> exists.',
    '',
    'Install:',
    '',
    '<CodeBlock language="bash">npm i one',
    'npm i two</CodeBlock>',
    '',
    '```html',
    '<Cite refs={["turn999search0"]}/> stays literal inside code',
    '```',
    '',
    'Missing ref here. <Cite ref="turn404search9"/>',
  ].join('\n');
  const tool2Md = { search_result_groups: [{ domain: 'other.example', entries: [entry(111, 'search', 0, 'https://other.example/second-turn', 'Different page, same id')] }] };
  const mapping: any = {
    root: { id: 'root', parent: null, children: ['u1'], message: null },
    u1: { id: 'u1', parent: 'root', children: ['t1'], message: msg('u1', 'user', 'find repos') },
    t1: { id: 't1', parent: 'u1', children: ['a1'], message: msg('t1', 'tool', '', toolMd) },
    a1: { id: 'a1', parent: 't1', children: ['u2'], message: msg('a1', 'assistant', answer, { content_references: [{ type: 'sources_footnote', matched_text: ' ', start_idx: 3, end_idx: 4, sources: [] }] }, { channel: 'final', recipient: 'all' }) },
    u2: { id: 'u2', parent: 'a1', children: ['t2'], message: msg('u2', 'user', 'more') },
    t2: { id: 't2', parent: 'u2', children: ['a2'], message: msg('t2', 'tool', '', tool2Md) },
    a2: { id: 'a2', parent: 't2', children: [], message: msg('a2', 'assistant', 'Second turn cites <Cite ref="turn111search0"/> again.', {}, { channel: 'final', recipient: 'all' }) },
  };
  return normalizeConversation({ conversationId: 'c1', batch: { id: 'c1', title: 'GenUI', mapping, current_node: 'a2' }, representations: [{ kind: 'batch', ok: true, node_count: null, raw_path: null }] } as any);
}

test('ref entries are collected from any metadata depth with their ids', () => {
  const md = { inline_cot_expandable_content: { search_result_groups: [{ entries: [entry(5, 'view', 2, 'https://x.example/', 'X')] }] } };
  const e = collectRefEntries(md, 'n');
  assert.equal(e.length, 1);
  assert.equal(e[0].ref, 'turn5view2');
  assert.equal(e[0].url, 'https://x.example/');
});

test('<Cite> refs resolve to the nearest earlier search result; same id in a later turn is a different source', () => {
  const conv = cfg();
  const a1 = conv.citations.filter(c => c.node_id === 'a1' && c.ref_type === 'cite-tag');
  assert.equal(a1.length, 3, 'three Cite tags outside code (the one in the code fence is literal)');
  const byUrl = (id: string) => conv.sources.find(s => s.id === id)!.url;
  assert.deepEqual(a1[0].source_ids.map(byUrl), ['https://github.com/a/one', 'https://github.com/a/two']);
  assert.deepEqual(a1[1].source_ids.map(byUrl), ['https://docs.example.com/page']);
  assert.deepEqual(a1[2].source_ids, [], 'unknown ref is recorded but maps to nothing');
  assert.deepEqual(a1[2].refs, ['turn404search9']);
  const a2 = conv.citations.find(c => c.node_id === 'a2')!;
  assert.deepEqual(a2.source_ids.map(byUrl), ['https://other.example/second-turn'], 'turn111search0 means the second-turn result here');
  const unresolved = conv.issues.find(i => i.code === 'citations.unresolved_refs');
  assert.ok(unresolved, 'unresolved ref reported');
  assert.match(JSON.stringify(unresolved!.detail), /turn404search9/);
  const src = conv.sources.find(s => s.url === 'https://github.com/a/one')!;
  assert.ok(src.refs?.includes('turn111search0'), 'source records which ref ids point to it');
});

function cfg() { return conversation(); }

test('markdown, HTML and text render the components without losing content', () => {
  const conv = cfg();
  const md = renderConversationMarkdown(conv, {});
  assert.doesNotMatch(md.replace(/```html[\s\S]*?```/, ''), /<(Cite|Link|Entity|AsyncImage|CodeBlock|row|box|badge)\b/, 'no raw component tags outside code');
  assert.match(md, /\*\*\[Repo One\]\(https:\/\/github\.com\/a\/one\)\*\*/);
  assert.match(md, /\*\*Best match\*\*/);
  assert.match(md, /Has 6,000 icons\. ?\[\[1\]\]\(https:\/\/github\.com\/a\/one\)\[\[2\]\]\(https:\/\/github\.com\/a\/two\)/);
  assert.match(md, /Docs say so\. ?\[\[3\]\]\(https:\/\/docs\.example\.com\/page\)/);
  assert.match(md, /And Scenario exists\./);
  assert.match(md, /```bash\nnpm i one\nnpm i two\n```/);
  assert.match(md, /<Cite refs=\{\["turn999search0"\]\}\/> stays literal inside code/);
  assert.match(md, /\*🖼 Image: Preview of repo one\*/);
  assert.doesNotMatch(md, /^ {4,}\S/m, 'layout indentation removed (no accidental code blocks)');
  const html = renderConversationHtml(conv, {});
  assert.doesNotMatch(html, /&lt;(Cite|Link|Entity|CodeBlock|row|box|badge)\b/);
  assert.match(html, /<a href="https:\/\/github\.com\/a\/one"/);
  const txt = renderPlainText(conv, {});
  assert.doesNotMatch(txt.replace(/```html[\s\S]*?```/, ''), /<(Cite|Link|row|box)\b/, 'no tags outside code');
  assert.match(txt, /<Cite refs=\{\["turn999search0"\]\}\/> stays literal inside code/, 'code is kept verbatim');
  assert.match(txt, /Repo One \(https:\/\/github\.com\/a\/one\)/);
  assert.match(txt, /npm i one/);
});

test('completeness measures citation coverage, including <Cite> tags in ordinary answers', () => {
  const conv = cfg();
  const cov = citationCoverage(conv);
  assert.deepEqual(cov.answers, { found: 4, mapped: 3, hidden: 0 });
  const rep = validateConversation(conv, { requested: { batch: true, classic: false, paged: false, files: false }, pagedComplete: null, assetsRequested: false, researchRequested: true });
  const c = rep.checks.find(x => x.id === 'citations')!;
  assert.equal(c.result, 'warn', 'one unmapped marker means no pass');
  assert.match(c.detail!, /3\/4 markers mapped/);
  assert.equal(rep.counts.citation_markers, 4);
  assert.equal(rep.counts.citation_markers_mapped, 3);
});

test('unknown components are kept visibly and reported; layout-free HTML is left alone', () => {
  const r = renderGenUi('A <Sparkline data={[1,2]}/> here. <div>literal</div>', { style: 'numeric', nodeId: 'n', registry: new SourceRegistry(), resolver: null });
  assert.match(r.text, /`<Sparkline data=\{\[1,2\]\}\/>`/);
  assert.deepEqual(r.unknown, ['Sparkline']);
  assert.match(r.text, /<div>literal<\/div>/);
  assert.equal(hasGenUi('plain <b>bold</b> text'), false);
  assert.equal(genUiToPlain('x <Link url="https://a.example/" title="A"/> y'), 'x A (https://a.example/) y');
});

test('code-block widgets keep their code (regression: content_reference used to delete it)', () => {
  const code = '```json\n{ "a": 1 }\n```';
  const text = `Config:\n\n${code}\n\nDone.`;
  const start = text.indexOf('```');
  const md = { content_references: [{ type: 'client_defined_widget', category: 'code_block', matched_text: code, start_idx: start, end_idx: start + code.length, data: { content: '{ "a": 1 }', language: 'json' } }] };
  const r = processCitations(text, md, new SourceRegistry(), { style: 'numeric', nodeId: 'n' });
  assert.equal(r.text, text);
});

test('the resolver only uses a conversation-wide match when the id is unambiguous', () => {
  const nodes: any = {
    a: { parent: null, message: { metadata: { search_result_groups: [{ entries: [entry(1, 'search', 0, 'https://one.example/', 'one')] }] } } },
    b: { parent: null, message: { metadata: { search_result_groups: [{ entries: [entry(1, 'search', 0, 'https://two.example/', 'two')] }] } } },
    c: { parent: null, message: { metadata: { search_result_groups: [{ entries: [entry(2, 'search', 0, 'https://three.example/', 'three')] }] } } },
    x: { parent: null, message: { metadata: {} } },
  };
  const r = new RefResolver(nodes);
  assert.equal(r.resolve('x', 'turn1search0'), null, 'two different pages share the id: ambiguous, not guessed');
  assert.equal(r.resolve('x', 'turn2search0')?.entry.url, 'https://three.example/');
  assert.equal(r.resolve('x', 'turn2search0')?.scope, 'conversation');
});

test('<Cite> refs are cross-checked against the URLs ChatGPT recorded (genui_components)', () => {
  const text = 'A claim. <Cite refs={["turn1search0","turn1search1"]}/> Lost one. <Cite ref="turn9search9"/>';
  const at = (s: string) => [text.indexOf(s), text.indexOf(s) + s.length];
  const [s1, e1] = at('<Cite refs={["turn1search0","turn1search1"]}/>');
  const [s2, e2] = at('<Cite ref="turn9search9"/>');
  const components = [
    { type: 'cite', start_index: s1, end_index: e1, safe_urls: [{ url: 'https://one.example/?utm_source=chatgpt.com' }, { url: 'https://chatgpt-says.example/' }], entities: [{ ref: 'turn1search0' }, { ref: 'turn1search1' }] },
    { type: 'cite', start_index: s2, end_index: e2, safe_urls: [{ url: 'https://recorded.example/page' }], entities: [{ ref: 'turn9search9' }] },
  ];
  const nodes: any = { t: { parent: null, message: { metadata: { search_result_groups: [{ entries: [entry(1, 'search', 0, 'https://one.example/', 'One'), entry(1, 'search', 1, 'https://other.example/', 'Other')] }] } } }, a: { parent: 't', message: { metadata: {} } } };
  const r = renderGenUi(text, { style: 'numeric', nodeId: 'a', registry: new SourceRegistry(), resolver: new RefResolver(nodes), genui: { source: text, components } });
  assert.equal(r.refCheck.refs, 3);
  assert.equal(r.refCheck.confirmed, 1, 'turn1search0 agrees with ChatGPT');
  assert.deepEqual(r.refCheck.mismatched.map(m => [m.ref, m.resolved, m.chatgpt[0]]), [['turn1search1', 'https://other.example/', 'https://chatgpt-says.example/']]);
  assert.equal(r.refCheck.from_chatgpt, 1, 'a ref with no surviving search result uses the URL ChatGPT recorded');
  assert.deepEqual(r.unresolved, []);
  assert.match(r.text, /https:\/\/recorded\.example\/page/);
});

test('<AsyncImage> keeps its source page and image URLs; <MemoryCite/> is marked', () => {
  const text = 'Look: <AsyncImage query="cobblestone texture" aspectRatio="1:1"/> as noted <MemoryCite />';
  const s = text.indexOf('<AsyncImage'), e = text.indexOf('/>', s) + 2;
  const components = [{ type: 'async_image', start_index: s, end_index: e, safe_urls: [{ url: 'https://textures.example/stone' }, { url: 'https://images.openai.com/static-rsc-4/abc?purpose=fullsize' }] }];
  const r = renderGenUi(text, { style: 'numeric', nodeId: 'n', registry: new SourceRegistry(), resolver: null, genui: { source: text, components } });
  assert.match(r.text, /\*🖼 Image: cobblestone texture\* — \[source\]\(https:\/\/textures\.example\/stone\) · \[image\]\(https:\/\/images\.openai\.com\/static-rsc-4\/abc\?purpose=fullsize\)/);
  assert.match(r.text, /as noted \*\(saved memory\)\*$/);
  assert.deepEqual(r.liveImages, [{ query: 'cobblestone texture', page: 'https://textures.example/stone', images: ['https://images.openai.com/static-rsc-4/abc?purpose=fullsize'] }]);
  assert.deepEqual(r.unknown, []);
  const embed = renderGenUi(text, { style: 'numeric', nodeId: 'n', registry: new SourceRegistry(), resolver: null, images: 'embed', genui: { source: text, components } });
  assert.match(embed.text, /\[!\[cobblestone texture\]\(https:\/\/images\.openai\.com\/[^)]+\)\]\(https:\/\/textures\.example\/stone\)/);
  assert.equal(genUiToPlain(text), 'Look: [Image: cobblestone texture] as noted ');
});

test('hidden answer fragments duplicated in a merged message are not double-counted', () => {
  const toolMd = { search_result_groups: [{ entries: [entry(7, 'search', 0, 'https://x.example/', 'X')] }] };
  const f1 = 'Part one <Cite ref="turn7search0"/>. ', f2 = 'Part two.';
  const mapping: any = {
    root: { id: 'root', parent: null, children: ['u'], message: null },
    u: { id: 'u', parent: 'root', children: ['t'], message: msg('u', 'user', 'q') },
    t: { id: 't', parent: 'u', children: ['f1'], message: msg('t', 'tool', '', toolMd) },
    f1: { id: 'f1', parent: 't', children: ['f2'], message: msg('f1', 'assistant', f1, { is_message_fragment: true, merged_message_id: 'm', is_visually_hidden_from_conversation: true }, { channel: 'final' }) },
    f2: { id: 'f2', parent: 'f1', children: ['m'], message: msg('f2', 'assistant', f2, { is_message_fragment: true, merged_message_id: 'm', is_visually_hidden_from_conversation: true }, { channel: 'final' }) },
    m: { id: 'm', parent: 'f2', children: [], message: msg('m', 'assistant', f1 + f2, {}, { channel: 'final' }) },
    // an orphan fragment (merged message missing) is still processed
    o: { id: 'o', parent: 't', children: [], message: msg('o', 'assistant', 'Orphan <Cite ref="turn7search0"/>', { is_message_fragment: true, merged_message_id: 'gone' }, { channel: 'final' }) },
  };
  mapping.t.children.push('o');
  const conv = normalizeConversation({ conversationId: 'c', batch: { id: 'c', title: 'F', mapping, current_node: 'm' }, representations: [{ kind: 'batch', ok: true, node_count: null, raw_path: null }] } as any);
  assert.equal(conv.stats.fragments_merged, 2);
  assert.deepEqual(conv.citations.filter(c => c.ref_type === 'cite-tag').map(c => c.node_id).sort(), ['m', 'o']);
  assert.deepEqual(citationCoverage(conv).answers, { found: 2, mapped: 2, hidden: 0 });
});

test('<FileCite> names the uploaded file only when the tool step that searched it says which', () => {
  const nodes: any = {
    u: { parent: null, message: { author: { role: 'user' }, metadata: { attachments: [{ id: 'file_a', name: 'Report.json' }, { id: 'file_b', name: 'Other.json' }] } } },
    t: { parent: 'u', message: { metadata: { connector_tool_payload: '{"find":[{"ref_id":"turn2file0","pattern":"x"}]}', tool_invoked_message: 'Searched within Report.json' } } },
    a: { parent: 't', message: { metadata: {} } },
  };
  const text = 'See <FileCite ref_id="turn2file0" line_range_start={10} line_range_end={12}/> and <FileCite ref_id="turn9file3"/>.';
  const r = renderGenUi(text, { style: 'numeric', nodeId: 'a', registry: new SourceRegistry(), resolver: new RefResolver(nodes) });
  assert.equal(r.text, 'See *(file: Report.json, lines 10–12)* and *(file: uploaded file turn9file3)*.');
  assert.deepEqual(r.fileCites, [{ ref: 'turn2file0', file: 'Report.json', file_id: 'file_a', lines: '10–12' }, { ref: 'turn9file3', file: null, file_id: null, lines: null }]);
  assert.deepEqual(r.unknown, []);
});

test('<WritingBlock> passes through untouched for the writing-block renderer', () => {
  const text = 'Here:\n\n<WritingBlock id="7" variant="email">\nDear team, <Cite ref="x"/> thanks.\n</WritingBlock>\n\n<Cite ref="y"/>';
  const r = renderGenUi(text, { style: 'numeric', nodeId: 'n', registry: new SourceRegistry(), resolver: null });
  assert.match(r.text, /<WritingBlock id="7" variant="email">\nDear team, <Cite ref="x"\/> thanks\.\n<\/WritingBlock>/);
  assert.deepEqual(r.unknown, []);
  assert.equal(genUiToPlain('A <WritingBlock id="1">Body text</WritingBlock> B'), 'A Body text B');
});

test('an in_progress message hours old is "interrupted", not a live snapshot', () => {
  const now = Date.parse('2026-12-09T12:00:00Z') / 1000;
  const mk = (age: number) => {
    const mapping: any = {
      root: { id: 'root', parent: null, children: ['u'], message: null },
      u: { id: 'u', parent: 'root', children: ['a'], message: { ...msg('u', 'user', 'hi'), create_time: now - age - 5 } },
      a: { id: 'a', parent: 'u', children: [], message: { ...msg('a', 'assistant', 'partial answer'), status: 'in_progress', create_time: now - age } },
    };
    const conv = normalizeConversation({ conversationId: 'c', batch: { id: 'c', title: 'P', mapping, current_node: 'a' }, representations: [{ kind: 'batch', ok: true, node_count: null, raw_path: null }] } as any);
    conv.captured_at = new Date(now * 1000).toISOString();
    return validateConversation(conv, { requested: { batch: true, classic: false, paged: false, files: false }, pagedComplete: null, assetsRequested: false, researchRequested: true });
  };
  const old = mk(6 * 3600);
  assert.notEqual(old.status, 'in-progress-snapshot');
  assert.match(old.checks.find(c => c.id === 'status')!.detail!, /1 interrupted/);
  const fresh = mk(30);
  assert.equal(fresh.status, 'in-progress-snapshot');
  assert.match(fresh.checks.find(c => c.id === 'status')!.detail!, /1 still generating/);
});

test('local-business answers: <Entity>/<Rating>/<MapWidgetV2> and {bindings} resolve from ChatGPT\'s recorded data', () => {
  const text = [
    '**1. <Entity ref="turn5business1" value={turn5business1.name}/>**',
    '',
    '<Rating data={turn5business1.rating}/>',
    '',
    '<text>{turn5business1.address}</text>',
    '',
    '<divider color="subtle"/>',
    '',
    '<MapWidgetV2 points={[{"ref":"turn5business1"},{"ref":"turn5business2"}]} carousel={{visibility:"hidden"}}/>',
  ].join('\n');
  const at = (s: string) => ({ start_index: text.indexOf(s), end_index: text.indexOf(s) + s.length });
  const components = [
    { type: 'entity', ...at('<Entity ref="turn5business1" value={turn5business1.name}/>'), component_resolution_id: 'e1' },
    { type: 'rating', ...at('<Rating data={turn5business1.rating}/>'), component_resolution_id: 'r1' },
    { type: 'map_widget_v2', ...at('<MapWidgetV2 points={[{"ref":"turn5business1"},{"ref":"turn5business2"}]} carousel={{visibility:"hidden"}}/>') },
  ];
  const dil = { code: 'DIL.render(__dil.jsx("text",null))', appData: { opGenui: {
    componentResults: {
      e1: { status: 'resolved', state: { value: 'Shop One' } },
      r1: { status: 'resolved', state: { rating_label: '4.5', review_count_label: '(12)', aria_label: 'Rating: 4.5 out of 5. Reviews: 12 on Yelp.', attribution: { provider_label: 'Yelp', provider_url: 'https://www.yelp.example/biz/shop-one?utm_source=chatgpt.com' } } },
    },
    modelDataBindings: {
      turn5business1: { name: 'Shop One', address: '1 Main St, Town', rating: { $type: 'business_rating' } },
      turn5business2: { name: 'Shop Two', address: '2 Side St, Town' },
    },
  } } };
  const r = renderGenUi(text, { style: 'numeric', nodeId: 'n', registry: new SourceRegistry(), resolver: null, genui: { source: text, components, dil } });
  assert.deepEqual(r.unknown, []);
  assert.deepEqual(r.unbound, []);
  assert.match(r.text, /^\*\*1\. Shop One\*\*$/m);
  assert.match(r.text, /\*Rating: 4\.5 out of 5\. Reviews: 12 on Yelp\.\* \(\[Yelp\]\(https:\/\/www\.yelp\.example\/biz\/shop-one\)\)/);
  assert.match(r.text, /^1 Main St, Town$/m, 'text binding resolved');
  assert.match(r.text, /^---$/m, 'divider');
  assert.match(r.text, /\*📍 Map:\*\n\n- \*\*Shop One\*\* — 1 Main St, Town\n- \*\*Shop Two\*\* — 2 Side St, Town/);
  const plain = genUiToPlain(text, { content: { parts: [text] }, metadata: { genui_components: components, model_dil_v2: dil } });
  assert.doesNotMatch(plain, /turn5business1\.|<Rating|<Entity/);
  assert.match(plain, /Shop One/);
});

test('<Chart> becomes a table; {#each} over literal data expands without executing code', () => {
  const text = [
    '<Chart content={{"chartType":"bar","xKey":"metric","series":[{"dataKey":"a","label":"A","valueSuffix":"s"},{"dataKey":"b","label":"B","valueSuffix":"s"}],"data":[{"metric":"Fastest","a":22.21,"b":26.07},{"metric":"Slowest","a":75,"b":102}]}}/>',
    '',
    '<box gap={3}>',
    '  <title size="md">Cost per 100,000 images</title>',
    '  {#each [{n:"x5m5x",v:69.44},{n:"Big",v:3000}] as p}',
    '    <row>',
    '      <text weight={p.n==="x5m5x"?"semibold":"normal"}>{p.n}</text>',
    '      <spacer/>',
    '      **${p.v.toLocaleString("en-US",{maximumFractionDigits:2})}**',
    '    </row>',
    '  {/each}',
    '</box>',
    '',
    '{#each items as x}{x.constructor.constructor("return 1")()}{/each}',
    '{#if cond}maybe{/if}',
  ].join('\n');
  const r = renderGenUi(text, { style: 'numeric', nodeId: 'n', registry: new SourceRegistry(), resolver: null });
  assert.match(r.text, /\*📊 Chart \(bar\)\*\n\n\| metric \| A \| B \|\n\|---\|---\|---\|\n\| Fastest \| 22\.21s \| 26\.07s \|\n\| Slowest \| 75s \| 102s \|/);
  assert.match(r.text, /\*\*Cost per 100,000 images\*\*/);
  assert.match(r.text, /^x5m5x — \*\*\$69\.44\*\*$/m);
  assert.match(r.text, /^Big — \*\*\$3,000\*\*$/m);
  assert.match(r.text, /\{#each items as x\}/, 'a non-literal list is left visible, never evaluated');
  assert.ok(r.unknown.includes('template:each'));
  assert.ok(r.unknown.includes('template:if'));
});

test('{#if}/{:else} inside literal loops pick their branch; static {`…`} text renders; code is never touched', () => {
  const dil = { code: '__dil.jsx("box",null,__dil.jsx("text",null))' };
  const text = [
    '<box>',
    '  {#each [{t:"First"},{t:"Second"},{t:"Last"}] as s, i}',
    '    <text>{s.t}</text>',
    '    {#if i<2}<text>↓</text>{:else}<text>(end)</text>{/if}',
    '  {/each}',
    '</box>',
    '',
    '<text>{`Literal policy text`}</text>',
    '',
    '```lua',
    'local t = {"keep"} -- {`also kept`}',
    '```',
    '',
    'Inline `{"code"}` stays. {#if unknownVar}kept anyway{/if}',
  ].join('\n');
  const r = renderGenUi(text, { style: 'numeric', nodeId: 'n', registry: new SourceRegistry(), resolver: null, genui: { source: text, components: [], dil } });
  assert.match(r.text, /First[\s\S]*↓[\s\S]*Second[\s\S]*↓[\s\S]*Last[\s\S]*\(end\)/);
  assert.equal((r.text.match(/↓/g) ?? []).length, 2);
  assert.match(r.text, /^Literal policy text$/m);
  assert.match(r.text, /local t = \{"keep"\} -- \{`also kept`\}/, 'fenced code untouched');
  assert.match(r.text, /Inline `\{"code"\}` stays\./, 'inline code untouched');
  assert.match(r.text, /kept anyway/, 'an undecidable condition keeps its content');
  assert.doesNotMatch(r.text, /\{#if|\{\/if\}|\{:else\}/);
  assert.ok(r.unknown.includes('template:if'));
});

test('interactive answers: {@body} state, computed loops and controls render in their initial state', () => {
  const dil = { code: '__dil.jsx("card",null,__dil.jsx("checkbox",null),__dil.jsx("slider",null),__dil.jsx("input",null),__dil.jsx("radio-group",null,__dil.jsx("radio",null)),__dil.jsx("label",null))' };
  const text = [
    'Intro.',
    '',
    '{@body const tests = ["Long chat","Deep Research"]}',
    '{@body const [checked,setChecked] = DIL.useState(tests.map((t,i)=>i===1))}',
    '{@body const [cache,setCache] = DIL.useState(90)}',
    '{@body const [cur,setCur] = DIL.useState("usd")}',
    '{@body const rows = [{n:"B",v:2/4},{n:"A",v:0.25}].sort((a,b)=>a.v-b.v)}',
    '<card>',
    '  <caption>{checked.filter(Boolean).length}/{tests.length}</caption>',
    '  {#each tests as test,i}',
    '    <checkbox checked={checked[i]} onChange={v=>setChecked(old=>old.map((x,j)=>i===j?v:x))}>{test}</checkbox>',
    '  {/each}',
    '  <label>Cache hit rate</label> **{cache}%**',
    '  <slider min={0} max={100} value={cache} onChange={setCache}/>',
    '  <input value={String(cache * 10)} onChange={setCache}/>',
    '  <radio-group value={cur} onChange={setCur}>',
    '    <radio value="cny">CNY</radio>',
    '    <radio value="usd">USD</radio>',
    '  </radio-group>',
    '  {#each rows as {n, v}, i}',
    '    {@const pct = Math.round(v * 100)}',
    '    <text>{i + 1}. {n}: {pct}%</text>',
    '  {/each}',
    '</card>',
  ].join('\n');
  const r = renderGenUi(text, { style: 'numeric', nodeId: 'n', registry: new SourceRegistry(), resolver: null, genui: { source: text, components: [], dil } });
  assert.deepEqual(r.unknown, []);
  assert.doesNotMatch(r.text, /\{@body|\{#each|\{\/each\}|\{@const|\{[a-z][\w.]*\}|onChange/);
  assert.match(r.text, /\*1\/2\*/);
  assert.match(r.text, /^☐ Long chat$/m);
  assert.match(r.text, /^☑ Deep Research$/m);
  assert.match(r.text, /Cache hit rate \*\*90%\*\*/);
  assert.match(r.text, /\*\[slider: 90 \(0–100\)\]\*/);
  assert.match(r.text, /\*\[input: 900\]\*/);
  assert.match(r.text, /^◯ CNY$/m);
  assert.match(r.text, /^◉ USD$/m);
  assert.match(r.text, /1\. A: 25%[\s\S]*2\. B: 50%/);
});

test('a loop that cannot be evaluated keeps the loop and its state declarations exactly as written', () => {
  const dil = { code: '__dil.jsx("text",null)' };
  const text = '{@body const items = ["kept data"]}\n{#each items.filter(x => fetch(x)) as x}<text>{x} {#if true}yes{/if}</text>{/each}\nAfter: {items.length}';
  const r = renderGenUi(text, { style: 'numeric', nodeId: 'n', registry: new SourceRegistry(), resolver: null, genui: { source: text, components: [], dil } });
  assert.ok(r.unknown.includes('template:each'));
  assert.match(r.text, /\{@body const items = \["kept data"\]\}/, 'state kept when something failed');
  assert.match(r.text, /\{#each items\.filter\(x => fetch\(x\)\) as x\}/);
  assert.match(r.text, /\{x\} \{#if true\}yes\{\/if\}/, 'the failed block is not partially rewritten');
  assert.match(r.text, /After: 1/);
});

test('text a user wrote or a tool returned is never transformed, even when it contains component markup', () => {
  const text = 'Why does <Cite ref="turn0search1"/> show? Also {#each [1,2] as x}{x}{/each} and <box>layout</box>';
  const user = { author: { role: 'user' }, content: { parts: [text] }, metadata: {} };
  assert.equal(genUiToPlain(text, user), text);
  assert.equal(needsGenUi(text, {}, 'user'), false);
  assert.equal(needsGenUi(text, {}, 'tool'), false, 'tool output (file contents, program output) is verbatim');
  assert.equal(needsGenUi(text, {}, 'assistant'), true);
  assert.equal(needsGenUi('{@body const a = 1}{a}', { model_dil_v2: { code: '' } }, 'assistant'), true, 'widget-only answers are rendered');
});

test('citations ChatGPT marks invalid/hidden are kept with the products they name, not rendered, not counted as lost', () => {
  const hiddenMarker = 'citeturn724365product20';
  const productsMarker = 'products{"selections":[["turn724365product20","Cinnamon PEBBLES"]],"tags":["Closest nostalgic cereal"]}';
  const text = `Walmart had it for $4.97. ${hiddenMarker}\n\n${productsMarker}\n`;
  const md = { content_references: [
    { matched_text: hiddenMarker, start_idx: text.indexOf(hiddenMarker), end_idx: text.indexOf(hiddenMarker) + hiddenMarker.length, type: 'hidden', invalid: true, refs: [], safe_urls: [] },
    { matched_text: productsMarker, start_idx: text.indexOf(productsMarker), end_idx: text.indexOf(productsMarker) + productsMarker.length, type: 'products',
      products: [{ id: '1', title: 'Cinnamon PEBBLES', url: 'https://www.walmart.example/ip/1', price: '$4.97', cite: 'turn3product20' }], refs: [{ turn_index: 3, ref_type: 'product', ref_index: 20 }] },
  ] };
  const r = processCitations(text, md, new SourceRegistry(), { style: 'numeric', nodeId: 'n' });
  assert.doesNotMatch(r.text, //);
  assert.match(r.text, /^Walmart had it for \$4\.97\.\s*$/m, 'hidden in the rendering, as in ChatGPT');
  const occ = r.occurrences.find(o => o.ref_type === 'hidden')!;
  assert.equal(occ.hidden, 'marked invalid and hidden by ChatGPT');
  assert.deepEqual(occ.refs, ['turn724365product20']);
  assert.deepEqual(occ.products, [{ ref: 'turn724365product20', title: 'Cinnamon PEBBLES', url: 'https://www.walmart.example/ip/1', price: '$4.97' }]);
  // coverage: counted as hidden by ChatGPT, not unmapped
  const mapping = {
    root: { id: 'root', message: null, parent: null, children: ['a'] },
    a: { id: 'a', parent: 'root', children: [], message: { id: 'a', author: { role: 'assistant' }, content: { content_type: 'text', parts: [text] }, metadata: md, create_time: 1, status: 'finished_successfully' } },
  };
  const conv = normalizeConversation({ conversationId: 'c', batch: { id: 'c', title: 'H', mapping, current_node: 'a' }, representations: [{ kind: 'batch', ok: true, node_count: null, raw_path: null }] } as any);
  const cov = citationCoverage(conv);
  assert.deepEqual(cov.answers, { found: 1, mapped: 0, hidden: 1 });
  assert.deepEqual(cov.unmapped, []);
});
