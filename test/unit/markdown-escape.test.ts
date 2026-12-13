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

test('Markdown links only carry http(s), mailto or relative destinations', async () => {
  const { escapeUrl, processCitations, SourceRegistry } = await import('../../src/model/citations.ts');
  for (const bad of ['javascript:alert(1)', 'JaVaScRiPt:alert(1)', ' java\tscript:alert(1)', 'data:text/html,<script>x</script>', 'vbscript:x', 'file:///C:/x', '\\\\host\\share', '//evil.example/x',
    '\u0001javascript:alert(1)', 'java\u0000script:alert(1)', '\u000Bjavascript:alert(1)']) {
    assert.equal(escapeUrl(bad), '#', bad);
  }
  // Character references cannot form a scheme: "&" is percent-encoded, leaving an inert relative link.
  for (const bad of ['&#106;avascript:alert(1)', '&#x6A;avascript:alert(1)', 'javascript&colon;alert(1)']) {
    const e = escapeUrl(bad);
    assert.ok(!e.includes('&') && !/^[a-z][a-z0-9+.-]*:/i.test(e), `${bad} -> ${e}`);
  }
  assert.equal(escapeUrl('https://a.example/x y(1)'), 'https://a.example/x%20y%281%29');
  assert.equal(escapeUrl('mailto:a@b.example'), 'mailto:a@b.example');
  assert.equal(escapeUrl('files/uploads/a b.png'), 'files/uploads/a%20b.png');
  assert.equal(escapeUrl('files/uploads/Q&A.pdf'), 'files/uploads/Q%26A.pdf', 'no character references survive in relative links');
  assert.equal(escapeUrl('https://a.example/?x=1&y=2'), 'https://a.example/?x=1&y=2', 'query strings untouched');
  // what a Markdown renderer makes of every escaped destination: never a script link
  for (const bad of ['&#106;avascript:alert(1)', '&#x6A;avascript:alert(1)', 'javascript&colon;alert(1)', '\u0001javascript:alert(1)']) {
    assert.doesNotMatch(markdownToHtml(`[x](${escapeUrl(bad)})`), /href="\s*(javascript|vbscript|data):/i, bad);
  }
  // end to end: a citation whose URL is javascript: renders without a live link
  const marker = '\ue200url\ue202x\ue201';
  const text = `See ${marker}.`;
  const md = { content_references: [{ type: 'url', matched_text: marker, start_idx: 4, end_idx: 4 + marker.length, url: 'javascript:alert(1)', name: 'click me' }] };
  const r = processCitations(text, md, new SourceRegistry(), { style: 'numeric', nodeId: 'n' });
  assert.doesNotMatch(r.text, /javascript:/i);
  assert.match(markdownToHtml(r.text), /click me/);
});

test('inline and display math render in HTML; Markdown gets $ delimiters; prices stay text', async () => {
  const { normalizeConversation } = await import('../../src/model/normalize.ts');
  const { renderConversationHtml } = await import('../../src/render/html.ts');
  const { renderConversationMarkdown } = await import('../../src/render/markdown.ts');
  const text = 'Since \\(a \\neq 0\\), divide by \\(a\\):\n\n\\[x = \\frac{-b}{2a}\\]\n\nIt costs $5 or $6.';
  const msg = (id: string, role: string, t: string) => ({ id, author: { role }, create_time: 1, content: { content_type: 'text', parts: [t] }, status: 'finished_successfully', metadata: {}, recipient: 'all' });
  const mapping: any = {
    r: { id: 'r', parent: null, children: ['u'] },
    u: { id: 'u', parent: 'r', children: ['a'], message: msg('u', 'user', 'why?') },
    a: { id: 'a', parent: 'u', children: [], message: msg('a', 'assistant', text) },
  };
  const conv = normalizeConversation({ conversationId: 'c', batch: { id: 'c', title: 'Math', mapping, current_node: 'a' }, representations: [{ kind: 'batch', ok: true, node_count: null, raw_path: null }] } as any);
  const html = renderConversationHtml(conv);
  assert.equal((html.match(/<math\b/g) ?? []).length, 3, 'two inline + one display formula rendered');
  assert.doesNotMatch(html, /\$a\\neq|\\\(a/, 'no raw LaTeX left');
  assert.match(html, /It costs \$5 or \$6\./);
  const md = renderConversationMarkdown(conv);
  assert.match(md, /Since \$a \\neq 0\$, divide by \$a\$:/);
  assert.match(md, /\$\$\nx = \\frac\{-b\}\{2a\}\n\$\$/);
});
