// Engine glue for the content script: client/api construction, background-fetch fallback for
// cross-origin CDN files, downloads, settings and resumable job state.

import { ChatGPTClient } from '../provider/client.ts';
import { ChatGPTApi } from '../provider/api.ts';
import { ZipSink, DirectorySink, type ArchiveSink, type DirHandle } from '../archive/sink.ts';
import { ArchiveSession, exportMany, exportConversation, type ExportProgress, type ManifestEntry, type ConversationMeta, type RunResult } from '../jobs/exporter.ts';
import { exportAccountArtifacts } from '../jobs/account.ts';
import { mergeSettings, type ExportSettings } from '../jobs/settings.ts';
import { captureConversation } from '../provider/capture.ts';
import { normalizeConversation } from '../model/normalize.ts';
import { retrieveResearch } from '../provider/research.ts';
import type { NormConversation } from '../model/types.ts';
import { errorMessage, nowIso, safeFilename } from '../shared/util.ts';
import { scrubKnownSecrets } from '../shared/redact.ts';

// ------------------------------------------------------------------ background fetch fallback

function b64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/** Fetches a cross-origin URL through the service worker (extension host permissions), streamed over a port. */
export function backgroundFetch(url: string, signal?: AbortSignal): Promise<Response> {
  return new Promise((resolve, reject) => {
    const port = chrome.runtime.connect({ name: 'clx-fetch' });
    const chunks: Uint8Array[] = [];
    let meta: { status: number; headers: Record<string, string> } | null = null;
    const onAbort = () => { port.disconnect(); reject(new DOMException('Aborted', 'AbortError')); };
    signal?.addEventListener('abort', onAbort, { once: true });
    port.onMessage.addListener((m: any) => {
      if (m.type === 'head') meta = { status: m.status, headers: m.headers };
      else if (m.type === 'chunk') chunks.push(b64ToBytes(m.data));
      else if (m.type === 'end') {
        signal?.removeEventListener('abort', onAbort);
        port.disconnect();
        const blob = new Blob(chunks as BlobPart[]);
        resolve(new Response(blob, { status: meta?.status ?? 200, headers: meta?.headers ?? {} }));
      } else if (m.type === 'error') {
        signal?.removeEventListener('abort', onAbort);
        port.disconnect();
        reject(new TypeError(m.message ?? 'Background fetch failed'));
      }
    });
    port.postMessage({ type: 'fetch', url });
  });
}

function isCrossOrigin(url: string): boolean {
  try { return new URL(url, location.href).origin !== location.origin; } catch { return false; }
}

const pageFetch: typeof fetch = async (input, init) => {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
  try {
    return await fetch(input, init);
  } catch (e) {
    const hasAuth = !!init?.headers && JSON.stringify(init.headers).toLowerCase().includes('authorization');
    if ((e as Error)?.name !== 'AbortError' && isCrossOrigin(url) && !hasAuth && (!init?.method || init.method === 'GET')) return backgroundFetch(url, init?.signal ?? undefined);
    throw e;
  }
};

// ------------------------------------------------------------------ engine

export interface Engine { client: ChatGPTClient; api: ChatGPTApi }

let engine: Engine | null = null;
export function getEngine(): Engine {
  if (!engine) {
    const client = new ChatGPTClient({ fetchImpl: pageFetch, origin: location.origin });
    engine = { client, api: new ChatGPTApi(client) };
  }
  return engine;
}

export function applyPacing(settings: ExportSettings) {
  const { client } = getEngine();
  client.setPacing(settings.pacing);
}

// ------------------------------------------------------------------ settings & job state

const SETTINGS_KEY = 'clx.settings';
const JOB_KEY = 'clx.job';

export async function loadSettings(): Promise<ExportSettings> {
  try { const r = await chrome.storage.local.get(SETTINGS_KEY); return mergeSettings(r[SETTINGS_KEY]); } catch { return mergeSettings(null); }
}
export async function saveSettings(s: ExportSettings): Promise<void> {
  const { render, ...rest } = s;
  await chrome.storage.local.set({ [SETTINGS_KEY]: { ...rest, render: { ...render, messageFilter: null } } });
}

