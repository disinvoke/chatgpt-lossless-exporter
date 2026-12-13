// Verbatim text (what a user typed, what a tool returned) must stay visible in Markdown viewers.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { escapeRawTags } from '../../src/render/markdown.ts';
import { markdownToHtml } from '../../src/render/mdhtml.ts';

test('tag-like text is escaped outside code, untouched inside code', () => {
  assert.equal(escapeRawTags('see <Cite ref="t1"/> and a < b and <div>x</div>'), 'see \\<Cite ref="t1"/> and a < b and \\<div>x\\</div>');
  assert.equal(escapeRawTags('inline `<b>` kept and <i>esc</i>'), 'inline `<b>` kept and \\<i>esc\\</i>');
  assert.equal(escapeRawTags('before\n```html\n<div>keep</div>\n```\nafter <span>'), 'before\n```html\n<div>keep</div>\n```\nafter \\<span>');
  assert.equal(escapeRawTags('multi\n\n~~~\n<a>\n~~~'), 'multi\n\n~~~\n<a>\n~~~');
  assert.equal(escapeRawTags('already \\<x> escaped'), 'already \\<x> escaped');
  assert.equal(escapeRawTags('plain text'), 'plain text');
});

test('escaped tags render as visible text in the HTML export', () => {
  const html = markdownToHtml(escapeRawTags('Result: <Cite ref="t1"/> done'));
  assert.match(html, /&lt;Cite ref=(&quot;|")t1(&quot;|")\/&gt; done/);
});
