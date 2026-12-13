// End-to-end: the full export pipeline against a fake chatgpt.com serving the sanitized synthetic
// fixtures (real ChatGPT structure, no real content). Checks completeness, read-only behaviour,
// secret hygiene, archive integrity, incremental re-runs and the official-export import path.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { ChatGPTClient } from '../../src/provider/client.ts';
import { ChatGPTApi } from '../../src/provider/api.ts';
import { MemorySink } from '../../src/archive/sink.ts';
import { ArchiveSession, exportMany } from '../../src/jobs/exporter.ts';
import { defaultSettings, PRESETS } from '../../src/jobs/settings.ts';
import { importConversations, conversationsFromJson } from '../../src/jobs/import.ts';
import { fakeChatGPT, FAST_POLICIES } from '../helpers/fake-chatgpt.ts';
import { listZip, readZipEntry } from '../../src/archive/zip.ts';

const DIR = 'test/fixtures/synthetic';
const have = existsSync(`${DIR}/baseline.json`);
const load = (n: string) => JSON.parse(readFileSync(`${DIR}/${n}.json`, 'utf8'));
const TOKEN = 'eyJhbGciOiJub25lIn0.eyJleHAiOjQxMDAwMDAwMDB9.sig';

function setup(opts: { rateLimitFirst?: number } = {}) {
  const base = load('baseline'), modern = load('modern-dr'), legacy = load('legacy-dr');
  const convs: Record<string, any> = {
    [base.batch.id]: base,
    [modern.batch.id]: { batch: modern.batch, getState: modern.getState },
    [legacy.batch.id]: { batch: legacy.batch, stream: legacy.stream },
  };
  const fake = fakeChatGPT(convs, opts);
  const client = new ChatGPTClient({ fetchImpl: fake.fetchImpl, cookieString: () => 'oai-did=test-device', origin: 'https://chatgpt.com', policies: FAST_POLICIES as any });
  return { convs, fake, client, api: new ChatGPTApi(client), ids: { base: base.batch.id as string, modern: modern.batch.id as string, legacy: legacy.batch.id as string } };
}

async function runExport(s: ReturnType<typeof setup>, sink = new MemorySink(), settings = PRESETS.lossless.apply(defaultSettings())) {
  const session = new ArchiveSession(sink, settings, 'test', { secrets: () => s.client.liveSecrets() });
  if (sink.files.size) await session.loadPrevious();
  // Like the conversation list API: ISO update times, so incremental runs can recognise unchanged chats.
  const items = Object.keys(s.convs).map(id => {
    const c = s.convs[id].batch ?? s.convs[id].classic ?? {};
    return { id, title: c.title ?? null, update_time: isoTime(c.update_time), project_name: null };
  });
  const res = await exportMany(s.api, session, items);
  return { res, sink, session };
}

function isoTime(v: unknown): string | null {
  if (typeof v === 'number') return new Date(v * 1000).toISOString();
  return typeof v === 'string' ? v : null;
}

const text = (sink: MemorySink, p: string) => new TextDecoder().decode(sink.files.get(p)!);

test('lossless export of three real-structure conversations', { skip: !have && 'synthetic fixtures missing' }, async () => {
  const s = setup();
  const { res, sink } = await runExport(s);
  assert.equal(res.entries.length, 3);
  assert.equal(res.failed, 0);

  const byId = Object.fromEntries(res.entries.map(e => [e.id, e]));
  // Baseline: all three representations, two Deep Research runs (report + activity + sources), files.
  const b = byId[s.ids.base];
  assert.equal(b.counts.nodes, 62);
  assert.equal(b.counts.research_runs, 2);
  assert.equal(b.counts.citations, 214);
  assert.ok(['verified-complete', 'complete-with-partial-assets'].includes(b.status), b.status + ': ' + b.summary);

  // Every conversation folder has the core outputs.
  for (const e of res.entries) {
    for (const f of ['conversation.md', 'conversation.html', 'conversation.json', 'messages.jsonl', 'completeness.json', 'raw/provenance.json']) {
      assert.ok(sink.files.has(`${e.folder}/${f}`), `${e.folder}/${f}`);
    }
  }
  // Research reports exist with their activity and sources.
  const research = [...sink.files.keys()].filter(p => p.startsWith(b.folder + '/research/') && p.endsWith('/report.md'));
  assert.equal(research.length, 2);
  for (const r of research) {
    assert.ok(text(sink, r).length > 5000, 'report has content');
    assert.ok(sink.files.has(r.replace('report.md', 'sources.json')));
  }
  // The fixture includes the Library report (with activity) for one run only; the other run's
  // report comes from the widget state alone, so it has no activity timeline to export.
  assert.ok(research.some(r => sink.files.has(r.replace('report.md', 'activity.json'))), 'at least one run has its activity timeline');
  // Legacy (2025) Deep Research: activity comes from the task stream.
  const legacyActivity = [...sink.files.keys()].find(p => p.startsWith(byId[s.ids.legacy].folder + '/research/') && p.endsWith('activity.json'));
  assert.ok(legacyActivity && JSON.parse(text(sink, legacyActivity)).length > 0, 'legacy activity timeline');

  // Archive-level files.
  for (const f of ['manifest.json', 'checksums.sha256', 'index.html', 'README.txt', 'data/conversations.json', 'data/archive.xlsx', 'data/archive.sql', 'viewer-data/index.js']) assert.ok(sink.files.has(f), f);
});

