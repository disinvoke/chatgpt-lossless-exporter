// Benchmark: processing speed per conversation, and a full-account-scale export.
//
//   node --expose-gc scripts/bench.ts [count=1300] [partMB=200] [preset=lossless]
//
// 1. Normalizes and renders each synthetic fixture repeatedly (median time).
// 2. Exports <count> generated conversations plus the three real-structure fixtures through the
//    real pipeline (fake server, no pacing) into rotating ZIP parts, measuring throughput and peak
//    memory, counting requests per endpoint, and estimating wall time under the real pacing policy.
// Nothing is written to disk; ZIP parts are verified in memory and discarded.
import { readFileSync, existsSync } from 'node:fs';
import { performance } from 'node:perf_hooks';
import { ChatGPTClient, DEFAULT_POLICIES } from '../src/provider/client.ts';
import { ChatGPTApi } from '../src/provider/api.ts';
import { ZipSink } from '../src/archive/sink.ts';
import { listZip } from '../src/archive/zip.ts';
import { ArchiveSession, exportMany } from '../src/jobs/exporter.ts';
import { defaultSettings, PRESETS } from '../src/jobs/settings.ts';
import { normalizeConversation } from '../src/model/normalize.ts';
import { renderConversationMarkdown } from '../src/render/markdown.ts';
import { renderConversationHtml } from '../src/render/html.ts';
import { fakeChatGPT, FAST_POLICIES } from '../test/helpers/fake-chatgpt.ts';

const COUNT = Number(process.argv[2] ?? 1300);
const PART_MB = Number(process.argv[3] ?? 200);
const PRESET = (process.argv[4] ?? 'lossless') as keyof typeof PRESETS;
const DIR = 'test/fixtures/synthetic';
const mb = (n: number) => (n / 1048576).toFixed(1) + ' MB';
const median = (xs: number[]) => xs.slice().sort((a, b) => a - b)[Math.floor(xs.length / 2)];

