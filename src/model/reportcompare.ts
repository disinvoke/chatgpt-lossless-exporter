// Compares two versions of a Deep Research report (e.g. the library file vs the app state).
//
// Equal lengths prove nothing, so every comparison is made on content: SHA-256 of the exact text
// and of a canonical form (Unicode NFC, LF line endings, trailing spaces and citation markers
// removed), the heading outline, tables, citation markers in order, the source each citation
// points to, and a line-level diff. Differences are described, never just flagged.

import { Sha256 } from '../shared/hash.ts';

export interface ReportVersion {
  source: string;
  text: string;
  /** The message carrying the report (its metadata maps citation markers to sources). */
  message?: any;
}

export interface ReportFingerprint {
  source: string;
  chars: number;
  sha256: string;
  canonical_sha256: string;
  headings: string[];
  tables: number;
  table_rows: number;
  citation_markers: number;
  /** Distinct sources cited (via the message's content_references). */
  cited_urls: number;
}

export interface ReportComparison {
  compared: string[];
  /** True only when the canonical texts AND citation targets agree. */
  equal: boolean;
  identical_text: boolean;
  canonical_equal: boolean;
  headings_equal: boolean;
  tables_equal: boolean;
  citation_markers_equal: boolean;
  citation_targets_equal: boolean;
  /** Line diff of the canonical texts. */
  lines_added: number;
  lines_removed: number;
  first_difference?: { line: number; a: string; b: string } | null;
  /** Citation markers whose target sources differ between the versions. */
  citation_target_differences?: { marker: string; a: string[]; b: string[] }[];
  fingerprints: ReportFingerprint[];
  detail: string;
}

const enc = new TextEncoder();
const sha = (s: string) => new Sha256().update(enc.encode(s)).digestHex();

const PUA_CITE = /[^]*/g;
const LEGACY_CITE = /【[^】]*】/g;

/** Canonical form for comparing content: NFC, LF, no trailing spaces, no citation markers. */
export function canonicalReport(text: string): string {
  return text.normalize('NFC').replace(/\r\n?/g, '\n').replace(PUA_CITE, '').replace(LEGACY_CITE, '')
    .replace(/[ \t]+$/gm, '').replace(/\n{3,}/g, '\n\n').trim();
}

