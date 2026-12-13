// Export pipeline: capture → normalize → research → assets → validate → render → write.
// One conversation at a time (bounded memory); combined outputs are accumulated as Blob parts.

import type { ChatGPTApi } from '../provider/api.ts';
import { captureConversation, prefetchBatch, type CaptureBundle } from '../provider/capture.ts';
import { retrieveResearch, researchFolder, reportVersions } from '../provider/research.ts';
import { downloadAsset, assetFileName, assetFolder, assetIssues, linkSandboxCopies } from '../provider/assets.ts';
import { normalizeConversation } from '../model/normalize.ts';
import { canvasExtension } from '../model/canvas.ts';
import { validateConversation } from '../validate/completeness.ts';
import { renderConversationMarkdown, renderResearchDocument } from '../render/markdown.ts';
import { renderConversationHtml, renderResearchHtmlDocument } from '../render/html.ts';
import { renderPlainText, messagesJsonl, ragChunks, llmContextPack, officialExportEntry, messageRows, toDelimited, MESSAGE_COLUMNS, CONVERSATION_COLUMNS } from '../render/formats.ts';
import type { ArchiveSink } from '../archive/sink.ts';
import { buildViewerFiles, type ViewerEntry } from '../archive/viewer.ts';
import type { AssetRecord, CompletenessReport, CompletenessStatus, Issue, NormConversation, RawCapture } from '../model/types.ts';
import type { ExportSettings } from './settings.ts';
import { EXPORTER_NAME, EXPORTER_VERSION, NameAllocator, applyTemplate, errorMessage, isAbortError, jsonStringify, nowIso, safeFilename, slugify, chunk } from '../shared/util.ts';
import { blocksToPlainText, contentToBlocks } from '../model/content.ts';
import { scrubKnownSecrets } from '../shared/redact.ts';
import { stripAllMarkers } from '../model/citations.ts';
import { buildDocx, buildXlsx, xlsxRow, sqlCreate, sqlInserts, sqlScript, XLSX_MAX_ROWS } from '../render/office.ts';

export interface ExportProgress {
  phase: 'prepare' | 'capture' | 'research' | 'assets' | 'render' | 'write' | 'finalize' | 'done';
  index: number;
  total: number;
  conversationId?: string;
  title?: string | null;
  detail?: string;
  bytes?: number;
}

export interface ManifestEntry {
  id: string;
  title: string | null;
  folder: string;
  create_time: string | null;
  update_time: string | null;
  captured_at: string;
  status: CompletenessStatus;
  summary: string;
  project_id: string | null;
  project_name?: string | null;
  gizmo_id: string | null;
  is_archived: boolean | null;
  workspace_id: string | null;
  counts: Record<string, number>;
  models: string[];
  error?: string;
  part?: number;
}

export interface ArchiveManifest {
  schema: 'clx.archive/1';
  exporter: { name: string; version: string };
  created_at: string;
  updated_at: string;
  scope: string;
  part: number | null;
  settings: Omit<ExportSettings, 'render'> & { render: Record<string, unknown> };
  conversations: ManifestEntry[];
  totals: Record<string, number>;
  files: { path: string; size: number; sha256: string }[];
  issues: Issue[];
}

export interface ConversationMeta { id: string; title?: string | null; update_time?: string | null; project_name?: string | null }

export interface ExportCallbacks {
  signal?: AbortSignal;
  onProgress?(p: ExportProgress): void;
  onConversationDone?(e: ManifestEntry): void;
  /** Called when a ZIP part is complete (ZIP target only). */
  onPart?(blob: Blob, part: number, manifest: ArchiveManifest): Promise<void> | void;
  /** Returns a fresh sink for the next ZIP part. */
  newSink?(): ArchiveSink;
  /** Live secrets (access token) that must never be written; checked on every text write. */
  secrets?(): string[];
}

/** Writes a growing archive (one or more ZIP parts, or a directory). */
export class ArchiveSession {
  sink: ArchiveSink;
  readonly settings: ExportSettings;
  readonly scope: string;
  private names = new NameAllocator();
  private assetPaths = new Map<string, string>(); // sha256 -> root-relative path
  entries: ManifestEntry[] = [];
  private previous = new Map<string, ManifestEntry>();
  private previousFiles = new Map<string, { path: string; size: number; sha256: string }>();
  private previousSearch = new Map<string, string>();
  private official: BlobPart[] = [];
  private officialCount = 0;
  private rag: BlobPart[] = [];
  private msgCsv: BlobPart[] = [];
  private search: { id: string; text: string }[] = [];
  private xlsxMsgs: BlobPart[] = [];
  private xlsxMsgCount = 0;
  private xlsxFull = false;
  private sqlMsgs: BlobPart[] = [];
  /** Conversations skipped as unchanged (incremental runs); re-added to combined files at finalize. */
  private kept: string[] = [];
  private issues: Issue[] = [];
  part = 1;
  private created = nowIso();
  readonly cb: ExportCallbacks;

