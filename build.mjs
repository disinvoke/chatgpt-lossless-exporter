// Builds the unpacked extension into dist/ (load it via chrome://extensions → Load unpacked).
import * as esbuild from 'esbuild';
import { mkdirSync, writeFileSync, copyFileSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { deflateSync } from 'node:zlib';

const watch = process.argv.includes('--watch');
const pkg = JSON.parse(readFileSync('package.json', 'utf8'));
const out = 'dist';
if (!watch) rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });

const common = {
  bundle: true, target: ['chrome116'], minify: !watch, sourcemap: watch ? 'inline' : false, legalComments: 'none',
  // ASCII output escapes non-ASCII characters in strings and identifiers. Regex literals keep
  // their source text, so sources must spell special characters as escape sequences: Chrome
  // refuses a content script containing Unicode noncharacters (U+FFFE, U+FFFF, U+FDD0-FDEF) or
  // unpaired surrogates. checkLoadable() below enforces that on every build.
  charset: 'ascii', logLevel: 'info', define: { 'process.env.NODE_ENV': '"production"' },
};

const builds = [
  { entryPoints: ['src/content/main.ts'], outfile: `${out}/content.js`, format: 'iife' },
  { entryPoints: ['src/background/sw.ts'], outfile: `${out}/background.js`, format: 'esm' },
  { entryPoints: ['src/pages/print.ts'], outfile: `${out}/print.js`, format: 'iife' },
];

const manifest = {
  manifest_version: 3,
  name: 'ChatGPT Lossless Exporter',
  short_name: 'ChatGPT Exporter',
  version: pkg.version,
  description: 'Export ChatGPT chats losslessly: every branch, Deep Research, files and canvases as Markdown, HTML, PDF, JSON or offline archive.',
  minimum_chrome_version: '116',
  icons: { 16: 'icons/16.png', 32: 'icons/32.png', 48: 'icons/48.png', 128: 'icons/128.png' },
  action: { default_title: 'Export this ChatGPT conversation', default_icon: { 16: 'icons/16.png', 32: 'icons/32.png' } },
  background: { service_worker: 'background.js', type: 'module' },
  content_scripts: [{ matches: ['https://chatgpt.com/*', 'https://chat.openai.com/*'], js: ['content.js'], run_at: 'document_idle' }],
  permissions: ['storage'],
  host_permissions: ['https://chatgpt.com/*', 'https://chat.openai.com/*', 'https://*.oaiusercontent.com/*', 'https://*.oaistatic.com/*', 'https://cdn.openai.com/*'],
  content_security_policy: { extension_pages: "script-src 'self'; object-src 'none'; base-uri 'none'" },
};

