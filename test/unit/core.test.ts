// Unit tests for the pure building blocks: hashing, redaction, host allow-list, CSV safety,
// writing-block parsing and the Markdown → HTML sanitizer.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { Sha256, crc32 } from '../../src/shared/hash.ts';
import { redactJson, redactUrl, scrubKnownSecrets, REDACTED } from '../../src/shared/redact.ts';
import { isAllowedFetchUrl } from '../../src/shared/hosts.ts';
import { toDelimited } from '../../src/render/formats.ts';
import { parseWritingBlocks } from '../../src/model/canvas.ts';
import { markdownToHtml, safeHref } from '../../src/render/mdhtml.ts';

test('Sha256 matches node:crypto for many sizes and chunkings', () => {
  for (const n of [0, 1, 55, 56, 63, 64, 65, 127, 128, 1000, 4096, 65537]) {
    const data = new Uint8Array(n).map((_, i) => (i * 31 + n) & 255);
    const want = createHash('sha256').update(data).digest('hex');
    assert.equal(new Sha256().update(data).digestHex(), want, `one shot n=${n}`);
    const s = new Sha256();
    for (let i = 0; i < n; i += 7) s.update(data.subarray(i, Math.min(n, i + 7)));
    assert.equal(s.digestHex(), want, `chunked n=${n}`);
  }
});

test('crc32 matches the standard check value', () => {
  assert.equal(crc32(new TextEncoder().encode('123456789')) >>> 0, 0xcbf43926);
});

test('redactJson keeps authored message text verbatim but redacts secrets elsewhere', () => {
  const secretUrl = 'https://chatgpt.com/backend-api/estuary/content?id=file_1&sig=abcdef0123456789&ts=1';
  const input = {
    mapping: {
      a: { message: { author: { role: 'user' }, content: { parts: ['my link: https://x.example/?token=keepme Bearer abc.def.ghi'] } } },
      b: { message: { author: { role: 'tool', name: 'api_tool.call_tool' }, content: { text: 'ok' }, metadata: { chatgpt_sdk: { tool_response_metadata: { websocket_url: 'wss://ws.chatgpt.com/x?verify=SUPERSECRETVALUE123' } } } } },
    },
    download_url: secretUrl,
    access_token: 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2lnbmF0dXJl',
    headers: { authorization: 'Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2lnbmF0dXJl' },
  };
  const { value, redactions } = redactJson(input);
  const out = JSON.stringify(value);
  assert.match(out, /token=keepme Bearer abc\.def\.ghi/, 'user-authored text must not be altered');
  assert.doesNotMatch(out, /SUPERSECRETVALUE123/);
  assert.doesNotMatch(out, /sig=abcdef0123456789/);
  assert.doesNotMatch(out, /c2lnbmF0dXJl/);
  assert.ok(redactions.length >= 3);
  assert.ok(out.includes(REDACTED));
  // original is untouched
  assert.match(JSON.stringify(input), /SUPERSECRETVALUE123/);
});

test('redactUrl only touches secret-bearing parameters', () => {
  const u = redactUrl('https://files.oaiusercontent.com/file-1?se=2026&sp=r&sig=SECRET&rscd=attachment');
  assert.doesNotMatch(u, /SECRET/);
  assert.match(u, /rscd=attachment/);
  assert.equal(redactUrl('https://example.com/a?b=1'), 'https://example.com/a?b=1');
});

test('scrubKnownSecrets replaces live tokens and counts them', () => {
  const tok = 'eyJhbGciOiJSUzI1NiJ9.live-access-token-value';
  const r = scrubKnownSecrets(`a ${tok} b ${tok}`, [tok, null, '']);
  assert.equal(r.count, 2);
  assert.ok(!r.text.includes(tok));
  // short strings are ignored so ordinary words can never be blanked out
  assert.equal(scrubKnownSecrets('the cat', ['cat']).count, 0);
});

