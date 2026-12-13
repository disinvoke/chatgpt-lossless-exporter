// Captures every accessible representation of one conversation.
//
//   batch    POST /conversations/batch {include_full_history:true}  – fullest graph (hidden system/tool nodes)
//   classic  GET  /conversation/{id}                                – all branches, computed fields
//   paged    GET  /conversations/{id} + /messages?before=…           – current app representation (has_versions)
//   files    GET  /conversations/{id}/files                          – Library items incl. Deep Research reports
//
// Each response is stored raw (credential-redacted) with its request provenance.

import type { ChatGPTApi } from './api.ts';
import { HttpError, isAbortError, type Fetched, type RequestRecord } from './client.ts';
import { redactJson } from '../shared/redact.ts';
import { nowIso, errorMessage } from '../shared/util.ts';
import type { Issue, RawCapture } from '../model/types.ts';

export interface CaptureOptions {
  representations: { batch: boolean; classic: boolean; paged: boolean; files: boolean; textdocs: boolean };
  /** Already-fetched batch item (from a 10-id batch prefetch). */
  prefetchedBatch?: { item: any; record: RequestRecord } | null;
  signal?: AbortSignal;
  /** Page size for the paged endpoint (turns per page). */
  pagedTurns?: number;
  maxPages?: number;
  onProgress?(msg: string): void;
}

export interface CaptureBundle {
  conversationId: string;
  captured_at: string;
  raws: RawCapture[];
  batch: any | null;
  classic: any | null;
  paged: { messages: any[]; top: any; pages: number; complete: boolean } | null;
  files: any[] | null;
  textdocs: any | null;
  /** 'ok' | 'deleted' | 'forbidden' | 'not_found' | 'error' */
  access: 'ok' | 'deleted' | 'forbidden' | 'not_found' | 'error';
  issues: Issue[];
}

export const DEFAULT_CAPTURE: CaptureOptions['representations'] = { batch: true, classic: true, paged: true, files: true, textdocs: false };

function raw(path: string, kind: RawCapture['kind'], description: string, f: { status: number; data?: unknown; text?: string }, requests: RequestRecord[]): RawCapture {
  if (f.text !== undefined && f.data === undefined) {
    return { path, kind, description, captured_at: nowIso(), status: f.status, requests, text: f.text, redactions: [] };
  }
  const { value, redactions } = redactJson(f.data);
  return { path, kind, description, captured_at: nowIso(), status: f.status, requests, json: value, redactions };
}

function errIssue(code: string, message: string, ref?: string, detail?: unknown): Issue {
  return { severity: 'error', code, message, scope: 'conversation', ref, detail };
}

