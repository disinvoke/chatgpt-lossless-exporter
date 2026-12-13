// Fake chatgpt.com backend for offline end-to-end tests. Serves fixture data through the same
// URLs the real client uses and records every request (to assert read-only behaviour).

export interface FakeConversation {
  batch?: any; classic?: any; paged?: any; files?: any[];
  library?: Record<string, any>; getState?: any; stream?: string;
  /** Binary files by file id → bytes. */
  blobs?: Record<string, { bytes: Uint8Array; mime: string; name: string }>;
  status?: number;
}

export interface FakeRequest { method: string; url: string; headers: Record<string, string>; body?: string }

export function fakeChatGPT(convs: Record<string, FakeConversation>, opts: { rateLimitFirst?: number } = {}) {
  const requests: FakeRequest[] = [];
  let rl = opts.rateLimitFirst ?? 0;
  const json = (status: number, v: unknown, extra: Record<string, string> = {}) => new Response(JSON.stringify(v), { status, headers: { 'content-type': 'application/json', ...extra } });
  const fetchImpl = async (input: RequestInfo | URL, init: RequestInit = {}): Promise<Response> => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    const method = (init.method ?? 'GET').toUpperCase();
    const headers: Record<string, string> = {};
    new Headers(init.headers ?? {}).forEach((v, k) => { headers[k] = v; });
    requests.push({ method, url: url.href, headers, body: typeof init.body === 'string' ? init.body : undefined });
    const p = url.pathname;
    if (p === '/api/auth/session') return json(200, { accessToken: 'eyJhbGciOiJub25lIn0.eyJleHAiOjQxMDAwMDAwMDB9.sig', user: { id: 'user-test' }, account: { planType: 'plus' } });
    if (p.startsWith('/backend-api/') && rl > 0 && !p.includes('estuary')) { rl--; return json(429, { detail: 'rate limited' }, { 'retry-after': '0' }); }
    let m: RegExpMatchArray | null;
    if (p === '/backend-api/conversations/batch' && method === 'POST') {
      const ids: string[] = JSON.parse(String(init.body)).conversation_ids;
      return json(200, ids.map(id => convs[id]?.batch).filter(Boolean));
    }
    if ((m = p.match(/^\/backend-api\/conversation\/([^/]+)$/))) {
      const c = convs[m[1]];
      if (!c) return json(404, { detail: { code: 'conversation_not_found' } });
      if (c.status) return json(c.status, { detail: { code: 'conversation_deleted' } });
      return c.classic ? json(200, c.classic) : json(404, { detail: { code: 'conversation_not_found' } });
    }
    if ((m = p.match(/^\/backend-api\/conversations\/([^/]+)$/))) {
      const c = convs[m[1]];
      if (!c?.paged) return json(404, { detail: { code: 'conversation_not_found' } });
      return json(200, c.paged);
    }
    if ((m = p.match(/^\/backend-api\/conversations\/([^/]+)\/files$/))) return json(200, { items: convs[m[1]]?.files ?? [], cursor: null });
    if ((m = p.match(/^\/backend-api\/files\/library\/files\/([^/]+)\/(content_url|download_url)$/))) {
      const lib = Object.values(convs).find(c => c.library?.[m![1]]);
      if (!lib) return json(404, { detail: 'not found' });
      return json(200, { [m[2]]: `https://chatgpt.com/backend-api/estuary/content?id=${m[1]}&sig=SECRETSIGNATURE123` });
    }
    if (p === '/backend-api/estuary/content') {
      const id = url.searchParams.get('id')!;
      for (const c of Object.values(convs)) {
        if (c.library?.[id]) return json(200, c.library[id]);
        const b = c.blobs?.[id];
        if (b) return new Response(new Blob([b.bytes as Uint8Array<ArrayBuffer>]), { status: 200, headers: { "content-type": b.mime } });
      }
      return new Response('<html>not found</html>', { status: 200, headers: { 'content-type': 'text/html' } });
    }
    if (p === '/backend-api/ecosystem/call_mcp' && method === 'POST') {
      const body = JSON.parse(String(init.body));
      const c = convs[body.conversation_id];
      return c?.getState ? json(200, c.getState) : json(404, { detail: 'no state' });
    }
    if ((m = p.match(/^\/backend-api\/tasks\/([^/]+)\/stream$/))) {
      const c = Object.values(convs).find(x => x.stream && x.stream.includes(m![1]));
      if (!c) return json(404, { detail: 'not found' });
      return new Response(c.stream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    }
    if ((m = p.match(/^\/backend-api\/files\/download\/([^/]+)$/))) {
      const id = m[1];
      for (const c of Object.values(convs)) {
        const b = c.blobs?.[id];
        if (b) return json(200, { status: 'success', download_url: `https://files.example-cdn.test/${id}?sig=SECRET`, file_name: b.name, mime_type: b.mime });
      }
      return json(200, { status: 'error', error_code: 'file_not_found' });
    }
    if (url.hostname === 'files.example-cdn.test') {
      const id = p.slice(1);
      for (const c of Object.values(convs)) { const b = c.blobs?.[id]; if (b) return new Response(new Blob([b.bytes as Uint8Array<ArrayBuffer>]), { status: 200, headers: { "content-type": b.mime } }); }
      return new Response('nope', { status: 404 });
    }
    if (p.match(/\/interpreter\/download$/) || p.match(/\/attachment\/[^/]+\/download$/)) return json(404, { detail: 'not found' });
    if (p.match(/\/textdocs$/)) return json(200, []);
    return json(404, { detail: `fake: no route for ${method} ${p}` });
  };
  return { fetchImpl: fetchImpl as typeof fetch, requests };
}

export const FAST_POLICIES = {
  detail: { minIntervalMs: 0 }, list: { minIntervalMs: 0 }, files: { minIntervalMs: 0 }, binary: { minIntervalMs: 0 },
  research: { minIntervalMs: 0 }, account: { minIntervalMs: 0 }, misc: { minIntervalMs: 0 },
};
