// ZIP writer/reader: round trip, Unicode names, compression choice, integrity and path safety.
// When Python is available, the archive is also opened by Python's zipfile as an independent check.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ZipWriter, listZip, readZipEntry } from '../../src/archive/zip.ts';

const enc = new TextEncoder();

async function build(): Promise<{ blob: Blob; files: Record<string, Uint8Array> }> {
  const files: Record<string, Uint8Array> = {
    'README.txt': enc.encode('hello\n'),
    'conversations/2026-01-01 Ünïcödé 名前 [abcd1234]/conversation.md': enc.encode('# Title\n\n' + 'repeat '.repeat(5000)),
    'conversations/x/files/image.png': new Uint8Array(3000).map((_, i) => (i * 7) & 255),
    'empty.json': new Uint8Array(0),
    'deep/a/b/c/d/e.txt': enc.encode('nested'),
  };
  const z = new ZipWriter();
  for (const [p, d] of Object.entries(files)) await z.add(p, d);
  await z.addBlob('streamed/big.bin', new Blob([new Uint8Array(2_000_000).map((_, i) => i % 251)]));
  files['streamed/big.bin'] = new Uint8Array(2_000_000).map((_, i) => i % 251);
  return { blob: z.finish(), files };
}

test('round trip: every entry reads back byte-identical', async () => {
  const { blob, files } = await build();
  const entries = await listZip(blob);
  assert.deepEqual(entries.map(e => e.name).sort(), Object.keys(files).sort());
  for (const e of entries) {
    const data = await readZipEntry(blob, e);
    assert.deepEqual(data, files[e.name], e.name);
  }
  const md = entries.find(e => e.name.endsWith('conversation.md'))!;
  assert.equal(md.method, 8, 'text is deflated');
  assert.ok(md.csize < md.usize / 10, 'repetitive text compresses well');
  const png = entries.find(e => e.name.endsWith('.png'))!;
  assert.equal(png.method, 0, 'already-compressed types are stored');
});

test('duplicate paths (case-insensitive) are rejected', async () => {
  const z = new ZipWriter();
  await z.add('a/File.txt', 'x');
  await assert.rejects(z.add('a/file.txt', 'y'), /Duplicate/);
});

test('unsafe paths are refused on write and on read', async () => {
  const z = new ZipWriter();
  for (const bad of ['../evil.txt', 'a/../../b.txt', 'C:/win.txt', 'a/C:/b.txt']) {
    await assert.rejects(async () => z.add(bad, 'x'), Error, bad);
  }
  // Leading slashes and backslashes are normalized to a safe relative path rather than rejected.
  await z.add('/abs.txt', 'x');
  await z.add('dir\\file.txt', 'y');
  const names = (await listZip(z.finish())).map(e => e.name).sort();
  assert.deepEqual(names, ['abs.txt', 'dir/file.txt']);
  // A forged entry name must not be readable either.
  const { blob } = await build();
  const entries = await listZip(blob);
  for (const forged of ['../../etc/passwd', '/etc/passwd', 'C:/Windows/x', 'a\\..\\..\\b']) {
    await assert.rejects(readZipEntry(blob, { ...entries[0], name: forged }), Error, forged);
  }
});

test('corruption is detected by CRC', async () => {
  const { blob } = await build();
  const entries = await listZip(blob);
  const e = entries.find(x => x.name === 'README.txt')!;
  const bytes = new Uint8Array(await blob.arrayBuffer());
  // flip one byte inside README's stored data (local header is 30 bytes + name)
  const pos = e.offset + 30 + enc.encode(e.name).length + 1;
  bytes[pos] ^= 0xff;
  const damaged = new Blob([bytes]);
  await assert.rejects(readZipEntry(damaged, e), /CRC|invalid|incorrect/i);
});

test('Python zipfile opens the archive and agrees on contents (if Python is installed)', async t => {
  const py = ['python', 'python3', 'py'].find(c => spawnSync(c, ['-c', 'print(1)'], { encoding: 'utf8' }).stdout?.trim() === '1');
  if (!py) { t.skip('python not available'); return; }
  const { blob, files } = await build();
  const dir = mkdtempSync(join(tmpdir(), 'clx-zip-'));
  try {
    const path = join(dir, 'a.zip');
    writeFileSync(path, new Uint8Array(await blob.arrayBuffer()));
    const r = spawnSync(py, ['-I', '-c', [
      'import zipfile,sys,json,hashlib',
      'z=zipfile.ZipFile(sys.argv[1])',
      'bad=z.testzip()',
      'print(json.dumps({"bad":bad,"files":{i.filename:hashlib.sha256(z.read(i)).hexdigest() for i in z.infolist()}}))',
    ].join('\n'), path], { encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    const out = JSON.parse(r.stdout);
    assert.equal(out.bad, null);
    const { createHash } = await import('node:crypto');
    for (const [name, data] of Object.entries(files)) assert.equal(out.files[name], createHash('sha256').update(data).digest('hex'), name);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
