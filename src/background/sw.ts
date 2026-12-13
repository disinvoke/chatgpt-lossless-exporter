// Service worker: (1) fetches signed file URLs on OpenAI CDNs that the page cannot read because of
// CORS (no credentials are sent; only allow-listed hosts), (2) opens the print view used for PDF,
// (3) toolbar button → opens the panel on chatgpt.com. No other network access, no telemetry.

import { isAllowedFetchUrl } from '../shared/hosts.ts';

function toB64(bytes: Uint8Array): string {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

chrome.runtime.onConnect.addListener(port => {
  if (port.name !== 'clx-fetch' || port.sender?.id !== chrome.runtime.id) return;
  const ctl = new AbortController();
  port.onDisconnect.addListener(() => ctl.abort());
  port.onMessage.addListener(async (m: any) => {
    if (m?.type !== 'fetch') return;
    if (!isAllowedFetchUrl(m.url)) { port.postMessage({ type: 'error', message: 'URL not allowed for background download' }); return; }
    try {
      const res = await fetch(m.url, { credentials: 'omit', signal: ctl.signal, cache: 'no-store', referrerPolicy: 'no-referrer' });
      // A redirect may only land on another allowed host; otherwise the body is never read or passed on.
      if (res.redirected && !isAllowedFetchUrl(res.url)) {
        try { await res.body?.cancel(); } catch { /* ignore */ }
        port.postMessage({ type: 'error', message: 'Download redirected to a host that is not allowed' });
        return;
      }
      const headers: Record<string, string> = {};
      for (const k of ['content-type', 'content-length', 'content-disposition']) { const v = res.headers.get(k); if (v) headers[k] = v; }
      port.postMessage({ type: 'head', status: res.status, headers });
      const reader = res.body?.getReader();
      if (reader) {
        let buf: Uint8Array[] = [];
        let size = 0;
        const flush = () => {
          if (!size) return;
          const all = new Uint8Array(size);
          let o = 0;
          for (const b of buf) { all.set(b, o); o += b.byteLength; }
          port.postMessage({ type: 'chunk', data: toB64(all) });
          buf = []; size = 0;
        };
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          buf.push(value); size += value.byteLength;
          if (size >= 4 * 1024 * 1024) flush();
        }
        flush();
      }
      port.postMessage({ type: 'end' });
    } catch (e) {
      try { port.postMessage({ type: 'error', message: e instanceof Error ? e.message : String(e) }); } catch { /* port closed */ }
    }
  });
});

// ---- print view (PDF) ----
const pending = new Map<string, { html: string; title: string; at: number }>();

chrome.runtime.onMessage.addListener((msg: any, sender, reply) => {
  if (sender.id !== chrome.runtime.id) return false;
  if (msg?.type === 'clx-print' && typeof msg.html === 'string') {
    const id = crypto.randomUUID();
    for (const [k, v] of pending) if (Date.now() - v.at > 5 * 60_000) pending.delete(k);
    pending.set(id, { html: msg.html, title: String(msg.title ?? 'Conversation'), at: Date.now() });
    chrome.tabs.create({ url: chrome.runtime.getURL(`print.html#${id}`), index: sender.tab ? sender.tab.index + 1 : undefined }).then(() => reply({ ok: true }), e => reply({ ok: false, error: String(e) }));
    return true;
  }
  if (msg?.type === 'clx-print-get') {
    const p = pending.get(msg.id);
    pending.delete(msg.id);
    reply(p ?? null);
    return false;
  }
  return false;
});

// ---- toolbar button ----
chrome.action.onClicked.addListener(async tab => {
  const url = tab.url ?? '';
  if (tab.id !== undefined && /^https:\/\/(chatgpt\.com|chat\.openai\.com)\//.test(url)) {
    try { await chrome.tabs.sendMessage(tab.id, { type: 'clx-open' }); return; } catch { /* content script not ready: reload below */ }
    await chrome.tabs.reload(tab.id);
    return;
  }
  await chrome.tabs.create({ url: 'https://chatgpt.com/' });
});
