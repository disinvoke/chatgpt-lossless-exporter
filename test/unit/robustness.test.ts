// Robustness: malformed or hostile conversation data must never crash normalization or rendering,
// and every repair must be reported as an issue rather than silently hidden.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { normalizeConversation } from '../../src/model/normalize.ts';
import { validateConversation } from '../../src/validate/completeness.ts';
import { renderConversationMarkdown } from '../../src/render/markdown.ts';
import { renderConversationHtml } from '../../src/render/html.ts';
import { renderPlainText, messagesJsonl } from '../../src/render/formats.ts';

const REPS = [{ kind: 'batch' as const, ok: true, node_count: null, raw_path: null }];
const msg = (id: string, role: string, text: string, extra: any = {}) => ({
  id, author: { role }, create_time: 1700000000 + id.length, content: { content_type: 'text', parts: [text] }, status: 'finished_successfully', metadata: {}, ...extra,
});

function renderAll(conv: ReturnType<typeof normalizeConversation>) {
  const md = renderConversationMarkdown(conv, {});
  const html = renderConversationHtml(conv, {});
  const txt = renderPlainText(conv, {});
  const jsonl = messagesJsonl(conv);
  validateConversation(conv, { requested: { batch: true, classic: false, paged: false, files: false }, pagedComplete: null, assetsRequested: false, researchRequested: true });
  return { md, html, txt, jsonl };
}

test('cycles, missing parents and orphans are repaired and reported', () => {
  const mapping: any = {
    root: { id: 'root', parent: null, children: ['a'], message: null },
    a: { id: 'a', parent: 'root', children: ['b'], message: msg('a', 'user', 'hello') },
    b: { id: 'b', parent: 'a', children: ['c'], message: msg('b', 'assistant', 'hi') },
    c: { id: 'c', parent: 'b', children: ['b'], message: msg('c', 'user', 'loop back') }, // cycle c → b
    orphan: { id: 'orphan', parent: 'ghost', children: [], message: msg('orphan', 'assistant', 'lost message') }, // missing parent
    dangling: { id: 'dangling', parent: 'a', children: ['nonexistent'], message: msg('dangling', 'assistant', 'alt branch') }, // not listed in a.children
  };
  const conv = normalizeConversation({ conversationId: 'x', representations: REPS, batch: { id: 'x', title: 'T', mapping, current_node: 'c' } });
  assert.ok(conv.nodes.orphan, 'orphan kept, not dropped');
  assert.ok(conv.nodes.dangling, 'unlisted child kept');
  assert.ok(conv.issues.length > 0, 'repairs are reported');
  const { md } = renderAll(conv);
  assert.match(md, /hello/);
});

test('unknown content types, nulls and odd shapes do not crash', () => {
  const weird = [
    { id: 'w1', author: { role: 'assistant' }, content: { content_type: 'brand_new_type_2027', payload: { x: 1 } }, metadata: null },
    { id: 'w2', author: { role: 'assistant' }, content: { content_type: 'text', parts: [null, 42, { a: 1 }, 'ok'] } },
    { id: 'w3', author: null, content: null },
    { id: 'w4', author: { role: 'tool', name: 'web.run' }, content: { content_type: 'tether_browsing_display', result: '', summary: null } },
    { id: 'w5', author: { role: 'assistant' }, content: { content_type: 'multimodal_text', parts: [{ content_type: 'image_asset_pointer', asset_pointer: 'file-service://file-ABC', width: 10, height: 10 }, 'caption'] } },
    { id: 'w6', author: { role: 'assistant' }, content: { content_type: 'code', language: 'python', text: 'print("<b>")' }, recipient: 'python' },
    { id: 'w7', author: { role: 'assistant' }, content: { content_type: 'text', parts: ['unterminated <WritingBlock id="z" variant="doc">text'] } },
    { id: 'w8', author: { role: 'assistant' }, content: { content_type: 'text', parts: ['citation citeturn0search99 with no metadata'] } },
  ];
  const mapping: any = { root: { id: 'root', parent: null, children: ['w1'], message: null } };
  let prev = 'root';
  for (const w of weird) { mapping[prev].children = [w.id]; mapping[w.id] = { id: w.id, parent: prev, children: [], message: w }; prev = w.id; }
  const conv = normalizeConversation({ conversationId: 'y', representations: REPS, batch: { id: 'y', title: null, mapping, current_node: prev } });
  const { md, html } = renderAll(conv);
  assert.match(md, /caption/);
  assert.doesNotMatch(html, /<b>"\)/, 'code is escaped');
  const report = validateConversation(conv, { requested: { batch: true, classic: false, paged: false, files: false }, pagedComplete: null, assetsRequested: false, researchRequested: true });
  const types = report.checks.find(c => c.id === 'types');
  assert.equal(types?.result, 'warn', 'unknown content type is reported');
  assert.match(types?.detail ?? '', /brand_new_type_2027/);
  assert.ok(JSON.stringify(conv.nodes.w1.message).includes('brand_new_type_2027'), 'unknown content is preserved raw');
});

test('hostile text is escaped in HTML output', () => {
  const evil = '<img src=x onerror=alert(1)> <script>alert(2)</script> [x](javascript:alert(3)) "><svg onload=alert(4)>';
  const mapping: any = {
    root: { id: 'root', parent: null, children: ['u'], message: null },
    u: { id: 'u', parent: 'root', children: ['a'], message: msg('u', 'user', evil) },
    a: { id: 'a', parent: 'u', children: [], message: msg('a', 'assistant', evil) },
  };
  const conv = normalizeConversation({ conversationId: 'z', representations: REPS, batch: { id: 'z', title: evil, mapping, current_node: 'a' } });
  const { html } = renderAll(conv);
  const body = html.replace(/<script>[\s\S]*?<\/script>/g, m => (m.includes('alert(2)') ? m : '')); // drop our own inline UI script
  assert.doesNotMatch(body, /<img[^>]*onerror/i);
  assert.doesNotMatch(body, /<script>alert\(2\)/);
  assert.doesNotMatch(body, /href="javascript:/i);
  assert.doesNotMatch(body, /<svg[^>]*onload/i);
  assert.match(html, /Content-Security-Policy/);
});

test('large conversation stays fast (2,000 turns, 10 branches)', () => {
  const mapping: any = { root: { id: 'root', parent: null, children: [], message: null } };
  let prev = 'root';
  for (let i = 0; i < 2000; i++) {
    const id = `m${i}`;
    mapping[prev].children.push(id);
    mapping[id] = { id, parent: prev, children: [], message: msg(id, i % 2 ? 'assistant' : 'user', `message ${i} `.repeat(20)) };
    if (i % 200 === 1) { // add a sibling branch
      const alt = `alt${i}`;
      mapping[prev].children.push(alt);
      mapping[alt] = { id: alt, parent: prev, children: [], message: msg(alt, 'assistant', `alternative ${i}`) };
    }
    prev = id;
  }
  const t0 = performance.now();
  const conv = normalizeConversation({ conversationId: 'big', representations: REPS, batch: { id: 'big', title: 'Big', mapping, current_node: prev } });
  renderAll(conv);
  const ms = performance.now() - t0;
  assert.equal(conv.stats.branches, 11);
  assert.ok(ms < 5000, `took ${ms.toFixed(0)} ms`);
});
