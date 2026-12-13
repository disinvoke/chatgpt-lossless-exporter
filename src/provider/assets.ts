// Asset discovery and retrieval.
//
// Discovery walks every message's content AND metadata (all branches) for:
//   - asset pointers: sediment://file_…, file-service://file-…, any *asset_pointer key
//   - metadata.attachments[] (uploads, big pastes, library files)
//   - sandbox:/mnt/data/… links in text (code-interpreter outputs) – need message_id
//   - aggregate_result image outputs
//   - conversation Library files (/conversations/{id}/files)
// Every logical reference is kept; physical files are de-duplicated by SHA-256.
//
// Retrieval resolves a *fresh* signed URL right before each download (never cached), downloads
// the original bytes, sniffs them (catches HTML/JSON error bodies saved under binary names),
// hashes them, and records declared vs detected MIME.

import type { ChatGPTApi } from './api.ts';
import { HttpError, isAbortError } from './client.ts';
import type { AssetCategory, AssetRecord, Issue, NormNode } from '../model/types.ts';
import { sha256Hex } from '../shared/hash.ts';
import { sniffBytes, mimeConflicts, extForMime } from '../shared/sniff.ts';
import { isAllowedFetchUrl } from '../shared/hosts.ts';
import { errorMessage, safeFilename, splitExt } from '../shared/util.ts';

