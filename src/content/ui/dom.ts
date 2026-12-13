// Tiny DOM helpers (no innerHTML for dynamic content; everything is built with nodes/text).

type Child = Node | string | number | null | undefined | false | Child[];
type Attrs = Record<string, unknown> & { class?: string; style?: string; on?: Record<string, (e: any) => void> };

export function h<K extends keyof HTMLElementTagNameMap>(tag: K, attrs: Attrs | null = null, ...children: Child[]): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  if (attrs) {
    for (const [k, v] of Object.entries(attrs)) {
      if (v === undefined || v === null || v === false) continue;
      if (k === 'on') { for (const [ev, fn] of Object.entries(v as Record<string, any>)) el.addEventListener(ev, fn); continue; }
      if (k === 'class') { el.className = String(v); continue; }
      if (k === 'style') { el.setAttribute('style', String(v)); continue; }
      if (k in el && typeof v !== 'string') { (el as any)[k] = v; continue; }
      if (k === 'checked' || k === 'disabled' || k === 'selected') { (el as any)[k] = !!v; continue; }
      el.setAttribute(k, v === true ? '' : String(v));
    }
  }
  append(el, children);
  return el;
}

export function append(el: Node, children: Child[]) {
  for (const c of children) {
    if (c === null || c === undefined || c === false) continue;
    if (Array.isArray(c)) append(el, c);
    else el.appendChild(typeof c === 'string' || typeof c === 'number' ? document.createTextNode(String(c)) : c);
  }
}

export function clear(el: Node) { while (el.firstChild) el.removeChild(el.firstChild); }

const SVG_NS = 'http://www.w3.org/2000/svg';

// ChatGPT draws its icons from a same-origin SVG sprite (symbol ids like "codex-icon-archive-light-20").
// When that sprite is present and contains the symbol, we reference it so our icons are ChatGPT's own;
// otherwise we fall back to the built-in stroke icons below. Ids are verified against the sprite file
// so a renamed symbol never renders blank.
const SPRITE_IDS: Record<keyof typeof ICONS, string[]> = {
  download: ['arrow-down-open-base-light-20', 'arrow-down-line-horizontal-light-20', 'arrow-down-md-light-20'],
  archive: ['archive-light-20'],
  markdown: ['document-text-light-20', 'document-light-20'],
  html: ['code-light-20'],
  pdf: ['document-pdf-light-20', 'pdf-document-light-20'],
  json: ['braces-light-20'],
  text: ['document-light-20'],
  copy: ['square-on-square-light-20', 'clipboard-light-20'],
  research: ['magnifying-glass-md-light-20', 'magnifying-glass-lg-light-20'],
  close: ['xmark-md-light-20', 'xmark-lg-light-20'],
  folder: ['folder-light-20'],
  list: ['list-bullet-light-20'],
  settings: ['gear-light-20'],
  check: ['checkmark-md-light-20', 'checkmark-lg-light-20'],
  alert: ['triangle-exclamation-mark-light-20', 'triangle-exclamationmark-light-20'],
  stop: ['stop-light-20', 'stop-circle-light-20'],
  upload: ['arrow-up-open-base-light-20'],
  shield: ['shield-checkmark-light-20', 'shield-light-20'],
  brain: ['brain-light-20'],
  chevron: ['chevron-down-md-light-20', 'chevron-down-sm-light-20'],
  info: ['circle-info-light-20'],
};

let sprite: { url: string; ids: Set<string> } | null = null;
let spritePromise: Promise<void> | null = null;
const iconRoots = new Set<ParentNode>();

function spriteHref(name: keyof typeof ICONS): string | null {
  if (!sprite) return null;
  const id = SPRITE_IDS[name]?.map(x => `codex-icon-${x}`).find(x => sprite!.ids.has(x));
  return id ? `${sprite.url}#${id}` : null;
}

/** Finds ChatGPT's icon sprite in the page and loads its symbol list (same-origin, normally cached). */
export function loadSprite(): Promise<void> {
  if (spritePromise) return spritePromise;
  spritePromise = (async () => {
    for (let i = 0; i < 20 && !sprite; i++) {
      const use = document.querySelector('use[href*="/icons-"][href*="#"], use[href*=".svg#codex-icon"]');
      const href = use?.getAttribute('href');
      if (href) {
        const url = new URL(href.split('#')[0], location.href);
        if (url.origin !== location.origin) return;
        try {
          const text = await (await fetch(url.href, { credentials: 'omit', cache: 'force-cache' })).text();
          const ids = new Set([...text.matchAll(/<symbol[^>]*\sid="([^"]+)"/g)].map(m => m[1]));
          if (ids.size) sprite = { url: url.href, ids };
        } catch { /* keep fallback icons */ }
        break;
      }
      await new Promise(r => setTimeout(r, 500));
    }
    if (sprite) for (const root of iconRoots) upgradeIcons(root);
  })();
  return spritePromise;
}

/** Registers a shadow root so its fallback icons are swapped for ChatGPT's once the sprite loads. */
export function registerIconRoot(root: ParentNode) {
  iconRoots.add(root);
  if (sprite) upgradeIcons(root);
}

export function upgradeIcons(root: ParentNode) {
  if (!sprite) return;
  for (const svg of root.querySelectorAll<SVGSVGElement>('svg[data-icon]:not([data-sprite])')) {
    const fresh = icon(svg.dataset.icon as keyof typeof ICONS);
    if (fresh.dataset.sprite) { fresh.setAttribute('class', svg.getAttribute('class') ?? 'i'); svg.replaceWith(fresh); }
  }
}

/** Builds an icon: ChatGPT's own sprite symbol when available, else a built-in stroke icon. */
export function icon(name: keyof typeof ICONS): SVGSVGElement {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('class', 'i');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('focusable', 'false');
  svg.dataset.icon = name;
  const href = spriteHref(name);
  if (href) {
    svg.setAttribute('viewBox', '0 0 20 20');
    svg.setAttribute('width', '20');
    svg.setAttribute('height', '20');
    svg.dataset.sprite = '1';
    const use = document.createElementNS(SVG_NS, 'use');
    use.setAttribute('href', href);
    use.setAttribute('fill', 'currentColor');
    svg.appendChild(use);
    return svg;
  }
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '1.7');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  for (const d of ICONS[name]) {
    const p = document.createElementNS(SVG_NS, 'path');
    p.setAttribute('d', d);
    svg.appendChild(p);
  }
  return svg;
}

