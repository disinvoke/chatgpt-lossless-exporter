// ChatGPT "generative UI" markup (2026+).
//
// Assistant answers can contain JSX-like components inside the Markdown text:
//   <Cite refs={["turn674745search3","turn675965search0"]}/>   <Cite ref="turn172131view0"/>
//   <Link url="https://…" title="…"/>     <Entity category="software" value="Scenario" disambig="…"/>
//   <AsyncImage query="…" aspectRatio="1:1" maxWidth="112px"/>   <AsyncImage ref="turn190688image1"/>
//   <AsyncImageGroup query={["…","…"]} layout="carousel"/>
//   <CodeBlock language="bash">…</CodeBlock>
// plus lowercase layout tags (<row>, <box>, <badge>, <text>, …) that only arrange content.
//
// Citations do not carry their sources. A ref id "turn{turn_index}{ref_type}{ref_index}" points
// at an entry with that `ref_id` in the `search_result_groups` metadata of an earlier message in
// the same chain (tool results, reasoning summaries, or the answer itself). RefResolver finds the
// nearest such entry walking up from the citing node, so equal ids in different turns cannot mix.
//
// Rendering turns the markup into plain Markdown. Nothing is dropped silently: every citation is
// either resolved or reported as unresolved, images ChatGPT loads at display time become labelled
// placeholders, and components this module does not know are kept visibly and reported.

import type { CitationOccurrence, NormNode, SourceRecord } from './types.ts';
import { createScope, childScope, evaluate, run, bindPattern, matchBrace, toStr, type Scope } from './dilexpr.ts';
import { SourceRegistry, codePointIndexToUtf16, escapeLinkText, escapeUrl, fmtCite, normalizeUrl, stripTracking, type CitationStyle } from './citations.ts';

// ------------------------------------------------------------------ reference index

export interface RefEntry {
  ref: string;
  url: string | null;
  title: string | null;
  snippet: string | null;
  attribution: string | null;
  pub_date: string | number | null;
  ref_type: string;
  /** Node whose metadata holds the entry. */
  node_id: string;
}

const REF_STRING = /^turn\d+[a-z_]+\d+$/i;

export function refKey(r: unknown): string | null {
  if (typeof r === 'string') return REF_STRING.test(r) ? r : null;
  if (!r || typeof r !== 'object') return null;
  const o = r as any;
  if (o.turn_index == null || !o.ref_type || o.ref_index == null) return null;
  return `turn${o.turn_index}${o.ref_type}${o.ref_index}`;
}

/** Every object with a `ref_id` found in a message's metadata (search results, opened pages, images). */
export function collectRefEntries(metadata: unknown, nodeId: string): RefEntry[] {
  const out: RefEntry[] = [];
  const seen = new Set<unknown>();
  const walk = (o: unknown, depth: number) => {
    if (!o || typeof o !== 'object' || depth > 8 || seen.has(o)) return;
    seen.add(o);
    if (Array.isArray(o)) { for (const x of o) walk(x, depth + 1); return; }
    const x = o as any;
    const key = refKey(x.ref_id);
    if (key) {
      out.push({
        ref: key, node_id: nodeId,
        url: typeof x.url === 'string' ? x.url : typeof x.content_url === 'string' ? x.content_url : null,
        title: typeof x.title === 'string' ? x.title : null,
        snippet: typeof x.snippet === 'string' ? x.snippet : null,
        attribution: typeof x.attribution === 'string' ? x.attribution : typeof x.source_name === 'string' ? x.source_name : null,
        pub_date: x.pub_date ?? null,
        ref_type: typeof x.ref_id === 'object' ? String(x.ref_id.ref_type) : 'unknown',
      });
    }
    for (const k in x) if (k !== 'ref_id') walk(x[k], depth + 1);
  };
  walk(metadata, 0);
  return out;
}

type NodeLike = Pick<NormNode, 'parent' | 'message'>;

/** Resolves ref ids for a citing node: nearest ancestor (or the node itself) holding that id wins. */
export class RefResolver {
  private own = new Map<string, Map<string, RefEntry>>();
  private global: Map<string, RefEntry[]> | null = null;
  private nodes: Record<string, NodeLike>;
  constructor(nodes: Record<string, NodeLike>) { this.nodes = nodes; }

  private ownRefs(id: string): Map<string, RefEntry> {
    let m = this.own.get(id);
    if (!m) {
      m = new Map();
      for (const e of collectRefEntries(this.nodes[id]?.message?.metadata, id)) {
        const prev = m.get(e.ref);
        if (!prev || (!prev.url && e.url) || (!prev.title && e.title)) m.set(e.ref, prev ? { ...prev, ...Object.fromEntries(Object.entries(e).filter(([, v]) => v != null)) } as RefEntry : e);
      }
      this.own.set(id, m);
    }
    return m;
  }

  private attachmentNames: Map<string, { id: string | null; name: string }[]> | null = null;

  /**
   * A file citation ref (e.g. turn2file0) → the attached file it names. The only record linking
   * them is the tool step that searched the file: its payload names the ref_id and its status line
   * names the file ("Searched within <name>"). Resolved only when exactly one attachment has that
   * name; otherwise null (never guessed).
   */
  resolveFile(nodeId: string, ref: string): { name: string; file_id: string | null } | null {
    if (!this.attachmentNames) {
      this.attachmentNames = new Map();
      for (const n of Object.values(this.nodes)) for (const a of n.message?.metadata?.attachments ?? []) {
        if (typeof a?.name !== 'string') continue;
        const list = this.attachmentNames.get(a.name) ?? [];
        if (!list.some(x => x.id === (a.id ?? null))) list.push({ id: a.id ?? null, name: a.name });
        this.attachmentNames.set(a.name, list);
      }
    }
    const guard = new Set<string>();
    const needle = new RegExp(`"ref_id"\\s*:\\s*"${ref.replace(/[^\w]/g, '')}"`);
    for (let id: string | null = nodeId; id && !guard.has(id); id = this.nodes[id]?.parent ?? null) {
      guard.add(id);
      const md = this.nodes[id]?.message?.metadata;
      const payload = typeof md?.connector_tool_payload === 'string' ? md.connector_tool_payload : '';
      if (!payload || !needle.test(payload)) continue;
      const label = String(md.tool_invoked_message ?? md.tool_invoking_message ?? '');
      const m = /\bwithin\s+(.+?)\s*$/i.exec(label);
      const hits = m ? this.attachmentNames.get(m[1]) ?? [] : [];
      if (hits.length === 1) return { name: hits[0].name, file_id: hits[0].id };
      return null;
    }
    return null;
  }

