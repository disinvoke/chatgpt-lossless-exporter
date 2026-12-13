// Markdown → safe static HTML (used by conversation.html, report.html and the offline viewer data).
//
// Safety: raw HTML in content is escaped (rendered as text); links are limited to http(s)/mailto/
// relative/#; images to relative/data: — remote images become click-to-load placeholders so
// opening an archive never contacts third parties by default. Math is rendered at export time to
// MathML (no fonts/scripts needed). Code is highlighted at export time.

import { Marked, type Tokens } from 'marked';
import hljs from 'highlight.js/lib/core';
import katex from 'katex';
import { escapeHtml } from '../shared/util.ts';

import javascript from 'highlight.js/lib/languages/javascript';
import typescript from 'highlight.js/lib/languages/typescript';
import python from 'highlight.js/lib/languages/python';
import lua from 'highlight.js/lib/languages/lua';
import json from 'highlight.js/lib/languages/json';
import bash from 'highlight.js/lib/languages/bash';
import shell from 'highlight.js/lib/languages/shell';
import powershell from 'highlight.js/lib/languages/powershell';
import css from 'highlight.js/lib/languages/css';
import xml from 'highlight.js/lib/languages/xml';
import markdown from 'highlight.js/lib/languages/markdown';
import sql from 'highlight.js/lib/languages/sql';
import c from 'highlight.js/lib/languages/c';
import cpp from 'highlight.js/lib/languages/cpp';
import csharp from 'highlight.js/lib/languages/csharp';
import java from 'highlight.js/lib/languages/java';
import go from 'highlight.js/lib/languages/go';
import rust from 'highlight.js/lib/languages/rust';
import yaml from 'highlight.js/lib/languages/yaml';
import ini from 'highlight.js/lib/languages/ini';
import diff from 'highlight.js/lib/languages/diff';
import php from 'highlight.js/lib/languages/php';
import ruby from 'highlight.js/lib/languages/ruby';
import kotlin from 'highlight.js/lib/languages/kotlin';
import swift from 'highlight.js/lib/languages/swift';
import plaintext from 'highlight.js/lib/languages/plaintext';
import glsl from 'highlight.js/lib/languages/glsl';
import dockerfile from 'highlight.js/lib/languages/dockerfile';
import makefile from 'highlight.js/lib/languages/makefile';
import latex from 'highlight.js/lib/languages/latex';
import r from 'highlight.js/lib/languages/r';

const LANGS: Record<string, any> = { javascript, typescript, python, lua, json, bash, shell, powershell, css, xml, markdown, sql, c, cpp, csharp, java, go, rust, yaml, ini, diff, php, ruby, kotlin, swift, plaintext, glsl, dockerfile, makefile, latex, r };
for (const [k, v] of Object.entries(LANGS)) hljs.registerLanguage(k, v);
hljs.registerAliases(['luau', 'rbxlua', 'roblox'], { languageName: 'lua' });
hljs.registerAliases(['html', 'svg', 'vue'], { languageName: 'xml' });
hljs.registerAliases(['js', 'jsx', 'mjs', 'cjs', 'node'], { languageName: 'javascript' });
hljs.registerAliases(['ts', 'tsx'], { languageName: 'typescript' });
hljs.registerAliases(['py', 'python3', 'py3'], { languageName: 'python' });
hljs.registerAliases(['sh', 'zsh', 'console'], { languageName: 'bash' });
hljs.registerAliases(['ps1', 'pwsh', 'ps'], { languageName: 'powershell' });
hljs.registerAliases(['c#', 'cs'], { languageName: 'csharp' });
hljs.registerAliases(['c++', 'hpp', 'cc'], { languageName: 'cpp' });
hljs.registerAliases(['yml'], { languageName: 'yaml' });
hljs.registerAliases(['toml'], { languageName: 'ini' });
hljs.registerAliases(['text', 'txt', 'plain'], { languageName: 'plaintext' });
hljs.registerAliases(['md'], { languageName: 'markdown' });
hljs.registerAliases(['tex'], { languageName: 'latex' });
hljs.registerAliases(['hlsl'], { languageName: 'glsl' });

