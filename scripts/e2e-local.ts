// Runs the full export pipeline offline against local (private, gitignored) fixtures and writes
// the resulting archive to out/e2e/ for inspection.
import { readFileSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { ChatGPTClient } from '../src/provider/client.ts';
import { ChatGPTApi } from '../src/provider/api.ts';
import { MemorySink } from '../src/archive/sink.ts';
import { ArchiveSession, exportMany } from '../src/jobs/exporter.ts';
import { defaultSettings, PRESETS } from '../src/jobs/settings.ts';
import { fakeChatGPT, FAST_POLICIES } from '../test/helpers/fake-chatgpt.ts';

const load = (n: string) => JSON.parse(readFileSync(`test/fixtures/local/${n}.json`, 'utf8'));
const base = load('baseline'), modern = load('modern-dr'), legacy = load('legacy-dr');
const convs: Record<string, any> = {
  [base.batch.id]: base,
  [modern.batch.id]: { batch: modern.batch, getState: modern.getState },
  [legacy.batch.id]: { batch: legacy.batch, stream: legacy.stream },
};
const fake = fakeChatGPT(convs);
const client = new ChatGPTClient({ fetchImpl: fake.fetchImpl, cookieString: () => 'oai-did=test-device', origin: 'https://chatgpt.com', policies: FAST_POLICIES as any });
const api = new ChatGPTApi(client);
const settings = PRESETS.lossless.apply(defaultSettings());
const sink = new MemorySink();
const session = new ArchiveSession(sink, settings, 'e2e', { secrets: () => client.liveSecrets(), onProgress: p => process.stdout.write(`\r${p.phase} ${p.index}/${p.total} ${(p.detail ?? '').slice(0, 70).padEnd(70)}`) });
const t0 = Date.now();
const res = await exportMany(api, session, Object.keys(convs).map(id => ({ id, title: convs[id].batch.title })));
console.log(`\ndone in ${Date.now() - t0} ms; ${sink.files.size} files, ${sink.bytesWritten()} bytes`);
for (const e of res.entries) console.log(` - ${e.status.padEnd(36)} ${e.title} | ${e.summary}`);
rmSync('out/e2e', { recursive: true, force: true });
for (const [p, b] of sink.files) { const fp = join('out/e2e', p); mkdirSync(dirname(fp), { recursive: true }); writeFileSync(fp, b); }
// Security check: no secrets in any written file
const bad: string[] = [];
for (const [p, b] of sink.files) { const t = new TextDecoder().decode(b); if (/SECRETSIGNATURE|eyJhbGciOiJub25lIn0|Bearer |verify=[A-Za-z0-9]/.test(t)) bad.push(p); }
console.log('secret leaks:', bad.length ? bad : 'none');
console.log('mutating requests:', fake.requests.filter(r => r.method !== 'GET' && !/conversations\/batch|ecosystem\/call_mcp/.test(r.url)).map(r => r.method + ' ' + r.url));
console.log('requests:', fake.requests.length);