export async function captureConversation(api: ChatGPTApi, conversationId: string, opts: CaptureOptions): Promise<CaptureBundle> {
  const reps = opts.representations;
  const bundle: CaptureBundle = { conversationId, captured_at: nowIso(), raws: [], batch: null, classic: null, paged: null, files: null, textdocs: null, access: 'ok', issues: [] };
  const signal = opts.signal;
  const note = (m: string) => opts.onProgress?.(m);
  let deletedSignals = 0;
  let forbiddenSignals = 0;

  const handleErr = (rep: string, e: unknown) => {
    if (isAbortError(e)) throw e;
    if (e instanceof HttpError) {
      if (e.status === 404 && /deleted/.test(e.code ?? e.message)) deletedSignals++;
      if (e.status === 403) forbiddenSignals++;
      bundle.issues.push(errIssue(`capture.${rep}.http_${e.status}`, `${rep} representation failed: HTTP ${e.status} ${e.code ?? ''} ${e.message}`.trim(), conversationId));
    } else {
      bundle.issues.push(errIssue(`capture.${rep}.error`, `${rep} representation failed: ${errorMessage(e)}`, conversationId));
    }
  };

  const inspectStatus = (rep: string, f: Fetched<any>): boolean => {
    if (f.status === 200) return true;
    const code = f.data?.detail?.code ?? f.data?.code;
    if (f.status === 404 && (code === 'conversation_deleted' || /deleted/i.test(JSON.stringify(f.data ?? '')))) deletedSignals++;
    else if (f.status === 403) forbiddenSignals++;
    bundle.issues.push(errIssue(`capture.${rep}.http_${f.status}`, `${rep} representation returned HTTP ${f.status}${code ? ` (${code})` : ''}`, conversationId, f.data));
    return false;
  };

  // ---- batch (fullest graph) ----
  if (reps.batch) {
    try {
      let item: any = null;
      let rec: RequestRecord | null = null;
      if (opts.prefetchedBatch) { item = opts.prefetchedBatch.item; rec = opts.prefetchedBatch.record; }
      else {
        note('Fetching full history (batch)…');
        const f = await api.batchConversations([conversationId], true, { signal });
        rec = f.record;
        const arr = Array.isArray(f.data) ? f.data : (f.data?.items ?? f.data?.conversations ?? []);
        item = arr.find((c: any) => (c?.id ?? c?.conversation_id) === conversationId) ?? null;
        if (!item) bundle.issues.push({ severity: 'warning', code: 'capture.batch.missing', message: 'Batch endpoint did not return this conversation (may be deleted, inaccessible or outside this workspace).', scope: 'conversation', ref: conversationId });
      }
      if (item) {
        bundle.batch = item;
        bundle.raws.push(raw('raw/batch.json', 'batch', 'POST /backend-api/conversations/batch {include_full_history:true} – item for this conversation', { status: 200, data: item }, rec ? [rec] : []));
      }
    } catch (e) { handleErr('batch', e); }
  }

  // ---- classic ----
  // Also fetched as a fallback when classic was not requested but the full-history request failed,
  // so lighter presets still capture the conversation.
  const classicFallback = !reps.classic && !bundle.batch?.mapping;
  if (reps.classic || classicFallback) {
    try {
      if (classicFallback) bundle.issues.push({ severity: 'info', code: 'capture.classic.fallback', message: 'Full history unavailable; fetched the standard conversation view instead (hidden system/tool messages may be missing).', scope: 'conversation', ref: conversationId });
      note('Fetching conversation (classic)…');
      const f = await api.classicConversation(conversationId, { signal });
      if (inspectStatus('classic', f)) bundle.classic = f.data;
      bundle.raws.push(raw('raw/classic.json', 'classic', 'GET /backend-api/conversation/{id}', f, [f.record]));
    } catch (e) { handleErr('classic', e); }
  }

  // ---- paged (all pages) ----
  if (reps.paged) {
    try {
      note('Fetching conversation (paged)…');
      const turns = opts.pagedTurns ?? 100;
      const first = await api.pagedConversationFirst(conversationId, turns, { signal });
      const pages: any[] = [first.data];
      const records = [first.record];
      let complete = false;
      if (inspectStatus('paged', first)) {
        let info = first.data?.page_info;
        const seenCursors = new Set<string>();
        complete = !info?.has_previous_page;
        let n = 1;
        while (info?.has_previous_page && info?.start_cursor) {
          if (seenCursors.has(info.start_cursor)) {
            bundle.issues.push({ severity: 'error', code: 'capture.paged.cursor_cycle', message: `Paged endpoint repeated cursor ${info.start_cursor}`, scope: 'conversation', ref: conversationId });
            break;
          }
          if (++n > (opts.maxPages ?? 500)) {
            bundle.issues.push({ severity: 'error', code: 'capture.paged.too_many_pages', message: 'Stopped paging after max pages', scope: 'conversation', ref: conversationId });
            break;
          }
          seenCursors.add(info.start_cursor);
          note(`Fetching older messages (page ${n})…`);
          const p = await api.pagedConversationBefore(conversationId, info.start_cursor, turns, { signal });
          records.push(p.record);
          if (p.status !== 200) { inspectStatus('paged-page', p); break; }
          pages.push(p.data);
          info = p.data?.page_info;
          if (!info?.has_previous_page) complete = true;
        }
        // Pages arrive newest-first; each page's messages are oldest→newest within the page.
        const seen = new Set<string>();
        const messages: any[] = [];
        for (const pg of [...pages].reverse()) for (const m of pg?.messages ?? []) {
          if (!m?.id || seen.has(m.id)) continue;
          seen.add(m.id);
          messages.push(m);
        }
        const { messages: _drop, page_info: _pi, ...top } = first.data ?? {};
        bundle.paged = { messages, top, pages: pages.length, complete };
      }
      bundle.raws.push(raw('raw/paged.json', 'paged', 'GET /backend-api/conversations/{id}?num_turns=…&include_has_versions=true, then /messages?before=… (pages newest-first)', { status: first.status, data: { pages } }, records));
    } catch (e) { handleErr('paged', e); }
  }

  // ---- files (Library items, incl. Deep Research reports) ----
  if (reps.files) {
    try {
      note('Listing conversation files…');
      const items: any[] = [];
      const pages: any[] = [];
      const recs: RequestRecord[] = [];
      let cursor: string | null = null;
      const seen = new Set<string>();
      let status = 200;
      for (let i = 0; i < 100; i++) {
        const f = await api.conversationFiles(conversationId, cursor, { signal });
        recs.push(f.record);
        status = f.status;
        if (f.status !== 200) break;
        pages.push(f.data);
        for (const it of f.data?.items ?? []) { const k = it.id ?? it.file_id; if (!seen.has(k)) { seen.add(k); items.push(it); } }
        const next = f.data?.cursor ?? null;
        if (!next || next === cursor) break;
        cursor = next;
      }
      if (status === 200) bundle.files = items;
      else bundle.issues.push({ severity: 'warning', code: `capture.files.http_${status}`, message: `Conversation file listing returned HTTP ${status}`, scope: 'conversation', ref: conversationId });
      bundle.raws.push(raw('raw/files.json', 'files', 'GET /backend-api/conversations/{id}/files?limit=200 (all pages)', { status, data: { pages } }, recs));
    } catch (e) { handleErr('files', e); }
  }

  if (reps.textdocs) {
    try {
      const f = await api.textdocs(conversationId, { signal });
      if (f.status === 200) bundle.textdocs = f.data;
      bundle.raws.push(raw('raw/textdocs.json', 'textdocs', 'GET /backend-api/conversation/{id}/textdocs', f, [f.record]));
    } catch (e) { handleErr('textdocs', e); }
  }

  const haveGraph = !!(bundle.batch?.mapping || bundle.classic?.mapping || bundle.paged?.messages?.length);
  if (!haveGraph) {
    bundle.access = deletedSignals ? 'deleted' : forbiddenSignals ? 'forbidden' : bundle.issues.some(i => /http_404/.test(i.code)) ? 'not_found' : 'error';
  }
  // Everything downstream (normalized graph, renders) is built from redacted data so signed URLs
  // and capability tokens embedded in metadata can never reach an exported file.
  const red = <T>(v: T): T => (v === null || v === undefined ? v : redactJson(v).value);
  bundle.batch = red(bundle.batch);
  bundle.classic = red(bundle.classic);
  if (bundle.paged) bundle.paged = { ...bundle.paged, messages: red(bundle.paged.messages), top: red(bundle.paged.top) };
  bundle.files = red(bundle.files);
  bundle.textdocs = red(bundle.textdocs);
  return bundle;
}

/** Prefetches up to 10 conversations with one batch call. Returns map id → item. */
export async function prefetchBatch(api: ChatGPTApi, ids: string[], signal?: AbortSignal): Promise<{ items: Map<string, any>; record: RequestRecord | null; error?: string }> {
  try {
    const f = await api.batchConversations(ids, true, { signal });
    const arr = Array.isArray(f.data) ? f.data : (f.data?.items ?? f.data?.conversations ?? []);
    const items = new Map<string, any>();
    for (const c of arr) { const id = c?.id ?? c?.conversation_id; if (id && ids.includes(id) && !items.has(id)) items.set(id, c); }
    return { items, record: f.record };
  } catch (e) {
    if (isAbortError(e)) throw e;
    return { items: new Map(), record: null, error: errorMessage(e) };
  }
}
