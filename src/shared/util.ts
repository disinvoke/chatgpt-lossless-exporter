// General-purpose helpers shared by every layer. No DOM or chrome.* usage here,
// so this module is importable from Node tests, the content script and the viewer.

export const EXPORTER_NAME = 'ChatGPT Lossless Exporter';
export const EXPORTER_VERSION = '1.0.0';

export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(abortError(signal));
    const t = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve(); }, ms);
    const onAbort = () => { clearTimeout(t); reject(abortError(signal!)); };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export function abortError(signal?: AbortSignal): Error {
  const reason = signal?.reason;
  if (reason instanceof Error) return reason;
  const e = new Error(typeof reason === 'string' ? reason : 'Aborted');
  e.name = 'AbortError';
  return e;
}

export function isAbortError(e: unknown): boolean {
  return e instanceof Error && (e.name === 'AbortError' || e.name === 'CancelledError');
}

export const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

/** Extracts a conversation id from a raw id, a chatgpt.com URL (/c/, /g/<gizmo>/c/, /share/) or text. */
export function parseConversationRef(input: string): { id: string; kind: 'conversation' | 'share'; gizmoId?: string } | null {
  const s = input.trim();
  if (!s) return null;
  try {
    const u = new URL(s);
    const p = u.pathname;
    const share = p.match(/\/share\/(?:[a-z]+\/)?([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i);
    if (share) return { id: share[1].toLowerCase(), kind: 'share' };
    const g = p.match(/\/g\/([^/]+)\/c\/([0-9a-f-]{36})/i);
    if (g) return { id: g[2].toLowerCase(), kind: 'conversation', gizmoId: gizmoIdFromSlug(g[1]) };
    const c = p.match(/\/c\/([0-9a-f-]{36})/i);
    if (c) return { id: c[1].toLowerCase(), kind: 'conversation' };
  } catch { /* not a URL */ }
  const m = s.match(UUID_RE);
  return m ? { id: m[0].toLowerCase(), kind: 'conversation' } : null;
}

/** "g-p-6b0b...-me-2-terraria-world" -> "g-p-6b0b..." ; "g-abc123-name" -> "g-abc123" */
export function gizmoIdFromSlug(slug: string): string {
  const proj = slug.match(/^(g-p-[0-9a-f]{32})/i);
  if (proj) return proj[1];
  const gpt = slug.match(/^(g-[A-Za-z0-9]{9,})/);
  return gpt ? gpt[1] : slug;
}

export function isProjectGizmo(id: string | null | undefined): boolean {
  return !!id && id.startsWith('g-p-');
}

/** Converts an epoch-seconds number, epoch-ms number or ISO string to ISO-8601, or null. */
export function toIso(t: unknown): string | null {
  if (t === null || t === undefined || t === '') return null;
  if (typeof t === 'number' && Number.isFinite(t)) {
    const ms = t > 1e12 ? t : t * 1000;
    const d = new Date(ms);
    return Number.isNaN(d.getTime()) ? null : d.toISOString();
  }
  if (typeof t === 'string') {
    const d = new Date(t.includes('T') || t.includes('-') ? t.replace(' ', 'T') : Number(t) * 1000);
    return Number.isNaN(d.getTime()) ? null : d.toISOString();
  }
  return null;
}

/** Converts any accepted time representation to epoch seconds (float), or null. */
export function toEpochSeconds(t: unknown): number | null {
  const iso = toIso(t);
  return iso ? new Date(iso).getTime() / 1000 : null;
}

export function formatDateTime(t: unknown, opts: { utc?: boolean } = {}): string {
  const iso = toIso(t);
  if (!iso) return '';
  if (opts.utc) return iso.replace('T', ' ').replace(/\.\d+Z$/, ' UTC');
  const d = new Date(iso);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

// ---------- filenames ----------

const WIN_RESERVED = /^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(\..*)?$/i;

/**
 * Produces a filename that is safe on Windows, macOS, Linux and inside ZIPs.
 * Strips control/format characters, path separators and Windows-reserved names,
 * and caps the UTF-8 byte length while preserving the extension.
 */
export function safeFilename(name: string, opts: { maxBytes?: number; fallback?: string; replacement?: string } = {}): string {
  const maxBytes = opts.maxBytes ?? 120;
  const rep = opts.replacement ?? '_';
  let s = String(name ?? '')
    .normalize('NFC')
    // C0/C1 controls, bidi overrides, zero-width & other default-ignorables
    .replace(/[\u0000-\u001f\u007f-\u009f​-‏‪-‮⁠-⁯﻿￰-\uFFFF]/g, '')
    .replace(/[<>:"/\\|?*]/g, rep)
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^[. ]+/, '')
    .replace(/[. ]+$/, '');
  if (!s) s = opts.fallback ?? 'untitled';
  if (WIN_RESERVED.test(s)) s = '_' + s;
  return truncateFilenameBytes(s, maxBytes);
}

export function splitExt(name: string): [string, string] {
  const i = name.lastIndexOf('.');
  if (i <= 0 || i === name.length - 1) return [name, ''];
  const ext = name.slice(i);
  if (ext.length > 12 || /\s/.test(ext)) return [name, ''];
  return [name.slice(0, i), ext];
}

const enc = new TextEncoder();
export function utf8Length(s: string): number { return enc.encode(s).length; }

export function truncateFilenameBytes(name: string, maxBytes: number): string {
  if (utf8Length(name) <= maxBytes) return name;
  const [base, ext] = splitExt(name);
  const budget = Math.max(8, maxBytes - utf8Length(ext));
  let out = '';
  for (const ch of base) { // iterate by code point so surrogate pairs are never split
    if (utf8Length(out + ch) > budget) break;
    out += ch;
  }
  return out.replace(/[. ]+$/, '') + ext;
}

/** Lowercase ASCII-ish slug for folder names; keeps unicode letters. */
export function slugify(s: string, maxBytes = 60): string {
  const base = safeFilename(s, { maxBytes: maxBytes * 2, fallback: 'untitled' })
    .replace(/[\s_]+/g, '-')
    .replace(/[^\p{L}\p{N}\-.]+/gu, '')
    .replace(/-{2,}/g, '-')
    .replace(/^-+|-+$/g, '');
  return truncateFilenameBytes(base || 'untitled', maxBytes);
}

/** Keeps track of used names inside one folder; case-insensitive (Windows/macOS). */
export class NameAllocator {
  private used = new Set<string>();
  allocate(desired: string): string {
    const name = desired;
    if (!this.used.has(name.toLowerCase())) { this.used.add(name.toLowerCase()); return name; }
    const [base, ext] = splitExt(name);
    for (let i = 2; ; i++) {
      const cand = `${base} (${i})${ext}`;
      if (!this.used.has(cand.toLowerCase())) { this.used.add(cand.toLowerCase()); return cand; }
    }
  }
  reserve(name: string): void { this.used.add(name.toLowerCase()); }
}

/** Normalizes and validates a relative archive path (no traversal, no absolute paths, no drive letters). */
export function safeArchivePath(p: string): string {
  const parts = p.replace(/\\/g, '/').split('/').filter(seg => seg !== '' && seg !== '.');
  for (const seg of parts) {
    if (seg === '..') throw new Error(`Unsafe archive path (traversal): ${p}`);
    if (/^[a-zA-Z]:$/.test(seg)) throw new Error(`Unsafe archive path (drive): ${p}`);
  }
  if (!parts.length) throw new Error('Empty archive path');
  return parts.join('/');
}

/** Template like "{title} - {id}" with {title} {id} {date} {created} {updated} {model} {project}. */
export function applyTemplate(tpl: string, vars: Record<string, string | null | undefined>): string {
  return tpl.replace(/\{(\w+)\}/g, (_, k: string) => {
    const v = vars[k];
    return v === null || v === undefined ? '' : String(v);
  });
}

// ---------- JSON helpers ----------

export function jsonStringify(v: unknown, pretty = true): string {
  return JSON.stringify(v, null, pretty ? 2 : undefined);
}

export function tryParseJson<T = unknown>(s: unknown): T | undefined {
  if (typeof s !== 'string') return undefined;
  try { return JSON.parse(s) as T; } catch { return undefined; }
}

/** Value that may be a JSON string or an object -> object (or undefined). */
export function objectValue(v: unknown): Record<string, any> | undefined {
  if (v && typeof v === 'object') return v as Record<string, any>;
  const p = tryParseJson(v);
  return p && typeof p === 'object' ? (p as Record<string, any>) : undefined;
}

export function isPlainObject(v: unknown): v is Record<string, any> {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

/** Visits every value in a JSON tree. Callback receives (value, key, parent, path). */
export function walkJson(root: unknown, cb: (value: unknown, key: string | number | null, parent: unknown, path: (string | number)[]) => void | 'skip'): void {
  const stack: { v: unknown; k: string | number | null; p: unknown; path: (string | number)[] }[] = [{ v: root, k: null, p: null, path: [] }];
  const seen = new WeakSet<object>();
  while (stack.length) {
    const { v, k, p, path } = stack.pop()!;
    if (cb(v, k, p, path) === 'skip') continue;
    if (v && typeof v === 'object') {
      if (seen.has(v as object)) continue;
      seen.add(v as object);
      if (Array.isArray(v)) for (let i = v.length - 1; i >= 0; i--) stack.push({ v: v[i], k: i, p: v, path: [...path, i] });
      else for (const key of Object.keys(v).reverse()) stack.push({ v: (v as any)[key], k: key, p: v, path: [...path, key] });
    }
  }
}

export function countBy<T>(arr: Iterable<T>, key: (t: T) => string): Record<string, number> {
  const out: Record<string, number> = {};
  for (const t of arr) { const k = key(t); out[k] = (out[k] ?? 0) + 1; }
  return out;
}

export function uniq<T>(arr: Iterable<T>): T[] { return [...new Set(arr)]; }

export function chunk<T>(arr: T[], n: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < arr.length; i += n) out.push(arr.slice(i, i + n));
  return out;
}

export function humanBytes(n: number | null | undefined): string {
  if (n === null || n === undefined || !Number.isFinite(n)) return '?';
  const u = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0; let v = n;
  while (v >= 1024 && i < u.length - 1) { v /= 1024; i++; }
  return `${v < 10 && i ? v.toFixed(1) : Math.round(v)} ${u[i]}`;
}

export function escapeHtml(s: string): string {
  return String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));
}

/** Rough token estimate (≈ 4 chars/token for latin text, 1 token per CJK char). */
export function estimateTokens(text: string): number {
  if (!text) return 0;
  let cjk = 0;
  for (const ch of text) { const c = ch.codePointAt(0)!; if ((c >= 0x3000 && c <= 0x9fff) || (c >= 0xac00 && c <= 0xd7af)) cjk++; }
  return Math.ceil((text.length - cjk) / 4) + cjk;
}

export function nowIso(): string { return new Date().toISOString(); }

export function randomId(prefix = ''): string {
  const a = new Uint8Array(8);
  crypto.getRandomValues(a);
  return prefix + [...a].map(b => b.toString(16).padStart(2, '0')).join('');
}

export function errorMessage(e: unknown): string {
  if (e instanceof Error) return e.message || e.name;
  return typeof e === 'string' ? e : JSON.stringify(e);
}

/** Markdown fence that cannot collide with content (longest backtick run + 1, min 3). */
export function fenceFor(content: string, ch: '`' | '~' = '`'): string {
  let max = 0;
  const re = ch === '`' ? /`+/g : /~+/g;
  for (const m of content.matchAll(re)) max = Math.max(max, m[0].length);
  return ch.repeat(Math.max(3, max + 1));
}

/** Inline code span that is safe for any content. */
export function inlineCode(content: string): string {
  let max = 0;
  for (const m of content.matchAll(/`+/g)) max = Math.max(max, m[0].length);
  const ticks = '`'.repeat(max + 1);
  const pad = content.startsWith('`') || content.endsWith('`') || /^\s|\s$/.test(content) ? ' ' : '';
  return `${ticks}${pad}${content}${pad}${ticks}`;
}