function outline(text: string): { headings: string[]; tables: number; rows: number } {
  const headings: string[] = [];
  let tables = 0, rows = 0, inFence = false, prevRow = false;
  for (const line of text.replace(/\r\n?/g, '\n').split('\n')) {
    if (/^\s*(```|~~~)/.test(line)) { inFence = !inFence; prevRow = false; continue; }
    if (inFence) continue;
    const h = /^(#{1,6})\s+(.+?)\s*#*\s*$/.exec(line);
    if (h) headings.push(`${'#'.repeat(h[1].length)} ${h[2].replace(PUA_CITE, '').trim()}`);
    const isRow = /^\s*\|.*\|\s*$/.test(line);
    if (isRow && !prevRow) tables++;
    if (isRow && !/^\s*\|[\s:|-]+\|\s*$/.test(line)) rows++;
    prevRow = isRow;
  }
  return { headings, tables, rows };
}

function markers(text: string): string[] {
  return [...text.matchAll(PUA_CITE), ...text.matchAll(LEGACY_CITE)].map(m => m[0]);
}

/** marker → sorted target URLs, from the message's content_references / citations. */
function citationTargets(message: any): Map<string, string[]> {
  const out = new Map<string, string[]>();
  const md = message?.metadata ?? {};
  for (const r of md.content_references ?? []) {
    if (!r?.matched_text || !String(r.matched_text).trim()) continue;
    const urls = new Set<string>();
    const add = (u: unknown) => { if (typeof u === 'string' && u) urls.add(u.replace(/[?&]utm_source=chatgpt\.com$/, '')); };
    for (const it of r.items ?? []) { add(it?.url); for (const s of it?.supporting_websites ?? []) add(s?.url); }
    for (const s of r.sources ?? []) add(s?.url);
    for (const u of r.safe_urls ?? []) add(u);
    if (urls.size) out.set(String(r.matched_text), [...urls].sort());
  }
  for (const c of md.citations ?? []) {
    const k = `${c?.start_ix}:${c?.end_ix}`;
    if (c?.metadata?.url) out.set(k, [String(c.metadata.url)]);
  }
  return out;
}

export function fingerprint(v: ReportVersion): ReportFingerprint {
  const o = outline(v.text);
  const targets = citationTargets(v.message);
  return {
    source: v.source, chars: v.text.length, sha256: sha(v.text), canonical_sha256: sha(canonicalReport(v.text)),
    headings: o.headings, tables: o.tables, table_rows: o.rows, citation_markers: markers(v.text).length,
    cited_urls: new Set([...targets.values()].flat()).size,
  };
}

/** Line diff (counts + first difference) using common prefix/suffix trimming and LCS on the rest. */
function lineDiff(a: string[], b: string[]): { added: number; removed: number; first: { line: number; a: string; b: string } | null } {
  let p = 0;
  while (p < a.length && p < b.length && a[p] === b[p]) p++;
  let s = 0;
  while (s < a.length - p && s < b.length - p && a[a.length - 1 - s] === b[b.length - 1 - s]) s++;
  const A = a.slice(p, a.length - s), B = b.slice(p, b.length - s);
  if (!A.length && !B.length) return { added: 0, removed: 0, first: null };
  const first = { line: p + 1, a: (A[0] ?? '').slice(0, 300), b: (B[0] ?? '').slice(0, 300) };
  let common = 0;
  if (A.length * B.length <= 4_000_000) {
    let prev = new Uint32Array(B.length + 1), cur = new Uint32Array(B.length + 1);
    for (let i = 1; i <= A.length; i++) {
      for (let j = 1; j <= B.length; j++) cur[j] = A[i - 1] === B[j - 1] ? prev[j - 1] + 1 : Math.max(prev[j], cur[j - 1]);
      [prev, cur] = [cur, prev];
    }
    common = prev[B.length];
  } else {
    const count = new Map<string, number>();
    for (const l of A) count.set(l, (count.get(l) ?? 0) + 1);
    for (const l of B) { const n = count.get(l) ?? 0; if (n) { common++; count.set(l, n - 1); } }
  }
  return { added: B.length - common, removed: A.length - common, first };
}

export function compareReports(a: ReportVersion, b: ReportVersion): ReportComparison {
  const fa = fingerprint(a), fb = fingerprint(b);
  const ca = canonicalReport(a.text), cb = canonicalReport(b.text);
  const identical = a.text === b.text;
  const canonicalEqual = ca === cb;
  const headingsEqual = fa.headings.join('\n') === fb.headings.join('\n');
  const tablesEqual = fa.tables === fb.tables && fa.table_rows === fb.table_rows;
  const ma = markers(a.text), mb = markers(b.text);
  const markersEqual = ma.join('\u0000') === mb.join('\u0000');
  // Citation targets: compared only when both versions carry citation metadata.
  const ta = citationTargets(a.message), tb = citationTargets(b.message);
  const targetDiffs: { marker: string; a: string[]; b: string[] }[] = [];
  let targetsEqual = true;
  if (ta.size && tb.size) {
    for (const k of new Set([...ta.keys(), ...tb.keys()])) {
      const x = ta.get(k) ?? [], y = tb.get(k) ?? [];
      if (x.join('\n') !== y.join('\n')) { targetsEqual = false; if (targetDiffs.length < 20) targetDiffs.push({ marker: k, a: x, b: y }); }
    }
  }
  const d = canonicalEqual ? { added: 0, removed: 0, first: null } : lineDiff(ca.split('\n'), cb.split('\n'));
  const equal = canonicalEqual && targetsEqual && markersEqual;
  const parts: string[] = [];
  if (identical) parts.push(`byte-identical (${a.text.length} chars, sha256 ${fa.sha256.slice(0, 12)}…)`);
  else if (canonicalEqual) parts.push(`same content after normalising whitespace/line endings/citation markers (canonical sha256 ${fa.canonical_sha256.slice(0, 12)}…)`);
  else parts.push(`content differs: ${d.removed} line(s) only in ${a.source}, ${d.added} only in ${b.source}${d.first ? `, first at line ${d.first.line}` : ''}`);
  parts.push(headingsEqual ? `${fa.headings.length} headings match` : `headings differ (${fa.headings.length} vs ${fb.headings.length})`);
  parts.push(tablesEqual ? `${fa.tables} tables match` : `tables differ (${fa.tables}/${fa.table_rows} rows vs ${fb.tables}/${fb.table_rows} rows)`);
  parts.push(markersEqual ? `${ma.length} citation markers match in order` : `citation markers differ (${ma.length} vs ${mb.length})`);
  if (ta.size && tb.size) parts.push(targetsEqual ? `every citation points to the same sources (${ta.size} markers)` : `${targetDiffs.length} citation(s) point to different sources`);
  else parts.push(`citation targets not compared (${!ta.size ? a.source : b.source} has no citation metadata)`);
  return {
    compared: [a.source, b.source], equal, identical_text: identical, canonical_equal: canonicalEqual,
    headings_equal: headingsEqual, tables_equal: tablesEqual, citation_markers_equal: markersEqual, citation_targets_equal: targetsEqual,
    lines_added: d.added, lines_removed: d.removed, first_difference: d.first,
    citation_target_differences: targetDiffs.length ? targetDiffs : undefined,
    fingerprints: [fa, fb], detail: parts.join('; '),
  };
}
