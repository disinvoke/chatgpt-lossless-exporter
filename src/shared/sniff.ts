// File-signature sniffing. Used to (1) detect HTML/JSON error pages saved under a binary
// name, (2) pick extensions when the server reports application/octet-stream, and
// (3) record "declared vs detected" MIME mismatches in the asset manifest.

export interface SniffResult {
  mime: string | null;
  ext: string | null;
  kind: 'image' | 'audio' | 'video' | 'document' | 'archive' | 'text' | 'json' | 'html' | 'binary' | 'unknown';
  /** True when the body looks like an error/auth page rather than file content. */
  suspectErrorPage: boolean;
  note?: string;
}

function startsWith(b: Uint8Array, sig: number[], offset = 0): boolean {
  if (b.length < offset + sig.length) return false;
  for (let i = 0; i < sig.length; i++) if (sig[i] >= 0 && b[offset + i] !== sig[i]) return false;
  return true;
}

function ascii(b: Uint8Array, start: number, len: number): string {
  let s = '';
  for (let i = start; i < Math.min(b.length, start + len); i++) s += String.fromCharCode(b[i]);
  return s;
}

const SIGS: { sig: number[]; off?: number; mime: string; ext: string; kind: SniffResult['kind'] }[] = [
  { sig: [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], mime: 'image/png', ext: '.png', kind: 'image' },
  { sig: [0xff, 0xd8, 0xff], mime: 'image/jpeg', ext: '.jpg', kind: 'image' },
  { sig: [0x47, 0x49, 0x46, 0x38], mime: 'image/gif', ext: '.gif', kind: 'image' },
  { sig: [0x42, 0x4d], mime: 'image/bmp', ext: '.bmp', kind: 'image' },
  { sig: [0x00, 0x00, 0x01, 0x00], mime: 'image/x-icon', ext: '.ico', kind: 'image' },
  { sig: [0x49, 0x49, 0x2a, 0x00], mime: 'image/tiff', ext: '.tif', kind: 'image' },
  { sig: [0x4d, 0x4d, 0x00, 0x2a], mime: 'image/tiff', ext: '.tif', kind: 'image' },
  { sig: [0x25, 0x50, 0x44, 0x46, 0x2d], mime: 'application/pdf', ext: '.pdf', kind: 'document' },
  { sig: [0x50, 0x4b, 0x03, 0x04], mime: 'application/zip', ext: '.zip', kind: 'archive' },
  { sig: [0x50, 0x4b, 0x05, 0x06], mime: 'application/zip', ext: '.zip', kind: 'archive' },
  { sig: [0x1f, 0x8b], mime: 'application/gzip', ext: '.gz', kind: 'archive' },
  { sig: [0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c], mime: 'application/x-7z-compressed', ext: '.7z', kind: 'archive' },
  { sig: [0x52, 0x61, 0x72, 0x21, 0x1a, 0x07], mime: 'application/vnd.rar', ext: '.rar', kind: 'archive' },
  { sig: [0x49, 0x44, 0x33], mime: 'audio/mpeg', ext: '.mp3', kind: 'audio' },
  { sig: [0xff, 0xfb], mime: 'audio/mpeg', ext: '.mp3', kind: 'audio' },
  { sig: [0xff, 0xf3], mime: 'audio/mpeg', ext: '.mp3', kind: 'audio' },
  { sig: [0xff, 0xf2], mime: 'audio/mpeg', ext: '.mp3', kind: 'audio' },
  { sig: [0x66, 0x4c, 0x61, 0x43], mime: 'audio/flac', ext: '.flac', kind: 'audio' },
  { sig: [0x4f, 0x67, 0x67, 0x53], mime: 'audio/ogg', ext: '.ogg', kind: 'audio' },
  { sig: [0x1a, 0x45, 0xdf, 0xa3], mime: 'video/webm', ext: '.webm', kind: 'video' },
  { sig: [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1], mime: 'application/x-ole-storage', ext: '.doc', kind: 'document' },
  { sig: [0x53, 0x51, 0x4c, 0x69, 0x74, 0x65, 0x20, 0x66], mime: 'application/vnd.sqlite3', ext: '.sqlite', kind: 'binary' },
  { sig: [0x7f, 0x45, 0x4c, 0x46], mime: 'application/x-elf', ext: '', kind: 'binary' },
  { sig: [0x4d, 0x5a], mime: 'application/x-msdownload', ext: '.exe', kind: 'binary' },
  { sig: [0x77, 0x4f, 0x46, 0x32], mime: 'font/woff2', ext: '.woff2', kind: 'binary' },
  { sig: [0x77, 0x4f, 0x46, 0x46], mime: 'font/woff', ext: '.woff', kind: 'binary' },
];