// ---- icons (rendered here so the repo has no binary assets) ----
function crcTable() { const t = new Uint32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; } return t; }
const CRC = crcTable();
const crc = b => { let c = 0xffffffff; for (const x of b) c = CRC[(c ^ x) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
function png(size, px) {
  const chunk = (type, data) => { const len = Buffer.alloc(4); len.writeUInt32BE(data.length); const td = Buffer.concat([Buffer.from(type), data]); const c = Buffer.alloc(4); c.writeUInt32BE(crc(td)); return Buffer.concat([len, td, c]); };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(size, 0); ihdr.writeUInt32BE(size, 4); ihdr[8] = 8; ihdr[9] = 6;
  const raw = Buffer.alloc(size * (size * 4 + 1));
  for (let y = 0; y < size; y++) { raw[y * (size * 4 + 1)] = 0; px.copy(raw, y * (size * 4 + 1) + 1, y * size * 4, (y + 1) * size * 4); }
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}
/** `pad`: transparent margin in pixels (the Web Store icon is 96x96 artwork in a 128x128 image). */
function drawIcon(size, pad = 0) {
  const S = 4; // supersampling
  const inner = size - 2 * pad;
  const px = Buffer.alloc(size * size * 4);
  const inShape = (x, y) => {
    // coordinates in 0..1
    const r = 0.22, m = 0.02;
    const cx = Math.min(Math.max(x, m + r), 1 - m - r), cy = Math.min(Math.max(y, m + r), 1 - m - r);
    if ((x - cx) ** 2 + (y - cy) ** 2 > r * r) return 0;
    // white glyph: arrow shaft, arrow head, tray
    const shaft = Math.abs(x - 0.5) < 0.065 && y > 0.2 && y < 0.56;
    const head = y >= 0.4 && y <= 0.64 && Math.abs(x - 0.5) <= (0.64 - y) * 0.95;
    const tray = (y > 0.7 && y < 0.8 && x > 0.22 && x < 0.78) || (x > 0.22 && x < 0.32 && y > 0.58 && y < 0.8) || (x > 0.68 && x < 0.78 && y > 0.58 && y < 0.8);
    return shaft || head || tray ? 2 : 1;
  };
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
    let bg = 0, fg = 0;
    for (let sy = 0; sy < S; sy++) for (let sx = 0; sx < S; sx++) {
      const v = inShape((x - pad + (sx + 0.5) / S) / inner, (y - pad + (sy + 0.5) / S) / inner);
      if (v === 1) bg++; else if (v === 2) fg++;
    }
    const n = S * S, a = (bg + fg) / n;
    const t = fg / Math.max(1, bg + fg);
    const i = (y * size + x) * 4;
    px[i] = Math.round(16 + (255 - 16) * t); px[i + 1] = Math.round(163 + (255 - 163) * t); px[i + 2] = Math.round(127 + (255 - 127) * t); px[i + 3] = Math.round(a * 255);
  }
  return png(size, px);
}

async function build() {
  for (const b of builds) {
    if (watch) { const ctx = await esbuild.context({ ...common, ...b }); await ctx.watch(); }
    else await esbuild.build({ ...common, ...b });
  }
  writeFileSync(`${out}/manifest.json`, JSON.stringify(manifest, null, 2));
  copyFileSync('static/print.html', `${out}/print.html`);
  mkdirSync(`${out}/icons`, { recursive: true });
  for (const s of [16, 32, 48, 128]) writeFileSync(`${out}/icons/${s}.png`, drawIcon(s));
  if (!watch) { mkdirSync('release', { recursive: true }); writeFileSync('release/store-icon-128.png', drawIcon(128, 16)); }
  const notices = ['marked', 'highlight.js', 'katex'].map(n => {
    const dir = `node_modules/${n}`;
    const lic = ['LICENSE', 'LICENSE.md', 'license'].map(f => `${dir}/${f}`).find(existsSync);
    const v = JSON.parse(readFileSync(`${dir}/package.json`, 'utf8')).version;
    return `${n} ${v}\n${'-'.repeat(40)}\n${lic ? readFileSync(lic, 'utf8') : 'MIT'}\n`;
  }).join('\n');
  writeFileSync(`${out}/THIRD_PARTY_NOTICES.txt`, notices);
  if (!watch) checkLoadable();
  console.log(`Built ${manifest.name} ${manifest.version} → ${out}/`);
}

/** Fails the build if Chrome would refuse a script: it must be strict UTF-8 with no noncharacters. */
function checkLoadable() {
  // Chrome Web Store limits (the upload is refused otherwise).
  if ([...manifest.description].length > 132) throw new Error(`manifest description is ${[...manifest.description].length} characters; the Chrome Web Store allows 132`);
  if ([...manifest.name].length > 75) throw new Error('manifest name is over 75 characters');
  for (const f of ['content.js', 'background.js', 'print.js', 'print.html', 'manifest.json']) {
    const bytes = readFileSync(`${out}/${f}`);
    let text;
    try { text = new TextDecoder('utf-8', { fatal: true }).decode(bytes); }
    catch { throw new Error(`${out}/${f} is not valid UTF-8; Chrome will not load it`); }
    const bad = /[\uFDD0-\uFDEF\uFFFE\uFFFF]|[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.exec(text);
    if (bad) throw new Error(`${out}/${f} contains U+${bad[0].charCodeAt(0).toString(16).toUpperCase()} at offset ${bad.index}; Chrome will not load it`);
  }
}

await build();
