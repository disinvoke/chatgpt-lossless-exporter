// Citation processing.
//
// ChatGPT encodes citations in three ways, all of which are handled:
//   1. `metadata.content_references[]` – modern; text contains private-use markers
//      (citeturn0search3, entity[...], …) and each reference
//      carries `matched_text`, `start_idx`/`end_idx`, `type`, `items`, `alt`, `sources`, …
//   2. `metadata.citations[]` – legacy/tether; text contains 【12†L3-L9】 or 【3†source】 markers
//      and each citation carries `start_ix`/`end_ix` and `metadata {title,url,text,pub_date,extra}`.
//   3. Inline private-use markers with no metadata (url/entity markers carry their own payload).
//
// Replacement is index-verified (UTF-16 first, then code-point indices), falling back to
// matched_text search (longest first). The original text and metadata are never modified;
// this module only produces rendered text plus a structured occurrence list.

import type { CitationOccurrence, SourceRecord } from './types.ts';
import { collectRefEntries, genUiToPlain } from './genui.ts';

export type CitationStyle = 'numeric' | 'footnote' | 'inline-link' | 'none';

export interface SourceInput {
  url?: string | null; title?: string | null; snippet?: string | null; pub_date?: string | number | null;
  attribution?: string | null; kind?: SourceRecord['kind'];
}

/** Assigns stable ids and display numbers to sources within one rendered document/conversation. */
export class SourceRegistry {
  private byKey = new Map<string, SourceRecord>();
  private next = 1;
  readonly list: SourceRecord[] = [];

  static key(s: SourceInput): string {
    if (s.url) return 'u:' + normalizeUrl(s.url);
    return 't:' + (s.title ?? '').trim().toLowerCase();
  }

  add(s: SourceInput): SourceRecord {
    const key = SourceRegistry.key(s);
    let rec = this.byKey.get(key);
    if (!rec) {
      const url = s.url ? stripTracking(s.url) : null;
      rec = {
        id: `src_${this.list.length + 1}`,
        url, title: s.title?.trim() || null, domain: url ? domainOf(url) : null, snippet: s.snippet ?? null,
        pub_date: typeof s.pub_date === 'number' ? new Date(s.pub_date * 1000).toISOString() : (s.pub_date ?? null),
        attribution: s.attribution ?? null, kind: s.kind ?? (url ? 'webpage' : 'other'), numbers: [], occurrences: 0,
      };
      this.byKey.set(key, rec);
      this.list.push(rec);
    } else {
      // Same page under a trivially different address (tracking parameters, trailing slash,
      // text fragment): one source, every spelling kept.
      if (s.url && rec.url && s.url !== rec.url && stripTracking(s.url) !== rec.url) {
        const alias = stripTracking(s.url);
        if (!rec.aliases) rec.aliases = [];
        if (!rec.aliases.includes(alias)) rec.aliases.push(alias);
      }
      if (!rec.title && s.title) rec.title = s.title.trim();
      if (!rec.snippet && s.snippet) rec.snippet = s.snippet;
      if (!rec.attribution && s.attribution) rec.attribution = s.attribution;
    }
    return rec;
  }

  /** Display number (assigned on first citation). */
  number(rec: SourceRecord): number {
    if (!rec.numbers.length) rec.numbers.push(this.next++);
    rec.occurrences++;
    return rec.numbers[0];
  }

  numbered(): SourceRecord[] { return this.list.filter(s => s.numbers.length).sort((a, b) => a.numbers[0] - b.numbers[0]); }
}

export function stripTracking(url: string): string {
  try {
    const u = new URL(url);
    for (const k of [...u.searchParams.keys()]) if (/^utm_/i.test(k)) u.searchParams.delete(k);
    let s = u.toString();
    if (s.endsWith('?')) s = s.slice(0, -1);
    return s;
  } catch { return url; }
}

/**
 * Identity key for a URL. Scheme and host are case-insensitive; the path and query are not
 * (many sites treat /Foo and /foo as different pages), so they are kept as written.
 */
