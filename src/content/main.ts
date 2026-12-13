// Content script entry: injects the Export button into ChatGPT's header (beside Share in a chat;
// at the start of the header's right-hand buttons elsewhere; a fixed top-right button only if the
// header has none), per-message export buttons in each turn's action bar, keyboard shortcuts, and
// the export panel. All injected UI lives in closed shadow roots.

import { Panel } from './ui/panel.ts';
import { h, icon, registerIconRoot, upgradeIcons } from './ui/dom.ts';
import { UI_CSS } from './ui/styles.ts';

declare global { interface Window { __clxLoaded?: boolean } }

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

function main() {
  if (window.__clxLoaded) return;
  window.__clxLoaded = true;
  const panel = new Panel();

  // ---------------- header button ----------------
  const headerHost = h('span', { 'data-clx': 'header' });
  headerHost.style.cssText = 'display:inline-flex;align-items:center;flex-shrink:0;margin-right:6px;pointer-events:auto';
  const hs = headerHost.attachShadow({ mode: 'closed' });
  hs.appendChild(h('style', null, UI_CSS));
  const hroot = h('span', { class: 'root' });
  hs.appendChild(hroot);
  const hbtn = h('button', { class: 'hbtn', type: 'button', title: 'Export / archive (Alt+Shift+E)', 'aria-label': 'Export conversation', on: { click: (e: Event) => { e.preventDefault(); e.stopPropagation(); panel.toggle(panel.currentId() ? 'chat' : 'many'); } } }, icon('download'), 'Export');
  hroot.appendChild(hbtn);
  registerIconRoot(hs);

  const fabHost = h('div', { 'data-clx': 'fab' });
  const fs = fabHost.attachShadow({ mode: 'closed' });
  fs.appendChild(h('style', null, UI_CSS));
  const froot = h('div', { class: 'root' });
  fs.appendChild(froot);
  froot.appendChild(h('button', { class: 'hbtn fab', type: 'button', title: 'Export / archive (Alt+Shift+E)', on: { click: () => panel.toggle(panel.currentId() ? 'chat' : 'many') } }, icon('download'), 'Export'));
  registerIconRoot(fs);

  const syncTheme = () => {
    const d = document.documentElement;
    const dark = d.classList.contains('dark') || (!d.classList.contains('light') && matchMedia('(prefers-color-scheme: dark)').matches);
    hroot.classList.toggle('dark', dark);
    froot.classList.toggle('dark', dark);
    mroot.classList.toggle('dark', dark);
    for (const r of msgRoots) r.querySelector('.root')?.classList.toggle('dark', dark);
  };

  function findHeaderShare(): HTMLElement | null {
    const candidates = [...document.querySelectorAll<HTMLElement>('header button, [data-testid="share-chat-button"], #conversation-header-actions button')];
    for (const b of candidates) {
      if (b.closest('[data-turn-key], .turn-action-controls')) continue;
      const label = (b.getAttribute('aria-label') ?? b.textContent ?? '').trim();
      if (/^share$/i.test(label) || b.dataset.testid === 'share-chat-button') return b;
    }
    return null;
  }

  const visible = (el: Element) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0 && getComputedStyle(el).visibility !== 'hidden'; };

  /**
   * With no conversation open (home, projects, GPTs) there is no Share button, but the header still
   * has a group of buttons at its right edge (e.g. Temporary chat). Returns the first button of that
   * group. Found by position, not by ChatGPT's class names, which change often.
   */
  function findHeaderTrailing(): HTMLElement | null {
    for (const header of document.querySelectorAll<HTMLElement>('header')) {
      const hr = header.getBoundingClientRect();
      if (!hr.width || hr.top > 40) continue;
      const btns = [...header.querySelectorAll<HTMLElement>('button, a[href]')]
        .filter(b => b !== headerHost && !headerHost.contains(b) && visible(b))
        .map(b => ({ b, r: b.getBoundingClientRect() }))
        .filter(x => x.r.top < hr.bottom && x.r.bottom > hr.top)
        .sort((x, y) => x.r.left - y.r.left);
      if (!btns.length) continue;
      let i = btns.length - 1;
      if (hr.right - btns[i].r.right > 48) continue; // nothing at the right edge
      // Walk left while buttons stay packed together (ChatGPT spaces them a few px apart).
      while (i > 0 && btns[i].r.left - btns[i - 1].r.right <= 24 && btns[i - 1].r.left > hr.left + hr.width / 2) i--;
      return btns[i].b;
    }
    return null;
  }

  /** The node to insert before: the anchor itself, or its closest ancestor that sits in a flex row. */
  function insertionPoint(anchor: HTMLElement): HTMLElement {
    let el = anchor;
    for (let k = 0; k < 4 && el.parentElement && el.parentElement.tagName !== 'HEADER'; k++) {
      const d = getComputedStyle(el.parentElement).display;
      if (/flex|contents/.test(d)) break;
      el = el.parentElement;
    }
    return el;
  }

  // The fixed fallback button only belongs on chat pages (not Settings, GPT store, etc.).
  const fabAllowed = () => /^\/($|c\/|g\/|share\/|project)/.test(location.pathname);
  let fabTimer: number | null = null;
  const dropFab = () => {
    if (fabHost.isConnected) fabHost.remove();
    if (fabTimer !== null) { clearTimeout(fabTimer); fabTimer = null; }
  };
  function placeHeader() {
    if (!fabAllowed()) dropFab();
    const anchor = findHeaderShare() ?? findHeaderTrailing();
    if (anchor && anchor.parentElement) {
      const at = insertionPoint(anchor);
      // Already in that row ahead of the anchor counts as placed, so another script inserting itself
      // next to Share does not start a tug-of-war of DOM moves.
      const placed = headerHost.parentElement === at.parentElement && !!(headerHost.compareDocumentPosition(at) & Node.DOCUMENT_POSITION_FOLLOWING);
      if (at.parentElement && !placed) at.parentElement.insertBefore(headerHost, at);
      dropFab();
      return;
    }
    if (!headerHost.isConnected && !fabHost.isConnected && fabTimer === null) {
      // Give the app a moment to render its header before falling back to the fixed button.
      if (!fabAllowed()) return;
      fabTimer = window.setTimeout(() => { fabTimer = null; if (fabAllowed() && !findHeaderShare() && !findHeaderTrailing() && !fabHost.isConnected) document.documentElement.appendChild(fabHost); }, 1500);
    }
  }

  // ---------------- per-message buttons ----------------
  const MSG_ATTR = 'data-clx-msg';
  const menuHost = h('div', { 'data-clx': 'menu' });
  const ms = menuHost.attachShadow({ mode: 'closed' });
  ms.appendChild(h('style', null, UI_CSS));
  const mroot = h('div', { class: 'root' });
  ms.appendChild(mroot);
  const menu = h('div', { class: 'menu', role: 'menu' });
  mroot.appendChild(menu);
  document.documentElement.appendChild(menuHost);
  registerIconRoot(ms);
  let menuFor: string | null = null;
  let menuButton: HTMLElement | null = null;
  const closeMenu = () => { menu.classList.remove('show'); menuFor = null; menuButton?.setAttribute('aria-expanded', 'false'); menuButton = null; };
  const msgRoots = new Set<ShadowRoot>();
  const item = (label: string, ic: Parameters<typeof icon>[0], act: 'copy' | 'md' | 'html' | 'select') =>
    h('button', { role: 'menuitem', on: { click: () => { const id = menuFor; closeMenu(); if (id) void panel.messageAction(id, act); } } }, icon(ic), label);
  menu.append(item('Copy as Markdown', 'copy', 'copy'), item('Download Markdown', 'markdown', 'md'), item('Download HTML', 'html', 'html'), h('div', { class: 'sep', role: 'separator' }), item('Select messages…', 'list', 'select'));
  menu.addEventListener('keydown', e => {
    const items = [...menu.querySelectorAll<HTMLButtonElement>('button')];
    const i = items.indexOf(ms.activeElement as HTMLButtonElement);
    if (e.key === 'ArrowDown') { e.preventDefault(); items[(i + 1) % items.length]?.focus(); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); items[(i - 1 + items.length) % items.length]?.focus(); }
    else if (e.key === 'Tab') closeMenu();
  });
  document.addEventListener('pointerdown', e => { if (menu.classList.contains('show') && !e.composedPath().includes(menuHost)) closeMenu(); }, true);
  document.addEventListener('keydown', e => { if (e.key === 'Escape') closeMenu(); }, true);
  window.addEventListener('scroll', closeMenu, true);

  function messageIdFor(controls: Element): string | null {
    const turn = controls.closest('[data-turn-key]');
    if (!turn) return null;
    const holders = [...turn.querySelectorAll('[data-chatgpt-search-message-ids], [data-message-id], [data-response-body]')];
    let best: string | null = null;
    for (const el of holders) {
      if (!(el.compareDocumentPosition(controls) & Node.DOCUMENT_POSITION_FOLLOWING)) continue;
      const v = el.getAttribute('data-message-id') ?? el.getAttribute('data-response-body') ?? (el.getAttribute('data-chatgpt-search-message-ids') ?? '').trim().split(/\s+/).pop() ?? '';
      if (UUID.test(v)) best = v.match(UUID)![0];
    }
    return best ?? (turn.getAttribute('data-turn-key')?.match(UUID)?.[0] ?? null);
  }

  function decorateTurns() {
    for (const bar of document.querySelectorAll<HTMLElement>('.turn-action-controls')) {
      const row = bar.querySelector<HTMLElement>(':scope > div') ?? bar;
      if (row.querySelector(`[${MSG_ATTR}]`)) continue;
      const host = h('span', { [MSG_ATTR]: '1' });
      host.style.cssText = 'display:inline-flex';
      const sh = host.attachShadow({ mode: 'closed' });
      sh.appendChild(h('style', null, UI_CSS));
      const b = h('button', { class: 'mb', type: 'button', title: 'Export this message', 'aria-label': 'Export this message', 'aria-haspopup': 'menu', 'aria-expanded': 'false' }, icon('download'));
      b.addEventListener('click', e => {
        e.preventDefault(); e.stopPropagation();
        const id = messageIdFor(host);
        if (!id) return;
        if (menu.classList.contains('show') && menuFor === id) { closeMenu(); return; }
        closeMenu();
        menuFor = id;
        menuButton = b;
        b.setAttribute('aria-expanded', 'true');
        const r = host.getBoundingClientRect();
        menu.style.left = `${Math.min(window.innerWidth - 230, Math.max(8, r.left))}px`;
        menu.classList.add('show');
        const mh = menu.offsetHeight || 200;
        menu.style.top = r.bottom + mh + 12 > window.innerHeight ? `${Math.max(8, r.top - mh - 6)}px` : `${r.bottom + 6}px`;
        (menu.querySelector('button') as HTMLButtonElement | null)?.focus();
      });
      const wrap = h('span', { class: 'root' }, b);
      sh.appendChild(wrap);
      if (document.documentElement.classList.contains('dark') || matchMedia('(prefers-color-scheme: dark)').matches) wrap.classList.add('dark');
      msgRoots.add(sh);
      row.appendChild(host);
    }
  }

  syncTheme();
  new MutationObserver(syncTheme).observe(document.documentElement, { attributes: true, attributeFilter: ['class'] });

  // ---------------- observers ----------------
  let scheduled = false;
  const tick = () => {
    scheduled = false; placeHeader(); decorateTurns();
    for (const r of msgRoots) { if (!r.host.isConnected) msgRoots.delete(r); else upgradeIcons(r); }
  };
  const schedule = () => { if (!scheduled) { scheduled = true; requestAnimationFrame(tick); } };
  new MutationObserver(schedule).observe(document.body, { childList: true, subtree: true });
  let lastPath = location.pathname;
  setInterval(() => { if (location.pathname !== lastPath) { lastPath = location.pathname; closeMenu(); schedule(); if (panel.isOpen) panel.render(); } }, 500);
  schedule();

  // ---------------- keyboard shortcuts ----------------
  window.addEventListener('keydown', e => {
    if (!e.altKey || !e.shiftKey || e.ctrlKey || e.metaKey) return;
    const k = e.code;
    const stop = () => { e.preventDefault(); e.stopImmediatePropagation(); };
    if (k === 'KeyE') { stop(); panel.toggle(); }
    else if (k === 'KeyM') { stop(); void panel.quick('copy'); }
    else if (k === 'KeyS') { stop(); void panel.exportLossless(); }
  }, true);

  // ---------------- messages from the extension (toolbar icon / commands / popup) ----------------
  chrome.runtime.onMessage.addListener((msg: any, _sender, reply) => {
    if (msg?.type === 'clx-open') { panel.open(msg.tab); reply({ ok: true }); }
    else if (msg?.type === 'clx-lossless') { void panel.exportLossless(); reply({ ok: true }); }
    else if (msg?.type === 'clx-copy-md') { void panel.quick('copy'); reply({ ok: true }); }
    else if (msg?.type === 'clx-ping') reply({ ok: true, url: location.href });
    return false;
  });
}

if (document.body) main();
else document.addEventListener('DOMContentLoaded', main, { once: true });