export function highlightCode(code: string, lang: string | null | undefined): { html: string; language: string | null } {
  const l = (lang ?? '').trim().toLowerCase().split(/[\s{]/)[0];
  if (l && hljs.getLanguage(l) && code.length < 400_000) {
    try { return { html: hljs.highlight(code, { language: l, ignoreIllegals: true }).value, language: l }; } catch { /* fall through */ }
  }
  return { html: escapeHtml(code), language: l || null };
}

/**
 * A link target that is safe in exported pages: http(s), mailto, in-page anchors and plain relative
 * paths. Protocol-relative links are pinned to https (opened from disk they would otherwise resolve
 * to file://host/…, a network share on Windows); backslash paths and every other scheme
 * (javascript:, data:, file:, vbscript:…) are refused.
 */
export function safeHref(href: string | null | undefined): string | null {
  if (!href) return null;
  // Browsers ignore tabs/newlines inside URLs and treat "\" like "/"; normalize the same way first.
  const h = href.trim().replace(/[\t\n\r]/g, '');
  if (!h) return null;
  if (/^(https?:|mailto:)/i.test(h)) return h;
  if (/^#/.test(h)) return h;
  if (/^[\\/][\\/]/.test(h)) return /^\/\/[^\\/]/.test(h) ? `https:${h}` : null;
  if (h.includes('\\')) return null;
  if (/^[a-z][a-z0-9+.-]*:/i.test(h)) return null;
  return h; // relative
}

/** For URLs that should point to the web (sources, pages opened by research): http(s) only. */
export function webHref(url: string | null | undefined): string | null {
  const h = safeHref(url);
  return h && /^https?:\/\//i.test(h) ? h : null;
}

function isRemote(src: string) { return /^https?:/i.test(src); }

export function mathToHtml(tex: string, display: boolean): string {
  try {
    return katex.renderToString(tex, { displayMode: display, output: 'mathml', throwOnError: false, strict: 'ignore', trust: false });
  } catch {
    return `<code class="math-fallback">${escapeHtml(tex)}</code>`;
  }
}

const mathBlock = {
  name: 'mathBlock', level: 'block' as const,
  start(src: string) { const m = src.match(/(^|\n)[ \t]*(\$\$|\\\[)/); return m ? m.index! + (m[1] ? 1 : 0) : undefined; },
  tokenizer(src: string) {
    const m = src.match(/^[ \t]*\$\$([\s\S]+?)\$\$[ \t]*(?:\n|$)/) ?? src.match(/^[ \t]*\\\[([\s\S]+?)\\\][ \t]*(?:\n|$)/);
    if (m) return { type: 'mathBlock', raw: m[0], text: m[1].trim() };
    return undefined;
  },
  renderer(t: any) { return `<div class="math-display">${mathToHtml(t.text, true)}</div>\n`; },
};

const mathInline = {
  name: 'mathInline', level: 'inline' as const,
  start(src: string) { const i = src.search(/\\\(|\\\[|\$\$/); return i < 0 ? undefined : i; },
  tokenizer(src: string) {
    let m = src.match(/^\\\(([\s\S]+?)\\\)/);
    if (m) return { type: 'mathInline', raw: m[0], text: m[1].trim(), display: false };
    m = src.match(/^\\\[([\s\S]+?)\\\]/);
    if (m) return { type: 'mathInline', raw: m[0], text: m[1].trim(), display: true };
    m = src.match(/^\$\$([^\n]+?)\$\$/);
    if (m) return { type: 'mathInline', raw: m[0], text: m[1].trim(), display: false };
    return undefined;
  },
  renderer(t: any) { return mathToHtml(t.text, t.display); },
};

export interface MdHtmlOptions { remoteImages?: boolean; idPrefix?: string }

function makeMarked(opts: MdHtmlOptions) {
  const m = new Marked({ gfm: true, breaks: false, async: false });
  m.use({
    extensions: [mathBlock, mathInline],
    renderer: {
      html(token: Tokens.HTML | Tokens.Tag) {
        // Raw HTML from conversation content is untrusted: show it as text.
        const t = token.text;
        return 'block' in token && (token as Tokens.HTML).block ? `<pre class="raw-html">${escapeHtml(t)}</pre>` : escapeHtml(t);
      },
      code(token: Tokens.Code) {
        const { html, language } = highlightCode(token.text, token.lang);
        const lang = language ? `<span class="code-lang">${escapeHtml(language)}</span>` : '';
        return `<div class="code-block">${lang}<button class="copy-code" type="button" title="Copy">Copy</button><pre><code class="hljs${language ? ` language-${escapeHtml(language)}` : ''}">${html}</code></pre></div>\n`;
      },
      link(token: Tokens.Link) {
        const href = safeHref(token.href);
        const text = this.parser.parseInline(token.tokens);
        if (!href) return text;
        const ext = /^https?:/i.test(href);
        return `<a href="${escapeHtml(href)}"${token.title ? ` title="${escapeHtml(token.title)}"` : ''}${ext ? ' target="_blank" rel="noopener noreferrer nofollow"' : ''}>${text}</a>`;
      },
      image(token: Tokens.Image) {
        const raw = (token.href ?? '').trim();
        const alt = escapeHtml(token.text ?? '');
        // data: images stay inline; everything else must pass safeHref (which also pins
        // protocol-relative "//host" sources to https, so they are treated as remote below).
        const src = /^data:image\//i.test(raw) ? raw : safeHref(raw) ?? '';
        if (!src || /^(mailto:|#)/i.test(src)) return alt;
        if (/^data:image\//i.test(src) || !/^[a-z][a-z0-9+.-]*:/i.test(src)) return `<img src="${escapeHtml(src)}" alt="${alt}" loading="lazy">`;
        if (isRemote(src)) {
          if (opts.remoteImages) return `<img src="${escapeHtml(src)}" alt="${alt}" loading="lazy" referrerpolicy="no-referrer">`;
          return `<a class="remote-image" href="${escapeHtml(src)}" target="_blank" rel="noopener noreferrer nofollow" data-remote-src="${escapeHtml(src)}">🖼 ${alt || 'remote image'}</a>`;
        }
        return alt;
      },
      checkbox({ checked }: Tokens.Checkbox) { return `<input type="checkbox" disabled${checked ? ' checked' : ''}> `; },
      table(token: Tokens.Table) {
        const head = token.header.map((c, i) => `<th${token.align[i] ? ` style="text-align:${token.align[i]}"` : ''}>${this.parser.parseInline(c.tokens)}</th>`).join('');
        const body = token.rows.map(r => `<tr>${r.map((c, i) => `<td${token.align[i] ? ` style="text-align:${token.align[i]}"` : ''}>${this.parser.parseInline(c.tokens)}</td>`).join('')}</tr>`).join('\n');
        return `<div class="table-wrap"><table><thead><tr>${head}</tr></thead><tbody>${body}</tbody></table></div>\n`;
      },
    },
  });
  return m;
}

const cache = new Map<string, Marked>();

export function markdownToHtml(md: string, opts: MdHtmlOptions = {}): string {
  const key = JSON.stringify(opts);
  let m = cache.get(key);
  if (!m) { m = makeMarked(opts); cache.set(key, m); }
  try {
    return m.parse(md) as string;
  } catch (e) {
    return `<pre class="render-error">${escapeHtml(md)}</pre>`;
  }
}