export function normalizeUrl(url: string): string {
  const s = stripTracking(url).replace(/#:~:text=.*$/, '').replace(/\/$/, '');
  try {
    const u = new URL(s);
    return `${u.protocol}//${u.host}${u.pathname.replace(/\/$/, '')}${u.search}${u.hash}`;
  } catch { return s; }
}

export function domainOf(url: string): string | null {
  try { return new URL(url).hostname.replace(/^www\./, ''); } catch { return null; }
}

const PUA_MARKER = /[^]*/g;
const PUA_ANY = /[-]/g;
const LEGACY_MARKER = /【(\d+)†([^】]*)】/g;

export interface CitationResult {
  text: string;
  occurrences: CitationOccurrence[];
  /** Markers that could not be resolved to any reference (stripped from output, recorded here). */
  unresolved: string[];
  /** Footnote definitions (for footnote style), keyed by number. */
  footnotes: Map<number, SourceRecord>;
  /** Extra blocks the renderer should show after the text (image groups, source footnotes). */
  extras: { kind: 'sources' | 'images' | 'products' | 'navlist'; items: SourceRecord[] | any[] }[];
}

interface Replacement { start: number; end: number; text: string; occ?: Omit<CitationOccurrence, 'raw_index'> & { raw_index: number } }

export function codePointIndexToUtf16(text: string, cp: number): number {
  let i = 0, n = 0;
  while (i < text.length && n < cp) { const c = text.codePointAt(i)!; i += c > 0xffff ? 2 : 1; n++; }
  return i;
}

/** Finds where a reference applies in the text: verified indices, else matched_text search. */
function locate(text: string, matched: string | null | undefined, start: unknown, end: unknown, used: { s: number; e: number }[]): { s: number; e: number } | null {
  const overlaps = (s: number, e: number) => used.some(u => s < u.e && e > u.s);
  if (typeof start === 'number' && typeof end === 'number' && end >= start) {
    if (matched != null && text.slice(start, end) === matched && !overlaps(start, end)) return { s: start, e: end };
    const s2 = codePointIndexToUtf16(text, start), e2 = codePointIndexToUtf16(text, end);
    if (matched != null && text.slice(s2, e2) === matched && !overlaps(s2, e2)) return { s: s2, e: e2 };
    // Without the matched text the offsets can't be checked, so only a pure insertion is allowed;
    // replacing an unverified span could delete real text.
    if (matched == null && start === end && !overlaps(start, end)) return { s: start, e: end };
  }
  if (matched) {
    let from = 0;
    for (;;) {
      const i = text.indexOf(matched, from);
      if (i < 0) break;
      if (!overlaps(i, i + matched.length)) return { s: i, e: i + matched.length };
      from = i + 1;
    }
  }
  return null;
}

const FULL_LEGACY = /^(?:\u3010[^\u3010\u3011]*\u3011|\ue200[^\ue200\ue201]*\ue201)$/;
const ANY_LEGACY = /\u3010[^\u3010\u3011]*\u3011|\ue200[^\ue200\ue201]*\ue201/g;

/**
 * Finds the marker a legacy citation (start_ix/end_ix) belongs to. The offsets are trusted only
 * when they span exactly one whole marker; otherwise the citation's own marker (rebuilt from
 * cited_message_idx and line numbers) or the marker overlapping the offsets is used. Text that is
 * not a marker is never replaced.
 */
function locateLegacy(text: string, c: any, used: { s: number; e: number }[]): { s: number; e: number } | null {
  const overlaps = (s: number, e: number) => used.some(u => s < u.e && e > u.s);
  const s0 = c.start_ix ?? c.start_idx, e0 = c.end_ix ?? c.end_idx;
  const okAt = (s: number, e: number) => s >= 0 && e > s && FULL_LEGACY.test(text.slice(s, e)) && !overlaps(s, e);
  if (typeof s0 === 'number' && typeof e0 === 'number') {
    if (okAt(s0, e0)) return { s: s0, e: e0 };
    const s2 = codePointIndexToUtf16(text, s0), e2 = codePointIndexToUtf16(text, e0);
    if (okAt(s2, e2)) return { s: s2, e: e2 };
  }
  const x = c.metadata?.extra ?? {};
  const own = x.cited_message_idx != null && x.start_line_num != null
    ? `\u3010${x.cited_message_idx}\u2020L${x.start_line_num}-L${x.end_line_num ?? x.start_line_num}\u3011` : null;
  const near = typeof s0 === 'number' ? s0 : 0;
  let best: { s: number; e: number; d: number } | null = null;
  for (const m of text.matchAll(ANY_LEGACY)) {
    const s = m.index!, e = s + m[0].length;
    if (overlaps(s, e)) continue;
    const mine = own ? m[0] === own : typeof s0 === 'number' && typeof e0 === 'number' && s < e0 && e > s0;
    if (!mine) continue;
    const d = Math.abs(s - near);
    if (!best || d < best.d) best = { s, e, d };
  }
  return best ? { s: best.s, e: best.e } : null;
}

function itemsOf(ref: any): any[] {
  const out: any[] = [];
  const push = (x: any) => { if (x && typeof x === 'object') out.push(x); };
  for (const it of ref.items ?? []) { push(it); for (const sw of it?.supporting_websites ?? []) push(sw); }
  if (!out.length) for (const it of ref.fallback_items ?? []) push(it);
  if (!out.length) for (const it of ref.sources ?? []) push(it);
  if (!out.length && Array.isArray(ref.safe_urls)) for (const u of ref.safe_urls) out.push({ url: u });
  if (!out.length && (ref.url || ref.title)) push(ref);
  return out;
}

export function fmtCite(nums: { n: number; src: SourceRecord; url?: string | null }[], style: CitationStyle): string {
  if (style === 'none' || !nums.length) return '';
  const uniq = [...new Map(nums.map(x => [x.n, x])).values()];
  if (style === 'footnote') return uniq.map(x => `[^${x.n}]`).join('');
  // Link to the occurrence's own URL (keeps per-citation text fragments such as #:~:text=…);
  // numbering stays per de-duplicated source.
  if (style === 'inline-link') return ' (' + uniq.map(x => { const u = x.url ?? x.src.url; return u ? `[${escapeLinkText(x.src.attribution || x.src.title || x.src.domain || u)}](${escapeUrl(u)})` : (x.src.title ?? ''); }).join(', ') + ')';
  return uniq.map(x => { const u = x.url ?? x.src.url; return u ? `[[${x.n}]](${escapeUrl(u)})` : `[${x.n}]`; }).join('');
}

export function escapeLinkText(s: string): string { return s.replace(/([\[\]\\])/g, '\\$1').replace(/\n/g, ' '); }
/**
 * A Markdown link destination. URLs come from conversation data, so only http(s), mailto and
 * relative paths are written as links; any other scheme (javascript:, data:, file:, vbscript:…) and
 * backslash or protocol-relative tricks become an inert `#`. The original URL is still kept in
 * conversation.json and sources.json.
 *
 * The check is made on what a Markdown viewer and a browser would actually use: control characters
 * (which browsers drop) are removed first, and the scheme must be literal ASCII at the very start, so
 * character references such as `&#106;avascript:` cannot form one after decoding. In relative
 * destinations `&` is percent-encoded so nothing in them can be decoded into a scheme.
 */
export function escapeUrl(u: string): string {
  const h = u.replace(/[\u0000-\u001F\u007F]/g, '').trim();
  const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(h)?.[1]?.toLowerCase();
  let out: string;
  if (scheme) {
    if (scheme !== 'http' && scheme !== 'https' && scheme !== 'mailto') return '#';
    out = h;
  } else {
    if (/^[\\/][\\/]/.test(h) || h.includes('\\') || /^[^/?#]*:/.test(h)) return '#';
    out = h.replace(/&/g, '%26');
  }
  return out.replace(/ /g, '%20').replace(/\(/g, '%28').replace(/\)/g, '%29').replace(/</g, '%3C').replace(/>/g, '%3E');
}

/**
 * Processes citations of one text part. `partOffset` lets multi-part messages map indices
 * (ChatGPT indexes into parts joined with "" for single-part messages; we verify every index).
 */
export function processCitations(text: string, metadata: any, registry: SourceRegistry, opts: { style: CitationStyle; nodeId: string; researchId?: string }): CitationResult {
  const reps: Replacement[] = [];
  const used: { s: number; e: number }[] = [];
  const result: CitationResult = { text, occurrences: [], unresolved: [], footnotes: new Map(), extras: [] };
  const refs: any[] = Array.isArray(metadata?.content_references) ? metadata.content_references : [];
  const cits: any[] = Array.isArray(metadata?.citations) ? metadata.citations : [];

  // Product refs (turnNproductM) named by the message's own product widgets: the widget's selections
  // pair each ref with a title, and its items carry the same ref index (cite "turnKproductM").
  const productByRef = new Map<string, { ref: string; title: string | null; url: string | null; price: string | null }>();
  for (const r of refs) {
    if (r?.type !== 'products' && r?.type !== 'product') continue;
    const items: any[] = Array.isArray(r.products) ? r.products : [];
    let selections: [string, string][] = [];
    try { const m = /\ue202([\s\S]*)\ue201$/.exec(r.matched_text ?? ''); const j = m ? JSON.parse(m[1]) : null; if (Array.isArray(j?.selections)) selections = j.selections.filter((x: unknown) => Array.isArray(x) && typeof x[0] === 'string'); } catch { /* no selections */ }
    for (const [ref, title] of selections) {
      const idx = /product(\d+)$/.exec(ref)?.[1];
      const hits = items.filter(it => idx != null && typeof it?.cite === 'string' && it.cite.endsWith(`product${idx}`) && (!title || it.title === title));
      const it = hits.length === 1 ? hits[0] : null;
      productByRef.set(ref, { ref, title: it?.title ?? title ?? null, url: typeof it?.url === 'string' ? it.url : null, price: typeof it?.price === 'string' ? it.price : null });
    }
  }

  // Longest matched_text first so prefixes do not steal longer markers.
  const indexed = refs.map((r, i) => ({ r, i })).sort((a, b) => (b.r?.matched_text?.length ?? 0) - (a.r?.matched_text?.length ?? 0));
  for (const { r: ref, i } of indexed) {
    if (!ref || typeof ref !== 'object') continue;
    const type = String(ref.type ?? 'unknown');
    const matched: string | null = typeof ref.matched_text === 'string' ? ref.matched_text : null;
    if (type === 'sources_footnote') {
      const items = itemsOf(ref).map(it => registry.add({ url: it.url, title: it.title, snippet: it.snippet, attribution: it.attribution, pub_date: it.pub_date }));
      if (items.length) result.extras.push({ kind: 'sources', items });
      const loc = matched && matched.trim() ? locate(text, matched, ref.start_idx, ref.end_idx, used) : null;
      if (loc) { used.push(loc); reps.push({ start: loc.s, end: loc.e, text: '' }); }
      continue;
    }
    if (matched !== null && !matched.trim()) continue; // whitespace-only refs (hidden) must not glue words
    const loc = locate(text, matched, ref.start_idx, ref.end_idx, used);
    if (!loc) continue;
    used.push(loc);
    let replacement = '';
    const occBase = { node_id: opts.nodeId, research_id: opts.researchId, marker: matched, start: loc.s, end: loc.e, ref_type: type, raw_index: i };
    switch (type) {
      case 'url': {
        const s = registry.add({ url: ref.url ?? ref.items?.[0]?.url, title: ref.title ?? ref.name ?? ref.alt });
        replacement = s.url ? `[${escapeLinkText(ref.name ?? ref.title ?? s.title ?? s.url)}](${escapeUrl(s.url)})` : (ref.alt ?? '');
        result.occurrences.push({ ...occBase, source_ids: [s.id], number: null });
        break;
      }
      case 'entity': case 'product_entity': {
        const name = ref.name ?? ref.alt ?? entityName(matched) ?? '';
        replacement = name;
        result.occurrences.push({ ...occBase, source_ids: [], number: null });
        break;
      }
      case 'image_group': case 'image_v2': case 'image_inline': {
        const imgs = (ref.images ?? ref.items ?? []).map((x: any) => x?.image_result ?? x);
        if (imgs.length) result.extras.push({ kind: 'images', items: imgs.map((im: any) => ({ title: im.title ?? null, url: im.url ?? im.content_url ?? null, thumbnail: im.thumbnail_url ?? im.content_url ?? null, page: im.url ?? null, source: im.attribution ?? null })) });
        replacement = '';
        result.occurrences.push({ ...occBase, source_ids: [], number: null });
        break;
      }
      case 'products': case 'product': case 'nav_list': case 'navigation': {
        const items = itemsOf(ref);
        if (items.length) result.extras.push({ kind: type === 'nav_list' || type === 'navigation' ? 'navlist' : 'products', items });
        replacement = typeof ref.alt === 'string' ? ref.alt.replace(/\[([^\]]*)\]\(\)/g, '$1') : '';
        result.occurrences.push({ ...occBase, source_ids: [], number: null });
        break;
      }
      case 'file': case 'file_citation': {
        const s = registry.add({ title: ref.name ?? ref.title ?? ref.file_name ?? 'file', kind: 'file', url: null });
        const n = registry.number(s);
        replacement = opts.style === 'none' ? '' : opts.style === 'footnote' ? `[^${n}]` : ` (${escapeLinkText(s.title ?? 'file')})`;
        if (opts.style === 'footnote') result.footnotes.set(n, s);
        result.occurrences.push({ ...occBase, source_ids: [s.id], number: n });
        break;
      }
      case 'hidden': case 'optimistic_image_citation': case 'attribution': {
        replacement = '';
        const markerRefs = /^\ue200cite\ue202/.test(matched ?? '') ? (matched ?? '').slice(1, -1).split('\ue202').slice(1).filter(Boolean) : [];
        const products = markerRefs.map(r => productByRef.get(r)).filter((x): x is NonNullable<typeof x> => !!x);
        result.occurrences.push({
          ...occBase, source_ids: [], number: null,
          ...(markerRefs.length ? { refs: markerRefs } : {}),
          ...(type === 'hidden' ? { hidden: ref.invalid === true ? 'marked invalid and hidden by ChatGPT' : 'hidden by ChatGPT' } : {}),
          ...(products.length ? { products } : {}),
        });
        break;
      }
      case 'writing_block': case 'client_defined_widget': case 'charts_widget_v2': case 'genui': {
        // These describe how ChatGPT displays a span of the text (a code block, a writing block, a
        // chart). When the span is real text it IS the content and stays; only an opaque marker
        // (private-use characters) is swapped for ChatGPT's own alt text.
        const m = matched ?? '';
        replacement = /^[\s\ue200-\ue2ff]*$/.test(m) || /^[\ue200-\ue2ff]/.test(m) ? (typeof ref.alt === 'string' && !text.includes(ref.alt) ? ref.alt : '') : m;
        result.occurrences.push({ ...occBase, source_ids: [], number: null });
        break;
      }
      default: {
        const items = itemsOf(ref);
        if (items.length) {
          const nums = items.map(it => { const s = registry.add({ url: it.url, title: it.title, snippet: it.snippet, attribution: it.attribution, pub_date: it.pub_date }); const n = registry.number(s); if (opts.style === 'footnote') result.footnotes.set(n, s); return { n, src: s, url: typeof it.url === 'string' ? it.url : null }; });
          replacement = fmtCite(nums, opts.style);
          result.occurrences.push({ ...occBase, source_ids: nums.map(x => x.src.id), number: nums[0]?.n ?? null });
        } else {
          // No sources: use ChatGPT's own display text; never delete ordinary text it covers.
          replacement = typeof ref.alt === 'string' ? ref.alt : /[\ue200-\ue2ff]/.test(matched ?? '') ? '' : (matched ?? '');
          result.occurrences.push({ ...occBase, source_ids: [], number: null });
        }
      }
    }
    reps.push({ start: loc.s, end: loc.e, text: replacement });
  }

  // Legacy citations (start_ix/end_ix into the text, 【n†…】 markers).
  cits.forEach((c, i) => {
    if (!c || typeof c !== 'object') return;
    const md = c.metadata ?? {};
    const loc = locateLegacy(text, c, used);
    if (!loc) { result.unresolved.push(`citation #${i} (${c.start_ix ?? c.start_idx}-${c.end_ix ?? c.end_idx}) does not point at a marker`); return; }
    used.push(loc);
    const src = registry.add({ url: md.url ?? null, title: md.title ?? md.name ?? null, snippet: md.text ?? null, pub_date: md.pub_date ?? null, kind: md.type === 'file' ? 'file' : (md.url ? 'webpage' : 'other') });
    const n = registry.number(src);
    if (opts.style === 'footnote') result.footnotes.set(n, src);
    reps.push({ start: loc.s, end: loc.e, text: fmtCite([{ n, src, url: md.url ?? null }], opts.style) });
    result.occurrences.push({ node_id: opts.nodeId, research_id: opts.researchId, marker: text.slice(loc.s, loc.e), start: loc.s, end: loc.e, ref_type: `citation:${c.citation_format_type ?? md.type ?? 'legacy'}`, source_ids: [src.id], number: n, raw_index: i });
  });

  // Apply replacements from the end.
  reps.sort((a, b) => b.start - a.start);
  let out = text;
  for (const r of reps) out = out.slice(0, r.start) + r.text + out.slice(r.end);

  // Inline url/entity markers with self-contained payloads.
  out = out.replace(/url([^]*)([^]+)/g, (_m, label: string, url: string) => {
    const s = registry.add({ url, title: label || null });
    return `[${escapeLinkText(label || url)}](${escapeUrl(s.url ?? url)})`;
  });
  out = out.replace(/entity([^]*)/g, (_m, payload: string) => entityName(`entity${payload}`) ?? '');

  // Anything left is unresolved: strip but record.
  for (const m of out.matchAll(PUA_MARKER)) result.unresolved.push(m[0]);
  for (const m of out.matchAll(LEGACY_MARKER)) result.unresolved.push(m[0]);
  out = out.replace(PUA_MARKER, '').replace(PUA_ANY, '');
  if (opts.style !== 'none') out = out.replace(LEGACY_MARKER, '');
  else out = out.replace(LEGACY_MARKER, '');
  result.text = out;
  return result;
}

function entityName(marker: string | null): string | null {
  if (!marker) return null;
  const m = marker.match(/entity([^]*)/);
  if (!m) return null;
  try {
    const arr = JSON.parse(m[1]);
    if (Array.isArray(arr)) return String(arr[1] ?? arr[0] ?? '');
  } catch { /* fallthrough */ }
  return m[1];
}

/** Collects every source referenced anywhere in a message's metadata (without rendering). */
export function collectMessageSources(metadata: any, registry: SourceRegistry): SourceRecord[] {
  const out: SourceRecord[] = [];
  for (const ref of metadata?.content_references ?? []) for (const it of itemsOf(ref ?? {})) if (it.url || it.title) out.push(registry.add({ url: it.url, title: it.title, snippet: it.snippet, attribution: it.attribution, pub_date: it.pub_date }));
  for (const c of metadata?.citations ?? []) { const md = c?.metadata ?? {}; if (md.url || md.title) out.push(registry.add({ url: md.url, title: md.title, snippet: md.text, pub_date: md.pub_date })); }
  for (const g of metadata?.search_result_groups ?? []) for (const e of g?.entries ?? []) if (e?.url) out.push(registry.add({ url: e.url, title: e.title, snippet: e.snippet, attribution: e.attribution, pub_date: e.pub_date }));
  // Search results and opened pages anywhere else in the metadata (e.g. reasoning summaries),
  // with the ref ids ("turn12search3") that generative-UI citations use to point at them.
  for (const e of collectRefEntries(metadata, '')) {
    if (!e.url) continue;
    const rec = registry.add({ url: e.url, title: e.title, snippet: e.snippet, attribution: e.attribution, pub_date: e.pub_date });
    if (!rec.refs) rec.refs = [];
    if (!rec.refs.includes(e.ref)) rec.refs.push(e.ref);
    out.push(rec);
  }
  return out;
}

/** Plain text: citation markers removed and generative-UI markup turned into readable text. */
export function stripAllMarkers(text: string, message?: any): string {
  return genUiToPlain(text.replace(PUA_MARKER, '').replace(PUA_ANY, '').replace(LEGACY_MARKER, ''), message);
}