export interface JobState {
  id: string;
  scope: string;
  target: 'zip' | 'directory';
  items: ConversationMeta[];
  /** Conversation ids whose output is durably saved (finished ZIP parts / written to folder). */
  done: string[];
  failed: string[];
  started_at: string;
  updated_at: string;
  parts: number;
  finished: boolean;
  includeAccount: boolean;
}

export async function loadJob(): Promise<JobState | null> {
  try { const r = await chrome.storage.local.get(JOB_KEY); return (r[JOB_KEY] as JobState) ?? null; } catch { return null; }
}
export async function saveJob(j: JobState | null): Promise<void> {
  if (!j) await chrome.storage.local.remove(JOB_KEY);
  else await chrome.storage.local.set({ [JOB_KEY]: { ...j, updated_at: nowIso() } });
}

// ------------------------------------------------------------------ downloads

export function downloadBlob(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.rel = 'noopener';
  a.style.display = 'none';
  document.documentElement.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 120_000);
}

/** Removes the live session token from text leaving the page (quick exports, clipboard). */
export function scrubLive(text: string): string {
  return engine ? scrubKnownSecrets(text, engine.client.liveSecrets()).text : text;
}

export function downloadText(text: string, filename: string, mime = 'text/plain;charset=utf-8') {
  downloadBlob(new Blob([scrubLive(text)], { type: mime }), filename);
}

/** Clipboard writes go through the same token scrub as downloads. */
export async function copyText(text: string): Promise<void> {
  await navigator.clipboard.writeText(scrubLive(text));
}

export function stamp(): string { return nowIso().slice(0, 19).replace(/[:T]/g, '-'); }

export function archiveName(base: string, ext: string): string {
  return safeFilename(`${base}`, { maxBytes: 120, fallback: 'chatgpt-export' }) + ext;
}

// ------------------------------------------------------------------ single conversation (in-memory)

export interface Analyzed { conv: NormConversation; pagedComplete: boolean | null }

/** Captures + normalizes one conversation (no files written). Used for previews and quick exports. */
export async function analyzeConversation(id: string, settings: ExportSettings, signal?: AbortSignal, onProgress?: (m: string) => void): Promise<Analyzed> {
  const { api } = getEngine();
  const bundle = await captureConversation(api, id, { representations: settings.representations, signal, onProgress });
  if (!bundle.batch && !bundle.classic && !bundle.paged) throw new Error(bundle.issues.map(i => i.message).join('; ') || `Conversation not accessible (${bundle.access})`);
  const input = {
    conversationId: id, batch: bundle.batch, classic: bundle.classic, paged: bundle.paged ? { messages: bundle.paged.messages, top: bundle.paged.top, complete: bundle.paged.complete } : null,
    files: bundle.files, textdocs: bundle.textdocs, captureIssues: bundle.issues, capturedAt: bundle.captured_at,
    // Single-file exports carry no raw responses; node counts still describe what each one held.
    representations: (['batch', 'classic', 'paged'] as const).map(k => ({
      kind: k, ok: !!(bundle as any)[k],
      node_count: k === 'paged' ? bundle.paged?.messages.length ?? null : (bundle as any)[k]?.mapping ? Object.keys((bundle as any)[k].mapping).length : null,
      raw_path: null,
      note: (bundle as any)[k] ? 'raw response not included in single-file exports; the ZIP archive keeps it under raw/' : settings.representations[k] ? 'not available' : 'not requested',
    })),
  };
  let conv = normalizeConversation(input);
  if (conv.research.length) {
    onProgress?.(`Retrieving ${conv.research.length} Deep Research report(s)…`);
    await retrieveResearch(api, conv.research, { conversationId: id, signal, useLibrary: settings.research.library, useMcpState: settings.research.mcpState, useTaskStream: settings.research.taskStream, onProgress });
    conv = normalizeConversation({ ...input, research: conv.research });
  }
  return { conv, pagedComplete: bundle.paged?.complete ?? null };
}

// ------------------------------------------------------------------ archive runs