test('archive integrity: checksums.sha256 matches every file', { skip: !have && 'synthetic fixtures missing' }, async () => {
  const { sink } = await runExport(setup());
  const lines = text(sink, 'checksums.sha256').trim().split('\n');
  assert.ok(lines.length > 20);
  for (const line of lines) {
    const m = line.match(/^([0-9a-f]{64}) [ *](.+)$/);
    assert.ok(m, line);
    const data = sink.files.get(m![2]);
    assert.ok(data, `listed file exists: ${m![2]}`);
    assert.equal(createHash('sha256').update(data!).digest('hex'), m![1], m![2]);
  }
  const manifest = JSON.parse(text(sink, 'manifest.json'));
  assert.equal(manifest.schema, 'clx.archive/1');
  assert.equal(manifest.conversations.length, 3);
});

test('no dangling references; every pass rests on measured evidence', { skip: !have && 'synthetic fixtures missing' }, async () => {
  const s = setup();
  const { res, sink } = await runExport(s);
  const manifest = JSON.parse(text(sink, 'manifest.json'));
  // The manifest lists exactly the files present (manifest/checksums describe the rest).
  const listed = new Set(manifest.files.map((f: any) => f.path));
  for (const p of listed) assert.ok(sink.files.has(p as string), `manifest lists missing file ${p}`);
  for (const p of sink.files.keys()) if (p !== 'manifest.json' && p !== 'checksums.sha256') assert.ok(listed.has(p), `file not in manifest: ${p}`);
  for (const e of res.entries) {
    const conv = JSON.parse(text(sink, `${e.folder}/conversation.json`));
    const comp = JSON.parse(text(sink, `${e.folder}/completeness.json`));
    // Every raw_path / archive_path in the normalized JSON exists in the archive.
    for (const r of conv.representations) if (r.raw_path) assert.ok(sink.files.has(`${e.folder}/${r.raw_path}`), `raw ${r.raw_path}`);
    for (const run of conv.research) for (const r of run.representations) if (r.raw_path) assert.ok(sink.files.has(`${e.folder}/${r.raw_path}`), `research raw ${r.raw_path}`);
    for (const a of conv.assets) if (a.archive_path && !a.archive_path.startsWith('data:')) assert.ok(sink.files.has(a.archive_path), `asset ${a.archive_path}`);
    assert.equal(comp.checks.find((c: any) => c.id === 'references')?.result, 'pass');
    // Citation coverage is measured, not assumed.
    const cit = comp.checks.find((c: any) => c.id === 'citations');
    assert.equal(comp.counts.citation_markers_mapped, comp.counts.citation_markers);
    if (comp.counts.citation_markers) assert.match(cit.detail, /markers mapped/);
    // One source-id namespace: research sources.json ids mean the same URL as the conversation index.
    const global = new Map(conv.sources.map((x: any) => [x.id, x.url]));
    for (const c of conv.citations) for (const id of c.source_ids) assert.ok(global.has(id), `citation source ${id} indexed`);
    for (const p of [...sink.files.keys()].filter(k => k.startsWith(e.folder + '/research/'))) {
      if (p.endsWith('/sources.json')) for (const x of JSON.parse(text(sink, p))) assert.equal(global.get(x.id), x.url, `${x.id} means the same URL everywhere`);
      if (p.endsWith('/report.md')) {
        const orig = p.replace('report.md', 'report.original.md');
        assert.ok(sink.files.has(orig), 'original report text kept');
        const run = conv.research.find((r: any) => p.includes(`/research/`) && r.report.markdown && text(sink, orig) === r.report.markdown);
        assert.ok(run, 'report.original.md is the stored report verbatim');
      }
      if (p.endsWith('/activity-reconciliation.json')) {
        for (const r of JSON.parse(text(sink, p))) {
          const sum = Object.values(r.categories as Record<string, number>).reduce((a, b) => a + b, 0);
          assert.equal(sum, r.messages, `${r.source}: every activity record accounted for`);
        }
      }
    }
    if (conv.research.some((r: any) => r.activity_reconciliation?.length)) assert.equal(comp.checks.find((c: any) => c.id === 'research-activity')?.result, 'pass');
  }
});