export function sniffBytes(b: Uint8Array): SniffResult {
  if (!b || b.length === 0) return { mime: null, ext: null, kind: 'unknown', suspectErrorPage: false, note: 'empty' };
  // RIFF containers
  if (startsWith(b, [0x52, 0x49, 0x46, 0x46]) && b.length >= 12) {
    const sub = ascii(b, 8, 4);
    if (sub === 'WEBP') return { mime: 'image/webp', ext: '.webp', kind: 'image', suspectErrorPage: false };
    if (sub === 'WAVE') return { mime: 'audio/wav', ext: '.wav', kind: 'audio', suspectErrorPage: false };
    if (sub === 'AVI ') return { mime: 'video/x-msvideo', ext: '.avi', kind: 'video', suspectErrorPage: false };
  }
  // ISO-BMFF (mp4, mov, m4a, heic, avif)
  if (b.length >= 12 && ascii(b, 4, 4) === 'ftyp') {
    const brand = ascii(b, 8, 4);
    if (/^(heic|heix|hevc|mif1|msf1)/.test(brand)) return { mime: 'image/heic', ext: '.heic', kind: 'image', suspectErrorPage: false };
    if (/^avi[fs]/.test(brand)) return { mime: 'image/avif', ext: '.avif', kind: 'image', suspectErrorPage: false };
    if (/^(M4A |M4B )/.test(brand)) return { mime: 'audio/mp4', ext: '.m4a', kind: 'audio', suspectErrorPage: false };
    if (/^qt  /.test(brand)) return { mime: 'video/quicktime', ext: '.mov', kind: 'video', suspectErrorPage: false };
    return { mime: 'video/mp4', ext: '.mp4', kind: 'video', suspectErrorPage: false };
  }
  for (const s of SIGS) if (startsWith(b, s.sig, s.off ?? 0)) {
    if (s.mime === 'application/zip') {
      // OOXML / ODF / EPUB detection by first entry name
      const head = ascii(b, 30, 60);
      if (head.startsWith('[Content_Types].xml') || head.startsWith('_rels/') || head.startsWith('docProps/')) {
        return { mime: 'application/vnd.openxmlformats-officedocument', ext: null, kind: 'document', suspectErrorPage: false, note: 'ooxml' };
      }
      if (head.startsWith('mimetype')) {
        const mt = ascii(b, 38, 60);
        if (mt.startsWith('application/epub+zip')) return { mime: 'application/epub+zip', ext: '.epub', kind: 'document', suspectErrorPage: false };
        return { mime: 'application/vnd.oasis.opendocument', ext: null, kind: 'document', suspectErrorPage: false, note: 'odf' };
      }
    }
    return { mime: s.mime, ext: s.ext, kind: s.kind, suspectErrorPage: false };
  }
  // Text-ish detection
  const head = ascii(b, 0, 512).replace(/^﻿|^\xef\xbb\xbf/, '');
  const trimmed = head.trimStart();
  const lower = trimmed.slice(0, 200).toLowerCase();
  if (lower.startsWith('<!doctype html') || lower.startsWith('<html') || /<head[\s>]/.test(lower) && /<title[\s>]/.test(lower)) {
    const err = /(sign in|log in|login|access denied|forbidden|not found|error|cloudflare|just a moment|attention required|unauthorized)/i.test(ascii(b, 0, 4096));
    return { mime: 'text/html', ext: '.html', kind: 'html', suspectErrorPage: err, note: err ? 'html error/auth page signature' : undefined };
  }
  if (lower.startsWith('<?xml') || lower.startsWith('<svg')) {
    if (/<svg[\s>]/.test(ascii(b, 0, 2048).toLowerCase())) return { mime: 'image/svg+xml', ext: '.svg', kind: 'image', suspectErrorPage: false };
    return { mime: 'application/xml', ext: '.xml', kind: 'text', suspectErrorPage: false };
  }
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    const err = /^\{\s*"(detail|error|status"\s*:\s*"error|message"\s*:)/.test(trimmed) && b.length < 4096;
    return { mime: 'application/json', ext: '.json', kind: 'json', suspectErrorPage: err, note: err ? 'small JSON error body' : undefined };
  }
  if (lower.startsWith('%!ps')) return { mime: 'application/postscript', ext: '.ps', kind: 'document', suspectErrorPage: false };
  if (lower.startsWith('{\\rtf')) return { mime: 'application/rtf', ext: '.rtf', kind: 'document', suspectErrorPage: false };
  if (looksLikeText(b)) return { mime: 'text/plain', ext: null, kind: 'text', suspectErrorPage: false };
  return { mime: null, ext: null, kind: 'binary', suspectErrorPage: false };
}