test('background fetch allow-list', () => {
  assert.ok(isAllowedFetchUrl('https://files.oaiusercontent.com/file-abc?sig=1'));
  assert.ok(isAllowedFetchUrl('https://sdmntprwestus.oaiusercontent.com/files/x'));
  assert.ok(isAllowedFetchUrl('https://cdn.openai.com/a.png'));
  assert.ok(!isAllowedFetchUrl('http://files.oaiusercontent.com/x'), 'plain http');
  assert.ok(!isAllowedFetchUrl('https://oaiusercontent.com.evil.example/x'), 'suffix trick');
  assert.ok(!isAllowedFetchUrl('https://evil.example/?u=https://files.oaiusercontent.com'));
  assert.ok(!isAllowedFetchUrl('https://user:pass@files.oaiusercontent.com/x'), 'credentials in URL');
  assert.ok(!isAllowedFetchUrl('https://files.oaiusercontent.com:8443/x'), 'odd port');
  assert.ok(!isAllowedFetchUrl('javascript:alert(1)'));
  assert.ok(!isAllowedFetchUrl('not a url'));
});

test('CSV output guards against formula injection and quotes correctly', () => {
  const csv = toDelimited([{ a: '=HYPERLINK("http://x")', b: 'plain, with comma', c: 'line\nbreak', d: '+1', e: '-2', f: '@x', g: 'say "hi"' }], ['a', 'b', 'c', 'd', 'e', 'f', 'g']);
  const body = csv.replace(/^﻿/, '');
  const row = body.split('\r\n')[1] ?? body.split('\n')[1];
  assert.ok(row.startsWith(`"'=HYPERLINK`) || row.startsWith(`'=HYPERLINK`), row);
  assert.match(body, /"plain, with comma"/);
  assert.match(body, /"say ""hi"""/);
  assert.match(body, /'\+1/);
  assert.match(body, /'@x/);
});

test('parseWritingBlocks handles closed, unclosed and attribute-rich blocks', () => {
  const text = 'Intro <WritingBlock id="wb1" variant="email" subject="Hi">Dear X,\nBody</WritingBlock> mid <WritingBlock id="wb2" variant="document">Unclosed tail';
  const blocks = parseWritingBlocks(text);
  assert.equal(blocks.length, 2);
  assert.equal(blocks[0].id, 'wb1');
  assert.equal(blocks[0].attrs.variant, 'email');
  assert.equal(blocks[0].content, 'Dear X,\nBody');
  assert.equal(blocks[0].closed, true);
  assert.equal(blocks[1].closed, false);
  assert.equal(blocks[1].content, 'Unclosed tail');
});

test('markdownToHtml neutralizes active content', () => {
  const md = [
    '<script>alert(1)</script>',
    '<img src=x onerror=alert(1)>',
    '[click](javascript:alert(1))',
    '[ok](https://example.com/a?b=1)',
    '![remote](https://tracker.example/p.png)',
    '![local](files/uploads/a.png)',
    '```js\nconst a = "<b>";\n```',
    '$$a^2+b^2=c^2$$',
  ].join('\n\n');
  const html = markdownToHtml(md, { remoteImages: false });
  assert.doesNotMatch(html, /<script>/i);
  assert.doesNotMatch(html, /<img[^>]+onerror/i);
  assert.doesNotMatch(html, /href="javascript:/i);
  assert.match(html, /href="https:\/\/example\.com\/a\?b=1"/);
  assert.doesNotMatch(html, /<img[^>]+src="https:\/\/tracker/i, 'remote images must not auto-load');
  assert.match(html, /<img[^>]+src="files\/uploads\/a\.png"/);
  assert.match(html, /&lt;b&gt;/);
  assert.match(html, /<math/);
});

test('safeHref allows only safe schemes', () => {
  assert.equal(safeHref('javascript:alert(1)'), null);
  assert.equal(safeHref(' JaVaScRiPt:alert(1)'), null);
  assert.equal(safeHref('data:text/html,<script>'), null);
  assert.equal(safeHref('vbscript:x'), null);
  assert.ok(safeHref('https://a.example/x'));
  assert.ok(safeHref('mailto:a@b.example'));
  assert.ok(safeHref('#m-1'));
  assert.ok(safeHref('conversations/a%20b/conversation.html'));
});