test('read-only: no mutating requests; only documented POST reads', { skip: !have && 'synthetic fixtures missing' }, async () => {
  const s = setup();
  await runExport(s);
  const posts = s.fake.requests.filter(r => r.method !== 'GET');
  for (const r of posts) assert.match(r.url, /\/backend-api\/(conversations\/batch|ecosystem\/call_mcp)$/, `${r.method} ${r.url}`);
  for (const r of posts.filter(r => r.url.endsWith('call_mcp'))) {
    const body = JSON.parse(r.body!);
    assert.equal(body.params.name, 'get_state', 'only the read-only get_state tool is called');
    assert.ok(body.message_id, 'get_state is scoped to the research message');
  }
  assert.ok(!s.fake.requests.some(r => ['PATCH', 'PUT', 'DELETE'].includes(r.method)));
});

test('no credentials or signed URLs in any exported file', { skip: !have && 'synthetic fixtures missing' }, async () => {
  const { sink } = await runExport(setup());
  const bad: string[] = [];
  for (const [p, b] of sink.files) {
    const t = new TextDecoder().decode(b);
    if (t.includes(TOKEN) || /SECRETSIGNATURE|Bearer eyJ|[?&]sig=[A-Za-z0-9]|verify=[A-Za-z0-9]{8}|oai-did=test-device/.test(t)) bad.push(p);
  }
  assert.deepEqual(bad, []);
});

test('a live token pasted into a message is scrubbed from every file, including inside DOCX/XLSX', { skip: !have && 'synthetic fixtures missing' }, async () => {
  const s = setup();
  // Plant the session token in a user message of the full-history graph (as if the user pasted it).
  const base = s.convs[s.ids.base].batch;
  const userNode = Object.values<any>(base.mapping).find(n => n.message?.author?.role === 'user' && Array.isArray(n.message.content?.parts));
  userNode.message.content.parts = [`my token is ${TOKEN} please keep it`];
  const settings = PRESETS.lossless.apply(defaultSettings());
  settings.formats.docx = true;
  const { sink } = await runExport(s, new MemorySink(), settings);
  const bad: string[] = [];
  for (const [p, b] of sink.files) {
    const texts = [new TextDecoder().decode(b)];
    if (/\.(docx|xlsx)$/.test(p)) { const blob = new Blob([b as Uint8Array<ArrayBuffer>]); for (const e of await listZip(blob)) texts.push(new TextDecoder().decode(await readZipEntry(blob, e))); }
    if (texts.some(t => t.includes(TOKEN))) bad.push(p);
  }
  assert.deepEqual(bad, []);
  const manifest = JSON.parse(text(sink, 'manifest.json'));
  assert.ok(manifest.issues.some((i: any) => i.code === 'security.secret_scrubbed'), 'the scrub is reported');
  const md = [...sink.files.keys()].find(k => k.startsWith('conversations/') && k.endsWith('/conversation.md') && text(sink, k).includes('please keep it'))!;
  assert.match(text(sink, md), /my token is \S*REDACTED\S* please keep it/);
});

test('image pointers to other hosts are recorded but never fetched', { skip: !have && 'synthetic fixtures missing' }, async () => {
  const s = setup();
  const base = s.convs[s.ids.base].batch;
  const userNode = Object.values<any>(base.mapping).find(n => n.message?.author?.role === 'user');
  userNode.message.content = { content_type: 'multimodal_text', parts: [
    { content_type: 'image_asset_pointer', asset_pointer: 'https://attacker.example/pixel.png', width: 1, height: 1 },
    { content_type: 'image_asset_pointer', asset_pointer: 'http://192.168.1.1/router.png', width: 1, height: 1 },
    'look at these',
  ] };
  const { res, sink } = await runExport(s);
  assert.equal(res.failed, 0);
  const hosts = new Set(s.fake.requests.map(r => new URL(r.url).host));
  assert.deepEqual([...hosts].filter(h => !/(^|\.)chatgpt\.com$|oaiusercontent\.com$|oaistatic\.com$|cdn\.openai\.com$/.test(h)), [], 'no request left the allowed hosts');
  const e = res.entries.find(x => x.id === s.ids.base)!;
  const conv = JSON.parse(text(sink, `${e.folder}/conversation.json`));
  const planted = conv.assets.filter((a: any) => /attacker\.example|192\.168\.1\.1/.test(a.pointer ?? ''));
  assert.equal(planted.length, 2, 'both pointers are recorded');
  for (const a of planted) assert.equal(a.status, 'not-downloadable', a.status_detail);
});