  resolve(nodeId: string, ref: string): { entry: RefEntry; scope: 'ancestor' | 'conversation' } | null {
    const guard = new Set<string>();
    for (let id: string | null = nodeId; id && !guard.has(id); id = this.nodes[id]?.parent ?? null) {
      guard.add(id);
      const e = this.ownRefs(id).get(ref);
      if (e) return { entry: e, scope: 'ancestor' };
    }
    // Fallback: the id exists elsewhere in the conversation and means one thing only.
    if (!this.global) {
      this.global = new Map();
      for (const id of Object.keys(this.nodes)) for (const e of this.ownRefs(id).values()) {
        const list = this.global.get(e.ref) ?? [];
        list.push(e);
        this.global.set(e.ref, list);
      }
    }
    const all = this.global.get(ref) ?? [];
    const urls = new Set(all.map(e => e.url ?? e.title));
    return all.length && urls.size === 1 ? { entry: all[0], scope: 'conversation' } : null;
  }
}

// ------------------------------------------------------------------ parsing

/** Capitalised components ChatGPT renders; anything else capitalised is reported as unknown. */
const KNOWN = new Set(['Cite', 'MemoryCite', 'FileCite', 'Link', 'Entity', 'AsyncImage', 'AsyncImageGroup', 'CodeBlock', 'WritingBlock', 'Rating', 'MapWidgetV2', 'Chart']);
/** Lowercase layout wrappers. Only these are treated as markup; other lowercase tags stay literal HTML. */
const BLOCK_LAYOUT = new Set(['row', 'box', 'col', 'column', 'stack', 'hstack', 'vstack', 'grid', 'card', 'section']);
const INLINE_LAYOUT = new Set(['badge', 'text', 'span']);
/** Lowercase elements with their own rendering. */
const SPECIAL_LAYOUT = new Set(['divider', 'caption', 'title', 'spacer']);
/** Ordinary HTML names: never taken as layout from the DIL list (they may be real prose HTML). */
const HTML_NAMES = new Set(['a', 'b', 'i', 'u', 's', 'p', 'br', 'hr', 'em', 'strong', 'code', 'pre', 'div', 'img', 'sup', 'sub', 'table', 'tr', 'td', 'th', 'ul', 'ol', 'li', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'details', 'summary', 'kbd', 'mark', 'small', 'blockquote', 'script', 'style', 'iframe']);

const DETECT = /<\/?(?:[A-Z][A-Za-z0-9]*|row|box|col|column|stack|hstack|vstack|grid|card|badge|divider|caption|spacer)\b/;

/** True when the text contains generative-UI markup worth processing. */
/**
 * Whether a message's text needs component rendering: generative-UI tags, or an interactive answer
 * ChatGPT compiled (model_dil_v2). Only assistant output is ever rendered: what a user wrote and what
 * a tool returned (file contents, program output) are verbatim data, even when they contain markup.
 */