export const ICONS = {
  download: ['M12 3v12', 'M7 10l5 5 5-5', 'M5 21h14'],
  archive: ['M3 4h18v4H3z', 'M5 8v12h14V8', 'M10 12h4'],
  markdown: ['M4 6h16v12H4z', 'M7 15V9l2.5 3L12 9v6', 'M15 12l2 3 2-3', 'M17 9v6'],
  html: ['M8 9l-3 3 3 3', 'M16 9l3 3-3 3', 'M13.5 6l-3 12'],
  pdf: ['M6 3h9l4 4v14H6z', 'M14 3v5h5', 'M9 13h6', 'M9 17h6'],
  json: ['M8 4c-2 0-2 2-2 4s-1 4-2 4c1 0 2 2 2 4s0 4 2 4', 'M16 4c2 0 2 2 2 4s1 4 2 4c-1 0-2 2-2 4s0 4-2 4'],
  text: ['M5 6h14', 'M5 10h14', 'M5 14h10', 'M5 18h7'],
  copy: ['M9 9h11v11H9z', 'M5 15H4V4h11v1'],
  research: ['M11 4a7 7 0 1 0 0 14 7 7 0 0 0 0-14z', 'M20 20l-4-4', 'M8 11h6', 'M11 8v6'],
  close: ['M6 6l12 12', 'M18 6L6 18'],
  folder: ['M3 6h6l2 2h10v11H3z'],
  list: ['M8 6h13', 'M8 12h13', 'M8 18h13', 'M3 6h.01', 'M3 12h.01', 'M3 18h.01'],
  settings: ['M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6z', 'M19.4 15a1.6 1.6 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.6 1.6 0 0 0-2.7 1.1V21a2 2 0 1 1-4 0v-.1a1.6 1.6 0 0 0-2.7-1.1l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1A1.6 1.6 0 0 0 3.6 15H3a2 2 0 1 1 0-4h.1a1.6 1.6 0 0 0 1.1-2.7l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1A1.6 1.6 0 0 0 9 3.6V3a2 2 0 1 1 4 0v.1a1.6 1.6 0 0 0 2.7 1.1l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.6 1.6 0 0 0 1.1 2.7H21a2 2 0 1 1 0 4h-.1a1.6 1.6 0 0 0-1.5 1.3z'],
  check: ['M5 12l5 5 9-10'],
  alert: ['M12 3l10 18H2z', 'M12 10v5', 'M12 18h.01'],
  stop: ['M6 6h12v12H6z'],
  upload: ['M12 21V9', 'M7 14l5-5 5 5', 'M5 3h14'],
  shield: ['M12 3l8 3v6c0 5-3.5 8-8 9-4.5-1-8-4-8-9V6z', 'M9 12l2 2 4-4'],
  brain: ['M9 4a3 3 0 0 0-3 3v1a3 3 0 0 0-2 5 3 3 0 0 0 2 5 3 3 0 0 0 6 1V4z', 'M15 4a3 3 0 0 1 3 3v1a3 3 0 0 1 2 5 3 3 0 0 1-2 5 3 3 0 0 1-6 1'],
  chevron: ['M6 9l6 6 6-6'],
  info: ['M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18z', 'M12 11v5', 'M12 8h.01'],
} as const;

export function toast(root: ShadowRoot | HTMLElement, text: string, ms = 2600) {
  const container = (root as any).querySelector?.('.root') ?? root;
  const t = h('div', { class: 'toast', role: 'status' }, text);
  container.appendChild(t);
  requestAnimationFrame(() => t.classList.add('show'));
  setTimeout(() => { t.classList.remove('show'); setTimeout(() => t.remove(), 300); }, ms);
}

export function fmtBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  const u = ['KB', 'MB', 'GB', 'TB'];
  let v = n / 1024, i = 0;
  while (v >= 1024 && i < u.length - 1) { v /= 1024; i++; }
  return `${v.toFixed(v < 10 ? 1 : 0)} ${u[i]}`;
}

export function fmtDuration(ms: number): string {
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${s % 60}s`;
  return `${Math.floor(m / 60)}h ${m % 60}m`;
}
