// Import & repair: official ChatGPT data exports (conversations.json [+ files], ZIP or JSON) and
// pionxzh/chatgpt-exporter JSON. Builds the same lossless archive as a live export, without
// contacting ChatGPT. Graph problems (missing parents, cycles, orphans) are repaired and recorded.

import { listZip, readZipEntry, type ZipEntryInfo } from '../archive/zip.ts';
import { normalizeConversation } from '../model/normalize.ts';
import { validateConversation } from '../validate/completeness.ts';
import { assetFileName, assetFolder, assetIssues } from '../provider/assets.ts';
import { sniffBytes, mimeConflicts } from '../shared/sniff.ts';
import { sha256Hex } from '../shared/hash.ts';
import { redactJson } from '../shared/redact.ts';
import { errorMessage, nowIso } from '../shared/util.ts';
import { writeConversationOutputs, type ArchiveSession, type ManifestEntry } from './exporter.ts';
import type { RawCapture } from '../model/types.ts';

export interface ImportProgress { index: number; total: number; title?: string | null; detail?: string }

function looksLikeConversation(o: any): boolean {
  return !!o && typeof o === 'object' && !Array.isArray(o) && o.mapping && typeof o.mapping === 'object';
}

/** Extracts conversation objects from any parsed JSON shape we know. */
export function conversationsFromJson(v: any): any[] {
  if (Array.isArray(v)) return v.flatMap(x => (looksLikeConversation(x) ? [x] : conversationsFromJson(x?.conversation ?? x?.data ?? null)));
  if (looksLikeConversation(v)) return [v];
  if (v && typeof v === 'object') {
    for (const k of ['conversations', 'items', 'data', 'conversation']) if (v[k]) { const r = conversationsFromJson(v[k]); if (r.length) return r; }
  }
  return [];
}

export interface ImportSource { conversations: any[]; files: Map<string, () => Promise<Uint8Array>>; names: string[] }

export async function readImportSource(file: Blob, name: string): Promise<ImportSource> {
  const head = new Uint8Array(await file.slice(0, 4).arrayBuffer());
  const files = new Map<string, () => Promise<Uint8Array>>();
  if (head[0] === 0x50 && head[1] === 0x4b) {
    const entries = await listZip(file);
    const convs: any[] = [];
    for (const e of entries) {
      if (e.name.endsWith('/')) continue;
      if (/\.json$/i.test(e.name) && e.usize < 1_500_000_000) {
        const base = e.name.split('/').pop()!;
        if (/^(conversations?(-\d+)?|.*chatgpt.*|[0-9a-f-]{36}|.*)\.json$/i.test(base)) {
          try {
            const parsed = JSON.parse(new TextDecoder().decode(await readZipEntry(file, e)));
            const found = conversationsFromJson(parsed);
            if (found.length) { convs.push(...found); continue; }
          } catch { /* not JSON we understand; keep as file */ }
        }
      }
      files.set(e.name, () => readZipEntry(file, e as ZipEntryInfo));
    }
    return { conversations: convs, files, names: [...files.keys()] };
  }
  const text = await file.text();
  const parsed = JSON.parse(text);
  return { conversations: conversationsFromJson(parsed), files, names: [name] };
}

export async function importConversations(src: ImportSource, session: ArchiveSession, onProgress?: (p: ImportProgress) => void, signal?: AbortSignal): Promise<{ entries: ManifestEntry[]; issues: string[] }> {
  const issues: string[] = [];
  const entries: ManifestEntry[] = [];
  const seen = new Set<string>();
  const fileNames = [...src.files.keys()];
  let i = 0;
  for (const c of src.conversations) {
    i++;
    if (signal?.aborted) break;
    const id = String(c.conversation_id ?? c.id ?? `imported-${i}`);
    if (seen.has(id)) { issues.push(`Duplicate conversation ${id} in the import; kept the first copy.`); continue; }
    seen.add(id);
    onProgress?.({ index: i, total: src.conversations.length, title: c.title ?? null, detail: 'Rebuilding conversation graph…' });
    try {
      const red = redactJson(c);
      const conv = normalizeConversation({ conversationId: id, imported: red.value, representations: [{ kind: 'import', ok: true, node_count: Object.keys(c.mapping ?? {}).length, raw_path: 'raw/import.json' }], capturedAt: nowIso() });
      const folder = session.folderFor(conv);
      // Attach files bundled in the export (official exports name them file-<id>-<name>).
      for (const a of conv.assets) {
        if (a.status !== 'pending') continue;
        const key = a.server_id ?? a.library_file_id;
        const hit = key ? fileNames.find(n => n.includes(key) || n.includes(key.replace(/^file[-_]/, ''))) : undefined;
        if (!hit) { a.status = 'unavailable'; a.status_detail = 'Not included in the imported export'; continue; }
        const bytes = await src.files.get(hit)!();
        const sn = sniffBytes(bytes);
        a.detected_mime = sn.mime;
        a.size = bytes.byteLength;
        a.mime_conflict = mimeConflicts(a.declared_mime, sn);
        a.sha256 = await sha256Hex(bytes);
        a.name = a.name ?? hit.split('/').pop() ?? null;
        a.resolved_via = `import:${hit}`;
        a.status = 'downloaded';
        const w = await session.writeAsset(folder, assetFolder(a), assetFileName(a), bytes, a.sha256);
        a.archive_path = w.path;
      }
      conv.issues.push(...assetIssues(conv.assets));
      const completeness = validateConversation(conv, { requested: { batch: false, classic: false, paged: false, files: false }, pagedComplete: null, assetsRequested: true, researchRequested: false });
      completeness.known_limitations.unshift('Imported from an existing export file: only data contained in that file is available. Run a live export for supplemental data (Deep Research activity, Library files, current file downloads).');
      const raw: RawCapture = { path: 'raw/import.json', kind: 'other', description: 'Conversation object from the imported export file (credentials redacted)', captured_at: nowIso(), status: null, requests: [], json: red.value, redactions: red.redactions };
      const entry = await writeConversationOutputs(session, conv, completeness, folder, [raw], null);
      entries.push(entry);
    } catch (e) {
      issues.push(`${c.title ?? id}: ${errorMessage(e)}`);
    }
  }
  return { entries, issues };
}
