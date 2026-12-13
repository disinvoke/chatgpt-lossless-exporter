// XLSX, DOCX and SQL output. Every XML part must be well-formed (checked by Python's XML parser
// when available) and the SQL script must load into a real SQLite database with values intact.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { listZip, readZipEntry } from '../../src/archive/zip.ts';
import { buildXlsx, buildDocx, xlsxRow, xmlText, sqlCreate, sqlInserts, sqlScript, XLSX_MAX_CELL } from '../../src/render/office.ts';

const PY = ['python', 'python3', 'py'].find(c => spawnSync(c, ['-c', 'print(1)'], { encoding: 'utf8' }).stdout?.trim() === '1');
const dec = new TextDecoder();

const NASTY = ['plain', 'a & b < c > d "q" \'s\'', 'ctrl\u0001\u0008\u000b\u001f chars', 'emoji 😀 and CJK 名前', 'lone \ud800 surrogate', '=1+1', '\ttab\nnewline\r\nCRLF', ''];

async function parts(blob: Blob): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  for (const e of await listZip(blob)) out.set(e.name, dec.decode(await readZipEntry(blob, e)));
  return out;
}

function pyWellFormed(files: Map<string, string>) {
  if (!PY) return;
  const dir = mkdtempSync(join(tmpdir(), 'clx-xml-'));
  try {
    let i = 0;
    const paths: string[] = [];
    for (const [name, text] of files) { if (!/\.(xml|rels)$/.test(name)) continue; const p = join(dir, `${i++}.xml`); writeFileSync(p, text); paths.push(p); }
    const r = spawnSync(PY, ['-I', '-c', 'import sys,xml.dom.minidom as m\nfor p in sys.argv[1:]: m.parse(p)\nprint("ok")', ...paths], { encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

test('xmlText escapes markup and replaces characters XML forbids', () => {
  assert.equal(xmlText('<a href="x">&</a>'), '&lt;a href=&quot;x&quot;&gt;&amp;&lt;/a&gt;');
  assert.equal(xmlText('a\u0001b\ud800c😀'), 'a�b�c😀');
  assert.equal(xmlText('tab\tnl\ncr\r'), 'tab\tnl\ncr\r');
});

test('XLSX: valid package, inline strings, numbers, booleans, long cells truncated', async () => {
  const cols = ['text', 'n', 'flag', 'none'] as const;
  const rows = [...NASTY.map((t, i) => xlsxRow([t, i, i % 2 === 0, null])), xlsxRow(['x'.repeat(XLSX_MAX_CELL + 500), 1.5, false, undefined])];
  const blob = await buildXlsx([
    { name: 'Data: [weird]/name*?', columns: cols, rows, rowCount: rows.length, widths: [40, 8, 8, 8] },
    { name: 'Data: [weird]/name*?', columns: ['a'], rows: [xlsxRow(['b'])], rowCount: 1 },
  ]);
  const p = await parts(blob);
  for (const need of ['[Content_Types].xml', '_rels/.rels', 'xl/workbook.xml', 'xl/_rels/workbook.xml.rels', 'xl/styles.xml', 'xl/worksheets/sheet1.xml', 'xl/worksheets/sheet2.xml', 'docProps/core.xml']) assert.ok(p.has(need), need);
  const wb = p.get('xl/workbook.xml')!;
  const names = [...wb.matchAll(/<sheet name="([^"]+)"/g)].map(m => m[1]);
  assert.equal(names.length, 2);
  assert.notEqual(names[0].toLowerCase(), names[1].toLowerCase(), 'sheet names made unique');
  for (const n of names) { assert.ok(n.length <= 31); assert.doesNotMatch(n, /[[\]:*?/\\]/); }
  const s1 = p.get('xl/worksheets/sheet1.xml')!;
  assert.match(s1, /<dimension ref="A1:D10"\/>/);
  assert.match(s1, /<c t="inlineStr"><is><t xml:space="preserve">=1\+1<\/t><\/is><\/c>/, 'formula-like text stays text');
  assert.match(s1, /<c t="b"><v>1<\/v><\/c>/);
  assert.match(s1, /truncated; full text in messages\.jsonl/);
  for (const m of s1.matchAll(/<t xml:space="preserve">([^<]*)<\/t>/g)) assert.ok(m[1].replace(/&[a-z]+;/g, '&').length <= XLSX_MAX_CELL, 'cell within Excel limit');
  pyWellFormed(p);
});

test('DOCX: headings, lists, tables, code, links, HTML and hostile text', async () => {
  const md = [
    '# Conversation title', '', '*Created 2026 · [Open](https://chatgpt.com/c/x)*', '',
    '## You', '', 'Text with **bold**, *italic*, ~~gone~~, `code <b>&`, a [link](https://example.com/a?b=1&c=2), a [bad link](javascript:alert(1)) and &amp; entity.',
    '', '- one', '- two', '  - nested', '- [x] done task', '', '1. first', '2. second', '',
    '> quoted **text**', '', '```python', 'print("<tag>")', '  indented', '```', '',
    '| A | B |', '|---|---|', '| <c> | 2 |', '| x |', '', '---', '',
    '<details><summary>Reasoning summary</summary>', '', 'hidden *thoughts*', '', '</details>', '',
    'Super<sup>1</sup> and line<br>break', '', '![alt text](https://example.com/i.png)', '',
    'control \u0001 chars and lone \udc00 surrogate',
  ].join('\n');
  const blob = await buildDocx(md, { title: 'fallback title' });
  const p = await parts(blob);
  for (const need of ['[Content_Types].xml', '_rels/.rels', 'word/document.xml', 'word/styles.xml', 'word/_rels/document.xml.rels', 'docProps/core.xml']) assert.ok(p.has(need), need);
  const doc = p.get('word/document.xml')!;
  const rels = p.get('word/_rels/document.xml.rels')!;
  const text = [...doc.matchAll(/<w:t xml:space="preserve">([^<]*)<\/w:t>/g)].map(m => m[1]).join('');
  assert.match(doc, /<w:pStyle w:val="Title"\/><\/w:pPr><w:r><w:t xml:space="preserve">Conversation title/);
  assert.doesNotMatch(text, /fallback title/, 'leading # heading used as the title');
  assert.match(doc, /<w:pStyle w:val="Heading2"\/>/);
  assert.match(text, /code &lt;b&gt;&amp;/, 'inline code literal');
  assert.match(text, / &amp; entity/, 'entity decoded once, then escaped');
  assert.match(text, /• one/); assert.match(text, /☑ done task/); assert.match(text, /1\. first/); assert.match(text, /2\. second/);
  assert.match(doc, /<w:pStyle w:val="Code"\/>/);
  assert.match(text, /print\(&quot;&lt;tag&gt;&quot;\)/);
  assert.match(doc, /<w:tbl>/); assert.match(text, /&lt;c&gt;/, 'unknown inline tag kept as text');
  assert.match(text, /Reasoning summary/); assert.doesNotMatch(text, /&lt;details&gt;|&lt;summary/);
  assert.match(doc, /<w:vertAlign w:val="superscript"\/><\/w:rPr><w:t xml:space="preserve">1</);
  assert.match(rels, /Target="https:\/\/example\.com\/a\?b=1&amp;c=2" TargetMode="External"/);
  assert.doesNotMatch(rels, /javascript:/i, 'unsafe links are not hyperlinks');
  assert.match(text, /bad link/);
  assert.match(text, /\[image: alt text\]/);
  assert.doesNotMatch(doc, /[\u0001\udc00]/);
  pyWellFormed(p);
});

test('SQL script loads into SQLite with values intact (if Python is installed)', async t => {
  if (!PY) { t.skip('python not available'); return; }
  const cols = ['id', 'text', 'n', 'flag'] as const;
  const rows = NASTY.map((s, i) => ({ id: `id-${i}`, text: s, n: i + 0.5, flag: i % 2 === 0 }));
  rows.push({ id: "it's \"quoted\"", text: 'nul\u0000byte; DROP TABLE x; --', n: Number.NaN, flag: false });
  const sql = sqlScript({ schema: [sqlCreate('t', cols, 'id')], data: [sqlInserts('t', cols, rows)], indexes: ['CREATE INDEX "t_n" ON "t" ("n");\n'] });
  const dir = mkdtempSync(join(tmpdir(), 'clx-sql-'));
  try {
    const path = join(dir, 'a.sql');
    writeFileSync(path, new Uint8Array(await sql.arrayBuffer()));
    const r = spawnSync(PY, ['-I', '-c', [
      'import sqlite3,sys,json',
      'c=sqlite3.connect(":memory:")',
      'c.executescript(open(sys.argv[1],encoding="utf-8",errors="surrogatepass").read())',
      'print(json.dumps([list(x) for x in c.execute("select id,text,n,flag,typeof(n) from t order by rowid")]))',
    ].join('\n'), path], { encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    const got = JSON.parse(r.stdout) as [string, string, number | null, number, string][];
    assert.equal(got.length, rows.length);
    for (const [i, row] of rows.entries()) {
      assert.equal(got[i][0], row.id);
      // NUL is dropped (SQLite text cannot hold it); a lone surrogate cannot round-trip through UTF-8.
      if (!/[\ud800-\udfff]/.test(row.text)) assert.equal(got[i][1], row.text.replace(/\u0000/g, ''), `row ${i}`);
      assert.equal(got[i][3], row.flag ? 1 : 0);
    }
    assert.equal(got.at(-1)![2], null, 'NaN becomes NULL');
    assert.equal(got[0][4], 'real', 'numbers keep their type');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