function looksLikeText(b: Uint8Array): boolean {
  const n = Math.min(b.length, 4096);
  let bad = 0;
  for (let i = 0; i < n; i++) {
    const c = b[i];
    if (c === 0) return false;
    if (c < 9 || (c > 13 && c < 32)) bad++;
  }
  return bad / Math.max(1, n) < 0.02;
}

/** True when the declared MIME family is clearly incompatible with what the bytes are. */
export function mimeConflicts(declared: string | null | undefined, sniff: SniffResult): boolean {
  if (!declared || !sniff.mime) return false;
  const d = declared.toLowerCase();
  if (d === 'application/octet-stream' || d === 'binary/octet-stream') return false;
  const fam = (m: string) => m.split('/')[0];
  if (sniff.kind === 'html' && !d.includes('html')) return true;
  if (sniff.kind === 'json' && !(d.includes('json') || d.startsWith('text/'))) return true;
  if (['image', 'audio', 'video'].includes(fam(d)) && ['image', 'audio', 'video'].includes(sniff.kind) && fam(d) !== sniff.kind) return true;
  if (['image', 'audio', 'video'].includes(fam(d)) && (sniff.kind === 'text' || sniff.kind === 'html' || sniff.kind === 'json')) return true;
  return false;
}

const EXT_BY_MIME: Record<string, string> = {
  'image/png': '.png', 'image/jpeg': '.jpg', 'image/webp': '.webp', 'image/gif': '.gif', 'image/svg+xml': '.svg',
  'image/heic': '.heic', 'image/avif': '.avif', 'application/pdf': '.pdf', 'text/plain': '.txt', 'text/markdown': '.md',
  'text/html': '.html', 'text/csv': '.csv', 'application/json': '.json', 'audio/mpeg': '.mp3', 'audio/wav': '.wav',
  'audio/x-wav': '.wav', 'audio/flac': '.flac', 'audio/ogg': '.ogg', 'audio/webm': '.weba', 'audio/mp4': '.m4a', 'audio/aac': '.aac',
  'video/mp4': '.mp4', 'video/webm': '.webm', 'video/quicktime': '.mov', 'application/zip': '.zip',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': '.docx',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': '.xlsx',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation': '.pptx',
  'application/msword': '.doc', 'application/vnd.ms-excel': '.xls', 'application/vnd.ms-powerpoint': '.ppt',
  'text/x-python': '.py', 'application/x-python-code': '.py', 'text/javascript': '.js', 'application/javascript': '.js',
  'text/css': '.css', 'application/xml': '.xml', 'text/xml': '.xml', 'application/epub+zip': '.epub',
};

export function extForMime(mime: string | null | undefined): string {
  if (!mime) return '';
  return EXT_BY_MIME[mime.toLowerCase().split(';')[0].trim()] ?? '';
}

export function mimeForExt(name: string): string | null {
  const ext = (name.match(/\.[A-Za-z0-9]+$/)?.[0] ?? '').toLowerCase();
  for (const [m, e] of Object.entries(EXT_BY_MIME)) if (e === ext) return m;
  const extra: Record<string, string> = { '.jpeg': 'image/jpeg', '.ts': 'text/plain', '.lua': 'text/plain', '.luau': 'text/plain', '.yaml': 'text/yaml', '.yml': 'text/yaml', '.log': 'text/plain', '.tsx': 'text/plain', '.jsx': 'text/plain', '.sh': 'text/plain', '.ps1': 'text/plain', '.ipynb': 'application/json' };
  return extra[ext] ?? null;
}