export interface RunCallbacks {
  signal: AbortSignal;
  onProgress(p: ExportProgress): void;
  onEntry?(e: ManifestEntry): void;
  onPart?(part: number, bytes: number): void;
}

/** Exports conversations to ZIP part(s) or a chosen folder. Persists resumable job state. */
export async function runArchive(job: JobState, settings: ExportSettings, dir: DirHandle | null, cb: RunCallbacks): Promise<RunResult> {
  const { api, client } = getEngine();
  client.setEvents({
    onRateLimit: info => cb.onProgress({ phase: 'capture', index: job.done.length, total: job.items.length, detail: `Rate limited by ChatGPT — waiting ${Math.ceil(info.waitMs / 1000)} s (this is normal for large exports)` }),
  });
  const base = `ChatGPT ${job.scope} ${job.started_at.slice(0, 10)}`;
  let partIds = new Set<string>();
  const markDone = async (ids: Iterable<string>) => { for (const id of ids) if (!job.done.includes(id)) job.done.push(id); await saveJob(job); };
  const sink: ArchiveSink = dir ? new DirectorySink(dir) : new ZipSink();
  const session = new ArchiveSession(sink, settings, job.scope, {
    signal: cb.signal,
    secrets: () => client.liveSecrets(),
    onProgress: cb.onProgress,
    onConversationDone: async e => {
      cb.onEntry?.(e);
      if (e.status === 'extraction-failed' && !job.failed.includes(e.id)) job.failed.push(e.id);
      if (dir) await markDone([e.id]); else partIds.add(e.id);
    },
    newSink: () => new ZipSink(),
    onPart: async (blob, part) => {
      job.parts = part;
      downloadBlob(blob, archiveName(`${base} part ${String(part).padStart(2, '0')}`, '.zip'));
      cb.onPart?.(part, blob.size);
      await markDone(partIds); partIds = new Set();
    },
  });
  if (dir) await session.loadPrevious();
  if (job.parts) session.part = job.parts + 1;
  const remaining = job.items.filter(i => !job.done.includes(i.id));
  if (job.includeAccount) {
    cb.onProgress({ phase: 'capture', index: 0, total: remaining.length, detail: 'Saving account data (memories, instructions, projects)…' });
    try { await exportAccountArtifacts(api, session, cb.signal); } catch (e) { session.addIssue({ severity: 'warning', code: 'account.failed', message: errorMessage(e), scope: 'archive' }); }
  }
  const res = await exportMany(api, session, remaining);
  if (sink.kind === 'zip') {
    const blob = (session.sink as ZipSink).finish();
    const multi = session.part > 1 || job.parts > 0;
    downloadBlob(blob, archiveName(multi ? `${base} part ${String(session.part).padStart(2, '0')}` : base, '.zip'));
    cb.onPart?.(session.part, blob.size);
    job.parts = session.part;
    if (!res.cancelled) await markDone(partIds);
  }
  job.finished = !res.cancelled;
  await saveJob(job.finished ? null : job);
  return res;
}

/** Single conversation → lossless ZIP (fast path, no job state). */
export async function exportOneZip(meta: ConversationMeta, settings: ExportSettings, cb: RunCallbacks): Promise<{ entry: ManifestEntry; blob: Blob }> {
  const { api, client } = getEngine();
  client.setEvents({ onRateLimit: info => cb.onProgress({ phase: 'capture', index: 1, total: 1, detail: `Rate limited — waiting ${Math.ceil(info.waitMs / 1000)} s` }) });
  const sink = new ZipSink();
  const session = new ArchiveSession(sink, settings, meta.title ?? meta.id, { signal: cb.signal, secrets: () => client.liveSecrets(), onProgress: cb.onProgress });
  const r = await exportConversation(api, session, meta, 1, 1);
  await session.finalize({ last: true });
  return { entry: r.entry, blob: sink.finish() };
}

export async function pickDirectory(): Promise<DirHandle> {
  const picker = (window as any).showDirectoryPicker;
  if (typeof picker !== 'function') throw new Error('Folder export needs a Chromium browser with the File System Access API.');
  const h = await picker({ id: 'clx-archive', mode: 'readwrite', startIn: 'documents' });
  return h as DirHandle;
}
