// Checks an exported Deep Research report against ChatGPT's own "Export to Markdown" download.
//
//   node scripts/compare-native.ts "<archive>/conversations/<chat>/research/<run>" "deep-research-report.md"
//
// ChatGPT's Markdown export is the stored report text verbatim (private-use citation markers
// included), so report.original.md must be byte-identical to it, and every line of it (markers
// removed) must appear in the rendered report.md (whose citations are resolved to links).
// Exit code 0 = verified, 1 = differences (printed), 2 = usage error.

import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { compareReports } from '../src/model/reportcompare.ts';

const [dir, nativePath] = process.argv.slice(2);
if (!dir || !nativePath || !existsSync(join(dir, 'report.original.md'))) {
  console.error('usage: node scripts/compare-native.ts <research folder with report.original.md> <native .md>');
  process.exit(2);
}
const native = readFileSync(nativePath, 'utf8').replace(/^﻿/, '');
const original = readFileSync(join(dir, 'report.original.md'), 'utf8');
const rendered = existsSync(join(dir, 'report.md')) ? readFileSync(join(dir, 'report.md'), 'utf8') : null;

let failed = false;
const c = compareReports({ source: 'chatgpt-native-export', text: native }, { source: 'report.original.md', text: original });
console.log(`original vs native: ${c.detail}`);
if (!c.identical_text) {
  failed = true;
  if (c.first_difference) console.log(`  first difference at line ${c.first_difference.line}:\n    native:   ${c.first_difference.a}\n    exported: ${c.first_difference.b}`);
}

if (rendered) {
  const norm = (l: string) => l.replace(/\s+/g, ' ').trim();
  const nativeLines = native.replace(/[^]*/g, '').replace(/【[^】]*】/g, '').split('\n').map(norm).filter(Boolean);
  const have = new Set(rendered.replace(/\[\[\d+\]\]\([^)]*\)/g, '').split('\n').map(norm));
  const missing = nativeLines.filter(l => !have.has(l));
  console.log(`rendered report.md: ${nativeLines.length - missing.length}/${nativeLines.length} native lines present verbatim`);
  for (const l of missing.slice(0, 10)) console.log(`  missing: ${l.slice(0, 160)}`);
  if (missing.length) failed = true;
  const markers = (native.match(/cite[^]*|【\d+†[^】]*】/g) ?? []).length;
  const links = (rendered.match(/\[\[\d+\]\]\(/g) ?? []).length;
  console.log(`citation markers in native: ${markers}; citation links in report.md: ${links}`);
}
console.log(failed ? 'NOT VERIFIED' : 'VERIFIED');
process.exit(failed ? 1 : 0);
