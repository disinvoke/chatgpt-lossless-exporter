// Streaming ZIP writer (ZIP64-capable, UTF-8 names, deflate via CompressionStream or store).
// Output is accumulated as Blob parts so large archives are held by the browser's blob store
// (disk-backed) instead of the JS heap. Also used by Node tests (Blob/CompressionStream exist there).

import { crc32, toBytes, Sha256 } from '../shared/hash.ts';
import { safeArchivePath } from '../shared/util.ts';

const enc = new TextEncoder();
const U32 = 0xffffffff;

interface Entry { name: Uint8Array; crc: number; csize: number; usize: number; offset: number; method: number; time: number; date: number; isDir: boolean }

function dosDateTime(d: Date): { time: number; date: number } {
  const year = Math.max(1980, d.getFullYear());
  return {
    time: (d.getHours() << 11) | (d.getMinutes() << 5) | Math.floor(d.getSeconds() / 2),
    date: ((year - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate(),
  };
}

const NO_COMPRESS = /\.(png|jpe?g|gif|webp|heic|avif|mp3|mp4|m4a|mov|webm|ogg|flac|zip|gz|7z|rar|docx|xlsx|pptx|pdf|woff2?|wav)$/i;

export interface ZipAddOptions { compress?: boolean; date?: Date }

export async function deflateRaw(data: Uint8Array): Promise<Uint8Array> {
  const cs = new CompressionStream('deflate-raw');
  const stream = new Blob([toBytes(data)]).stream().pipeThrough(cs);
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

export class ZipWriter {
  private parts: Blob[] = [];
  private offset = 0;
  private entries: Entry[] = [];
  private names = new Set<string>();
  private finished = false;
  /** Called with total bytes written so far. */
  onProgress?: (bytes: number) => void;

  get size(): number { return this.offset; }
  get count(): number { return this.entries.length; }
  has(path: string): boolean { return this.names.has(safeArchivePath(path).toLowerCase()); }

  private push(b: Uint8Array) {
    this.parts.push(new Blob([toBytes(b)]));
    this.offset += b.byteLength;
  }

  async add(path: string, data: string | Uint8Array, opts: ZipAddOptions = {}): Promise<void> {
    if (this.finished) throw new Error('ZIP already finalized');
    const clean = safeArchivePath(path);
    const key = clean.toLowerCase();
    if (this.names.has(key)) throw new Error(`Duplicate archive path: ${clean}`);
    this.names.add(key);
    const bytes = typeof data === 'string' ? enc.encode(data) : data;
    const crc = crc32(bytes);
    const wantCompress = opts.compress ?? (!NO_COMPRESS.test(clean) && bytes.byteLength > 64);
    let payload = bytes;
    let method = 0;
    if (wantCompress) {
      const c = await deflateRaw(bytes);
      if (c.byteLength < bytes.byteLength) { payload = c; method = 8; }
    }
    const name = enc.encode(clean);
    const { time, date } = dosDateTime(opts.date ?? new Date());
    const offset = this.offset;
    const zip64 = bytes.byteLength >= U32 || payload.byteLength >= U32 || offset >= U32;
    const extra = zip64 ? zip64Extra(bytes.byteLength, payload.byteLength, null) : new Uint8Array(0);
    const h = new DataView(new ArrayBuffer(30));
    h.setUint32(0, 0x04034b50, true);
    h.setUint16(4, zip64 ? 45 : 20, true);
    h.setUint16(6, 0x0800, true); // UTF-8
    h.setUint16(8, method, true);
    h.setUint16(10, time, true);
    h.setUint16(12, date, true);
    h.setUint32(14, crc, true);
    h.setUint32(18, zip64 ? U32 : payload.byteLength, true);
    h.setUint32(22, zip64 ? U32 : bytes.byteLength, true);
    h.setUint16(26, name.byteLength, true);
    h.setUint16(28, extra.byteLength, true);
    this.push(new Uint8Array(h.buffer));
    this.push(name);
    if (extra.byteLength) this.push(extra);
    this.push(payload);
    this.entries.push({ name, crc, csize: payload.byteLength, usize: bytes.byteLength, offset, method, time, date, isDir: false });
    this.onProgress?.(this.offset);
  }

  /**
   * Adds a (possibly very large) Blob without materializing it in memory: the blob is streamed
   * through CRC-32, SHA-256 and deflate; compressed chunks are kept as Blob parts.
   * Returns the SHA-256 of the uncompressed content.
   */
  async addBlob(path: string, blob: Blob, opts: ZipAddOptions = {}): Promise<{ sha256: string; size: number }> {
    if (this.finished) throw new Error('ZIP already finalized');
    const clean = safeArchivePath(path);
    const key = clean.toLowerCase();
    if (this.names.has(key)) throw new Error(`Duplicate archive path: ${clean}`);
    this.names.add(key);
    const compress = opts.compress ?? !NO_COMPRESS.test(clean);
    let crc = 0;
    let usize = 0;
    const sha = new Sha256();
    const tap = new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, ctl) { crc = crc32(chunk, crc); usize += chunk.byteLength; sha.update(chunk); ctl.enqueue(chunk); },
    });
    let stream: ReadableStream<Uint8Array> = blob.stream().pipeThrough(tap);
    if (compress) stream = stream.pipeThrough(new CompressionStream('deflate-raw') as unknown as TransformStream<Uint8Array, Uint8Array>);
    const chunks: Blob[] = [];
    let csize = 0;
    const reader = stream.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(new Blob([toBytes(value)]));
      csize += value.byteLength;
    }
    const method = compress ? 8 : 0;
    const name = enc.encode(clean);
    const { time, date } = dosDateTime(opts.date ?? new Date());
    const offset = this.offset;
    const zip64 = usize >= U32 || csize >= U32 || offset >= U32;
    const extra = zip64 ? zip64Extra(usize, csize, null) : new Uint8Array(0);
    const h = new DataView(new ArrayBuffer(30));
    h.setUint32(0, 0x04034b50, true);
    h.setUint16(4, zip64 ? 45 : 20, true);
    h.setUint16(6, 0x0800, true);
    h.setUint16(8, method, true);
    h.setUint16(10, time, true);
    h.setUint16(12, date, true);
    h.setUint32(14, crc, true);
    h.setUint32(18, zip64 ? U32 : csize, true);
    h.setUint32(22, zip64 ? U32 : usize, true);
    h.setUint16(26, name.byteLength, true);
    h.setUint16(28, extra.byteLength, true);
    this.push(new Uint8Array(h.buffer));
    this.push(name);
    if (extra.byteLength) this.push(extra);
    for (const c of chunks) this.parts.push(c);
    this.offset += csize;
    this.entries.push({ name, crc, csize, usize, offset, method, time, date, isDir: false });
    this.onProgress?.(this.offset);
    return { sha256: sha.digestHex(), size: usize };
  }

  /** Finalizes and returns the archive as a Blob. */
  finish(): Blob {
    if (this.finished) throw new Error('ZIP already finalized');
    this.finished = true;
    const cdStart = this.offset;
    for (const e of this.entries) {
      const needZip64 = e.usize >= U32 || e.csize >= U32 || e.offset >= U32;
      const extra = needZip64 ? zip64Extra(e.usize, e.csize, e.offset) : new Uint8Array(0);
      const h = new DataView(new ArrayBuffer(46));
      h.setUint32(0, 0x02014b50, true);
      h.setUint16(4, (3 << 8) | 45, true); // made by: unix, 4.5
      h.setUint16(6, needZip64 ? 45 : 20, true);
      h.setUint16(8, 0x0800, true);
      h.setUint16(10, e.method, true);
      h.setUint16(12, e.time, true);
      h.setUint16(14, e.date, true);
      h.setUint32(16, e.crc, true);
      h.setUint32(20, needZip64 ? U32 : e.csize, true);
      h.setUint32(24, needZip64 ? U32 : e.usize, true);
      h.setUint16(28, e.name.byteLength, true);
      h.setUint16(30, extra.byteLength, true);
      h.setUint16(32, 0, true);
      h.setUint16(34, 0, true);
      h.setUint16(36, 0, true);
      h.setUint32(38, (0o100644 << 16) >>> 0, true); // regular file rw-r--r--
      h.setUint32(42, needZip64 ? U32 : e.offset, true);
      this.push(new Uint8Array(h.buffer));
      this.push(e.name);
      if (extra.byteLength) this.push(extra);
    }
    const cdSize = this.offset - cdStart;
    const n = this.entries.length;
    const needZip64 = n >= 0xffff || cdStart >= U32 || cdSize >= U32;
    if (needZip64) {
      const z = new DataView(new ArrayBuffer(56));
      const zOffset = this.offset;
      z.setUint32(0, 0x06064b50, true);
      z.setBigUint64(4, 44n, true);
      z.setUint16(12, 45, true);
      z.setUint16(14, 45, true);
      z.setUint32(16, 0, true);
      z.setUint32(20, 0, true);
      z.setBigUint64(24, BigInt(n), true);
      z.setBigUint64(32, BigInt(n), true);
      z.setBigUint64(40, BigInt(cdSize), true);
      z.setBigUint64(48, BigInt(cdStart), true);
      this.push(new Uint8Array(z.buffer));
      const l = new DataView(new ArrayBuffer(20));
      l.setUint32(0, 0x07064b50, true);
      l.setUint32(4, 0, true);
      l.setBigUint64(8, BigInt(zOffset), true);
      l.setUint32(16, 1, true);
      this.push(new Uint8Array(l.buffer));
    }
    const eocd = new DataView(new ArrayBuffer(22));
    eocd.setUint32(0, 0x06054b50, true);
    eocd.setUint16(8, needZip64 ? 0xffff : n, true);
    eocd.setUint16(10, needZip64 ? 0xffff : n, true);
    eocd.setUint32(12, needZip64 ? U32 : cdSize, true);
    eocd.setUint32(16, needZip64 ? U32 : cdStart, true);
    eocd.setUint16(20, 0, true);
    this.push(new Uint8Array(eocd.buffer));
    const blob = new Blob(this.parts, { type: 'application/zip' });
    this.parts = [];
    return blob;
  }
}