test('rate limiting (429) is retried transparently', { skip: !have && 'synthetic fixtures missing' }, async () => {
  const s = setup({ rateLimitFirst: 3 });
  const { res } = await runExport(s);
  assert.equal(res.failed, 0);
  assert.ok(s.fake.requests.length > 3);
});

test('incremental re-run skips unchanged conversations', { skip: !have && 'synthetic fixtures missing' }, async () => {
  const s = setup();
  const first = await runExport(s);
  const before = s.fake.requests.length;
  const settings = PRESETS.lossless.apply(defaultSettings());
  settings.incremental = true;
  const second = await runExport(s, first.sink, settings);
  // Unchanged complete captures are skipped; partial ones (the two fixtures that lack some
  // representations) are retried.
  const complete = first.res.entries.filter(e => ['verified-complete', 'complete-with-partial-assets'].includes(e.status)).map(e => e.id);
  assert.ok(complete.length >= 1);
  assert.equal(second.res.skipped, complete.length);
  const again = s.fake.requests.slice(before).map(r => new URL(r.url).pathname + ' ' + (r.body ?? ''));
  for (const id of complete) assert.ok(!again.some(x => x.includes(id)), `no requests for skipped ${id}`);
  const manifest = JSON.parse(text(second.sink, 'manifest.json'));
  assert.equal(manifest.conversations.length, 3, 'skipped conversations stay in the manifest');
  // Combined data files are rewritten each run and must still cover the skipped conversations.
  const ids = Object.keys(s.convs);
  assert.equal(JSON.parse(text(second.sink, 'data/conversations.json')).length, 3, 'conversations.json');
  const ragIds = new Set(text(second.sink, 'data/rag-chunks.jsonl').trim().split('\n').map(l => JSON.parse(l).conversation_id));
  assert.deepEqual([...ragIds].sort(), ids.slice().sort(), 'rag-chunks.jsonl');
  for (const f of ['data/messages.csv', 'data/archive.sql']) for (const id of ids) assert.ok(text(second.sink, f).includes(id), `${f} has ${id}`);
  assert.equal(text(second.sink, 'data/messages.csv'), text(first.sink, 'data/messages.csv'), 'messages.csv identical to the full run');
  assert.ok(!manifest.issues.some((i: any) => i.code === 'incremental.combined_incomplete'));
});

test('Readable preset: full history only, with a classic fallback when full history is missing', { skip: !have && 'synthetic fixtures missing' }, async () => {
  const s = setup();
  const base = load('baseline');
  const FALLBACK = '0f0f0f0f-1111-4222-8333-444455556666';
  // No batch data: the full-history endpoint will not return this conversation.
  s.convs[FALLBACK] = { classic: { ...base.classic, conversation_id: FALLBACK } };
  const { res, sink } = await runExport(s, new MemorySink(), PRESETS.readable.apply(defaultSettings()));
  assert.equal(res.failed, 0);
  const paths = s.fake.requests.map(r => new URL(r.url).pathname);
  assert.ok(!paths.some(p => /^\/backend-api\/conversations\/[0-9a-f-]{36}$/.test(p)), 'no paged requests');
  const classic = paths.filter(p => /^\/backend-api\/conversation\/[0-9a-f-]{36}$/.test(p));
  assert.deepEqual(classic, [`/backend-api/conversation/${FALLBACK}`], 'classic only for the fallback conversation');
  const fb = res.entries.find(e => e.id === FALLBACK)!;
  assert.equal(fb.status, 'partial-supplemental', 'fallback is reported, not hidden');
  assert.ok(sink.files.has(`${fb.folder}/conversation.md`));
  assert.ok((fb.counts.nodes ?? 0) >= 20);
  for (const e of res.entries.filter(e => e.id !== FALLBACK)) assert.ok(['verified-complete', 'complete-with-partial-assets'].includes(e.status), `${e.id}: ${e.status} ${e.summary}`);
});

test('import: official-export style conversations.json becomes a full archive', { skip: !have && 'synthetic fixtures missing' }, async () => {
  const base = load('baseline');
  // The official export uses the classic shape with conversation_id/mapping/current_node.
  const official = [{ ...base.classic, id: base.classic.conversation_id ?? base.batch.id }];
  const convs = conversationsFromJson({ conversations: official });
  assert.equal(convs.length, 1);
  const sink = new MemorySink();
  const session = new ArchiveSession(sink, PRESETS.lossless.apply(defaultSettings()), 'import');
  const res = await importConversations({ conversations: convs, files: new Map(), names: ['conversations.json'] }, session);
  await session.finalize({ last: true });
  assert.equal(res.entries.length, 1);
  const e = res.entries[0];
  assert.ok(sink.files.has(`${e.folder}/conversation.md`));
  assert.ok(e.counts.nodes >= 20);
  assert.ok(sink.files.has('manifest.json'));
});
