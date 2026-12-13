// Archive sinks: where exported files are written.
//   ZipSink        – one ZIP (Blob-backed) delivered as a download at the end.
//   DirectorySink  – a user-chosen folder via the File System Access API (incremental backups).
//   MemorySink     – tests.
// Every write is recorded (path, size, sha256) for the manifest and checksums file.

import { ZipWriter } from './zip.ts';
import { sha256Hex, toBytes, Sha256 } from '../shared/hash.ts';
import { safeArchivePath } from '../shared/util.ts';

export interface WrittenFile { path: string; size: number; sha256: string; kind?: string }

export interface ArchiveSink {
  readonly kind: 'zip' | 'directory' | 'memory';
  write(path: string, data: string | Uint8Array, kind?: string): Promise<WrittenFile>;
  /** Streams a large Blob (combined files) without holding it in the JS heap. */
  writeBlob(path: string, blob: Blob, kind?: string): Promise<WrittenFile>;
  exists(path: string): Promise<boolean>;
  read?(path: string): Promise<Uint8Array | null>;
  /** Files written during this session. */
  readonly written: WrittenFile[];
  bytesWritten(): number;
}

const enc = new TextEncoder();

abstract class BaseSink implements ArchiveSink {
  abstract readonly kind: ArchiveSink['kind'];
  readonly written: WrittenFile[] = [];
  protected total = 0;
  bytesWritten() { return this.total; }
  protected abstract put(path: string, bytes: Uint8Array): Promise<void>;
  abstract exists(path: string): Promise<boolean>;
  protected abstract putBlob(path: string, blob: Blob): Promise<string>;
  async writeBlob(path: string, blob: Blob, kind?: string): Promise<WrittenFile> {
    const p = safeArchivePath(path);
    const sha256 = await this.putBlob(p, blob);
    const w = { path: p, size: blob.size, sha256, kind };
    this.written.push(w);
    this.total += blob.size;
    return w;
  }
  async write(path: string, data: string | Uint8Array, kind?: string): Promise<WrittenFile> {
    const p = safeArchivePath(path);
    const bytes = typeof data === 'string' ? enc.encode(data) : data;
    const sha256 = await sha256Hex(bytes);
    await this.put(p, bytes);
    const w = { path: p, size: bytes.byteLength, sha256, kind };
    this.written.push(w);
    this.total += bytes.byteLength;
    return w;
  }
}

export class ZipSink extends BaseSink {
  readonly kind = 'zip' as const;
  readonly zip = new ZipWriter();
  private paths = new Set<string>();
  protected async put(path: string, bytes: Uint8Array) {
    await this.zip.add(path, bytes);
    this.paths.add(path.toLowerCase());
  }
  protected async putBlob(path: string, blob: Blob) {
    const r = await this.zip.addBlob(path, blob);
    this.paths.add(path.toLowerCase());
    return r.sha256;
  }
  async exists(path: string) { return this.paths.has(safeArchivePath(path).toLowerCase()); }
  /** Compressed bytes in the ZIP so far, so parts come out close to the configured part size. */
  override bytesWritten() { return this.zip.size; }
  finish(): Blob { return this.zip.finish(); }
}

export class MemorySink extends BaseSink {
  readonly kind = 'memory' as const;
  readonly files = new Map<string, Uint8Array>();
  protected async put(path: string, bytes: Uint8Array) { this.files.set(path, bytes); }
  protected async putBlob(path: string, blob: Blob) {
    const b = new Uint8Array(await blob.arrayBuffer());
    this.files.set(path, b);
    return new Sha256().update(b).digestHex();
  }
  async exists(path: string) { return this.files.has(safeArchivePath(path)); }
  async read(path: string) { return this.files.get(safeArchivePath(path)) ?? null; }
  text(path: string): string | null { const b = this.files.get(path); return b ? new TextDecoder().decode(b) : null; }
}

/** Minimal structural type for FileSystemDirectoryHandle (avoids depending on lib.dom FS typings). */
export interface DirHandle {
  name: string;
  getDirectoryHandle(name: string, opts?: { create?: boolean }): Promise<DirHandle>;
  getFileHandle(name: string, opts?: { create?: boolean }): Promise<{ createWritable(): Promise<{ write(d: any): Promise<void>; close(): Promise<void>; abort?(): Promise<void> }>; getFile(): Promise<File> }>;
  removeEntry?(name: string, opts?: { recursive?: boolean }): Promise<void>;
  queryPermission?(o: { mode: 'readwrite' | 'read' }): Promise<PermissionState>;
  requestPermission?(o: { mode: 'readwrite' | 'read' }): Promise<PermissionState>;
  entries?(): AsyncIterable<[string, any]>;
}

export class DirectorySink extends BaseSink {
  readonly kind = 'directory' as const;
  private dirCache = new Map<string, Promise<DirHandle>>();
  readonly root: DirHandle;
  constructor(root: DirHandle) { super(); this.root = root; }

  private dir(path: string, create: boolean): Promise<DirHandle> {
    if (!path) return Promise.resolve(this.root);
    const key = `${create ? 'c' : 'r'}:${path}`;
    let p = this.dirCache.get(key);
    if (!p) {
      p = (async () => {
        let d = this.root;
        for (const seg of path.split('/')) d = await d.getDirectoryHandle(seg, { create });
        return d;
      })();
      p.catch(() => this.dirCache.delete(key));
      this.dirCache.set(key, p);
    }
    return p;
  }

  protected async put(path: string, bytes: Uint8Array) {
    const i = path.lastIndexOf('/');
    const d = await this.dir(i < 0 ? '' : path.slice(0, i), true);
    const fh = await d.getFileHandle(i < 0 ? path : path.slice(i + 1), { create: true });
    // createWritable writes to a swap file and atomically replaces the target on close().
    const w = await fh.createWritable();
    try { await w.write(toBytes(bytes)); await w.close(); }
    catch (e) { await w.abort?.().catch(() => {}); throw e; }
  }

  protected async putBlob(path: string, blob: Blob): Promise<string> {
    const i = path.lastIndexOf('/');
    const d = await this.dir(i < 0 ? '' : path.slice(0, i), true);
    const fh = await d.getFileHandle(i < 0 ? path : path.slice(i + 1), { create: true });
    const w = await fh.createWritable();
    const sha = new Sha256();
    try {
      const reader = blob.stream().getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        sha.update(value);
        await w.write(toBytes(value));
      }
      await w.close();
    } catch (e) { await w.abort?.().catch(() => {}); throw e; }
    return sha.digestHex();
  }

  async exists(path: string): Promise<boolean> {
    try {
      const p = safeArchivePath(path);
      const i = p.lastIndexOf('/');
      const d = await this.dir(i < 0 ? '' : p.slice(0, i), false);
      await d.getFileHandle(i < 0 ? p : p.slice(i + 1));
      return true;
    } catch { return false; }
  }

  async read(path: string): Promise<Uint8Array | null> {
    try {
      const p = safeArchivePath(path);
      const i = p.lastIndexOf('/');
      const d = await this.dir(i < 0 ? '' : p.slice(0, i), false);
      const fh = await d.getFileHandle(i < 0 ? p : p.slice(i + 1));
      return new Uint8Array(await (await fh.getFile()).arrayBuffer());
    } catch { return null; }
  }

  async readText(path: string): Promise<string | null> {
    const b = await this.read(path);
    return b ? new TextDecoder().decode(b) : null;
  }
}