function zip64Extra(usize: number, csize: number, offset: number | null): Uint8Array {
  const len = offset === null ? 16 : 24;
  const v = new DataView(new ArrayBuffer(4 + len));
  v.setUint16(0, 0x0001, true);
  v.setUint16(2, len, true);
  v.setBigUint64(4, BigInt(usize), true);
  v.setBigUint64(12, BigInt(csize), true);
  if (offset !== null) v.setBigUint64(20, BigInt(offset), true);
  return new Uint8Array(v.buffer);
}

// ------------------------------------------------------------------ reader (for import/viewer/tests)

export interface ZipEntryInfo { name: string; method: number; csize: number; usize: number; offset: number; crc: number }

const dec = new TextDecoder();

async function readRange(blob: Blob, start: number, end: number): Promise<DataView> {
  return new DataView(await blob.slice(start, end).arrayBuffer());
}

/** Lists entries of a ZIP Blob (supports ZIP64). */
export async function listZip(blob: Blob): Promise<ZipEntryInfo[]> {
  const tailLen = Math.min(blob.size, 65536 + 22 + 20);
  const tail = new Uint8Array(await blob.slice(blob.size - tailLen).arrayBuffer());
  let eocd = -1;
  for (let i = tail.length - 22; i >= 0; i--) if (tail[i] === 0x50 && tail[i + 1] === 0x4b && tail[i + 2] === 0x05 && tail[i + 3] === 0x06) { eocd = i; break; }
  if (eocd < 0) throw new Error('Not a ZIP file (no end of central directory)');
  const ev = new DataView(tail.buffer, tail.byteOffset + eocd);
  let count = ev.getUint16(10, true);
  let cdSize = ev.getUint32(12, true);
  let cdOff = ev.getUint32(16, true);
  if (count === 0xffff || cdSize === U32 || cdOff === U32) {
    const loc = eocd - 20;
    if (loc >= 0) {
      const lv = new DataView(tail.buffer, tail.byteOffset + loc);
      if (lv.getUint32(0, true) === 0x07064b50) {
        const zoff = Number(lv.getBigUint64(8, true));
        const z = await readRange(blob, zoff, zoff + 56);
        count = Number(z.getBigUint64(32, true));
        cdSize = Number(z.getBigUint64(40, true));
        cdOff = Number(z.getBigUint64(48, true));
      }
    }
  }
  const cd = new Uint8Array(await blob.slice(cdOff, cdOff + cdSize).arrayBuffer());
  const v = new DataView(cd.buffer);
  const out: ZipEntryInfo[] = [];
  let p = 0;
  for (let i = 0; i < count && p + 46 <= cd.length; i++) {
    if (v.getUint32(p, true) !== 0x02014b50) throw new Error('Corrupt central directory');
    const method = v.getUint16(p + 10, true);
    const crc = v.getUint32(p + 16, true);
    let csize = v.getUint32(p + 20, true);
    let usize = v.getUint32(p + 24, true);
    const nlen = v.getUint16(p + 28, true), xlen = v.getUint16(p + 30, true), clen = v.getUint16(p + 32, true);
    let offset = v.getUint32(p + 42, true);
    const name = dec.decode(cd.subarray(p + 46, p + 46 + nlen));
    let x = p + 46 + nlen;
    const xend = x + xlen;
    while (x + 4 <= xend) {
      const id = v.getUint16(x, true), sz = v.getUint16(x + 2, true);
      if (id === 0x0001) {
        let q = x + 4;
        if (usize === U32) { usize = Number(v.getBigUint64(q, true)); q += 8; }
        if (csize === U32) { csize = Number(v.getBigUint64(q, true)); q += 8; }
        if (offset === U32) { offset = Number(v.getBigUint64(q, true)); q += 8; }
      }
      x += 4 + sz;
    }
    out.push({ name, method, csize, usize, offset, crc });
    p = xend + clen;
  }
  return out;
}