const POINTER_RE = /^(sediment|file-service|file|estuary):\/\/(.+)$/;
const SANDBOX_RE = /sandbox:(\/mnt\/data\/(?:[^\s()\]"'<>]|\([^()\s]*\))+)/g;

export function fileIdFromPointer(p: string | null | undefined): string | null {
  if (!p) return null;
  const m = p.match(POINTER_RE);
  if (m) return m[2].split(/[?#]/)[0];
  if (/^file[-_][A-Za-z0-9]+$/.test(p)) return p;
  return null;
}

interface Draft extends AssetRecord { _key: string }

class AssetCollector {
  private map = new Map<string, Draft>();
  add(key: string, init: Omit<AssetRecord, 'id' | 'references' | 'status'>, ref: AssetRecord['references'][number]): Draft {
    let a = this.map.get(key);
    if (!a) {
      a = { ...init, id: `asset_${this.map.size + 1}`, references: [], status: 'pending', _key: key } as Draft;
      this.map.set(key, a);
    } else {
      // enrich missing descriptors
      for (const k of ['name', 'declared_mime', 'declared_size', 'width', 'height', 'library_file_id', 'message_id'] as const) {
        if ((a as any)[k] == null && (init as any)[k] != null) (a as any)[k] = (init as any)[k];
      }
      if (a.category === 'image' && init.category !== 'image') a.category = init.category;
    }
    if (!a.references.some(r => r.node_id === ref.node_id && r.json_path === ref.json_path)) a.references.push(ref);
    return a;
  }
  list(): AssetRecord[] { return [...this.map.values()].map(({ _key, ...rest }) => rest); }
}

function categoryForPart(part: any, msg: any): AssetCategory {
  const md = part?.metadata ?? {};
  if (md.dalle || md.generation || md.gizmo || msg?.metadata?.image_gen_title || msg?.author?.name === 't2uay3k.sj1i4kz' || msg?.author?.name === 'dalle.text2im' || /image_gen/.test(msg?.author?.name ?? '')) return 'generated-image';
  if (msg?.author?.role === 'user') return 'upload';
  if (part?.content_type === 'audio_asset_pointer' || part?.audio_asset_pointer) return 'audio';
  if (/video/.test(part?.content_type ?? '')) return 'video';
  return 'image';
}

/** Discovers every asset referenced by the conversation (all branches). */
export function discoverAssets(nodes: Record<string, NormNode>, order: string[], files: any[] | null): AssetRecord[] {
  const c = new AssetCollector();
  for (const id of order) {
    const msg = nodes[id]?.message;
    if (!msg) continue;
    const md = msg.metadata ?? {};
    const parts: any[] = Array.isArray(msg.content?.parts) ? msg.content.parts : [];

    parts.forEach((p, i) => {
      if (!p || typeof p !== 'object') return;
      const ptrs: { ptr: string; path: string; cat: AssetCategory; part: any }[] = [];
      if (typeof p.asset_pointer === 'string') ptrs.push({ ptr: p.asset_pointer, path: `content.parts[${i}].asset_pointer`, cat: categoryForPart(p, msg), part: p });
      if (p.audio_asset_pointer?.asset_pointer) ptrs.push({ ptr: p.audio_asset_pointer.asset_pointer, path: `content.parts[${i}].audio_asset_pointer.asset_pointer`, cat: 'audio', part: p.audio_asset_pointer });
      if (p.video_container_asset_pointer?.asset_pointer) ptrs.push({ ptr: p.video_container_asset_pointer.asset_pointer, path: `content.parts[${i}].video_container_asset_pointer.asset_pointer`, cat: 'video', part: p.video_container_asset_pointer });
      (p.frames_asset_pointers ?? []).forEach((f: any, j: number) => { if (f?.asset_pointer) ptrs.push({ ptr: f.asset_pointer, path: `content.parts[${i}].frames_asset_pointers[${j}].asset_pointer`, cat: 'video', part: f }); });
      for (const x of ptrs) {
        const fid = fileIdFromPointer(x.ptr);
        const key = fid ?? x.ptr;
        c.add(key, {
          category: x.cat, server_id: fid, pointer: x.ptr, library_file_id: null, sandbox_path: null, message_id: msg.id,
          name: md.image_gen_title ? `${md.image_gen_title}` : null, declared_mime: x.part.mime_type ?? null, declared_size: x.part.size_bytes ?? null,
          width: x.part.width ?? null, height: x.part.height ?? null,
        }, { node_id: id, json_path: x.path, how: x.cat === 'generated-image' ? 'generated image' : 'content part' });
      }
    });

    (md.attachments ?? []).forEach((a: any, i: number) => {
      if (!a?.id) return;
      const isImg = /^image\//.test(a.mime_type ?? '');
      c.add(a.id, {
        category: msg.author?.role === 'user' ? (isImg ? 'upload' : 'attachment') : 'attachment', server_id: a.id, pointer: null,
        library_file_id: a.library_file_id ?? null, sandbox_path: null, message_id: msg.id, name: a.name ?? null,
        declared_mime: a.mime_type ?? null, declared_size: a.size ?? a.file_size_tokens ?? null, width: a.width ?? null, height: a.height ?? null,
      }, { node_id: id, json_path: `metadata.attachments[${i}]`, how: a.is_big_paste ? 'big paste attachment' : 'attachment' });
    });

    for (const [i, m] of (md.aggregate_result?.messages ?? []).entries()) {
      if (m?.message_type === 'image' && m.image_url) {
        const fid = fileIdFromPointer(m.image_url);
        c.add(fid ?? m.image_url, { category: 'sandbox', server_id: fid, pointer: m.image_url, library_file_id: null, sandbox_path: null, message_id: msg.id, name: null, declared_mime: null, declared_size: null, width: m.width ?? null, height: m.height ?? null },
          { node_id: id, json_path: `metadata.aggregate_result.messages[${i}].image_url`, how: 'code output image' });
      }
    }

    // sandbox links in any text part (assistant answers), plus code that writes to /mnt/data is ignored
    const texts: string[] = [];
    for (const p of parts) if (typeof p === 'string') texts.push(p);
    if (typeof msg.content?.text === 'string' && msg.author?.role === 'assistant' && msg.recipient === 'all') texts.push(msg.content.text);
    for (const t of texts) {
      for (const m of t.matchAll(SANDBOX_RE)) {
        let path = m[1];
        try { path = decodeURIComponent(path); } catch { /* keep raw */ }
        path = path.replace(/[.,;:]+$/, '');
        const key = `sandbox:${msg.id}:${path}`;
        c.add(key, { category: 'sandbox', server_id: null, pointer: `sandbox:${path}`, library_file_id: null, sandbox_path: path, message_id: msg.id, name: path.split('/').pop() ?? null, declared_mime: null, declared_size: null },
          { node_id: id, json_path: 'content.parts (sandbox link)', how: 'code interpreter file link' });
      }
    }

    // citation-only file references are recorded but not downloaded (not real assets)
    for (const [i, cr] of (md.content_references ?? []).entries()) {
      if (cr?.type === 'file' && cr.id) {
        c.add(`cite:${cr.id}`, { category: 'citation-file', server_id: cr.id, pointer: null, library_file_id: null, sandbox_path: null, message_id: msg.id, name: cr.name ?? null, declared_mime: null, declared_size: null },
          { node_id: id, json_path: `metadata.content_references[${i}]`, how: 'file citation' });
      }
    }
  }

  for (const [i, f] of (files ?? []).entries()) {
    if (!f) continue;
    const isDR = f.library_artifact_type === 'deep_research_report';
    const key = f.file_id ?? f.id;
    const cat: AssetCategory = isDR ? 'research' : f.library_artifact_type === 'writing_block' ? 'canvas' : f.library_file_category === 'audio' ? 'audio' : f.library_file_category === 'video' ? 'video' : f.library_file_category === 'image' ? 'image' : 'library';
    c.add(key, {
      category: cat, server_id: f.file_id ?? null, pointer: null, library_file_id: f.id ?? null, sandbox_path: null, message_id: f.origination_message_id ?? null,
      name: f.file_name ?? null, declared_mime: f.mime_type ?? null, declared_size: f.file_size_bytes ?? null,
    }, { node_id: f.origination_message_id && nodes[f.origination_message_id] ? f.origination_message_id : null, json_path: `files.items[${i}]`, how: `library file (${f.library_artifact_type ?? f.library_file_category ?? 'file'})` });
  }

  const list = c.list();
  for (const a of list) if (a.category === 'citation-file') { a.status = 'not-downloadable'; a.status_detail = 'File citation reference (search result inside an uploaded file), not a downloadable asset'; }
  return list;
}

// ------------------------------------------------------------------ retrieval

export interface DownloadedAsset { bytes: Uint8Array; record: AssetRecord }

export interface AssetFetchOptions {
  conversationId: string;
  gizmoId?: string | null;
  signal?: AbortSignal;
  maxBytes?: number;
}

interface Resolved { url: string; via: string; name?: string | null; mime?: string | null; size?: number | null; sameOriginAuth: boolean }

async function resolveDownload(api: ChatGPTApi, a: AssetRecord, o: AssetFetchOptions): Promise<Resolved | { error: AssetRecord['status']; detail: string }> {
  const errs: string[] = [];
  const tryEnvelope = (via: string, data: any, status: number): Resolved | null => {
    if (status === 200 && data && data.status !== 'error' && (data.download_url || data.content_url || data.url)) {
      const url = data.download_url ?? data.content_url ?? data.url;
      return { url, via, name: data.file_name ?? null, mime: data.mime_type ?? null, size: data.file_size_bytes ?? data.size ?? null, sameOriginAuth: false };
    }
    errs.push(`${via}: HTTP ${status}${data?.error_code ? ` ${data.error_code}` : ''}${data?.detail ? ` ${typeof data.detail === 'string' ? data.detail : data.detail?.code ?? ''}` : ''}`);
    return null;
  };
  // 1. sandbox file (needs message id)
  if (a.sandbox_path && a.message_id) {
    const f = await api.interpreterDownload(o.conversationId, a.message_id, a.sandbox_path, { signal: o.signal });
    const r = tryEnvelope('interpreter/download', f.data, f.status);
    if (r) return r;
  }
  // 2. library file (versioned, owned by the user)
  if (a.library_file_id) {
    const f = await api.libraryDownloadUrl(a.library_file_id, { signal: o.signal });
    const r = tryEnvelope('files/library/download_url', f.data, f.status);
    if (r) return r;
  }
  // 3. classic file download (conversation-scoped, then project-scoped, then bare)
  if (a.server_id) {
    const attempts: [string, { conversationId?: string; gizmoId?: string }][] = [['files/download?conversation_id', { conversationId: o.conversationId }]];
    if (o.gizmoId) attempts.push(['files/download?gizmo_id', { gizmoId: o.gizmoId }]);
    attempts.push(['files/download', {}]);
    for (const [via, ctx] of attempts) {
      const f = await api.fileDownload(a.server_id, ctx, { signal: o.signal });
      const r = tryEnvelope(via, f.data, f.status);
      if (r) return r;
      if (f.status === 403 && via.endsWith('conversation_id')) continue;
    }
    // 4. attachment-specific endpoint
    const att = await api.attachmentDownload(o.conversationId, a.server_id, { signal: o.signal });
    const r = tryEnvelope('conversation/attachment/download', att.data, att.status);
    if (r) return r;
  }
  if (a.pointer && /^https?:\/\//.test(a.pointer)) return { url: a.pointer, via: 'direct-url', sameOriginAuth: false };
  const detail = errs.join('; ') || 'No resolvable identifier';
  const status: AssetRecord['status'] = /expired|ace_pod_expired|410/.test(detail) ? 'expired' : /403/.test(detail) ? 'forbidden' : /404|not_found/.test(detail) ? 'unavailable' : 'error';
  return { error: status, detail };
}

/**
 * Downloads one asset. Returns bytes on success; always updates the record's status fields.
 * Caller is responsible for writing bytes and setting archive_path.
 */
export async function downloadAsset(api: ChatGPTApi, a: AssetRecord, o: AssetFetchOptions): Promise<Uint8Array | null> {
  if (a.status === 'not-downloadable' || a.status === 'skipped') return null;
  a.attempts = (a.attempts ?? 0) + 1;
  try {
    const res = await resolveDownload(api, a, o);
    if ('error' in res) { a.status = res.error; a.status_detail = res.detail; return null; }
    a.resolved_via = res.via;
    if (!a.name && res.name) a.name = res.name;
    if (!a.declared_mime && res.mime) a.declared_mime = res.mime;
    if (a.declared_size == null && res.size != null) a.declared_size = res.size;
    const url = new URL(res.url, api.client.origin).toString();
    const same = new URL(url).origin === api.client.origin;
    if (!same && !isAllowedFetchUrl(url)) {
      // Pointers come from message data; only OpenAI's own file hosts are ever contacted.
      a.status = 'not-downloadable';
      a.status_detail = `Links to ${new URL(url).host}, which is not a ChatGPT file host; not fetched (the link is kept)`;
      return null;
    }
    // estuary URLs are signed; same-origin cookies are harmless, Authorization is not needed.
    const b = await api.client.bytes(url, { signal: o.signal, noAuth: !same, credentials: same ? 'include' : 'omit' });
    const bytes = b.data;
    if (o.maxBytes && bytes.byteLength > o.maxBytes) { a.status = 'skipped'; a.status_detail = `Exceeds size limit (${bytes.byteLength} bytes)`; return null; }
    const sniff = sniffBytes(bytes);
    a.detected_mime = sniff.mime;
    a.size = bytes.byteLength;
    a.mime_conflict = mimeConflicts(a.declared_mime ?? b.contentType, sniff);
    if (sniff.suspectErrorPage && !/html|json/.test(a.declared_mime ?? '') && !/\.(html?|json)$/i.test(a.name ?? '')) {
      a.status = 'error';
      a.status_detail = `Server returned ${sniff.mime} (${sniff.note}) instead of the file; not saved as the original`;
      return null;
    }
    if (a.declared_size != null && a.declared_size > 0 && bytes.byteLength !== a.declared_size && a.category !== 'research') {
      a.status_detail = `Size differs from declared (${bytes.byteLength} vs ${a.declared_size})`;
    }
    a.sha256 = await sha256Hex(bytes);
    a.status = 'downloaded';
    return bytes;
  } catch (e) {
    if (isAbortError(e)) throw e;
    a.status = e instanceof HttpError ? (e.status === 403 ? 'forbidden' : e.status === 404 ? 'unavailable' : e.status === 410 ? 'expired' : 'error') : 'error';
    a.status_detail = errorMessage(e);
    return null;
  }
}

/** Archive-relative filename for an asset (content-addressed folder keeps names unique). */
export function assetFileName(a: AssetRecord): string {
  const base = a.name ?? a.sandbox_path?.split('/').pop() ?? a.server_id ?? a.id;
  let name = safeFilename(base, { maxBytes: 100, fallback: a.id });
  const [, ext] = splitExt(name);
  const want = extForMime(a.detected_mime) || extForMime(a.declared_mime);
  if (!ext && want) name += want;
  return name;
}

export function assetFolder(a: AssetRecord): string {
  switch (a.category) {
    case 'upload': case 'attachment': return 'files/uploads';
    case 'generated-image': return 'media/generated';
    case 'image': return 'media/images';
    case 'sandbox': return 'files/sandbox';
    case 'research': return 'files/research';
    case 'canvas': return 'files/canvas';
    case 'audio': return 'media/audio';
    case 'video': return 'media/video';
    case 'library': return 'files/library';
    case 'project': return 'files/project';
    case 'gpt-knowledge': return 'files/gpt-knowledge';
    default: return 'files/other';
  }
}

/**
 * Links sandbox copies (…/mnt/data/<name>, e.g. from container.open_image) whose own download failed
 * to the archived file they copy. Accepted only when exactly one downloaded file has the same name and
 * its byte length equals the copy's declared size; otherwise the record stays plainly unavailable.
 */
export function linkSandboxCopies(assets: AssetRecord[]): number {
  let linked = 0;
  for (const a of assets) {
    if (a.status === 'downloaded' || a.status === 'pending' || a.status === 'skipped' || a.declared_size == null) continue;
    const path = a.sandbox_path ?? a.name ?? '';
    const m = /\/mnt\/data\/([^/]+)$/.exec(path);
    if (!m) continue;
    const base = m[1];
    const hits = assets.filter(b => b !== a && b.status === 'downloaded' && b.sha256 && (b.name === base || b.name?.split('/').pop() === base) && b.size === a.declared_size);
    const shas = new Set(hits.map(h => h.sha256));
    if (!hits.length || shas.size !== 1) continue;
    const src = hits[0];
    a.copy_of = { asset_id: src.id, archive_path: src.archive_path ?? null, basis: `same file name (${base}) and byte size (${a.declared_size}) as the archived ${src.category} ${src.id}` };
    linked++;
  }
  return linked;
}

export function assetIssues(assets: AssetRecord[]): Issue[] {
  const out: Issue[] = [];
  for (const a of assets) {
    if (a.copy_of) {
      out.push({ severity: 'info', code: 'asset.sandbox_copy', message: `${a.name ?? a.id}: the code sandbox's copy could not be downloaded (${a.status}${a.status_detail ? ` – ${a.status_detail}` : ''}); the file itself is archived as ${a.copy_of.asset_id} (${a.copy_of.basis})`, scope: 'asset', ref: a.id });
      continue;
    }
    if (a.status === 'downloaded' || a.status === 'not-downloadable' || a.status === 'pending') {
      if (a.mime_conflict) out.push({ severity: 'warning', code: 'asset.mime_conflict', message: `Declared type ${a.declared_mime} but content is ${a.detected_mime} (${a.name ?? a.id})`, scope: 'asset', ref: a.id });
      continue;
    }
    const sev = a.status === 'skipped' ? 'info' : 'warning';
    out.push({ severity: sev, code: `asset.${a.status}`, message: `${a.name ?? a.server_id ?? a.id}: ${a.status}${a.status_detail ? ` – ${a.status_detail}` : ''}`, scope: 'asset', ref: a.id });
  }
  return out;
}
