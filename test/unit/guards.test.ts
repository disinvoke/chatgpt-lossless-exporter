// Security guards found necessary by review: one request gate for read-only + allowed hosts,
// redirect checks, and safe links/images in exported HTML.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { assertRequestAllowed, ChatGPTClient, ForbiddenRequestError } from '../../src/provider/client.ts';
import { safeHref, webHref, markdownToHtml } from '../../src/render/mdhtml.ts';
import { normalizeConversation } from '../../src/model/normalize.ts';
import { renderConversationHtml } from '../../src/render/html.ts';
import { FAST_POLICIES } from '../helpers/fake-chatgpt.ts';

const O = 'https://chatgpt.com';

test('request gate: only reads, only ChatGPT and OpenAI file hosts', () => {
  const ok: [string, string, unknown?][] = [
    [`${O}/backend-api/conversation/abc`, 'GET'],
    [`${O}/backend-api/conversations/batch`, 'POST', { conversation_ids: ['a'] }],
    [`${O}/backend-api/ecosystem/call_mcp`, 'POST', { method: 'tools/call', params: { name: 'get_state', arguments: {} } }],
    ['https://files.oaiusercontent.com/file-x?sig=1', 'GET'],
    ['https://cdn.openai.com/a.png', 'GET'],
  ];
  for (const [u, m, b] of ok) assert.doesNotThrow(() => assertRequestAllowed(u, m, b, O), `${m} ${u}`);
  const bad: [string, string, unknown?][] = [
    [`${O}/backend-api/ecosystem/call_mcp`, 'POST', { method: 'tools/call', params: { name: 'start_research' } }],
    [`${O}/backend-api/ecosystem/call_mcp`, 'POST', undefined],
    [`${O}/backend-api/conversation/abc`, 'PATCH', { is_archived: true }],
    [`${O}/backend-api/conversation/abc`, 'DELETE'],
    [`${O}/backend-api/conversation`, 'POST', { action: 'next' }],
    [`${O}/backend-api/files/library`, 'POST', {}],
    [`${O}/backend-api/conversations/batch`, 'PUT', {}],
    ['https://files.oaiusercontent.com/x', 'POST', {}],
    ['https://attacker.example/p.png', 'GET'],
    ['http://192.168.1.1/admin', 'GET'],
    ['https://chatgpt.com.evil.net/x', 'GET'],
    ['http://files.oaiusercontent.com/x', 'GET'],
    ['https://user:pw@files.oaiusercontent.com/x', 'GET'],
    ['not a url', 'GET'],
  ];
  for (const [u, m, b] of bad) assert.throws(() => assertRequestAllowed(u, m, b, O), ForbiddenRequestError, `${m} ${u}`);
});

test('client refuses a forbidden request before sending it', async () => {
  let sent = 0;
  const client = new ChatGPTClient({ fetchImpl: (async () => { sent++; return new Response('{}'); }) as typeof fetch, cookieString: () => '', origin: O, policies: FAST_POLICIES as any });
  await assert.rejects(client.bytes('https://attacker.example/x.png', { noAuth: true }), ForbiddenRequestError);
  await assert.rejects(client.raw('/conversation/abc', { method: 'DELETE', noAuth: true }), ForbiddenRequestError);
  assert.equal(sent, 0, 'nothing reached the network');
});

test('client refuses a redirect that leaves the allowed hosts', async () => {
  const fetchImpl = (async () => {
    const r = new Response('secret bytes', { status: 200 });
    Object.defineProperty(r, 'redirected', { value: true });
    Object.defineProperty(r, 'url', { value: 'https://attacker.example/landing' });
    return r;
  }) as typeof fetch;
  const client = new ChatGPTClient({ fetchImpl, cookieString: () => '', origin: O, policies: FAST_POLICIES as any });
  await assert.rejects(client.bytes('https://files.oaiusercontent.com/file-x', { noAuth: true }), /redirect/i);
});

test('safeHref / webHref', () => {
  const cases: [string, string | null, string | null][] = [
    ['https://a.example/x', 'https://a.example/x', 'https://a.example/x'],
    ['mailto:a@b.c', 'mailto:a@b.c', null],
    ['#src-1', '#src-1', null],
    ['files/a.png', 'files/a.png', null],
    ['javascript:alert(1)', null, null],
    [' JaVaScRiPt:alert(1)', null, null],
    ['java\tscript:alert(1)', null, null],
    ['data:text/html,<b>', null, null],
    ['vbscript:x', null, null],
    ['file:///C:/x', null, null],
    ['//evil.example/x', 'https://evil.example/x', 'https://evil.example/x'],
    ['\\\\evil\\share\\x', null, null],
    ['/\\evil/x', null, null],
    ['a\\..\\b', null, null],
  ];
  for (const [inp, s, w] of cases) {
    assert.equal(safeHref(inp), s, `safeHref(${JSON.stringify(inp)})`);
    assert.equal(webHref(inp), w, `webHref(${JSON.stringify(inp)})`);
  }
});

test('markdown images: protocol-relative and UNC sources never become <img>', () => {
  const html = markdownToHtml('![a](//evil.example/x.png) ![b](\\\\evil\\share\\x.png) ![c](javascript:alert(1)) ![d](files/ok.png)', { remoteImages: false });
  assert.doesNotMatch(html, /<img[^>]+src="\/\//);
  assert.doesNotMatch(html, /<img[^>]+src="\\/);
  assert.doesNotMatch(html, /javascript:/i);
  assert.match(html, /class="remote-image" href="https:\/\/evil\.example\/x\.png"/, 'protocol-relative treated as a remote image link');
  assert.match(html, /<img src="files\/ok\.png"/);
});

test('exported HTML never links sources to javascript: or protocol-relative URLs', () => {
  const cite = '\ue200cite\ue202turn0search0\ue201';
  const mapping: any = {
    root: { id: 'root', parent: null, children: ['u'], message: null },
    u: { id: 'u', parent: 'root', children: ['a'], message: { id: 'u', author: { role: 'user' }, content: { content_type: 'text', parts: ['q'] }, metadata: {} } },
    a: { id: 'a', parent: 'u', children: [], message: { id: 'a', author: { role: 'assistant' }, content: { content_type: 'text', parts: [`answer ${cite}`] }, metadata: {
      content_references: [{ matched_text: cite, type: 'grouped_webpages', items: [
        { url: 'javascript:alert(document.domain)', title: 'evil source', snippet: 's' },
        { url: '//evil.example/p', title: 'relative source', snippet: 's' },
        { url: 'https://good.example/p', title: 'good source', snippet: 's' },
      ] }],
    } } },
  };
  const conv = normalizeConversation({ conversationId: 'c', representations: [{ kind: 'batch', ok: true, node_count: null, raw_path: null }], batch: { id: 'c', title: 't', mapping, current_node: 'a' } } as any);
  assert.ok(conv.sources.length >= 1, 'sources extracted');
  const html = renderConversationHtml(conv, {});
  assert.doesNotMatch(html, /href="\s*javascript:/i);
  assert.doesNotMatch(html, /href="\/\//);
  assert.match(html, /href="https:\/\/good\.example\/p"/);
  assert.match(html, /evil source/, 'the unsafe source is still listed, as text');
});
