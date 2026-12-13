// Turns the private local fixtures (test/fixtures/local/*.json, gitignored) into a sanitized
// synthetic corpus (test/fixtures/synthetic/*.json) that keeps the exact structure ChatGPT uses
// but none of the owner's content:
//   - every identifier (UUIDs, file-…, libfile_…, deepresch_…, user-…, g-p-…, plan ids) is remapped
//     consistently, so graph links and cross-references still resolve;
//   - prose is replaced word-for-word with deterministic pseudo-words of the same length and case,
//     keeping punctuation, Markdown syntax, numbers and whitespace;
//   - citation markers keep their structure (type, turn refs, line ranges) but their display text
//     is replaced the same way everywhere, so matched_text still matches the body text;
//   - every URL / bare domain is mapped to siteN.example (same input → same output);
//     replacement URLs differ in length, so legacy citation offsets (start_ix/end_ix) after a
//     rewritten URL no longer line up with their 【n†Lx-Ly】 markers. The exporter must (and does)
//     locate each citation's own marker; test/e2e relies on this to cover misaligned offsets;
//   - JSON embedded in strings (widget_state, tool payloads, SSE lines) is sanitized recursively;
//   - account-identifying fields are dropped and token-like strings replaced.
// It then normalizes both corpora and fails if their structural statistics differ, if any listed
// word survives, or if proper nouns from the original prose survive.
//
// Usage: node scripts/sanitize-fixtures.ts   (optional env CLX_LEAK_WORDS=word1,word2)

import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { normalizeConversation } from '../src/model/normalize.ts';

const SRC = 'test/fixtures/local';
const DST = 'test/fixtures/synthetic';
const h = (s: string, n = 12) => createHash('sha256').update('clx-fixture-salt:' + s).digest('hex').slice(0, n);

// Private-use citation delimiters used by ChatGPT: start, separator, end.
const M_START = String.fromCharCode(0xe200), M_SEP = String.fromCharCode(0xe202), M_END = String.fromCharCode(0xe201);
const L_OPEN = String.fromCharCode(0x3010), L_CLOSE = String.fromCharCode(0x3011), DAGGER = String.fromCharCode(0x2020);

// ---------------------------------------------------------------- identifiers
const ID_PATTERNS: [RegExp, (m: string) => string][] = [
  [/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, m => { const x = h(m.toLowerCase(), 32); return `${x.slice(0, 8)}-${x.slice(8, 12)}-${x.slice(12, 16)}-${x.slice(16, 20)}-${x.slice(20, 32)}`; }],
  [/\bfile[-_][A-Za-z0-9]{16,}\b/g, m => `${m.slice(0, 5)}${h(m, 22)}`],
  [/\blibfile_[0-9a-f]{16,}\b/gi, m => `libfile_${h(m, 32)}`],
  [/\bdeepresch_[0-9a-f]{16,}\b/gi, m => `deepresch_${h(m, 32)}`],
  [/\buser-[A-Za-z0-9]{12,}\b/g, m => `user-${h(m, 24)}`],
  [/\bg-p-[0-9a-f]{32}\b/gi, m => `g-p-${h(m, 32)}`],
  [/\bg-[A-Za-z0-9]{9,}\b/g, m => `g-${h(m, 9)}`],
  [/\bplan-\d{4}-\d{2}-\d{2}T[\d:.]+Z-[A-Za-z0-9-]+/g, m => `plan-${h(m, 16)}`],
  [/\b(?:account|org|proj|ws|task|sess|conv|thread|turn|req|chatcmpl|msg|call|resp|ctx|sediment)[-_][A-Za-z0-9]{8,}\b/g, m => `${m.split(/[-_]/)[0]}_${h(m, 20)}`],
];
function remapIds(s: string): string {
  for (const [re, f] of ID_PATTERNS) s = s.replace(re, f);
  return s;
}