// ---- deterministic generator for realistic small/medium conversations ----
let seed = 42; // mulberry32: deterministic, full 32-bit integer math
const rnd = () => { seed = (seed + 0x6d2b79f5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
const WORDS = 'the of and to in is that for it as with was on be by this are or from at an which have not more can will one all would there their what about when make like time just know take people into year good some could them see other than then now look only come its over think also back after use two how our work first well way even new want because any these give day most us'.split(' ');
const sentence = (n: number) => Array.from({ length: n }, () => WORDS[Math.floor(rnd() * WORDS.length)]).join(' ');
const para = (chars: number) => { let s = ''; while (s.length < chars) s += sentence(8 + Math.floor(rnd() * 12)) + '. '; return s; };
const hex = (n: number) => Array.from({ length: n }, () => Math.floor(rnd() * 16).toString(16)).join('');
const uuid = () => `${hex(8)}-${hex(4)}-${hex(4)}-${hex(4)}-${hex(12)}`;

function generate(i: number) {
  const id = uuid();
  const turns = 2 + Math.floor(rnd() * rnd() * 80); // skewed: most chats short, some long
  const t0 = 1.6e9 + i * 86400;
  const mapping: Record<string, any> = {};
  const root = uuid();
  mapping[root] = { id: root, parent: null, children: [], message: null };
  let prev = root, t = t0;
  for (let k = 0; k < turns; k++) {
    const user = k % 2 === 0;
    const nid = uuid();
    const parts = [user ? para(80 + rnd() * 400) : para(400 + rnd() * 3000) + (rnd() < 0.2 ? '\n\n```python\nprint("hello")\n```\n' : '')];
    const metadata: any = user ? {} : { model_slug: 'gpt-5', content_references: [] };
    if (!user && rnd() < 0.3) {
      parts[0] += ' citeturn0search0';
      metadata.content_references.push({ matched_text: 'citeturn0search0', type: 'grouped_webpages', items: [{ url: `https://site${k}.example/page`, title: sentence(5), snippet: sentence(20) }] });
    }
    mapping[nid] = { id: nid, parent: prev, children: [], message: { id: nid, author: { role: user ? 'user' : 'assistant' }, create_time: (t += 30), content: { content_type: 'text', parts }, status: 'finished_successfully', metadata } };
    mapping[prev].children.push(nid);
    if (!user && rnd() < 0.1) { // regenerated alternative
      const alt = uuid();
      mapping[alt] = { id: alt, parent: prev, children: [], message: { ...mapping[nid].message, id: alt, content: { content_type: 'text', parts: [para(600)] } } };
      mapping[prev].children.push(alt);
    }
    prev = nid;
  }
  const batch = { id, conversation_id: id, title: sentence(3 + Math.floor(rnd() * 4)), create_time: t0, update_time: t, mapping, current_node: prev, default_model_slug: 'gpt-5' };
  // Classic shares the graph; paged is the active path as a flat message list, like the live API.
  const path: any[] = [];
  for (let n: string | null = prev; n; n = mapping[n].parent) if (mapping[n].message) path.unshift(mapping[n].message);
  const paged = { conversation_id: id, title: batch.title, create_time: t0, update_time: t, current_node: prev, messages: path, page_info: { start_cursor: path[0]?.id ?? null, end_cursor: prev, has_previous_page: false, has_next_page: false } };
  return { id, batch, classic: { ...batch }, paged };
}

async function main() {
  console.log(`Node ${process.version}, ${process.platform}`);
  // ---- 1. per-conversation processing ----
  if (existsSync(`${DIR}/baseline.json`)) {
    console.log('\nPer-conversation processing (median of 7 runs):');
    console.log('fixture      nodes  normalize   markdown       html');
    for (const name of ['baseline', 'modern-dr', 'legacy-dr']) {
      const fx = JSON.parse(readFileSync(`${DIR}/${name}.json`, 'utf8'));
      const reps = [{ kind: 'batch' as const, ok: true, node_count: null, raw_path: null }];
      const tn: number[] = [], tm: number[] = [], th: number[] = [];
      let nodes = 0;
      for (let r = 0; r < 7; r++) {
        let a = performance.now();
        const conv = normalizeConversation({ conversationId: fx.batch.id, representations: reps, batch: fx.batch, classic: fx.classic, paged: fx.paged } as any);
        tn.push(performance.now() - a); nodes = Object.keys(conv.nodes).length;
        a = performance.now(); renderConversationMarkdown(conv, {}); tm.push(performance.now() - a);
        a = performance.now(); renderConversationHtml(conv, {}); th.push(performance.now() - a);
      }
      console.log(`${name.padEnd(11)} ${String(nodes).padStart(6)} ${median(tn).toFixed(1).padStart(8)} ms ${median(tm).toFixed(1).padStart(7)} ms ${median(th).toFixed(1).padStart(7)} ms`);
    }
  }

  // ---- 2. account-scale export ----
  console.log(`\nAccount-scale export: ${COUNT} conversations, ${PRESET} preset, ZIP parts of ${PART_MB} MB`);
  const convs: Record<string, any> = {};
  for (let i = 0; i < COUNT; i++) { const c = generate(i); convs[c.id] = { batch: c.batch, classic: c.classic, paged: c.paged }; }
  if (existsSync(`${DIR}/baseline.json`)) for (const name of ['baseline', 'modern-dr', 'legacy-dr']) {
    const fx = JSON.parse(readFileSync(`${DIR}/${name}.json`, 'utf8'));
    convs[fx.batch.id] = { batch: fx.batch, classic: fx.classic, paged: fx.paged, getState: fx.getState, stream: fx.stream, library: fx.library, files: fx.files };
  }
  const rawBytes = Object.values(convs).reduce((n, c) => n + JSON.stringify(c.batch).length, 0); // full-history JSON only
  console.log(`input: ${Object.keys(convs).length} conversations, ${mb(rawBytes)} of conversation JSON`);

  const fake = fakeChatGPT(convs);
  const client = new ChatGPTClient({ fetchImpl: fake.fetchImpl, cookieString: () => '', origin: 'https://chatgpt.com', policies: FAST_POLICIES as any });
  const api = new ChatGPTApi(client);
  const settings = PRESETS[PRESET].apply(defaultSettings());
  settings.zipPartBytes = PART_MB * 1048576;
  const parts: { n: number; size: number; entries: number }[] = [];
  let peak = 0;
  const timer = setInterval(() => { peak = Math.max(peak, process.memoryUsage().rss); }, 50);
  const session = new ArchiveSession(new ZipSink(), settings, 'benchmark', {
    newSink: () => new ZipSink(),
    onPart: async (blob, n) => { parts.push({ n, size: blob.size, entries: (await listZip(blob)).length }); },
  });
  const rssBefore = process.memoryUsage().rss;
  const t0 = performance.now();
  const items = Object.entries(convs).map(([id, c]) => ({ id, title: c.batch.title, update_time: null }));
  const res = await exportMany(api, session, items);
  const ss = session as any;
  // What the session still holds for the current part: strings live on the JS heap, Blobs do not.
  const onHeap = (xs: unknown[]) => xs.reduce((n: number, x: any) => n + (typeof x === 'string' ? x.length : x?.text?.length ?? 0), 0);
  const inBlobs = (xs: unknown[]) => xs.reduce((n: number, x: any) => n + (x instanceof Blob ? x.size : 0), 0);
  const held = Object.fromEntries((['official', 'rag', 'msgCsv', 'search'] as const).map(k => [k, `${mb(onHeap(ss[k]))} heap / ${mb(inBlobs(ss[k]))} blob`]));
  const gc = (globalThis as any).gc as (() => void) | undefined;
  gc?.();
  const heapRetained = process.memoryUsage().heapUsed;
  const last = (session.sink as ZipSink).finish();
  parts.push({ n: session.part, size: last.size, entries: (await listZip(last)).length });
  const elapsed = (performance.now() - t0) / 1000;
  clearInterval(timer);
  peak = Math.max(peak, process.memoryUsage().rss);

  const byStatus: Record<string, number> = {};
  for (const e of res.entries) byStatus[e.status] = (byStatus[e.status] ?? 0) + 1;
  console.log(`exported ${res.entries.length} (failed ${res.failed}) in ${elapsed.toFixed(1)} s → ${(res.entries.length / elapsed).toFixed(0)} conversations/s`);
  console.log('statuses:', byStatus);
  console.log(`ZIP parts: ${parts.length} — ${parts.map(p => `#${p.n} ${mb(p.size)} (${p.entries} files)`).join(', ')}`);
  console.log(`RSS: ${mb(rssBefore)} before export (input data + fake server), peak ${mb(peak)}`);
  console.log(`archive-wide buffers for the open part: ${Object.entries(held).map(([k, v]) => `${k} ${v}`).join('; ')}`);
  if (gc) console.log(`JS heap retained after GC at the end of the run (includes the input data): ${mb(heapRetained)}`);

  // request mix and estimated wall time under the real pacing policy
  const kinds: Record<string, number> = {};
  for (const r of fake.requests) {
    const p = new URL(r.url).pathname.replace(/[0-9a-f]{8}-[0-9a-f-]{27}/g, '{id}').replace(/\/(file|libfile)[-_][^/]+/g, '/{file}');
    kinds[`${r.method} ${p}`] = (kinds[`${r.method} ${p}`] ?? 0) + 1;
  }
  console.log(`requests: ${fake.requests.length}`);
  for (const [k, n] of Object.entries(kinds).sort((a, b) => b[1] - a[1]).slice(0, 8)) console.log(`  ${String(n).padStart(6)}  ${k}`);
  // Each bucket has its own minimum interval. Conversations are processed one at a time and their
  // steps run in sequence, so the waits add up rather than overlap.
  const path = (r: { url: string }) => new URL(r.url).pathname;
  const history = fake.requests.filter(r => /\/conversations?\/[^/]+$|\/conversations\/batch$|\/messages/.test(path(r))).length;
  const fileLists = fake.requests.filter(r => /\/conversations\/[^/]+\/files$/.test(path(r))).length;
  const tHistory = history * DEFAULT_POLICIES.detail.minIntervalMs / 60000;
  const tFiles = fileLists * DEFAULT_POLICIES.files.minIntervalMs / 60000;
  console.log(`estimated minimum time on chatgpt.com from pacing: history ${tHistory.toFixed(1)} min (${history} × ${DEFAULT_POLICIES.detail.minIntervalMs} ms), file lists ${tFiles.toFixed(1)} min (${fileLists} × ${DEFAULT_POLICIES.files.minIntervalMs} ms); a conversation's steps run one after another, so expect roughly the sum, ~${(tHistory + tFiles).toFixed(0)} min, plus file downloads and any 429 back-off`);
}

main().catch(e => { console.error(e); process.exit(1); });