/** Reads one entry's bytes; verifies CRC. Rejects unsafe paths. */
export async function readZipEntry(blob: Blob, e: ZipEntryInfo): Promise<Uint8Array> {
  // Entries in archives we open (imports, verification) must already be safe relative paths;
  // absolute, drive-letter or backslash names are refused rather than normalized.
  if (/^[\\/]/.test(e.name) || e.name.includes('\\') || /^[a-zA-Z]:/.test(e.name)) throw new Error(`Unsafe archive path: ${e.name}`);
  safeArchivePath(e.name);
  const lh = await readRange(blob, e.offset, e.offset + 30);
  if (lh.getUint32(0, true) !== 0x04034b50) throw new Error(`Bad local header for ${e.name}`);
  const start = e.offset + 30 + lh.getUint16(26, true) + lh.getUint16(28, true);
  const raw = blob.slice(start, start + e.csize);
  let data: Uint8Array;
  if (e.method === 0) data = new Uint8Array(await raw.arrayBuffer());
  else if (e.method === 8) data = new Uint8Array(await new Response(raw.stream().pipeThrough(new DecompressionStream('deflate-raw'))).arrayBuffer());
  else throw new Error(`Unsupported compression method ${e.method} for ${e.name}`);
  if (crc32(data) !== e.crc) throw new Error(`CRC mismatch for ${e.name}`);
  return data;
}