// ---------------------------------------------------------------- URLs and hosts
const hosts = new Map<string, number>();
function hostId(host: string): number {
  const bare = host.toLowerCase().replace(/^www\./, '');
  if (!hosts.has(bare)) hosts.set(bare, hosts.size + 1);
  return hosts.get(bare)!;
}
function fakeHost(host: string): string { return `site${hostId(host)}.example`; }
/** Same canonical form the source registry dedupes on (no utm_*, no text fragment, no trailing slash, lowercase). */
function canonicalUrl(u: string): string {
  try {
    const url = new URL(u);
    for (const k of [...url.searchParams.keys()]) if (/^utm_/i.test(k)) url.searchParams.delete(k);
    let s = url.toString();
    if (s.endsWith('?')) s = s.slice(0, -1);
    return s.replace(/#:~:text=.*$/, '').replace(/\/$/, '').toLowerCase();
  } catch { return u.toLowerCase(); }
}
function fakeUrl(u: string): string {
  let host = 'x', ext = '', frag = '';
  try {
    const url = new URL(u);
    host = url.hostname;
    const m = url.pathname.match(/\.(png|jpe?g|gif|webp|pdf|json|zip|csv|txt|mp3|mp4|wav|svg)$/i);
    if (m) ext = m[0].toLowerCase();
    const tf = u.match(/#:~:text=(.*)$/);
    if (tf) { let d = tf[1]; try { d = decodeURIComponent(d); } catch { /* keep */ } frag = `#:~:text=${encodeURIComponent(fakeText(d))}`; }
  } catch { /* keep defaults */ }
  return `https://site${hostId(host)}.example/${h(canonicalUrl(u), 10)}${ext}${frag}`;
}
const URL_RE = new RegExp(`(?:https?|wss?)://[^\\s"'<>()\\[\\]{}${L_OPEN}${L_CLOSE}${M_START}-${String.fromCharCode(0xe2ff)}]+`, 'gi');
const EMAIL_RE = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g;
const BARE_HOST_RE = /^(?:[a-z0-9-]+\.)+[a-z]{2,}$/i;

// ---------------------------------------------------------------- prose
const V = 'aeiou', C = 'bcdfghjklmnprstvwz';
const wordCache = new Map<string, string>();
function fakeWord(w: string): string {
  const key = w.toLowerCase();
  let base = wordCache.get(key);
  if (!base) {
    const d = createHash('sha256').update('w:' + key).digest();
    base = '';
    for (let i = 0; i < key.length; i++) base += (i % 2 === 0 ? C[d[i % 32] % C.length] : V[d[i % 32] % V.length]);
    wordCache.set(key, base);
  }
  let out = '';
  for (let i = 0; i < w.length; i++) out += w[i] !== w[i].toLowerCase() ? base[i].toUpperCase() : base[i];
  return out;
}
function fakeText(s: string): string {
  // Letters (any script) → pseudo-words; digits kept (they carry structure: list numbers, years).
  return remapIds(s).replace(/\p{L}[\p{L}\p{M}']*/gu, w => fakeWord(w));
}

/** A citation-marker argument: refs like turn0search3 / L10-L20 stay, display text is faked. */
function fakeMarkerArg(a: string): string {
  if (/^turn\d+[a-z_]+\d+$/i.test(a) || /^L\d+(?:-L\d+)?$/.test(a) || /^\d+$/.test(a) || a === '') return a;
  const t = a.trim();
  if (t.startsWith('[') || t.startsWith('{')) { try { return JSON.stringify(sanitize(JSON.parse(t), 'parts', 'parts')); } catch { /* not JSON */ } }
  if (/^(?:https?|wss?):\/\//i.test(t)) return fakeUrl(t);
  if (BARE_HOST_RE.test(t)) return fakeHost(t);
  return fakeProse(a);
}
function fakeMarker(tok: string): string {
  if (tok.startsWith(M_START)) {
    const inner = tok.slice(1, -1).split(M_SEP);
    const [type, ...args] = inner;
    return M_START + [type, ...args.map(fakeMarkerArg)].join(M_SEP) + M_END;
  }
  if (tok.startsWith(L_OPEN)) {
    const segs = tok.slice(1, -1).split(DAGGER);
    return L_OPEN + segs.map((s, i) => (i === 0 || s === 'source' ? s : fakeMarkerArg(s))).join(DAGGER) + L_CLOSE;
  }
  return tok;
}
const MARKER_RE = new RegExp(`${M_START}[^${M_END}]*${M_END}|${L_OPEN}[^${L_CLOSE}]*${L_CLOSE}`, 'g');
/** Rewrites markers only (for matched_text-style fields that must equal the body's marker). */
function fakeMarkersIn(s: string): string { return remapIds(s).replace(MARKER_RE, fakeMarker); }

const PROTECT_RE = new RegExp(`${URL_RE.source}|${MARKER_RE.source}|</?WritingBlock\\b[^>]*>|\`\`\`[a-zA-Z0-9_+-]*`, 'gi');
function fakeProse(s: string): string {
  s = s.replace(EMAIL_RE, m => `person${h(m, 4)}@example.com`);
  let out = '', last = 0;
  for (const m of s.matchAll(PROTECT_RE)) {
    out += fakeText(s.slice(last, m.index));
    const tok = m[0];
    if (/^(?:https?|wss?):/i.test(tok)) out += fakeUrl(tok);
    else if (tok.startsWith(M_START) || tok.startsWith(L_OPEN)) out += fakeMarker(tok);
    else if (/^<\/?WritingBlock/.test(tok)) out += remapIds(tok).replace(/(\b(?:title|name)=")([^"]*)"/g, (_, a, v) => `${a}${fakeText(v)}"`);
    else out += tok;
    last = m.index! + tok.length;
  }
  return out + fakeText(s.slice(last));
}

// Keys whose string values are prose (content written by the user, the model or a website).
const PROSE_KEYS = new Set(['parts', 'text', 'title', 'snippet', 'summary', 'attribution', 'alt', 'content', 'query', 'queries', 'prompt', 'description', 'header', 'body', 'thoughts',
  'pub_date_text', 'display_title', 'subtitle', 'message', 'markdown', 'caption', 'label', 'search_query', 'search_queries', 'final_message', 'result', 'output',
  'site_name', 'author', 'quote', 'excerpt', 'q', 'heading', 'explanation', 'instructions', 'about_user_message', 'about_model_message', 'user_profile', 'user_instructions', 'context', 'memory', 'value', 'textdoc', 'comment', 'reasoning', 'status_text', 'note']);
// Keys whose string values are enums/structure and must be kept (ids still remapped).
const KEEP_KEYS = new Set(['content_type', 'role', 'recipient', 'status', 'type', 'variant', 'model_slug', 'default_model_slug', 'resolved_model_slug', 'mime_type', 'mimeType', 'channel', 'finish_details', 'message_type',
  'library_artifact_type', 'state', 'kind', 'format', 'language', 'lang', 'textdoc_type', 'asset_pointer', 'source_type', 'event', 'cite_type', 'ref_type', 'connector', 'app_uri', 'method',
  'chime_version', 'cot_version', 'thinking_effort', 'reasoning_status', 'version', 'create_time', 'update_time', 'timestamp', 'metadata_type']);
const MARKER_KEYS = new Set(['matched_text', 'alt_text_marker', 'marker']);
const FILE_NAME_KEYS = new Set(['name', 'file_name', 'filename']);
const DROP_KEYS = /^(email|user_email|account_user_id|workspace_id|organization_id|phone|phone_number|ip|ip_address|session_token|access_token|refresh_token|cookie)$/i;

function sanitizeString(s: string, key: string | null, parentKey: string | null): string {
  const t = s.trim();
  if ((t.startsWith('{') && t.endsWith('}')) || (t.startsWith('[') && t.endsWith(']'))) {
    try { return JSON.stringify(sanitize(JSON.parse(t), key, parentKey)); } catch { /* not JSON */ }
  }
  if (key === 'stream') return s.split('\n').map(line => {
    const m = line.match(/^data: (.*)$/);
    if (!m) return line;
    try { return `data: ${JSON.stringify(sanitize(JSON.parse(m[1]), null, null))}`; } catch { return line; }
  }).join('\n');
  if (key && MARKER_KEYS.has(key)) return fakeMarkersIn(s);
  if (key && KEEP_KEYS.has(key)) return remapIds(s);
  if (/^(?:https?|wss?):\/\/\S+$/i.test(t)) return s.replace(URL_RE, fakeUrl);
  if (BARE_HOST_RE.test(t) && ((key && /(url|domain|host|site|label|word|source|netloc)/i.test(key)) || (parentKey && /(urls?|domains?)$/i.test(parentKey)))) return fakeHost(t);
  if (key && FILE_NAME_KEYS.has(key) && parentKey !== 'author') {
    const dot = s.lastIndexOf('.');
    return dot > 0 && s.length - dot <= 6 ? `${fakeProse(s.slice(0, dot))}${s.slice(dot)}` : fakeProse(s);
  }
  if (key && PROSE_KEYS.has(key)) return fakeProse(s);
  if (parentKey && PROSE_KEYS.has(parentKey)) return fakeProse(s);
  // Unknown keys: anything that reads like words (spaces, capitals, non-ASCII letters) is prose;
  // lowercase identifiers and enums (finished_successfully, web.run, application/json) are kept.
  const stripped = remapIds(t).replace(URL_RE, '');
  if (/\s/.test(t) || /[A-Z]/.test(stripped) || /[^\x00-\x7f]/.test(stripped)) return fakeProse(s);
  return remapIds(s).replace(URL_RE, fakeUrl).replace(EMAIL_RE, m => `person${h(m, 4)}@example.com`)
    .replace(/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]*/g, 'REDACTED.JWT.TOKEN');
}

function sanitize(v: any, key: string | null = null, parentKey: string | null = null): any {
  if (typeof v === 'string') return sanitizeString(v, key, parentKey);
  if (Array.isArray(v)) return v.map(x => sanitize(x, key, key));
  if (v && typeof v === 'object') {
    const o: Record<string, any> = {};
    for (const [k, x] of Object.entries(v)) {
      if (DROP_KEYS.test(k)) continue;
      o[remapIds(k)] = sanitize(x, k, key);
    }
    return o;
  }
  return v;
}

// ---------------------------------------------------------------- checks
function stats(fx: any) {
  const conv = normalizeConversation({
    conversationId: fx.batch?.id ?? fx.classic?.conversation_id ?? 'x', batch: fx.batch, classic: fx.classic,
    paged: fx.paged ? { messages: fx.paged.messages ?? [], top: fx.paged.top ?? fx.paged, complete: true } : null, files: fx.files ?? null,
  });
  return {
    nodes: Object.keys(conv.nodes).length, visible: conv.stats.visible_messages, hidden: conv.stats.hidden_messages, branches: conv.stats.branches,
    research: conv.research.length, canvases: conv.canvases.length, assets: conv.assets.length, citations: conv.stats.citations, sources: conv.stats.sources, active: conv.active_path.length,
  };
}
function strings(v: any, out: string[] = []): string[] {
  if (typeof v === 'string') out.push(v);
  else if (Array.isArray(v)) for (const x of v) strings(x, out);
  else if (v && typeof v === 'object') for (const x of Object.values(v)) strings(x, out);
  return out;
}
/** Capitalized words (proper-noun candidates) from the original that still appear in the sanitized output. */
function survivingProperNouns(orig: any, clean: any): string[] {
  const cand = new Set<string>();
  for (const s of strings(orig)) for (const m of s.matchAll(/\b[A-Z][a-z]{4,}[A-Za-z]*\b/g)) cand.add(m[0]);
  const text = strings(clean).join('\n');
  const found = new Set<string>();
  for (const m of text.matchAll(/\b[A-Z][a-z]{4,}[A-Za-z]*\b/g)) if (cand.has(m[0])) found.add(m[0]);
  return [...found];
}

const LEAK_WORDS = (process.env.CLX_LEAK_WORDS ?? '').split(',').filter(Boolean);
if (!existsSync(SRC)) { console.error(`No private fixtures in ${SRC}; nothing to sanitize.`); process.exit(0); }
mkdirSync(DST, { recursive: true });
let failed = false;
for (const name of ['baseline', 'modern-dr', 'legacy-dr']) {
  const path = `${SRC}/${name}.json`;
  if (!existsSync(path)) continue;
  const orig = JSON.parse(readFileSync(path, 'utf8'));
  const clean = sanitize(orig);
  const text = JSON.stringify(clean);
  const leaks = LEAK_WORDS.filter(w => new RegExp(`\\b${w}\\b`, 'i').test(text));
  const secretLeaks = [/sig=[A-Za-z0-9]/, /verify=[A-Za-z0-9]/, /eyJhbGci/, /Bearer [A-Za-z0-9]/, /@gmail\.com/i].filter(re => re.test(text)).map(String);
  const nouns = survivingProperNouns(orig, clean);
  const a = stats(orig), b = stats(clean);
  const same = JSON.stringify(a) === JSON.stringify(b);
  console.log(`${name}: ${same ? 'structure preserved' : 'STRUCTURE CHANGED'} ${JSON.stringify(b)}`);
  if (!same) console.log('   original:', JSON.stringify(a));
  if (leaks.length) console.log('   LEAKED WORDS:', leaks.join(', '));
  if (secretLeaks.length) console.log('   SECRET PATTERNS:', secretLeaks.join(', '));
  if (nouns.length) console.log('   SURVIVING CAPITALIZED WORDS:', nouns.slice(0, 40).join(', '));
  if (!same || leaks.length || secretLeaks.length || nouns.length) failed = true;
  writeFileSync(`${DST}/${name}.json`, text);
}
if (failed) { console.error('Sanitization check failed.'); process.exit(1); }
console.log('Sanitized fixtures written to', DST);