export function needsGenUi(text: string, metadata?: any, role?: string | null): boolean {
  if (role && role !== 'assistant') return false;
  return hasGenUi(text) || (!!metadata?.model_dil_v2 && /[<{]/.test(text));
}

export function hasGenUi(text: string): boolean {
  if (!DETECT.test(text)) return false;
  return /<(?:Cite|MemoryCite|FileCite|Link|Entity|AsyncImage|AsyncImageGroup|CodeBlock|WritingBlock|Rating|MapWidgetV2|Chart|row|box|col|column|stack|hstack|vstack|grid|card|badge|divider|caption|spacer)\b/.test(text);
}

type GNode =
  | { t: 'text'; s: string }
  | { t: 'tag'; name: string; attrs: Record<string, unknown>; raw: string; start: number; end: number; children: GNode[] | null; content?: string; closed: boolean };

/** Lowercase element names this message's compiled UI uses (model_dil_v2.code: jsx("name", …)). */
let dilNames: Set<string> = new Set();
function dilElementNames(dil: any): Set<string> {
  const code = typeof dil?.code === 'string' ? dil.code : '';
  const out = new Set<string>();
  for (const m of code.matchAll(/\.jsxs?\("([a-z][a-z0-9]*(?:-[a-z0-9]+)*)"/g)) if (!HTML_NAMES.has(m[1])) out.add(m[1]);
  return out;
}

function isTagName(name: string): boolean {
  return /^[A-Z]/.test(name) || BLOCK_LAYOUT.has(name) || INLINE_LAYOUT.has(name) || SPECIAL_LAYOUT.has(name) || dilNames.has(name);
}

/** Parses an attribute value written as "…", '…', {…} (JSON-like) or a bare word. */
function parseAttrs(src: string): Record<string, unknown> {
  const attrs: Record<string, unknown> = {};
  let i = 0;
  while (i < src.length) {
    while (i < src.length && /\s/.test(src[i])) i++;
    const m = /^[A-Za-z_][\w:-]*/.exec(src.slice(i));
    if (!m) { i++; continue; }
    const name = m[0];
    i += name.length;
    while (i < src.length && src[i] === ' ') i++;
    if (src[i] !== '=') { attrs[name] = true; continue; }
    i++;
    while (i < src.length && src[i] === ' ') i++;
    const q = src[i];
    if (q === '"' || q === "'") {
      let j = i + 1, v = '';
      while (j < src.length && src[j] !== q) { if (src[j] === '\\' && j + 1 < src.length) { v += src[j + 1]; j += 2; continue; } v += src[j++]; }
      attrs[name] = decodeEntities(v);
      i = j + 1;
    } else if (q === '{') {
      let depth = 0, j = i, inStr: string | null = null;
      for (; j < src.length; j++) {
        const c = src[j];
        if (inStr) { if (c === '\\') { j++; continue; } if (c === inStr) inStr = null; continue; }
        if (c === '"' || c === "'") inStr = c;
        else if (c === '{') depth++;
        else if (c === '}') { depth--; if (depth === 0) break; }
      }
      const inner = src.slice(i + 1, j).trim();
      let v: unknown = inner;
      try { v = JSON.parse(inner); } catch { try { v = JSON.parse(inner.replace(/'/g, '"')); } catch { /* keep raw */ } }
      attrs[name] = v;
      i = j + 1;
    } else {
      const w = /^[^\s/>]+/.exec(src.slice(i));
      attrs[name] = w ? w[0] : '';
      i += w ? w[0].length : 1;
    }
  }
  return attrs;
}

function decodeEntities(s: string): string {
  return s.replace(/&(quot|amp|lt|gt|apos|#39);/g, (_m, e) => ({ quot: '"', amp: '&', lt: '<', gt: '>', apos: "'", '#39': "'" } as Record<string, string>)[e]);
}

/** Finds the end of an opening tag starting at `i` (text[i] === '<'), honouring quoted and {…} values. */
function scanTag(text: string, i: number): { end: number; selfClosing: boolean; name: string; closing: boolean; attrSrc: string } | null {
  const m = /^<(\/?)([A-Za-z][A-Za-z0-9]*(?:-[A-Za-z0-9]+)*)/.exec(text.slice(i, i + 64));
  if (!m || !isTagName(m[2])) return null;
  let j = i + m[0].length, depth = 0, inStr: string | null = null;
  for (; j < text.length; j++) {
    const c = text[j];
    if (inStr) { if (c === '\\') { j++; continue; } if (c === inStr) inStr = null; continue; }
    if (depth === 0 && (c === '"' || c === "'")) { inStr = c; continue; }
    if (c === '{') depth++;
    else if (c === '}') depth--;
    else if (depth === 0 && c === '>') {
      const selfClosing = text[j - 1] === '/';
      return { end: j + 1, selfClosing, name: m[2], closing: m[1] === '/', attrSrc: text.slice(i + m[0].length, selfClosing ? j - 1 : j) };
    } else if (c === '\n' && depth === 0 && text.slice(i, j).split('\n').length > 12) return null;
  }
  return null;
}

/** Parses text into text runs and tags. Code fences and inline code are left untouched. */
function parse(text: string): GNode[] {
  const root: GNode[] = [];
  const stack: { node: Extract<GNode, { t: 'tag' }>; out: GNode[] }[] = [];
  let out = root;
  let buf = '';
  const flush = () => { if (buf) { out.push({ t: 'text', s: buf }); buf = ''; } };
  let i = 0;
  const atLineStart = (k: number) => k === 0 || /\n[ \t]*$/.test(text.slice(Math.max(0, k - 16), k));
  while (i < text.length) {
    const c = text[i];
    // fenced code: copy verbatim up to the closing fence
    if ((c === '`' || c === '~') && atLineStart(i)) {
      const f = /^(`{3,}|~{3,})/.exec(text.slice(i));
      if (f) {
        const close = text.indexOf('\n' + f[1], i + f[1].length);
        const stop = close < 0 ? text.length : (text.indexOf('\n', close + 1 + f[1].length) < 0 ? text.length : text.indexOf('\n', close + 1 + f[1].length));
        buf += text.slice(i, stop);
        i = stop;
        continue;
      }
    }
    if (c === '`') {
      const run = /^`+/.exec(text.slice(i))![0];
      const close = text.indexOf(run, i + run.length);
      const nl = text.indexOf('\n\n', i);
      if (close > 0 && (nl < 0 || close < nl)) { buf += text.slice(i, close + run.length); i = close + run.length; continue; }
      buf += run; i += run.length; continue;
    }
    if (c === '<') {
      const tag = scanTag(text, i);
      if (tag) {
        if (tag.closing) {
          const k = stack.map(s => s.node.name).lastIndexOf(tag.name);
          if (k >= 0) {
            flush();
            while (stack.length > k) {
              const top = stack.pop()!;
              top.node.closed = stack.length === k;
              top.node.end = tag.end;
              out = stack.length ? stack[stack.length - 1].out : root;
            }
            i = tag.end;
            continue;
          }
          buf += text.slice(i, tag.end); i = tag.end; continue; // stray closing tag: keep literally
        }
        flush();
        const node: Extract<GNode, { t: 'tag' }> = { t: 'tag', name: tag.name, attrs: parseAttrs(tag.attrSrc), raw: text.slice(i, tag.end), start: i, end: tag.end, children: null, closed: tag.selfClosing };
        out.push(node);
        if (tag.selfClosing) { i = tag.end; continue; }
        if (tag.name === 'CodeBlock') {
          // content is verbatim code up to </CodeBlock>
          const close = text.indexOf('</CodeBlock>', tag.end);
          node.content = text.slice(tag.end, close < 0 ? text.length : close);
          node.closed = close >= 0;
          node.end = close < 0 ? text.length : close + '</CodeBlock>'.length;
          i = node.end;
          continue;
        }
        node.children = [];
        stack.push({ node, out: node.children });
        out = node.children;
        i = tag.end;
        continue;
      }
    }
    buf += c;
    i++;
  }
  flush();
  return root;
}

// ------------------------------------------------------------------ rendering

export interface GenUiOptions {
  style: CitationStyle;
  nodeId: string;
  researchId?: string;
  registry: SourceRegistry;
  resolver: RefResolver | null;
  /** 'markdown' (default) or 'plain' (no citations, links as "title (url)"). */
  mode?: 'markdown' | 'plain';
  /** How images are written (render option): link (default), embed (remote image), omit. */
  images?: 'link' | 'embed' | 'omit';
  /**
   * The message's own text and metadata.genui_components: ChatGPT's resolution of each component
   * (cited URLs with their ref ids, image source page and image URLs), keyed by its source text.
   */
  genui?: { source: string; components: unknown; dil?: unknown };
}

/** Raw expression attribute (e.g. value={turn1business2.name}) that is not JSON. */
const BINDING = /^(turn\d+[a-z_]+\d+)((?:\.[A-Za-z_]\w*)+)$/;
const TEXT_BINDING = /\{(turn\d+[a-z_]+\d+(?:\.[A-Za-z_]\w*)+)\}/g;

/** An image ChatGPT shows from a live image search: what was searched, where it came from. */
export interface LiveImage { query: string; page: string | null; images: string[] }

export interface GenUiResult {
  text: string;
  occurrences: CitationOccurrence[];
  /** Citation ref ids that matched no search result. */
  unresolved: string[];
  /** Components this module does not know (kept visibly in the output). */
  unknown: string[];
  /** How many of each component were seen. */
  components: Record<string, number>;
  /** Images ChatGPT loads at display time; source page and image URLs when ChatGPT recorded them. */
  liveImages: LiveImage[];
  footnotes: Map<number, SourceRecord>;
  /** Cite refs checked against the URLs ChatGPT resolved them to (metadata.genui_components). */
  refCheck: { refs: number; confirmed: number; from_chatgpt: number; mismatched: { ref: string; resolved: string; chatgpt: string[] }[] };
  /** <FileCite> citations of uploaded files: which file and lines, when it can be determined. */
  fileCites: { ref: string; file: string | null; file_id: string | null; lines: string | null }[];
  /** Components whose data could not be found in ChatGPT's records. */
  unbound: string[];
}

const IMAGE_HOST = /^https:\/\/images\.openai\.com\//i;
const urlOf = (x: any): string | null => (typeof x === 'string' ? x : typeof x?.url === 'string' ? x.url : null);
const sameUrl = (a: string, b: string) => normalizeUrl(a).toLowerCase() === normalizeUrl(b).toLowerCase();

/** Index metadata.genui_components by the exact source text of each component. */
function genuiIndex(g: GenUiOptions['genui']): Map<string, any[]> {
  const out = new Map<string, any[]>();
  if (!g || !Array.isArray(g.components)) return out;
  for (const c of g.components) {
    if (!c || typeof c !== 'object' || typeof c.start_index !== 'number' || typeof c.end_index !== 'number') continue;
    let raw = g.source.slice(c.start_index, c.end_index);
    if (!raw.startsWith('<')) { const s2 = codePointIndexToUtf16(g.source, c.start_index), e2 = codePointIndexToUtf16(g.source, c.end_index); raw = g.source.slice(s2, e2); }
    if (!raw.startsWith('<')) continue;
    const list = out.get(raw) ?? [];
    list.push(c);
    out.set(raw, list);
  }
  return out;
}

/**
 * Removes the indentation a layout container adds to its content (ChatGPT indents children of
 * <row>/<box> like JSX; left alone, 4+ spaces would turn paragraphs into code blocks).
 * Works on the source text runs, so nested containers each remove only their own indentation.
 */
function dedentChildren(kids: GNode[]): GNode[] {
  let min = Infinity;
  kids.forEach((k, idx) => {
    if (k.t !== 'text') return;
    const lines = k.s.split('\n');
    lines.forEach((l, li) => {
      if (li === 0) return;
      const ind = /^[ \t]*/.exec(l)![0].length;
      if (l.trim()) min = Math.min(min, ind);
      else if (li === lines.length - 1 && kids[idx + 1]?.t === 'tag') min = Math.min(min, ind);
    });
  });
  if (!Number.isFinite(min) || min === 0) return kids;
  const re = new RegExp(`\\n[ \\t]{0,${min}}`, 'g');
  return kids.map(k => (k.t === 'text' ? { t: 'text', s: k.s.replace(re, '\n') } : k));
}

function safeUrl(u: unknown): string | null {
  if (typeof u !== 'string') return null;
  const t = u.trim();
  // sandbox: links name files the conversation generated; renderers map them to archived copies.
  return /^(https?:|mailto:|sandbox:)/i.test(t) ? t : null;
}

function str(v: unknown): string {
  if (v == null) return '';
  if (Array.isArray(v)) return v.map(str).join(', ');
  return String(v);
}

export function renderGenUi(text: string, o: GenUiOptions): GenUiResult {
  const res: GenUiResult = { text, occurrences: [], unresolved: [], unknown: [], components: {}, liveImages: [], footnotes: new Map(), refCheck: { refs: 0, confirmed: 0, from_chatgpt: 0, mismatched: [] }, fileCites: [], unbound: [] };
  const plain = o.mode === 'plain';
  let rawIndex = 0;
  const gIndex = genuiIndex(o.genui);
  const take = (raw: string): any => { const l = gIndex.get(raw); return l?.length ? l.shift() : null; };
  // model_dil_v2.appData.opGenui: ChatGPT's resolved component state and the data the answer binds to.
  const op = (o.genui?.dil as any)?.appData?.opGenui ?? {};
  const results: Record<string, any> = op.componentResults && typeof op.componentResults === 'object' ? op.componentResults : {};
  const bindings: Record<string, any> = op.modelDataBindings && typeof op.modelDataBindings === 'object' ? op.modelDataBindings : {};
  const resultFor = (node: Extract<GNode, { t: 'tag' }>): any => { const g = take(node.raw); return g ? { g, r: results[g.component_resolution_id] ?? null } : { g: null, r: null }; };
  /** Resolves "turn…business2.name" against the answer's data bindings; undefined when unknown. */
  const bind = (expr: unknown): unknown => {
    if (typeof expr !== 'string') return undefined;
    const m = BINDING.exec(expr.trim());
    if (!m) return undefined;
    let v: any = bindings[m[1]];
    for (const k of m[2].slice(1).split('.')) v = v == null ? undefined : v[k];
    return v;
  };
  const val = (v: unknown): string => { const b = bind(v); return b !== undefined && (typeof b !== 'object' || Array.isArray(b)) ? str(b) : str(v); };
  const unbound: string[] = [];

  const cite = (node: Extract<GNode, { t: 'tag' }>): string => {
    const refs = ([] as unknown[]).concat(node.attrs.refs ?? [], node.attrs.ref ?? []).map(str).filter(Boolean);
    const nums: { n: number; src: SourceRecord; url?: string | null }[] = [];
    const ids: string[] = [];
    // ChatGPT's own resolution of this tag: safe_urls, and (when one per ref) which ref is which.
    const g = take(node.raw);
    const gUrls: string[] = Array.isArray(g?.safe_urls) ? g.safe_urls.map(urlOf).filter(Boolean) : [];
    const gRefs: string[] = Array.isArray(g?.entities) ? g.entities.map((e: any) => str(e?.ref)) : [];
    const byRef = gRefs.length && gRefs.length === gUrls.length ? new Map(gRefs.map((r, i) => [r, gUrls[i]])) : null;
    for (const ref of refs) {
      res.refCheck.refs++;
      const hit = o.resolver?.resolve(o.nodeId, ref) ?? null;
      let e: RefEntry | null = hit && (hit.entry.url || hit.entry.title) ? hit.entry : null;
      if (e?.url && gUrls.length) {
        if (gUrls.some(u => sameUrl(u, e!.url!))) res.refCheck.confirmed++;
        else res.refCheck.mismatched.push({ ref, resolved: e.url, chatgpt: byRef?.get(ref) ? [byRef.get(ref)!] : gUrls });
      }
      if (!e && byRef?.get(ref)) {
        // No search result with this id survives in the conversation, but ChatGPT recorded the URL.
        e = { ref, url: byRef.get(ref)!, title: null, snippet: null, attribution: null, pub_date: null, ref_type: 'search', node_id: o.nodeId };
        res.refCheck.from_chatgpt++;
      }
      if (!e) { res.unresolved.push(ref); continue; }
      const s = o.registry.add({ url: e.url, title: e.title, snippet: e.snippet, attribution: e.attribution, pub_date: e.pub_date });
      if (!s.refs) s.refs = [];
      if (!s.refs.includes(ref)) s.refs.push(ref);
      const n = o.registry.number(s);
      if (o.style === 'footnote') res.footnotes.set(n, s);
      nums.push({ n, src: s, url: e.url ? stripTracking(e.url) : null });
      ids.push(s.id);
    }
    res.occurrences.push({ node_id: o.nodeId, research_id: o.researchId, marker: node.raw, start: node.start, end: node.end, ref_type: 'cite-tag', raw_index: rawIndex++, source_ids: ids, number: nums[0]?.n ?? null, refs } as CitationOccurrence);
    if (plain || !nums.length) return '';
    return fmtCite(nums, o.style);
  };

  const renderNodes = (nodes: GNode[]): string => nodes.map(renderNode).join('');
  let radioValue: unknown = undefined; // value of the enclosing <radio-group>
  const scalar = (v: unknown): string => (v == null || typeof v === 'object' ? '' : String(v));

  const renderNode = (node: GNode): string => {
    if (node.t === 'text') return Object.keys(bindings).length ? node.s.replace(TEXT_BINDING, (m, expr) => { const v = bind(expr); return v !== undefined && typeof v !== 'object' ? str(v) : m; }) : node.s;
    res.components[node.name] = (res.components[node.name] ?? 0) + 1;
    const a = node.attrs;
    switch (node.name) {
      case 'Cite': return cite(node) + (node.children ? renderNodes(node.children) : '');
      // The answer drew on the user's saved memory (ChatGPT shows a "memory" chip here).
      case 'MemoryCite': return plain ? '' : '*(saved memory)*';
      // Citation of lines in a file the user uploaded.
      case 'FileCite': {
        const ref = str(a.ref_id ?? a.ref);
        const lo = str(a.line_range_start), hi = str(a.line_range_end);
        const lines = lo ? (hi && hi !== lo ? `${lo}–${hi}` : lo) : null;
        const f = ref ? o.resolver?.resolveFile(o.nodeId, ref) ?? null : null;
        res.fileCites.push({ ref, file: f?.name ?? null, file_id: f?.file_id ?? null, lines });
        if (plain) return '';
        return `*(file: ${escapeLinkText(f?.name ?? `uploaded file ${ref}`)}${lines ? `, lines ${lines}` : ''})*`;
      }
      // Writing blocks are rendered by the writing-block renderer (render/markdown.ts) and
      // extracted as documents (model/canvas.ts): leave the source untouched here.
      case 'WritingBlock': return plain ? renderNodes(node.children ?? []) : node.closed ? text.slice(node.start, node.end) : node.raw + renderNodes(node.children ?? []);
      case 'Link': {
        const url = safeUrl(a.url ?? a.href);
        const label = str(a.title ?? a.label ?? a.text) || (node.children ? renderNodes(node.children).trim() : '') || str(a.url);
        if (plain) return url && label !== url ? `${label} (${url})` : label;
        return url ? `[${escapeLinkText(label)}](${escapeUrl(url)})` : escapeLinkText(label);
      }
      case 'Entity': {
        const { r } = resultFor(node);
        const v = typeof r?.state?.value === 'string' ? r.state.value : val(a.value ?? a.name ?? a.label);
        return v || (node.children ? renderNodes(node.children) : '');
      }
      case 'Rating': {
        const { r } = resultFor(node);
        const st = r?.state ?? {};
        const b: any = bind(a.data);
        const label = typeof st.aria_label === 'string' ? st.aria_label.trim()
          : st.rating_label ? `Rating: ${st.rating_label}${st.review_count_label ? ` ${st.review_count_label}` : ''}`
          : b && (b.value != null || b.rating != null) ? `Rating: ${b.value ?? b.rating}${b.count != null ? ` (${b.count})` : ''}` : '';
        if (!label) { unbound.push(str(a.data) || node.raw); return plain ? '' : `*Rating (not recorded)*`; }
        const prov = st.attribution?.provider_url && /^https:/i.test(st.attribution.provider_url) ? st.attribution : null;
        if (plain) return `[${label}]`;
        return `*${escapeLinkText(label)}*${prov ? ` ([${escapeLinkText(prov.provider_label ?? 'source')}](${escapeUrl(stripTracking(prov.provider_url))}))` : ''}`;
      }
      case 'MapWidgetV2': {
        resultFor(node);
        const pts = ([] as unknown[]).concat(a.points ?? []).map((p: any) => (typeof p === 'string' ? p : str(p?.ref))).filter(Boolean);
        const rows = pts.map(ref => {
          const d = bindings[ref] ?? {};
          const name = str(d.name) || ref, addr = str(d.address);
          return { name, addr };
        });
        if (!rows.length) return '';
        if (plain) return `\n[Map: ${rows.map(r => `${r.name}${r.addr ? ` (${r.addr})` : ''}`).join('; ')}]\n`;
        return `\n\n*📍 Map:*\n\n${rows.map(r => `- **${escapeLinkText(r.name)}**${r.addr ? ` — ${escapeLinkText(r.addr)}` : ''}`).join('\n')}\n\n`;
      }
      case 'Chart': {
        resultFor(node);
        return chartTable(a.content ?? a.data, plain) ?? (plain ? '[Chart]' : '*📊 Chart (data not recorded)*');
      }
      case 'AsyncImage': case 'AsyncImageGroup': {
        const g = take(node.raw);
        const urls: string[] = Array.isArray(g?.safe_urls) ? g.safe_urls.map(urlOf).filter((u: string | null): u is string => !!u && /^https:/i.test(u)) : [];
        const ref = str(a.ref);
        const hit = ref ? o.resolver?.resolve(o.nodeId, ref) ?? null : null;
        const pages = [...new Set([...(hit?.entry.url ? [hit.entry.url] : []), ...urls.filter(u => !IMAGE_HOST.test(u))])];
        const images = urls.filter(u => IMAGE_HOST.test(u));
        const qs = ([] as unknown[]).concat(a.query ?? a.queries ?? a.alt ?? a.title ?? []).map(str).filter(Boolean);
        const label = qs.join('; ') || hit?.entry.title || (ref && typeof bindings[ref]?.name === 'string' ? bindings[ref].name : '') || ref || 'image';
        res.liveImages.push({ query: label, page: pages[0] ?? null, images });
        const word = node.name === 'AsyncImageGroup' ? 'Images' : 'Image';
        if (plain) return `[${word}: ${label}${pages.length ? ` (${pages.join(', ')})` : ''}]`;
        const pageLinks = pages.map((u, i) => `[${i === 0 ? 'source' : `source ${i + 1}`}](${escapeUrl(u)})`).join(' · ');
        if (o.images === 'embed' && images.length) {
          const pics = (node.name === 'AsyncImage' ? images.slice(0, 1) : images).map(u => `![${escapeLinkText(label)}](${escapeUrl(u)})`).join(' ');
          return pages[0] ? `[${pics}](${escapeUrl(pages[0])})` : pics;
        }
        const imgLinks = o.images === 'omit' ? '' : images.length ? ` · [${images.length > 1 ? `${images.length} images` : 'image'}](${escapeUrl(images[0])})` : '';
        return `*🖼 ${word}: ${escapeLinkText(label)}*${pageLinks ? ` — ${pageLinks}` : ''}${imgLinks}`;
      }
      case 'CodeBlock': {
        const code = (node.content ?? '').replace(/^\n/, '').replace(/\n$/, '');
        const fence = /```/.test(code) ? '~~~~' : '```';
        return `\n\n${fence}${str(a.language ?? a.lang)}\n${code}\n${fence}\n\n`;
      }
    }
    // Interactive controls, shown in their initial state.
    switch (node.name) {
      case 'checkbox': case 'switch': case 'toggle': {
        const label = renderNodes(node.children ?? []).trim() || scalar(a.label);
        return `\n${a.checked === true || a.value === true ? '☑' : '☐'} ${label}\n`;
      }
      case 'radio': {
        const label = renderNodes(node.children ?? []).trim() || scalar(a.label ?? a.value);
        const on = radioValue !== undefined && a.value !== undefined && a.value === radioValue;
        return `\n${on ? '◉' : '◯'} ${label}\n`;
      }
      case 'radio-group': {
        const prev = radioValue;
        radioValue = a.value;
        try { return `\n\n${renderNodes(dedentChildren(node.children ?? [])).trim()}\n\n`; } finally { radioValue = prev; }
      }
      case 'slider': {
        const range = a.min != null || a.max != null ? ` (${scalar(a.min)}–${scalar(a.max)})` : '';
        const t = `slider: ${scalar(a.value ?? a.defaultValue)}${range}`;
        return plain ? `[${t}]` : `*[${escapeLinkText(t)}]*`;
      }
      case 'input': case 'textarea': {
        const v = scalar(a.value ?? a.defaultValue);
        const t = `input: ${v || (a.placeholder ? `(${scalar(a.placeholder)})` : '')}`.trim();
        return plain ? `[${t}]` : `*[${escapeLinkText(t)}]*`;
      }
    }
    if (node.name === 'divider') return plain ? '\n\n' : '\n\n---\n\n';
    if (node.name === 'spacer') return ' ';
    if (node.name === 'caption') { const inner = renderNodes(node.children ?? []).trim(); return plain || !inner ? inner : `*${inner}*`; }
    if (node.name === 'title') { const inner = renderNodes(node.children ?? []).trim(); return plain || !inner ? `\n\n${inner}\n\n` : `\n\n**${inner}**\n\n`; }
    if (BLOCK_LAYOUT.has(node.name) || (dilNames.has(node.name) && !INLINE_LAYOUT.has(node.name) && (node.children ?? []).some(k => k.t === 'text' ? k.s.includes('\n') : true))) {
      // Rendered exactly once: rendering consumes component records and records citations.
      const inner = renderNodes(dedentChildren(node.children ?? [])).replace(/^\s*\n/, '').replace(/\s+$/, '');
      if (node.name === 'row' || node.name === 'hstack') {
        // A horizontal row of short items (label, spacer, value) reads as one line.
        const ls = inner.split('\n').map(l => l.trim()).filter(Boolean);
        if (ls.length > 1 && ls.length <= 6 && ls.every(l => l.length <= 120 && !/^(#|[-*+] |\d+[.)] |\||>|```|~~~|\*🖼|\*📍|\*📊)/.test(l))) return `\n\n${ls.join(' — ')}\n\n`;
      }
      return `\n\n${inner}\n\n`;
    }
    if (node.name === 'badge') { const inner = renderNodes(node.children ?? []).trim(); return plain ? `[${inner}]` : inner ? `**${inner}**` : ''; }
    if (INLINE_LAYOUT.has(node.name) || dilNames.has(node.name)) return renderNodes(node.children ?? []);
    // Unknown capitalised component: ChatGPT's own accessible description when it recorded one;
    // otherwise keep the markup visible and report it.
    if (!KNOWN.has(node.name)) {
      const { r } = resultFor(node);
      const aria = typeof r?.state?.aria_label === 'string' ? r.state.aria_label.trim() : '';
      res.unknown.push(node.name);
      if (aria) return plain ? `[${aria}]` : `*${escapeLinkText(aria)}*`;
    }
    const inner = node.children ? renderNodes(node.children) : '';
    if (plain) return inner || node.raw;
    return node.children ? `\`${node.raw.replace(/`/g, "'")}\`${inner}` : `\`${node.raw.replace(/`/g, "'")}\``;
  };

  const prevNames = dilNames;
  dilNames = dilElementNames(o.genui?.dil);
  try {
    const before = res.unknown.length;
    const root = createScope(bindings);
    const bodies: { src: string; ok: boolean }[] = [];
    const held: string[] = []; // template blocks that could not be expanded, kept exactly as written
    let expanded = dilNames.size ? runBodies(text, root, bodies, res.unknown) : text;
    expanded = expandTemplates(expanded, res.unknown, root, held);
    // In messages ChatGPT compiled as UI, text-level {expr} is evaluated (initial state).
    if (dilNames.size) expanded = substituteExprs(expanded, root);
    // State declarations disappear when everything that uses them rendered; if anything stayed
    // literal, they are kept as written so the data they hold is not lost.
    const failed = res.unknown.length > before;
    expanded = expanded.replace(/\u0001E(\d+)\u0001/g, (_, n) => held[+n]);
    expanded = expanded.replace(/\u0001B(\d+)\u0001/g, (_, n) => (failed || !bodies[+n].ok ? bodies[+n].src : ''));
    res.text = collapseBlankLines(renderNodes(parse(expanded)));
  } finally { dilNames = prevNames; }
  res.unbound = unbound;
  return res;
}

// ------------------------------------------------------------------ templates
//
// Interactive answers use a Svelte-like template language: {@body const x = …} state, {#each list as x, i}
// loops, {#if c}…{:else}…{/if}, text-level {expr} and attribute={expr}. They are rendered in their
// initial state with the sandboxed evaluator in dilexpr.ts (no eval, pure allow-listed helpers,
// state setters do nothing). Whatever cannot be evaluated stays visible as written and is reported.

/** Runs every top-level {@body …} statement in order; each is replaced by a placeholder. */
function runBodies(text: string, scope: Scope, bodies: { src: string; ok: boolean }[], report: string[]): string {
  let out = '', i = 0;
  for (let at = text.indexOf('{@body', i); at >= 0; at = text.indexOf('{@body', i)) {
    const end = matchBrace(text, at);
    if (end < 0) break;
    const src = text.slice(at, end + 1);
    const r = run(text.slice(at + '{@body'.length, end), scope);
    if (!r.ok) report.push('template:body');
    out += text.slice(i, at) + `\u0001B${bodies.length}\u0001`;
    bodies.push({ src, ok: r.ok });
    i = end + 1;
  }
  return out + text.slice(i);
}

/** Matches of `re` in src that are outside strings and brackets. */
function topLevelMatches(src: string, re: RegExp): RegExpExecArray[] {
  const depthAt: number[] = [];
  let depth = 0, q: string | null = null;
  for (let j = 0; j < src.length; j++) {
    const c = src[j];
    depthAt[j] = q ? -1 : depth;
    if (q) { if (c === '\\') { j++; depthAt[j] = -1; continue; } if (c === q) q = null; continue; }
    if (c === '"' || c === "'" || c === '`') q = c;
    else if (c === '(' || c === '[' || c === '{') depth++;
    else if (c === ')' || c === ']' || c === '}') depth--;
  }
  const g = new RegExp(re.source, re.flags.includes('g') ? re.flags : re.flags + 'g');
  return [...src.matchAll(g)].filter(m => depthAt[m.index!] === 0) as RegExpExecArray[];
}

function display(v: unknown): string | null {
  if (v == null) return '';
  if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') return String(v);
  if (Array.isArray(v) && v.every(x => x == null || typeof x !== 'object')) return toStr(v);
  return null;
}

/** Index just past the brace/quote-balanced group starting at s[i] ('{' or '<'), or -1. */
function balancedEnd(s: string, i: number): number {
  if (s[i] === '{') { const e = matchBrace(s, i); return e < 0 ? -1 : e + 1; }
  let depth = 0, q: string | null = null;
  for (let j = i; j < s.length; j++) {
    const c = s[j];
    if (q) { if (c === '\\') { j++; continue; } if (c === q) q = null; continue; }
    if (c === '"' || c === "'" || (depth > 0 && c === '`')) { q = c; continue; }
    if (c === '{') depth++; else if (c === '}') depth--; else if (c === '>' && depth === 0) return j + 1;
  }
  return -1;
}

/** Evaluates attribute={expr} on lowercase (layout/interactive) tags; ChatGPT's own components keep their exact source. */
function substituteAttrs(tag: string, scope: Scope): string {
  if (!/^<[a-z]/.test(tag) || !tag.includes('={')) return tag;
  let out = '', i = 0;
  for (let at = tag.indexOf('={', i); at >= 0; at = tag.indexOf('={', i)) {
    const end = matchBrace(tag, at + 1);
    if (end < 0) break;
    const name = /([A-Za-z_][\w:-]*)\s*$/.exec(tag.slice(0, at))?.[1] ?? '';
    let repl = tag.slice(at, end + 1);
    if (!/^on[A-Z]/.test(name)) {
      const r = evaluate(tag.slice(at + 2, end), scope);
      if (r.ok && (r.value == null || ['string', 'number', 'boolean'].includes(typeof r.value))) repl = `={${JSON.stringify(r.value ?? null)}}`;
    }
    out += tag.slice(i, at) + repl;
    i = end + 1;
  }
  return out + tag.slice(i);
}

/** Replaces text-level {expr} with its value; code and math are verbatim; lowercase tags get their attributes evaluated. */
function substituteExprs(body: string, scope: Scope): string {
  let out = '', i = 0;
  while (i < body.length) {
    const c = body[i];
    if ((c === '`' || c === '~') && (i === 0 || body[i - 1] === '\n' || /\n[ \t]*$/.test(body.slice(Math.max(0, i - 16), i)))) {
      const f = /^(`{3,}|~{3,})/.exec(body.slice(i));
      if (f) { const close = body.indexOf('\n' + f[1], i + f[1].length); const stop = close < 0 ? body.length : close + 1 + f[1].length; out += body.slice(i, stop); i = stop; continue; }
    }
    if (c === '`') { const run = /^`+/.exec(body.slice(i))![0]; const close = body.indexOf(run, i + run.length); const nl = body.indexOf('\n', i); if (close > 0 && (nl < 0 || close < nl)) { out += body.slice(i, close + run.length); i = close + run.length; continue; } }
    if (c === '$' && body[i + 1] === '$') { const close = body.indexOf('$$', i + 2); if (close > 0) { out += body.slice(i, close + 2); i = close + 2; continue; } }
    if (c === '\\' && (body[i + 1] === '(' || body[i + 1] === '[')) { const close = body.indexOf(body[i + 1] === '(' ? '\\)' : '\\]', i + 2); if (close > 0) { out += body.slice(i, close + 2); i = close + 2; continue; } }
    if (c === '<' && /^<\/?[A-Za-z]/.test(body.slice(i, i + 3))) {
      const e = balancedEnd(body, i);
      if (e > 0) { out += substituteAttrs(body.slice(i, e), scope); i = e; continue; }
    }
    if (c === '{' && !/^\{[#:/@]/.test(body.slice(i, i + 2))) {
      const e = balancedEnd(body, i);
      if (e > 0) {
        const r = evaluate(body.slice(i + 1, e - 1), scope);
        const d = r.ok ? display(r.value) : null;
        out += d ?? body.slice(i, e);
        i = e;
        continue;
      }
    }
    out += c; i++;
  }
  return out;
}

/** {#if c}…{:else if c}…{:else}…{/if}: picks the branch when every condition can be evaluated; otherwise keeps all branches' content (nothing lost) and reports it. */
function expandIfs(text: string, scope: Scope, report: string[]): string {
  let out = '', last = 0;
  for (let at = text.indexOf('{#if', last); at >= 0; at = text.indexOf('{#if', last)) {
    const headEnd = matchBrace(text, at);
    if (headEnd < 0 || !/^\{#if\s/.test(text.slice(at, at + 5))) break;
    const branches: { cond: string | null; start: number; stop: number }[] = [{ cond: text.slice(at + 4, headEnd), start: headEnd + 1, stop: -1 }];
    let depth = 1, end = -1, j = headEnd + 1;
    while (j < text.length) {
      const k = text.indexOf('{', j);
      if (k < 0) break;
      const ke = matchBrace(text, k);
      if (ke < 0) break;
      const tok = text.slice(k, ke + 1);
      if (/^\{#if\s/.test(tok)) depth++;
      else if (tok === '{/if}') { if (--depth === 0) { branches[branches.length - 1].stop = k; end = ke + 1; break; } }
      else if (depth === 1 && /^\{:else(\s+if\s[\s\S]*)?\}$/.test(tok)) {
        branches[branches.length - 1].stop = k;
        const ei = /^\{:else\s+if\s([\s\S]*)\}$/.exec(tok);
        branches.push({ cond: ei ? ei[1] : null, start: ke + 1, stop: -1 });
      }
      j = ke + 1;
    }
    if (end < 0) break;
    let chosen: string | null = null, decidable = true;
    for (const b of branches) {
      if (b.cond == null) { chosen = text.slice(b.start, b.stop); break; }
      const r = evaluate(b.cond, scope);
      if (!r.ok) { decidable = false; break; }
      if (r.value) { chosen = text.slice(b.start, b.stop); break; }
    }
    if (!decidable) { report.push('template:if'); chosen = branches.map(b => text.slice(b.start, b.stop)).join('\n'); }
    out += text.slice(last, at) + expandIfs(chosen ?? '', scope, report);
    last = end;
  }
  return out + text.slice(last);
}

/** Runs and removes the {@const …} statements of a loop body that are not inside a nested loop. */
function takeConsts(body: string, scope: Scope, report: string[]): string {
  if (!body.includes('{@const')) return body;
  let out = '', i = 0, depth = 0;
  const re = /\{#each\b|\{\/each\}|\{@const\b/g;
  for (let m = re.exec(body); m; m = re.exec(body)) {
    if (m[0] === '{#each') { depth++; continue; }
    if (m[0] === '{/each}') { depth--; continue; }
    if (depth !== 0) continue;
    const end = matchBrace(body, m.index);
    if (end < 0) break;
    const r = run(body.slice(m.index + 2, end), scope); // "const …"
    if (!r.ok) { report.push('template:const'); continue; }
    out += body.slice(i, m.index);
    i = end + 1;
    re.lastIndex = i;
  }
  return out + body.slice(i);
}

/** Expands {#each LIST as PATTERN[, index][ (key)]}…[{:else}…]{/each}; a list that cannot be evaluated stays visible and is reported. */
function expandTemplates(text: string, report: string[], scope: Scope, held: string[]): string {
  if (!/\{[#:/@]/.test(text)) return text;
  let out = '', last = 0, from = 0;
  for (let at = text.indexOf('{#each', from); at >= 0; at = text.indexOf('{#each', from)) {
    const headEnd = matchBrace(text, at);
    if (headEnd < 0) break;
    // the matching {/each}, and a top-level {:else}
    let depth = 1, ifDepth = 0, end = -1, elseAt = -1, elseEnd = -1;
    const tok = /\{#each\b|\{\/each\}|\{:else\}|\{#if\b|\{\/if\}/g; tok.lastIndex = headEnd + 1;
    for (let t = tok.exec(text); t; t = tok.exec(text)) {
      if (t[0] === '{#if') { ifDepth++; continue; }
      if (t[0] === '{/if}') { ifDepth--; continue; }
      // {:else} of this loop (shown for an empty list), not of an {#if} inside it
      if (t[0] === '{:else}') { if (depth === 1 && ifDepth === 0 && elseAt < 0) { elseAt = t.index; elseEnd = t.index + t[0].length; } continue; }
      depth += t[0] === '{/each}' ? -1 : 1;
      if (!depth) { end = t.index; break; }
    }
    if (end < 0) break;
    const head = text.slice(at + '{#each'.length, headEnd);
    const as = topLevelMatches(head, /\sas\s/g).pop();
    let expanded: string | null = null;
    if (as) {
      const listSrc = head.slice(0, as.index);
      let rest = head.slice(as.index! + as[0].length).trim().replace(/\s*\([^()]*\)\s*$/, ''); // keyed each: (key)
      let idxName: string | null = null;
      const comma = topLevelMatches(rest, /,/g).pop();
      if (comma && /^\s*[A-Za-z_$][\w$]*\s*$/.test(rest.slice(comma.index! + 1))) { idxName = rest.slice(comma.index! + 1).trim(); rest = rest.slice(0, comma.index); }
      const list = evaluate(listSrc, scope);
      const items = list.ok ? (Array.isArray(list.value) ? list.value : typeof list.value === 'string' ? [...list.value] : null) : null;
      if (items) {
        const body = text.slice(headEnd + 1, elseAt >= 0 ? elseAt : end);
        const parts: string[] = [];
        let ok = true;
        for (let n = 0; n < items.length; n++) {
          const child = childScope(scope, idxName ? { [idxName]: n } : {});
          if (!bindPattern(rest, items[n], child)) { ok = false; break; }
          parts.push(substituteExprs(expandTemplates(takeConsts(body, child, report), report, child, held), child));
        }
        if (ok) expanded = items.length ? parts.join('\n') : elseAt >= 0 ? expandTemplates(text.slice(elseEnd, end), report, scope, held) : '';
      }
    }
    if (expanded == null) {
      report.push('template:each');
      expanded = `\u0001E${held.length}\u0001`;
      held.push(text.slice(at, end + '{/each}'.length));
    }
    out += text.slice(last, at) + expanded;
    last = from = end + '{/each}'.length;
  }
  out += text.slice(last);
  out = expandIfs(out, scope, report);
  for (const b of out.matchAll(/\{([#:/@])(await|html|key|debug)\b/g)) report.push(`template:${b[2]}`);
  return out;
}

/** A <Chart content={{chartType, xKey, series, data}}/> as a Markdown table (the data is inline). */
function chartTable(content: unknown, plain: boolean): string | null {
  const c: any = content;
  if (!c || typeof c !== 'object' || !Array.isArray(c.data) || !c.data.length) return null;
  const xKey = typeof c.xKey === 'string' ? c.xKey : Object.keys(c.data[0])[0];
  const series: { key: string; label: string; suffix: string; prefix: string }[] = Array.isArray(c.series) && c.series.length
    ? c.series.map((s: any) => ({ key: str(s.dataKey), label: str(s.label ?? s.dataKey), suffix: str(s.valueSuffix ?? ''), prefix: str(s.valuePrefix ?? '') }))
    : Object.keys(c.data[0]).filter(k => k !== xKey).map(k => ({ key: k, label: k, suffix: '', prefix: '' }));
  const cell = (v: unknown) => str(v).replace(/\|/g, '\\|').replace(/\n/g, ' ');
  const head = `| ${cell(c.xLabel ?? xKey)} | ${series.map(s => cell(s.label)).join(' | ')} |`;
  const sep = `|${'---|'.repeat(series.length + 1)}`;
  const rows = c.data.map((d: any) => `| ${cell(d?.[xKey])} | ${series.map(s => (d?.[s.key] == null ? '' : cell(`${s.prefix}${d[s.key]}${s.suffix}`))).join(' | ')} |`);
  const title = `${c.title ? str(c.title) : 'Chart'}${c.chartType ? ` (${str(c.chartType)})` : ''}`;
  return plain ? `\n${title}\n${[head, sep, ...rows].join('\n')}\n` : `\n\n*📊 ${escapeLinkText(title)}*\n\n${[head, sep, ...rows].join('\n')}\n\n`;
}

/** Collapses 3+ consecutive newlines outside fenced code, and blank-only lines left by removed tags. */
function collapseBlankLines(s: string): string {
  const parts = s.split(/((?<=^|\n)(?:```|~~~)[\s\S]*?\n(?:```|~~~)[^\n]*)/);
  return parts.map((p, i) => (i % 2 ? p : p.replace(/^[ \t]+$/gm, '').replace(/\n{3,}/g, '\n\n'))).join('').replace(/^\n+/, '');
}

/** Plain-text form (search index, RAG chunks, .txt): markup removed, citations dropped. */
export function genUiToPlain(text: string, message?: any): string {
  const md = message?.metadata;
  if (!needsGenUi(text, md, message?.author?.role)) return text;
  const source = (message?.content?.parts ?? []).filter((p: unknown) => typeof p === 'string').join('');
  const genui = md && (md.genui_components || md.model_dil_v2) ? { source, components: md.genui_components, dil: md.model_dil_v2 } : undefined;
  return renderGenUi(text, { style: 'none', nodeId: '', registry: new SourceRegistry(), resolver: null, mode: 'plain', genui }).text;
}