  constructor(sink: ArchiveSink, settings: ExportSettings, scope: string, cb: ExportCallbacks = {}) {
    this.sink = sink;
    this.settings = settings;
    this.scope = scope;
    this.cb = cb;
  }

  /** Loads an existing manifest from a directory target (incremental backups). */
  async loadPrevious(): Promise<number> {
    if (!this.sink.read) return 0;
    const b = await this.sink.read('manifest.json');
    if (!b) return 0;
    try {
      const m = JSON.parse(new TextDecoder().decode(b)) as ArchiveManifest;
      if (m.schema !== 'clx.archive/1') return 0;
      for (const e of m.conversations) { this.previous.set(e.id, e); this.names.reserve(e.folder.split('/').pop()!); }
      this.created = m.created_at ?? this.created;
      for (const f of m.files ?? []) {
        this.previousFiles.set(f.path, f);
        if (/\/(files|media)\//.test(f.path)) this.assetPaths.set(f.sha256, f.path);
      }
      // Keep full-text search for conversations exported in earlier runs.
      const idx = await this.sink.read('viewer-data/index.js');
      const n = idx ? Number((new TextDecoder().decode(idx).match(/"search_chunks":(\d+)/) ?? [])[1] ?? 0) : 0;
      for (let i = 0; i < n; i++) {
        const sb = await this.sink.read(`viewer-data/search-${String(i).padStart(3, '0')}.js`);
        if (!sb) continue;
        const t = new TextDecoder().decode(sb);
        const json = t.slice(t.indexOf('.push(') + 6, t.lastIndexOf(');'));
        try { for (const x of JSON.parse(json) as { id: string; text: string }[]) this.previousSearch.set(x.id, x.text); } catch { /* ignore a corrupt chunk */ }
      }
      return m.conversations.length;
    } catch { return 0; }
  }

  /** True when the conversation can be skipped (unchanged since last backup and previously complete). */
  isUnchanged(meta: ConversationMeta): boolean {
    if (!this.settings.incremental) return false;
    const p = this.previous.get(meta.id);
    if (!p || !meta.update_time || !p.update_time) return false;
    const same = Math.abs(new Date(p.update_time).getTime() - new Date(meta.update_time).getTime()) < 1000;
    // Only complete captures are skipped; anything partial (often a transient error) is retried.
    // Missing files are usually permanent (expired or deleted), so they do not force a re-export.
    return same && (p.status === 'verified-complete' || p.status === 'complete-with-partial-assets');
  }

  keepPrevious(id: string) {
    const p = this.previous.get(id);
    if (p) { this.entries.push(p); this.kept.push(id); }
  }

  /** Incremental runs: puts conversations skipped as unchanged back into the combined data files,
   *  which are rewritten on every run, by re-reading their conversation.json from the destination. */
  private async restoreKept(): Promise<void> {
    const ids = this.kept;
    this.kept = [];
    const f = this.settings.formats;
    if (!(f.officialJson || f.rag || f.csv || f.xlsx || f.sql) || !this.sink.read) return;
    let missing = 0;
    for (const [i, id] of ids.entries()) {
      if (i % 25 === 0) this.cb.onProgress?.({ phase: 'finalize', index: i, total: ids.length, detail: `Updating combined files (${i}/${ids.length})…` });
      const e = this.previous.get(id);
      const b = e?.folder ? await this.sink.read(`${e.folder}/conversation.json`) : null;
      if (!e || !b) { missing++; continue; }
      try { this.addCombined(JSON.parse(new TextDecoder().decode(b)) as NormConversation, e, { search: false }); } catch { missing++; }
    }
    if (missing) this.addIssue({ severity: 'warning', code: 'incremental.combined_incomplete', message: `${missing} unchanged conversation(s) from earlier backups could not be re-read (conversation.json missing or unreadable), so the combined data files leave them out. Export again with "skip unchanged" off to rebuild them.`, scope: 'archive', ref: 'data/' });
  }

  folderFor(conv: { id: string; title: string | null; create_time: string | null }, projectName?: string | null): string {
    const prev = this.previous.get(conv.id);
    if (prev) return prev.folder;
    const date = conv.create_time ? conv.create_time.slice(0, 10) : 'undated';
    const name = applyTemplate(this.settings.folderTemplate, {
      title: conv.title ?? 'Untitled', id: conv.id, id8: conv.id.slice(0, 8), date, datetime: (conv.create_time ?? '').slice(0, 16).replace(':', ''), project: projectName ?? '',
    });
    return `conversations/${this.names.allocate(safeFilename(name.trim() || conv.id, { maxBytes: 110, fallback: conv.id }))}`;
  }

  /** Replaces any live secret that somehow reached output text; records an error issue if it happens. */
  scrub(text: string, where: string): string {
    const secrets = this.cb.secrets?.() ?? [];
    if (!secrets.length) return text;
    const r = scrubKnownSecrets(text, secrets);
    if (r.count) this.addIssue({ severity: 'error', code: 'security.secret_scrubbed', message: `Your current session token appeared in ${where} and was replaced with [REDACTED] (${r.count}×). If you did not paste it into a chat yourself, please report this.`, scope: 'archive', ref: where });
    return r.text;
  }

  /** True when an earlier run already wrote this path to the destination folder. */
  previousHas(path: string): boolean { return this.previousFiles.has(path); }

  async write(path: string, data: string | Uint8Array, kind?: string) {
    return this.sink.write(path, typeof data === 'string' ? this.scrub(data, path) : data, kind);
  }

  /** Stores an asset, de-duplicating identical content across the archive. Returns root-relative path. */
  async writeAsset(folder: string, sub: string, name: string, bytes: Uint8Array, sha: string): Promise<{ path: string; dedup: boolean }> {
    const existing = this.assetPaths.get(sha);
    if (existing) return { path: existing, dedup: true };
    let path = `${folder}/${sub}/${name}`;
    for (let i = 2; await this.sink.exists(path); i++) {
      const dot = name.lastIndexOf('.');
      path = `${folder}/${sub}/${dot > 0 ? `${name.slice(0, dot)} (${i})${name.slice(dot)}` : `${name} (${i})`}`;
    }
    await this.sink.write(path, bytes, 'asset');
    this.assetPaths.set(sha, path);
    return { path, dedup: false };
  }

  addCombined(conv: NormConversation, entry: ManifestEntry, opts: { search?: boolean } = {}) {
    const f = this.settings.formats;
    const rows = f.csv || f.xlsx || f.sql ? messageRows(conv) : [];
    if (f.officialJson) { this.official.push(this.officialCount ? ',\n' : '[\n', this.scrub(JSON.stringify(officialExportEntry(conv)), 'data/conversations.json')); this.officialCount++; }
    if (f.rag) for (const c of ragChunks(conv)) this.rag.push(this.scrub(JSON.stringify(c), 'data/rag-chunks.jsonl') + '\n');
    // These three are only concatenated when the archive is finalized. Fold them into Blobs as we go so
    // a whole-account export does not keep hundreds of MB of strings on the page's JS heap (Chrome keeps
    // Blob data in the browser process and can page it to disk).
    this.official = spill(this.official); this.rag = spill(this.rag);
    if (f.csv) this.msgCsv.push(this.scrub(toDelimited(rows, MESSAGE_COLUMNS).replace(/^﻿[^\r\n]*\r\n/, ''), 'data/messages.csv'));
    this.msgCsv = spill(this.msgCsv);
    if (f.xlsx && rows.length) {
      const room = Math.max(0, XLSX_MAX_ROWS - 1 - this.xlsxMsgCount);
      if (rows.length > room && !this.xlsxFull) {
        this.xlsxFull = true;
        this.addIssue({ severity: 'warning', code: 'xlsx.row_limit', message: `Excel's row limit was reached: archive.xlsx lists the first ${XLSX_MAX_ROWS - 1} messages; messages.csv and archive.sql have all of them.`, scope: 'archive', ref: 'data/archive.xlsx' });
      }
      const take = rows.length > room ? rows.slice(0, room) : rows;
      if (take.length) { this.xlsxMsgs.push(this.scrub(take.map(r => xlsxRow(MESSAGE_COLUMNS.map(c => r[c]))).join(''), 'data/archive.xlsx')); this.xlsxMsgCount += take.length; this.xlsxMsgs = spill(this.xlsxMsgs); }
    }
    if (f.sql && rows.length) { this.sqlMsgs.push(this.scrub(sqlInserts('messages', MESSAGE_COLUMNS, rows), 'data/archive.sql')); this.sqlMsgs = spill(this.sqlMsgs); }
    if (f.viewer && opts.search !== false) {
      const text = conv.active_path.map(id => conv.nodes[id]).filter(n => n?.message && !n.derived.hidden).map(n => stripAllMarkers(blocksToPlainText(contentToBlocks(n.message.content, { role: n.derived.role, authorName: n.derived.author_name, recipient: n.derived.recipient, metadata: n.message.metadata ?? {} })), n.message)).join('\n')
        + '\n' + conv.research.map(r => stripAllMarkers(r.report.markdown ?? '')).join('\n');
      this.search.push({ id: entry.id, text: text.slice(0, 2_000_000) });
    }
  }

  addIssue(i: Issue) { this.issues.push(i); }

  shouldRotate(): boolean {
    return this.sink.kind === 'zip' && !!this.cb.newSink && this.sink.bytesWritten() >= this.settings.zipPartBytes;
  }

  /** Writes manifest, viewer, combined files and checksums. For ZIP sinks, returns the finished Blob. */
  async finalize(opts: { last: boolean }): Promise<ArchiveManifest> {
    const f = this.settings.formats;
    const s = this.sink;
    if (this.kept.length) await this.restoreKept();
    let partEntries = s.kind === 'zip' ? this.entries.filter(e => (e.part ?? 1) === this.part) : this.entries;
    if (s.kind === 'directory' && this.previous.size) {
      // Merge with conversations from earlier backups that were not touched by this run.
      const ids = new Set(partEntries.map(e => e.id));
      partEntries = [...partEntries, ...[...this.previous.values()].filter(e => !ids.has(e.id))];
    }
    const searchDocs = [...this.search];
    if (s.kind === 'directory') { const have = new Set(searchDocs.map(x => x.id)); for (const [id, text] of this.previousSearch) if (!have.has(id) && partEntries.some(e => e.id === id)) searchDocs.push({ id, text }); }
    if (f.officialJson && this.officialCount) await s.writeBlob('data/conversations.json', new Blob([...this.official, '\n]\n'], { type: 'application/json' }), 'combined');
    if (f.rag && this.rag.length) await s.writeBlob('data/rag-chunks.jsonl', new Blob(this.rag), 'combined');
    if (f.csv && partEntries.length) {
      await this.write('data/conversations.csv', toDelimited(partEntries.map(conversationRow), CONVERSATION_COLUMNS), 'combined');
      if (this.msgCsv.length) await s.writeBlob('data/messages.csv', new Blob(['﻿' + MESSAGE_COLUMNS.join(',') + '\r\n', ...this.msgCsv]), 'combined');
    }
    if ((f.xlsx || f.sql) && partEntries.length) {
      const convRows = partEntries.map(conversationRow);
      if (f.xlsx) {
        const blob = await buildXlsx([
          { name: 'Conversations', columns: CONVERSATION_COLUMNS, rows: convRows.map(r => xlsxRow(CONVERSATION_COLUMNS.map(c => r[c]))), rowCount: convRows.length, widths: CONVERSATION_COLUMNS.map(c => (c === 'title' ? 48 : c === 'folder' ? 40 : 16)) },
          { name: 'Messages', columns: MESSAGE_COLUMNS, rows: this.xlsxMsgs, rowCount: this.xlsxMsgCount, widths: MESSAGE_COLUMNS.map(c => (c === 'text' ? 80 : c === 'conversation_title' ? 32 : 14)) },
        ], `ChatGPT archive — ${this.scope}`);
        await s.writeBlob('data/archive.xlsx', blob, 'combined');
      }
      if (f.sql) {
        await s.writeBlob('data/archive.sql', sqlScript({
          schema: [sqlCreate('conversations', CONVERSATION_COLUMNS, 'id'), sqlCreate('messages', MESSAGE_COLUMNS)],
          data: [sqlInserts('conversations', CONVERSATION_COLUMNS, convRows), ...this.sqlMsgs],
          indexes: ['CREATE INDEX IF NOT EXISTS "messages_conversation" ON "messages" ("conversation_id");\n', 'CREATE INDEX IF NOT EXISTS "messages_time" ON "messages" ("create_time");\n'],
        }), 'combined');
      }
    }
    const totals: Record<string, number> = { conversations: partEntries.length };
    for (const e of partEntries) for (const [k, v] of Object.entries(e.counts)) totals[k] = (totals[k] ?? 0) + (v ?? 0);
    const byStatus: Record<string, number> = {};
    for (const e of partEntries) byStatus[e.status] = (byStatus[e.status] ?? 0) + 1;
    for (const [k, v] of Object.entries(byStatus)) totals[`status:${k}`] = v;
    if (f.viewer) {
      const viewerEntries: ViewerEntry[] = partEntries.map(e => ({ ...e, html: f.html ? `${e.folder}/conversation.html` : null, md: f.markdown ? `${e.folder}/conversation.md` : null }));
      for (const vf of buildViewerFiles(viewerEntries, searchDocs.filter(x => partEntries.some(e => e.id === x.id)), { title: `ChatGPT archive — ${this.scope}`, generatedAt: nowIso(), totals })) await this.write(vf.path, vf.content, 'viewer');
    }
    await this.write('README.txt', readme(this.scope, partEntries.length, this.part, opts.last), 'doc');
    const { render, ...rest } = this.settings;
    const fileMap = new Map(s.kind === 'directory' ? this.previousFiles : []);
    for (const w of s.written) fileMap.set(w.path, { path: w.path, size: w.size, sha256: w.sha256 });
    fileMap.delete('manifest.json'); fileMap.delete('checksums.sha256');
    const files = [...fileMap.values()].sort((a, b) => a.path.localeCompare(b.path));
    const manifest: ArchiveManifest = {
      schema: 'clx.archive/1', exporter: { name: EXPORTER_NAME, version: EXPORTER_VERSION }, created_at: this.created, updated_at: nowIso(),
      scope: this.scope, part: s.kind === 'zip' ? this.part : null,
      settings: { ...rest, render: { ...render, messageFilter: undefined } },
      conversations: partEntries, totals,
      files,
      issues: this.issues,
    };
    // For directory targets keep file hashes from earlier runs too.
    await this.write('manifest.json', jsonStringify(manifest), 'manifest');
    const sums = files.map(w => `${w.sha256}  ${w.path}`).join('\n') + '\n';
    await this.write('checksums.sha256', sums, 'manifest');
    return manifest;
  }

  /** Directory targets: persist the manifest regularly so an interrupted run can resume cleanly. */
  async checkpoint(): Promise<void> {
    if (this.sink.kind !== 'directory') return;
    const merged = new Map(this.previous);
    for (const e of this.entries) merged.set(e.id, e);
    const fileMap = new Map(this.previousFiles);
    for (const w of this.sink.written) fileMap.set(w.path, { path: w.path, size: w.size, sha256: w.sha256 });
    const { render, ...rest } = this.settings;
    const m: ArchiveManifest = { schema: 'clx.archive/1', exporter: { name: EXPORTER_NAME, version: EXPORTER_VERSION }, created_at: this.created, updated_at: nowIso(), scope: this.scope, part: null, settings: { ...rest, render: { ...render, messageFilter: undefined } }, conversations: [...merged.values()], totals: { conversations: merged.size, checkpoint: 1 }, files: [...fileMap.values()], issues: this.issues };
    await this.write('manifest.json', jsonStringify(m), 'manifest');
  }

  /** Rotates to a new ZIP part (finalizing the current one). */
  async rotate(): Promise<void> {
    const manifest = await this.finalize({ last: false });
    const blob = (this.sink as any).finish() as Blob;
    await this.cb.onPart?.(blob, this.part, manifest);
    this.part++;
    this.sink = this.cb.newSink!();
    this.official = []; this.officialCount = 0; this.rag = []; this.msgCsv = []; this.search = [];
    this.xlsxMsgs = []; this.xlsxMsgCount = 0; this.xlsxFull = false; this.sqlMsgs = [];
    this.assetPaths.clear(); // parts are self-contained
  }
}

/** One row of conversations.csv / the Conversations sheet / the conversations table. */
function conversationRow(e: ManifestEntry): Record<string, unknown> {
  return { ...e.counts, ...e, models: e.models.join(' '), url: `https://chatgpt.com/c/${e.id}` };
}

/** Collapses a growing list of string parts into one Blob once it gets long. */
function spill(parts: BlobPart[]): BlobPart[] {
  return parts.length < 64 ? parts : [new Blob(parts)];
}

function readme(scope: string, count: number, part: number, last: boolean): string {
  return `ChatGPT archive — ${scope}
Exported ${nowIso()} by ${EXPORTER_NAME} ${EXPORTER_VERSION}
Conversations in this ${part > 1 || !last ? `part (${part})` : 'archive'}: ${count}

Open index.html in a browser to browse and search everything offline.

Layout
  index.html                     Offline viewer (search, filters, status)
  manifest.json                  Archive manifest: conversations, status, file hashes
  checksums.sha256               SHA-256 of every file (sha256sum -c checksums.sha256)
  data/                          Combined data: conversations.json (official export format),
                                 conversations.csv, messages.csv, rag-chunks.jsonl
  conversations/<folder>/
    conversation.md / .html      Readable transcript (active branch)
    conversation.json            Canonical normalized graph: every node, branch, research run,
                                 canvas, citation and file record (schema clx.conversation/1)
    completeness.json            Verification result and everything known to be missing
    messages.jsonl               One message per line (all branches)
    raw/                         Original API responses (credentials redacted), with provenance
    research/<id>/               Deep Research reports, activity, sources, raw retrievals
    canvas/                      Canvas documents and writing blocks
    files/ media/                Original uploaded and generated files

Nothing in this archive contains login tokens or cookies. Signed download URLs were redacted.
`;
}

// ------------------------------------------------------------------ one conversation

export interface ConversationResult { entry: ManifestEntry; conv: NormConversation | null; completeness: CompletenessReport | null }

export async function exportConversation(api: ChatGPTApi, session: ArchiveSession, meta: ConversationMeta, index: number, total: number, prefetched?: { item: any; record: any } | null): Promise<ConversationResult> {
  const st = session.settings;
  const cb = session.cb;
  const signal = cb.signal;
  const progress = (phase: ExportProgress['phase'], detail?: string, title?: string | null) => cb.onProgress?.({ phase, index, total, conversationId: meta.id, title: title ?? meta.title ?? null, detail, bytes: session.sink.bytesWritten() });

  progress('capture', 'Reading conversation…');
  const bundle: CaptureBundle = await captureConversation(api, meta.id, { representations: st.representations, signal, prefetchedBatch: prefetched ?? null, onProgress: (d: string) => progress('capture', d) });
  if (bundle.access !== 'ok' && !bundle.batch && !bundle.classic && !bundle.paged) {
    const status: CompletenessStatus = bundle.access === 'error' ? 'extraction-failed' : 'inaccessible';
    const entry: ManifestEntry = {
      id: meta.id, title: meta.title ?? null, folder: '', create_time: null, update_time: meta.update_time ?? null, captured_at: nowIso(), status,
      summary: bundle.issues.map(i => i.message).join('; ') || `Conversation ${bundle.access}`, project_id: null, project_name: meta.project_name ?? null, gizmo_id: null, is_archived: null, workspace_id: null, counts: {}, models: [],
      error: bundle.access, part: session.part,
    };
    session.entries.push(entry);
    session.addIssue({ severity: 'error', code: `conversation.${bundle.access}`, message: `${meta.title ?? meta.id}: ${entry.summary}`, scope: 'conversation', ref: meta.id });
    cb.onConversationDone?.(entry);
    return { entry, conv: null, completeness: null };
  }

  const representations = (['batch', 'classic', 'paged'] as const).map(k => ({
    kind: k, ok: !!(bundle as any)[k], node_count: k === 'paged' ? bundle.paged?.messages.length ?? null : (bundle as any)[k]?.mapping ? Object.keys((bundle as any)[k].mapping).length : null,
    raw_path: bundle.raws.find(r => r.kind === k)?.path ?? null,
  }));
  const normInput = {
    conversationId: meta.id, batch: bundle.batch, classic: bundle.classic, paged: bundle.paged ? { messages: bundle.paged.messages, top: bundle.paged.top, complete: bundle.paged.complete } : null,
    files: bundle.files, textdocs: bundle.textdocs, representations, captureIssues: bundle.issues, capturedAt: bundle.captured_at,
  };
  let conv = normalizeConversation(normInput);

  // ---- research ----
  let researchRaws: CaptureBundle['raws'] = [];
  if (conv.research.length) {
    progress('research', `Retrieving ${conv.research.length} Deep Research run(s)…`, conv.title);
    const r = await retrieveResearch(api, conv.research, { conversationId: meta.id, signal, useLibrary: st.research.library, useMcpState: st.research.mcpState, useTaskStream: st.research.taskStream, onProgress: d => progress('research', d, conv.title) });
    researchRaws = r.raws;
    conv = normalizeConversation({ ...normInput, research: conv.research });
  }

  const folder = session.folderFor(conv, meta.project_name);

  // ---- assets ----
  const assets = conv.assets.filter(a => a.status === 'pending');
  if (st.assets.download && assets.length) {
    let i = 0;
    for (const a of assets) {
      i++;
      if (a.category === 'research' && conv.research.some(r => r.library_file_id === a.library_file_id && r.representations.some(x => x.source === 'library-file' && x.ok))) {
        const run = conv.research.find(r => r.library_file_id === a.library_file_id)!;
        a.status = 'downloaded'; a.archive_path = `${folder}/${researchFolder(run)}/library-report.raw.json`;
        a.detected_mime = 'application/json'; a.status_detail = 'Deep Research report file, stored with the research run (signed links redacted)';
        continue;
      }
      progress('assets', `File ${i}/${assets.length}: ${a.name ?? a.server_id ?? a.sandbox_path ?? ''}`, conv.title);
      const bytes = await downloadAsset(api, a, { conversationId: meta.id, gizmoId: conv.gizmo_id, signal, maxBytes: st.assets.maxBytes });
      if (bytes && a.sha256) {
        const sub = assetFolder(a);
        const w = await session.writeAsset(folder, sub, assetFileName(a), bytes, a.sha256);
        a.archive_path = w.path;
        if (w.dedup) a.status_detail = `${a.status_detail ? a.status_detail + '; ' : ''}identical to an already archived file`;
      }
    }
  } else if (!st.assets.download) {
    for (const a of assets) { a.status = 'skipped'; a.status_detail = 'File download disabled in settings'; }
  }
  // File identity: references that resolved to byte-identical content are the same file.
  const bySha = new Map<string, AssetRecord[]>();
  for (const a of conv.assets) if (a.status === 'downloaded' && a.sha256) bySha.set(a.sha256, [...(bySha.get(a.sha256) ?? []), a]);
  for (const g of bySha.values()) if (g.length > 1) for (const a of g) a.same_content_as = g.filter(x => x !== a).map(x => x.id);
  linkSandboxCopies(conv.assets);
  conv.issues.push(...assetIssues(conv.assets));

  // ---- validate ----
  const completeness = validateConversation(conv, {
    requested: { batch: st.representations.batch, classic: st.representations.classic, paged: st.representations.paged, files: st.representations.files },
    pagedComplete: bundle.paged?.complete ?? null, assetsRequested: st.assets.download, researchRequested: true,
  });

  // ---- write ----
  progress('write', 'Writing files…', conv.title);
  const entry = await writeConversationOutputs(session, conv, completeness, folder, [...bundle.raws, ...researchRaws], meta.project_name ?? null);
  cb.onConversationDone?.(entry);
  return { entry, conv, completeness };
}

/** Writes every per-conversation output and registers the manifest entry. */
export async function writeConversationOutputs(session: ArchiveSession, conv: NormConversation, completeness: CompletenessReport, folder: string, raws: RawCapture[], projectName: string | null): Promise<ManifestEntry> {
  const st = session.settings;
  const f = st.formats;
  const root = '../../';
  const back = f.viewer ? `${root}index.html` : null;
  const render = { ...st.render, rootPrefix: root };
  if (f.markdown) await session.write(`${folder}/conversation.md`, renderConversationMarkdown(conv, render), 'markdown');
  if (f.html) await session.write(`${folder}/conversation.html`, renderConversationHtml(conv, { render, completeness, backLink: back }), 'html');
  if (f.txt) await session.write(`${folder}/conversation.txt`, renderPlainText(conv, render), 'text');
  if (f.docx) {
    const md = session.scrub(renderConversationMarkdown(conv, { ...render, frontmatter: false }), `${folder}/conversation.docx`);
    await session.sink.writeBlob(`${folder}/conversation.docx`, await buildDocx(md, { title: conv.title ?? 'Untitled conversation' }), 'docx');
  }
  if (f.allBranches && conv.branches.length > 1) {
    for (let b = 0; b < conv.branches.length; b++) {
      const name = `branch-${String(b + 1).padStart(2, '0')}${conv.branches[b].is_active ? '-active' : ''}`;
      const br = { ...render, rootPrefix: '../../../' };
      if (f.markdown) await session.write(`${folder}/branches/${name}.md`, renderConversationMarkdown(conv, br, b), 'markdown');
      if (f.html) await session.write(`${folder}/branches/${name}.html`, renderConversationHtml(conv, { render: br, branch: b, completeness, backLink: f.viewer ? '../../../index.html' : null }), 'html');
    }
  }
  if (f.researchSeparate) {
    for (const r of conv.research) {
      if (!r.report.markdown) continue;
      const rf = `${folder}/${researchFolder(r)}`;
      const rr = { ...render, rootPrefix: '../../../../' };
      await session.write(`${rf}/report.md`, renderResearchDocument(conv, r, rr), 'research');
      if (f.html) await session.write(`${rf}/report.html`, renderResearchHtmlDocument(conv, r, { render: rr, backLink: '../../conversation.html' }), 'research');
      await session.write(`${rf}/sources.json`, jsonStringify(r.sources), 'research');
      // The report exactly as ChatGPT stored it (citation markers included), for independent checks.
      await session.write(`${rf}/report.original.md`, r.report.markdown, 'research');
      // Any other retrieved version whose content differs from the kept one, verbatim.
      for (const v of reportVersions(r)) {
        if (v.text === r.report.markdown) continue;
        await session.write(`${rf}/report.${v.source}.md`, v.text, 'research');
      }
      if (r.consistency.length) await session.write(`${rf}/comparison.json`, jsonStringify(r.consistency), 'research');
      if (r.activity.length) await session.write(`${rf}/activity.json`, jsonStringify(r.activity), 'research');
      if (r.activity_reconciliation?.length) await session.write(`${rf}/activity-reconciliation.json`, jsonStringify(r.activity_reconciliation), 'research');
    }
  }
  if (f.canvasFiles && conv.canvases.length) {
    const names = new NameAllocator();
    for (const c of conv.canvases) {
      const base = names.allocate(slugify(c.title ?? c.id, 60));
      const latest = c.versions[c.versions.length - 1];
      await session.write(`${folder}/canvas/${base}${canvasExtension(c)}`, latest?.content ?? '', 'canvas');
      if (c.versions.length > 1) await session.write(`${folder}/canvas/${base}.versions.json`, jsonStringify(c), 'canvas');
    }
  }
  if (f.raw) {
    const provenance: unknown[] = [];
    for (const raw of raws) {
      const path = `${folder}/${raw.path}`;
      if (raw.json !== undefined) await session.write(path, jsonStringify(raw.json), 'raw');
      else if (raw.text !== undefined) await session.write(path, raw.text, 'raw');
      const { json, text, ...meta } = raw;
      provenance.push(meta);
    }
    await session.write(`${folder}/raw/provenance.json`, jsonStringify(provenance), 'raw');
  }
  // Every path the archive refers to must exist in it: raw responses, research files, downloads.
  const dangling: string[] = [];
  const present = async (full: string) => (await session.sink.exists(full)) || session.previousHas(full);
  for (const r of conv.representations) {
    if (!r.raw_path) continue;
    if (!f.raw) { r.note = 'raw response not saved (raw API responses are turned off in settings)'; r.raw_path = null; continue; }
    if (!(await present(`${folder}/${r.raw_path}`))) { dangling.push(`${folder}/${r.raw_path}`); r.note = 'raw file missing from the archive'; r.raw_path = null; }
  }
  for (const run of conv.research) for (const r of run.representations) {
    if (!r.raw_path) continue;
    if (!f.raw) { r.note = `${r.note ? r.note + '; ' : ''}raw response not saved (raw API responses are turned off in settings)`; r.raw_path = null; continue; }
    if (!(await present(`${folder}/${r.raw_path}`))) { dangling.push(`${folder}/${r.raw_path}`); r.raw_path = null; }
  }
  for (const a of conv.assets) {
    if (!a.archive_path || /^data:/.test(a.archive_path)) continue;
    if (!(await present(a.archive_path))) { dangling.push(a.archive_path); a.status_detail = `${a.status_detail ? a.status_detail + '; ' : ''}archived file missing`; a.archive_path = null; }
  }
  for (const a of conv.assets) {
    if (a.copy_of?.archive_path && !(await present(a.copy_of.archive_path))) { dangling.push(a.copy_of.archive_path); a.copy_of.archive_path = null; }
  }
  completeness.checks.push({ id: 'references', label: 'Every file referenced by the archive is present', result: dangling.length ? 'fail' : 'pass', detail: dangling.length ? `${dangling.length} missing: ${dangling.slice(0, 5).join(', ')}` : 'raw responses, research files and downloads all present' });
  if (dangling.length) {
    const iss = { severity: 'error' as const, code: 'archive.dangling_reference', message: `${dangling.length} referenced file(s) are missing from the archive`, scope: 'archive' as const, detail: dangling };
    conv.issues.push(iss);
    completeness.issues.push(iss);
    if (completeness.status === 'verified-complete') { completeness.status = 'verification-inconclusive'; completeness.summary = `${completeness.summary} However, ${dangling.length} referenced file(s) are missing from the archive.`; }
  }
  if (f.normalizedJson) await session.write(`${folder}/conversation.json`, jsonStringify(conv), 'json');
  if (f.jsonl) await session.write(`${folder}/messages.jsonl`, messagesJsonl(conv), 'jsonl');
  if (f.llmPack) await session.write(`${folder}/context-pack.md`, llmContextPack(conv), 'markdown');
  await session.write(`${folder}/completeness.json`, jsonStringify(completeness), 'completeness');

  const entry: ManifestEntry = {
    id: conv.id, title: conv.title, folder, create_time: conv.create_time, update_time: conv.update_time, captured_at: conv.captured_at,
    status: completeness.status, summary: completeness.summary, project_id: conv.project_id, project_name: projectName,
    gizmo_id: conv.gizmo_id, is_archived: conv.is_archived, workspace_id: conv.workspace_id, counts: completeness.counts,
    models: Object.keys(conv.stats.models), part: session.part,
  };
  (entry.counts as any).est_tokens = conv.stats.est_tokens;
  session.entries.push(entry);
  session.addCombined(conv, entry);
  return entry;
}

// ------------------------------------------------------------------ many conversations

export interface RunResult { manifest: ArchiveManifest; entries: ManifestEntry[]; skipped: number; failed: number; cancelled: boolean }

export async function exportMany(api: ChatGPTApi, session: ArchiveSession, items: ConversationMeta[]): Promise<RunResult> {
  const cb = session.cb;
  let skipped = 0, failed = 0, cancelled = false;
  cb.onProgress?.({ phase: 'prepare', index: 0, total: items.length, detail: 'Preparing…' });
  const todo: ConversationMeta[] = [];
  for (const it of items) {
    if (session.isUnchanged(it)) { session.keepPrevious(it.id); skipped++; } else todo.push(it);
  }
  const groups = chunk(todo, 10);
  let index = skipped;
  try {
    for (const g of groups) {
      if (cb.signal?.aborted) throw cb.signal.reason ?? new DOMException('Aborted', 'AbortError');
      let pre: Awaited<ReturnType<typeof prefetchBatch>> = { items: new Map(), record: null };
      if (session.settings.representations.batch && g.length > 1) {
        cb.onProgress?.({ phase: 'capture', index, total: items.length, detail: `Fetching ${g.length} conversations…` });
        try { pre = await prefetchBatch(api, g.map(x => x.id), cb.signal); } catch (e) { if (isAbortError(e)) throw e; }
      }
      for (const m of g) {
        index++;
        try {
          const it = pre.items.get(m.id);
          await exportConversation(api, session, m, index, items.length, it && pre.record ? { item: it, record: pre.record } : null);
        } catch (e) {
          if (isAbortError(e)) throw e;
          failed++;
          const entry: ManifestEntry = { id: m.id, title: m.title ?? null, folder: '', create_time: null, update_time: m.update_time ?? null, captured_at: nowIso(), status: 'extraction-failed', summary: errorMessage(e), project_id: null, project_name: m.project_name ?? null, gizmo_id: null, is_archived: null, workspace_id: null, counts: {}, models: [], error: errorMessage(e), part: session.part };
          session.entries.push(entry);
          session.addIssue({ severity: 'error', code: 'conversation.failed', message: `${m.title ?? m.id}: ${errorMessage(e)}`, scope: 'conversation', ref: m.id });
          cb.onConversationDone?.(entry);
        }
        if (session.shouldRotate()) await session.rotate();
        else if (index % 10 === 0) await session.checkpoint();
      }
    }
  } catch (e) {
    if (!isAbortError(e)) throw e;
    cancelled = true;
  }
  cb.onProgress?.({ phase: 'finalize', index, total: items.length, detail: 'Writing manifest and viewer…' });
  const manifest = await session.finalize({ last: true });
  return { manifest, entries: session.entries, skipped, failed, cancelled };
}
