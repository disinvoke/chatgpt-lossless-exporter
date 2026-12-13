// The export panel injected into chatgpt.com: a floating sheet styled after ChatGPT's own components.
// Closed shadow root; no page script access; all content built from DOM nodes (no innerHTML).

import { h, clear, icon, toast, fmtBytes, fmtDuration, loadSprite, registerIconRoot } from './dom.ts';
import { UI_CSS } from './styles.ts';
import {
  getEngine, applyPacing, loadSettings, saveSettings, loadJob, saveJob, downloadBlob, downloadText, copyText, scrubLive, archiveName,
  analyzeConversation, runArchive, exportOneZip, pickDirectory, type Analyzed, type JobState,
} from '../engine.ts';
import { PRESETS, defaultSettings, type ExportSettings } from '../../jobs/settings.ts';
import { buildInventory, type InventoryItem, type InventoryResult } from '../../jobs/inventory.ts';
import type { ExportProgress, ManifestEntry } from '../../jobs/exporter.ts';
import { ArchiveSession } from '../../jobs/exporter.ts';
import { readImportSource, importConversations } from '../../jobs/import.ts';
import { ZipSink } from '../../archive/sink.ts';
import { listZip, readZipEntry } from '../../archive/zip.ts';
import { renderConversationMarkdown, renderMessagesMarkdown, renderResearchDocument } from '../../render/markdown.ts';
import { renderConversationHtml, renderResearchHtmlDocument } from '../../render/html.ts';
import { renderPlainText, llmContextPack } from '../../render/formats.ts';
import { downloadAsset } from '../../provider/assets.ts';
import { validateConversation, statusLabel } from '../../validate/completeness.ts';
import { blocksToPlainText, contentToBlocks } from '../../model/content.ts';
import { stripAllMarkers } from '../../model/citations.ts';
import { Sha256 } from '../../shared/hash.ts';
import { buildDocx } from '../../render/office.ts';
import { errorMessage, isAbortError, jsonStringify, parseConversationRef, randomId, nowIso, slugify, formatDateTime } from '../../shared/util.ts';
import type { NormConversation } from '../../model/types.ts';

type Tab = 'chat' | 'messages' | 'many' | 'settings' | 'tools';
type IconName = Parameters<typeof icon>[0];

export class Panel {
  readonly host: HTMLElement;
  readonly shadow: ShadowRoot;
  private root: HTMLElement;
  private drawer: HTMLElement;
  private backdrop: HTMLElement;
  private bodyEl: HTMLElement;
  private footEl: HTMLElement;
  private subEl: HTMLElement;
  private tabsEl: HTMLElement;
  private tab: Tab = 'chat';
  settings: ExportSettings = defaultSettings();
  private analyzed: { id: string; at: number; data: Analyzed } | null = null;
  private analyzing: Promise<Analyzed> | null = null;
  private abort: AbortController | null = null;
  private progress: { p: ExportProgress | null; started: number; entries: ManifestEntry[]; label: string; parts: { n: number; bytes: number }[]; done?: string; error?: string } | null = null;
  private inventory: InventoryResult | null = null;
  private selected = new Set<string>();
  private filter = { q: '', project: '', from: '', to: '', archived: true };
  private msgSelection = new Set<string>();
  private target: 'zip' | 'directory' = 'zip';
  private includeAccount = false;
  private pendingJob: JobState | null = null;
  private lastFocus: Element | null = null;

  constructor() {
    this.host = h('div', { id: 'clx-exporter-root' });
    this.host.style.cssText = 'all:initial;position:fixed;top:0;left:0;width:0;height:0;z-index:2147483600';
    this.shadow = this.host.attachShadow({ mode: 'closed' });
    this.shadow.appendChild(h('style', null, UI_CSS));
    this.subEl = h('span', { class: 'sub' });
    this.tabsEl = h('div', { class: 'tabs', role: 'tablist' });
    this.bodyEl = h('div', { class: 'body' });
    this.footEl = h('div', { class: 'foot hidden', 'aria-live': 'polite' });
    this.backdrop = h('div', { class: 'backdrop', on: { click: () => this.close() } });
    this.drawer = h('aside', { class: 'drawer', role: 'dialog', 'aria-label': 'Export conversations', 'aria-modal': 'true', tabindex: '-1' },
      h('div', { class: 'dhead' },
        h('h2', null, 'Export', this.subEl),
        h('button', { class: 'iconbtn', title: 'Close (Esc)', 'aria-label': 'Close', on: { click: () => this.close() } }, icon('close'))),
      this.tabsEl, this.bodyEl, this.footEl);
    this.root = h('div', { class: 'root' }, this.backdrop, this.drawer);
    this.shadow.appendChild(this.root);
    this.drawer.addEventListener('keydown', e => { if ((e as KeyboardEvent).key === 'Escape') { e.stopPropagation(); this.close(); } });
    document.documentElement.appendChild(this.host);
    registerIconRoot(this.shadow);
    void loadSprite();
    this.syncTheme();
    new MutationObserver(() => this.syncTheme()).observe(document.documentElement, { attributes: true, attributeFilter: ['class', 'style', 'data-theme'] });
    void this.init();
  }

  private async init() {
    this.settings = await loadSettings();
    applyPacing(this.settings);
    this.pendingJob = await loadJob();
    if (this.pendingJob?.finished) { this.pendingJob = null; await saveJob(null); }
  }

  syncTheme() {
    const d = document.documentElement;
    const dark = d.classList.contains('dark') || (!d.classList.contains('light') && matchMedia('(prefers-color-scheme: dark)').matches);
    this.root.classList.toggle('dark', dark);
  }

  get isOpen() { return this.drawer.classList.contains('open'); }

  open(tab?: Tab) {
    if (tab) this.tab = tab;
    if (!this.isOpen) this.lastFocus = document.activeElement;
    this.drawer.classList.add('open');
    this.backdrop.classList.add('open');
    this.render();
    // Move focus into the dialog without painting a focus ring (like ChatGPT's own dialogs).
    setTimeout(() => this.drawer.focus({ preventScroll: true }), 60);
  }
  close() {
    if (!this.isOpen) return;
    this.drawer.classList.remove('open');
    this.backdrop.classList.remove('open');
    (this.lastFocus as HTMLElement | null)?.focus?.();
  }
  toggle(tab?: Tab) { if (this.isOpen && (!tab || tab === this.tab)) this.close(); else this.open(tab); }

  toast(text: string) { toast(this.shadow, text); }

  currentId(): string | null {
    const r = parseConversationRef(location.href);
    return r && r.kind === 'conversation' && /\/c\/[0-9a-f-]{36}/i.test(location.pathname) ? r.id : null;
  }

  private currentTitle(): string {
    const t = document.title.replace(/\s*[-|]\s*ChatGPT\s*$/i, '').trim();
    return t && t !== 'ChatGPT' ? t : 'This conversation';
  }

  // ------------------------------------------------------------------ building blocks

  /** Settings-style row: label + description on the left, a switch on the right. */
  private opt(label: string, value: boolean, onChange: (v: boolean) => void, desc?: string): HTMLElement {
    const sw = h('input', { type: 'checkbox', class: 'switch', role: 'switch', checked: value, 'aria-checked': String(value) }) as HTMLInputElement;
    sw.addEventListener('change', () => { sw.setAttribute('aria-checked', String(sw.checked)); onChange(sw.checked); void saveSettings(this.settings); });
    return h('label', { class: 'opt' }, h('div', { class: 'tx' }, h('div', { class: 'lb' }, label), desc ? h('div', { class: 'ds' }, desc) : null), sw);
  }

  private inlineCheck(label: string, value: boolean, onChange: (v: boolean) => void): HTMLElement {
    const cb = h('input', { type: 'checkbox', class: 'cb', checked: value }) as HTMLInputElement;
    cb.addEventListener('change', () => onChange(cb.checked));
    return h('label', { class: 'inline' }, cb, label);
  }

  private select(options: [string, string][], value: string, onChange: (v: string) => void, title?: string): HTMLElement {
    const s = h('select', { title: title ?? '', on: { change: (e: Event) => onChange((e.target as HTMLSelectElement).value) } },
      options.map(([v, l]) => h('option', { value: v, selected: v === value }, l))) as HTMLSelectElement;
    s.value = value;
    return h('span', { class: 'sel' }, s, icon('chevron'));
  }

  private cardHead(ic: IconName, title: string, desc?: string | null, extra?: HTMLElement | null): HTMLElement {
    return h('div', { class: 'card-head' }, h('div', { class: 'ic' }, icon(ic)), h('div', { class: 'tt' }, h('h3', null, title), desc ? h('p', null, desc) : null), extra ?? null);
  }

  private banner(kind: 'ok' | 'warn' | 'err' | 'info', ...content: (Node | string | null)[]): HTMLElement {
    const ic: IconName = kind === 'ok' ? 'check' : kind === 'info' ? 'info' : 'alert';
    return h('div', { class: `banner ${kind}` }, icon(ic), h('div', { class: 'bt' }, ...content));
  }

  // ------------------------------------------------------------------ rendering

  render() {
    const id = this.currentId();
    this.subEl.textContent = id ? (this.analyzed?.id === id ? this.analyzed.data.conv.title ?? this.currentTitle() : this.currentTitle()) : 'Your conversations';
    clear(this.tabsEl);
    const tabs: [Tab, string][] = [['chat', 'This chat'], ['messages', 'Messages'], ['many', 'Many chats'], ['settings', 'Settings'], ['tools', 'Tools']];
    for (const [k, label] of tabs) {
      this.tabsEl.appendChild(h('button', { class: `tab${this.tab === k ? ' active' : ''}`, role: 'tab', 'aria-selected': String(this.tab === k), on: { click: () => { this.tab = k; this.render(); } } }, label));
    }
    clear(this.bodyEl);
    if (this.pendingJob && !this.abort && this.tab !== 'settings') this.bodyEl.appendChild(this.resumeBanner());
    switch (this.tab) {
      case 'chat': this.renderChat(); break;
      case 'messages': this.renderMessages(); break;
      case 'many': this.renderMany(); break;
      case 'settings': this.renderSettings(); break;
      case 'tools': this.renderTools(); break;
    }
    this.renderFoot();
  }

  private resumeBanner(): HTMLElement {
    const j = this.pendingJob!;
    return this.banner('warn',
      h('b', null, 'Unfinished export'), h('br'),
      h('span', { class: 'muted' }, `${j.scope}: ${j.done.length} of ${j.items.length} conversations saved (${j.target === 'zip' ? `${j.parts} ZIP part(s) downloaded` : 'folder'}). Started ${formatDateTime(j.started_at)}.`),
      h('div', { class: 'row', style: 'margin-top:10px' },
        h('button', { class: 'btn sm primary', on: { click: () => this.resumeJob() } }, 'Resume'),
        h('button', { class: 'btn sm ghost', on: { click: async () => { await saveJob(null); this.pendingJob = null; this.render(); } } }, 'Discard')));
  }

  private renderChat() {
    const id = this.currentId();
    if (!id) {
      this.bodyEl.appendChild(h('div', { class: 'card' }, this.cardHead('list', 'No conversation open', 'Open a conversation to export it, or export several — up to your whole history — from Many chats.'),
        h('div', { class: 'actions' }, h('button', { class: 'btn primary', on: { click: () => { this.tab = 'many'; this.render(); } } }, 'Many chats'))));
      return;
    }
    const a = this.analyzed?.id === id ? this.analyzed.data : null;
    const busy = !!this.abort;

    const info = h('div', { class: 'card' });
    const c = a?.conv;
    info.appendChild(h('div', { class: 'card-head' },
      h('div', { class: 'tt' },
        h('h3', { style: 'white-space:nowrap;overflow:hidden;text-overflow:ellipsis' }, c?.title ?? this.currentTitle()),
        h('p', null, c ? `Updated ${formatDateTime(c.update_time)}` : 'Check what will be exported before downloading.')),
      h('button', { class: 'btn sm soft', disabled: busy, title: 'Read the conversation (nothing is downloaded)', on: { click: () => this.analyze(true) } }, c ? 'Refresh' : 'Analyze')));
    if (c) {
      const chips = [
        `${c.stats.visible_messages} messages`, c.stats.branches > 1 ? `${c.stats.branches} branches` : '', c.stats.hidden_messages ? `${c.stats.hidden_messages} hidden & tool` : '',
        c.research.length ? `${c.research.length} deep research` : '', c.canvases.length ? `${c.canvases.length} canvas` : '', c.stats.assets ? `${c.stats.assets} files` : '',
        c.stats.sources ? `${c.stats.sources} sources` : '', `~${Math.round(c.stats.est_tokens / 1000)}k tokens`, ...Object.keys(c.stats.models).slice(0, 3),
      ].filter(Boolean);
      info.appendChild(h('div', { class: 'chips' }, chips.map(t => h('span', { class: 'chip' }, t))));
      for (const r of c.research) {
        const ok = !!r.report.markdown;
        info.appendChild(h('div', { class: 'research-line' },
          h('span', { class: `s chip ${ok ? 'ok' : 'err'}` }, h('span', { class: 'dot' }), ok ? 'Report' : 'Missing'),
          h('span', { class: 'n' }, r.title ?? 'Deep research', h('span', { class: 'faint' }, ` · ${r.report.chars.toLocaleString()} chars · ${r.sources.length} sources · ${r.activity.length} steps`))));
      }
      const issues = c.issues.filter(i => i.severity !== 'info');
      if (issues.length) info.appendChild(h('p', { style: 'margin-top:8px' }, `${issues.length} note${issues.length > 1 ? 's' : ''}: ${issues.slice(0, 2).map(i => i.message).join(' · ')}`));
    }
    this.bodyEl.appendChild(info);

    this.bodyEl.appendChild(h('div', { class: 'card' },
      this.cardHead('archive', 'Lossless archive', 'Every branch, hidden & tool message, Deep Research report with activity and sources, original files, canvases and raw data — with Markdown, HTML, JSON and a completeness report.'),
      h('div', { class: 'actions' }, h('button', { class: 'btn primary', disabled: busy, on: { click: () => this.exportLossless() } }, icon('download'), 'Download ZIP'))));

    this.bodyEl.appendChild(h('div', { class: 'section-title' }, 'Quick export'));
    const q = (label: string, ic: IconName, fn: () => void, title?: string) => h('button', { class: 'qa', title: title ?? label, disabled: busy, on: { click: fn } }, icon(ic), h('span', { class: 'l' }, label));
    this.bodyEl.appendChild(h('div', { class: 'qa-grid' },
      q('Markdown', 'markdown', () => this.quick('md')),
      q('HTML', 'html', () => this.quick('html'), 'One self-contained HTML file with images embedded'),
      q('PDF', 'pdf', () => this.quick('pdf'), 'Opens a print view — choose “Save as PDF”'),
      q('JSON', 'json', () => this.quick('json'), 'The complete conversation graph'),
      q('Word', 'text', () => this.quick('docx'), 'A .docx document with headings, tables and links'),
      q('Plain text', 'text', () => this.quick('txt')),
      q('Research reports', 'research', () => this.quick('research'), 'Each Deep Research report as Markdown and HTML'),
      q('Copy Markdown', 'copy', () => this.quick('copy')),
      q('Copy for another AI', 'brain', () => this.quick('llm'), 'Compact Markdown without reasoning or tool noise'),
    ));

    const r = this.settings.render;
    this.bodyEl.appendChild(h('div', { class: 'section-title' }, 'Readable formats include'));
    this.bodyEl.appendChild(h('div', { class: 'opts' },
      this.opt('Reasoning summaries', r.includeReasoning, v => { r.includeReasoning = v; }),
      this.opt('Tool calls and results', r.includeToolActivity, v => { r.includeToolActivity = v; }, 'Searches, code, apps'),
      this.opt('Deep Research activity', r.includeResearchActivity, v => { r.includeResearchActivity = v; }),
      this.opt('Hidden and system messages', r.includeHidden, v => { r.includeHidden = v; r.includeSystem = v; }),
      this.opt('Timestamps and model names', r.timestamps, v => { r.timestamps = v; r.modelLabels = v; })));
    this.bodyEl.appendChild(h('div', { class: 'hint' }, h('span', { class: 'kbd' }, 'Alt Shift E'), 'open', h('span', { class: 'kbd' }, 'Alt Shift M'), 'copy Markdown', h('span', { class: 'kbd' }, 'Alt Shift S'), 'lossless ZIP'));
  }

  private renderMessages() {
    const id = this.currentId();
    if (!id) { this.bodyEl.appendChild(h('div', { class: 'card' }, this.cardHead('list', 'No conversation open', 'Open a conversation to pick messages from it.'))); return; }
    const a = this.analyzed?.id === id ? this.analyzed.data : null;
    if (!a) {
      this.bodyEl.appendChild(h('div', { class: 'card' }, this.cardHead('list', 'Pick messages to export', 'Reads the conversation, including every branch, so you can choose individual messages.'),
        h('div', { class: 'actions' }, h('button', { class: 'btn primary', disabled: !!this.abort, on: { click: async () => { await this.analyze(true); this.render(); } } }, 'Load messages'))));
      return;
    }
    const c = a.conv;
    const path = c.active_path.filter(nid => { const n = c.nodes[nid]; return n?.message && !n.derived.hidden && (n.derived.kind === 'user' || n.derived.kind === 'assistant' || n.derived.kind === 'research-report'); });
    const list = h('div', { class: 'list' });
    const sel = this.msgSelection;
    const countEl = h('span', { class: 'chip' });
    const refreshCount = () => { countEl.textContent = `${sel.size} selected`; };
    for (const nid of path) {
      const n = c.nodes[nid];
      const text = stripAllMarkers(blocksToPlainText(contentToBlocks(n.message.content, { role: n.derived.role, authorName: n.derived.author_name, recipient: n.derived.recipient, metadata: n.message.metadata ?? {} })), n.message);
      const cb = h('input', { type: 'checkbox', class: 'cb', checked: sel.has(nid) }) as HTMLInputElement;
      cb.addEventListener('change', () => { if (cb.checked) sel.add(nid); else sel.delete(nid); refreshCount(); });
      list.appendChild(h('label', { class: `li role-${n.derived.role}` }, cb, h('div', { class: 'main' },
        h('div', { class: 't' }, n.derived.role === 'user' ? 'You' : `ChatGPT${n.derived.model ? ` · ${n.derived.model}` : ''}`),
        h('div', { class: 'snip' }, text.slice(0, 220) || '(no text)'),
        h('div', { class: 'm' }, formatDateTime(n.derived.create_time)))));
    }
    refreshCount();
    const setAll = (pred: (nid: string) => boolean) => { sel.clear(); for (const nid of path) if (pred(nid)) sel.add(nid); this.render(); };
    this.bodyEl.appendChild(h('div', { class: 'row', style: 'margin:4px 0 10px' },
      h('button', { class: 'btn sm soft', on: { click: () => setAll(() => true) } }, 'All'),
      h('button', { class: 'btn sm soft', on: { click: () => setAll(() => false) } }, 'None'),
      h('button', { class: 'btn sm soft', on: { click: () => setAll(nid => c.nodes[nid].derived.role === 'user') } }, 'My prompts'),
      h('button', { class: 'btn sm soft', on: { click: () => setAll(nid => c.nodes[nid].derived.role !== 'user') } }, 'Answers'),
      h('span', { class: 'spacer' }), countEl));
    this.bodyEl.appendChild(h('div', { class: 'listwrap' }, list));
    const ids = () => path.filter(x => sel.has(x));
    const need = () => { if (!sel.size) { this.toast('Select at least one message'); return false; } return true; };
    this.bodyEl.appendChild(h('div', { class: 'row', style: 'margin-top:12px;justify-content:flex-end' },
      h('button', { class: 'btn', on: { click: () => { if (!need()) return; downloadText(renderMessagesMarkdown(c, ids(), { ...this.settings.render, frontmatter: false }), archiveName(`${c.title ?? 'messages'} (selection)`, '.md'), 'text/markdown;charset=utf-8'); } } }, icon('markdown'), 'Markdown'),
      h('button', { class: 'btn', on: { click: () => { if (!need()) return; const html = renderConversationHtml(c, { render: { ...this.settings.render, messageFilter: new Set(ids()) } }); downloadText(html, archiveName(`${c.title ?? 'messages'} (selection)`, '.html'), 'text/html;charset=utf-8'); } } }, icon('html'), 'HTML'),
      h('button', { class: 'btn primary', on: { click: async () => { if (!need()) return; await copyText(renderMessagesMarkdown(c, ids(), this.settings.render)); this.toast(`Copied ${sel.size} message${sel.size > 1 ? 's' : ''} as Markdown`); } } }, icon('copy'), 'Copy')));
  }

  private renderMany() {
    const busy = !!this.abort;
    const inc = { archived: this.filter.archived, projects: true };
    const card = h('div', { class: 'card' },
      this.cardHead('list', 'Choose conversations', 'Loads your history, archived chats and projects so you can pick what to export. Large exports are paced for ChatGPT’s rate limits and can be resumed.'));
    card.appendChild(h('div', { class: 'actions', style: 'justify-content:space-between;align-items:center' },
      this.inventory ? h('span', { class: 'chip' }, `${this.inventory.items.length} conversations · ${this.inventory.projects.length} projects`) : h('span'),
      h('button', { class: `btn ${this.inventory ? 'soft' : 'primary'}`, disabled: busy, on: { click: () => this.loadInventory(inc) } }, this.inventory ? 'Reload list' : 'Load conversation list')));
    if (this.inventory?.issues.length) card.appendChild(h('p', { style: 'margin-top:8px;color:var(--warn)' }, this.inventory.issues.join(' ')));
    this.bodyEl.appendChild(card);
    if (!this.inventory) {
      this.bodyEl.appendChild(this.destinationCard(null));
      return;
    }
    const inv = this.inventory;
    const search = h('input', { type: 'search', placeholder: 'Search titles', value: this.filter.q, 'aria-label': 'Search titles' }) as HTMLInputElement;
    const projOptions: [string, string][] = [['', 'All chats'], ['__none', 'Not in a project'], ...inv.projects.map(p => [p.id, p.name] as [string, string])];
    const listEl = h('div', { class: 'list' });
    const countEl = h('span', { class: 'chip' });
    const visible = (): InventoryItem[] => inv.items.filter(it => {
      const f = this.filter;
      if (f.q && !(it.title ?? '').toLowerCase().includes(f.q.toLowerCase())) return false;
      if (f.project === '__none' && it.project_id) return false;
      if (f.project && f.project !== '__none' && it.project_id !== f.project) return false;
      if (!f.archived && it.is_archived) return false;
      const d = (it.update_time ?? '').slice(0, 10);
      if (f.from && d < f.from) return false;
      if (f.to && d > f.to) return false;
      return true;
    });
    const drawList = () => {
      clear(listEl);
      const items = visible();
      for (const it of items.slice(0, 1500)) {
        const cb = h('input', { type: 'checkbox', class: 'cb', checked: this.selected.has(it.id) }) as HTMLInputElement;
        cb.addEventListener('change', () => { if (cb.checked) this.selected.add(it.id); else this.selected.delete(it.id); countEl.textContent = `${this.selected.size} selected`; syncExport(); });
        listEl.appendChild(h('label', { class: 'li' }, cb, h('div', { class: 'main' }, h('div', { class: 't' }, it.title ?? 'Untitled'),
          h('div', { class: 'm' }, h('span', null, (it.update_time ?? '').slice(0, 10)), it.project_name ? h('span', null, it.project_name) : null, it.is_archived ? h('span', null, 'Archived') : null))));
      }
      if (items.length > 1500) listEl.appendChild(h('div', { class: 'li note' }, `…and ${items.length - 1500} more. Narrow the list, or use Select all shown to include them.`));
      if (!items.length) listEl.appendChild(h('div', { class: 'li note' }, 'No conversations match.'));
      countEl.textContent = `${this.selected.size} selected`;
      syncExport();
    };
    const from = h('input', { type: 'date', value: this.filter.from, title: 'Updated on or after', 'aria-label': 'Updated on or after' }) as HTMLInputElement;
    const to = h('input', { type: 'date', value: this.filter.to, title: 'Updated on or before', 'aria-label': 'Updated on or before' }) as HTMLInputElement;
    search.addEventListener('input', () => { this.filter.q = search.value; drawList(); });
    from.addEventListener('change', () => { this.filter.from = from.value; drawList(); });
    to.addEventListener('change', () => { this.filter.to = to.value; drawList(); });
    this.bodyEl.appendChild(h('div', { class: 'field' }, search));
    this.bodyEl.appendChild(h('div', { class: 'filters' },
      this.select(projOptions, this.filter.project, v => { this.filter.project = v; drawList(); }, 'Project'),
      h('label', { class: 'dl' }, h('span', null, 'From'), from), h('label', { class: 'dl' }, h('span', null, 'To'), to)));
    this.bodyEl.appendChild(h('div', { class: 'row', style: 'margin-bottom:10px' },
      h('button', { class: 'btn sm soft', on: { click: () => { for (const it of visible()) this.selected.add(it.id); drawList(); } } }, 'Select all shown'),
      h('button', { class: 'btn sm ghost', on: { click: () => { this.selected.clear(); drawList(); } } }, 'Clear'),
      h('span', { class: 'spacer' }),
      this.inlineCheck('Archived', this.filter.archived, v => { this.filter.archived = v; drawList(); }), countEl));
    this.bodyEl.appendChild(h('div', { class: 'listwrap' }, listEl));
    const dest = this.destinationCard(inv);
    const exportBtn = dest.querySelector<HTMLButtonElement>('[data-export-selected]')!;
    const syncExport = () => { const n = this.selected.size; exportBtn.disabled = busy || !n; exportBtn.lastChild!.textContent = n ? `Export ${n} selected` : 'Export selected'; };
    drawList();
    this.bodyEl.appendChild(dest);
  }

  private destinationCard(inv: InventoryResult | null): HTMLElement {
    const busy = !!this.abort;
    const card = h('div', { class: 'card', style: 'margin-top:12px' });
    const seg = h('div', { class: 'seg', role: 'radiogroup', 'aria-label': 'Destination' },
      h('button', { class: this.target === 'zip' ? 'on' : '', role: 'radio', 'aria-checked': String(this.target === 'zip'), on: { click: () => { this.target = 'zip'; this.render(); } } }, 'ZIP download'),
      h('button', { class: this.target === 'directory' ? 'on' : '', role: 'radio', 'aria-checked': String(this.target === 'directory'), on: { click: () => { this.target = 'directory'; this.render(); } } }, 'Folder'));
    card.appendChild(h('div', { class: 'card-head' }, h('div', { class: 'tt' }, h('h3', null, 'Save to')), seg));
    card.appendChild(h('p', { style: 'margin-top:8px' }, this.target === 'zip'
      ? `Downloads ZIP archives; big exports are split into ~${fmtBytes(this.settings.zipPartBytes)} parts, each with its own offline viewer.`
      : 'Writes straight into a folder you choose. Exporting into the same folder again only adds what changed.'));
    card.appendChild(h('div', { class: 'opts', style: 'margin-top:4px' },
      this.opt('Include account data', this.includeAccount, v => { this.includeAccount = v; }, 'Memories, custom instructions, settings, scheduled tasks, project details')));
    card.appendChild(h('div', { class: 'actions' },
      h('button', { class: 'btn', disabled: busy, title: 'Lists everything first, then exports it all', on: { click: () => this.exportEverything() } }, 'Export entire history'),
      h('button', { class: 'btn primary', 'data-export-selected': '1', disabled: busy || !inv || !this.selected.size, on: { click: () => this.exportMany(inv!.items.filter(i => this.selected.has(i.id)), `${this.selected.size} conversations`) } }, icon('download'), 'Export selected')));
    return card;
  }

  private renderSettings() {
    const s = this.settings;
    const save = () => { void saveSettings(this.settings); applyPacing(this.settings); };
    this.bodyEl.appendChild(h('div', { class: 'group-title', style: 'margin-top:4px' }, 'Preset'));
    const presets = h('div', { class: 'presets', style: 'margin-top:8px' });
    for (const [k, p] of Object.entries(PRESETS)) {
      presets.appendChild(h('button', { class: `preset${s.preset === k ? ' on' : ''}`, 'aria-pressed': String(s.preset === k), on: { click: () => { this.settings = p.apply(this.settings); save(); this.render(); } } }, h('b', null, p.label), h('span', null, p.description)));
    }
    this.bodyEl.appendChild(presets);
    const custom = () => { s.preset = 'custom'; save(); };
    const f = s.formats;
    this.bodyEl.appendChild(h('div', { class: 'group-title' }, 'Archive contents'));
    const fmt: [keyof typeof f, string, string?][] = [
      ['markdown', 'Markdown'], ['html', 'HTML', 'Self-contained pages'], ['normalizedJson', 'Normalized JSON', 'Every node, branch, research run and file'],
      ['raw', 'Raw API responses', 'Original server data with provenance; credentials redacted'], ['jsonl', 'Messages JSONL'], ['txt', 'Plain text'],
      ['allBranches', 'Each branch as its own file'], ['researchSeparate', 'Deep Research reports as separate files'], ['canvasFiles', 'Canvas and writing blocks as files'],
      ['officialJson', 'conversations.json', 'Same format as ChatGPT’s data export'], ['csv', 'CSV tables'], ['xlsx', 'Excel workbook', 'Conversations and messages sheets'], ['sql', 'SQLite script', 'Load with sqlite3 archive.db < archive.sql'], ['docx', 'Word documents', 'One .docx per conversation'], ['rag', 'RAG chunks (JSONL)'], ['llmPack', 'LLM context pack'], ['viewer', 'Offline viewer', 'index.html with search'],
    ];
    this.bodyEl.appendChild(h('div', { class: 'opts' }, fmt.map(([k, label, d]) => this.opt(label, f[k], v => { f[k] = v; custom(); }, d))));
    this.bodyEl.appendChild(h('div', { class: 'group-title' }, 'Data sources'));
    this.bodyEl.appendChild(h('div', { class: 'opts' },
      this.opt('Full history', s.representations.batch, v => { s.representations.batch = v; custom(); }, 'Includes hidden and tool nodes. Recommended.'),
      this.opt('Classic conversation view', s.representations.classic, v => { s.representations.classic = v; custom(); }),
      this.opt('Paged history', s.representations.paged, v => { s.representations.paged = v; custom(); }, 'The view the current app uses'),
      this.opt('Conversation library files', s.representations.files, v => { s.representations.files = v; custom(); }),
      this.opt('Deep Research report file', s.research.library, v => { s.research.library = v; custom(); }),
      this.opt('Deep Research activity and sources', s.research.mcpState, v => { s.research.mcpState = v; custom(); }),
      this.opt('Older Deep Research activity stream', s.research.taskStream, v => { s.research.taskStream = v; custom(); }, 'For research runs from 2025'),
      this.opt('Original files and images', s.assets.download, v => { s.assets.download = v; custom(); })));
    this.bodyEl.appendChild(h('div', { class: 'group-title' }, 'Formatting'));
    this.bodyEl.appendChild(h('div', { class: 'opts' },
      h('div', { class: 'opt' }, h('div', { class: 'tx' }, h('div', { class: 'lb' }, 'Citations')),
        this.select([['numeric', 'Numbered [1]'], ['footnote', 'Footnotes'], ['inline-link', 'Inline links'], ['none', 'Hidden']], s.render.citationStyle, v => { s.render.citationStyle = v as any; save(); })),
      this.opt('YAML front matter', s.render.frontmatter, v => { s.render.frontmatter = v; save(); }, 'Metadata block at the top of Markdown files'),
      this.opt('Sources list', s.render.includeSources, v => { s.render.includeSources = v; save(); })));
    this.bodyEl.appendChild(h('label', { class: 'field' }, h('span', null, 'Folder name — {date} {title} {id8} {id} {project}'),
      h('input', { type: 'text', value: s.folderTemplate, on: { change: (e: Event) => { s.folderTemplate = (e.target as HTMLInputElement).value || '{date} {title} [{id8}]'; save(); } } })));
    this.bodyEl.appendChild(h('div', { class: 'group-title' }, 'Large exports'));
    this.bodyEl.appendChild(h('div', { class: 'opts' },
      h('div', { class: 'opt' }, h('div', { class: 'tx' }, h('div', { class: 'lb' }, 'ZIP part size'), h('div', { class: 'ds' }, 'In MB; each part opens on its own')),
        h('input', { type: 'number', min: '100', max: '8000', step: '100', value: String(Math.round(s.zipPartBytes / 1048576)), 'aria-label': 'ZIP part size in MB', on: { change: (e: Event) => { s.zipPartBytes = Math.max(100, Number((e.target as HTMLInputElement).value) || 1536) * 1048576; save(); } } })),
      h('div', { class: 'opt' }, h('div', { class: 'tx' }, h('div', { class: 'lb' }, 'Request pacing'), h('div', { class: 'ds' }, '1 is normal; raise it if ChatGPT slows you down')),
        h('input', { type: 'number', min: '0.5', max: '10', step: '0.5', value: String(s.pacing), 'aria-label': 'Request pacing', on: { change: (e: Event) => { s.pacing = Number((e.target as HTMLInputElement).value) || 1; save(); } } })),
      this.opt('Skip unchanged chats in folder backups', s.incremental, v => { s.incremental = v; save(); })));
    this.bodyEl.appendChild(h('div', { class: 'row', style: 'margin-top:12px' }, h('button', { class: 'btn danger', on: { click: () => { this.settings = defaultSettings(); save(); this.render(); this.toast('Settings reset'); } } }, 'Reset to defaults')));
    this.bodyEl.appendChild(h('div', { style: 'margin-top:16px' }, this.banner('info', h('b', null, 'Private by design'), h('br'),
      h('span', { class: 'muted' }, 'Runs entirely in this tab with your existing ChatGPT session. No telemetry and no other servers; your chats are only read, never changed. Login tokens and cookies are never written to exports, and signed download links are redacted.'))));
  }

  private renderTools() {
    const busy = !!this.abort;
    const fileIn = h('input', { type: 'file', accept: '.zip,.json,application/zip,application/json', class: 'hidden' }) as HTMLInputElement;
    fileIn.addEventListener('change', () => { const f = fileIn.files?.[0]; if (f) void this.importFile(f); fileIn.value = ''; });
    this.bodyEl.appendChild(h('div', { class: 'card' }, this.cardHead('upload', 'Import an export', 'Turns ChatGPT’s data export (ZIP or conversations.json), or a JSON file from another exporter, into a full archive with Markdown, HTML, the offline viewer and completeness reports. Broken trees are repaired. Nothing is uploaded.'),
      h('div', { class: 'actions' }, h('button', { class: 'btn', disabled: busy, on: { click: () => fileIn.click() } }, 'Choose file')), fileIn));
    const zipIn = h('input', { type: 'file', accept: '.zip,application/zip', class: 'hidden' }) as HTMLInputElement;
    zipIn.addEventListener('change', () => { const f = zipIn.files?.[0]; if (f) void this.verifyArchive(f); zipIn.value = ''; });
    this.bodyEl.appendChild(h('div', { class: 'card' }, this.cardHead('shield', 'Verify an archive', 'Checks every file in an archive ZIP against its SHA-256 checksum and lists conversations that were not verified complete.'),
      h('div', { class: 'actions' }, h('button', { class: 'btn', disabled: busy, on: { click: () => zipIn.click() } }, 'Choose ZIP')), zipIn));
  }

  private renderFoot() {
    const p = this.progress;
    if (!p) { this.footEl.classList.add('hidden'); return; }
    this.footEl.classList.remove('hidden');
    clear(this.footEl);
    const cur = p.p;
    const pct = cur && cur.total ? Math.min(100, (cur.index / cur.total) * 100) : 0;
    const running = !!this.abort;
    const elapsed = Date.now() - p.started;
    const eta = running && cur && cur.index > 1 && cur.total > cur.index ? ` · about ${fmtDuration((elapsed / (cur.index - 1)) * (cur.total - cur.index + 1))} left` : '';
    this.footEl.appendChild(h('div', { class: 'foot-head' }, h('b', null, p.label),
      running ? h('button', { class: 'btn sm danger', on: { click: () => this.abort?.abort() } }, 'Cancel')
        : h('button', { class: 'iconbtn', title: 'Dismiss', 'aria-label': 'Dismiss', on: { click: () => { this.progress = null; this.renderFoot(); } } }, icon('close'))));
    if (running) {
      this.footEl.appendChild(h('div', { class: `prog${cur?.total ? '' : ' indet'}`, role: 'progressbar', 'aria-valuemin': '0', 'aria-valuemax': '100', 'aria-valuenow': String(Math.round(pct)) }, h('i', { style: `width:${pct}%` })));
      this.footEl.appendChild(h('div', { class: 'status-line' }, cur ? `${cur.total > 1 ? `${cur.index} of ${cur.total} · ` : ''}${cur.title ? `${cur.title} — ` : ''}${cur.detail ?? cur.phase}` : 'Starting…'));
      this.footEl.appendChild(h('div', { class: 'status-line' }, `${fmtDuration(elapsed)} elapsed${eta}${cur?.bytes ? ` · ${fmtBytes(cur.bytes)} written` : ''}${p.parts.length ? ` · ${p.parts.length} part${p.parts.length > 1 ? 's' : ''} downloaded` : ''}`));
    } else if (p.error) {
      this.footEl.appendChild(this.banner('err', p.error));
    } else if (p.done) {
      this.footEl.appendChild(this.banner('ok', p.done));
    }
    if (p.entries.length) {
      const counts: Record<string, number> = {};
      for (const e of p.entries) counts[e.status] = (counts[e.status] ?? 0) + 1;
      this.footEl.appendChild(h('div', { class: 'chips' }, Object.entries(counts).map(([k, v]) => h('span', { class: `chip ${k === 'verified-complete' ? 'ok' : k === 'extraction-failed' || k === 'inaccessible' ? 'err' : 'warn'}` }, h('span', { class: 'dot' }), `${statusLabel(k as any)}: ${v}`))));
      const problems = p.entries.filter(e => e.status !== 'verified-complete').slice(-30);
      if (problems.length && !running) this.footEl.appendChild(h('div', { class: 'results' }, problems.map(e => h('div', null, h('span', { class: 's' }, e.status === 'extraction-failed' || e.status === 'inaccessible' ? '✗' : '!'), h('span', null, `${e.title ?? e.id}: ${e.summary}`)))));
    }
  }

  // ------------------------------------------------------------------ actions

  private startProgress(label: string): AbortController {
    this.abort = new AbortController();
    this.progress = { p: null, started: Date.now(), entries: [], label, parts: [] };
    this.render();
    return this.abort;
  }

  private onProgress = (p: ExportProgress) => {
    if (!this.progress) return;
    this.progress.p = p;
    this.renderFootThrottled();
  };
  private footTimer: number | null = null;
  private renderFootThrottled() {
    if (this.footTimer !== null) return;
    this.footTimer = window.setTimeout(() => { this.footTimer = null; this.renderFoot(); }, 150);
  }

  private finish(result: { done?: string; error?: string }) {
    this.abort = null;
    if (this.progress) Object.assign(this.progress, result);
    this.render();
  }

  async analyze(force = false): Promise<Analyzed> {
    const id = this.currentId();
    if (!id) throw new Error('No conversation open');
    if (!force && this.analyzed?.id === id && Date.now() - this.analyzed.at < 120_000) return this.analyzed.data;
    if (this.analyzing) return this.analyzing;
    const ownProgress = !this.abort;
    const ac = ownProgress ? this.startProgress('Reading conversation') : this.abort!;
    this.analyzing = (async () => {
      try {
        const data = await analyzeConversation(id, this.settings, ac.signal, m => this.onProgress({ phase: 'capture', index: 1, total: 1, detail: m }));
        this.analyzed = { id, at: Date.now(), data };
        if (ownProgress) { this.progress = null; this.abort = null; }
        this.render();
        return data;
      } catch (e) {
        if (ownProgress) this.finish({ error: isAbortError(e) ? 'Cancelled.' : errorMessage(e) });
        throw e;
      } finally { this.analyzing = null; }
    })();
    return this.analyzing;
  }

  /** Embeds images as data: URLs so single-file HTML/PDF exports show them offline. */
  private async embedImages(conv: NormConversation, signal: AbortSignal) {
    const { api } = getEngine();
    const imgs = conv.assets.filter(a => a.status === 'pending' && ['image', 'generated-image', 'upload', 'sandbox'].includes(a.category) && (a.declared_mime ?? 'image/').startsWith('image/'));
    let i = 0;
    for (const a of imgs.slice(0, 200)) {
      i++;
      this.onProgress({ phase: 'assets', index: 1, total: 1, detail: `Embedding image ${i}/${imgs.length}…` });
      const bytes = await downloadAsset(api, a, { conversationId: conv.id, gizmoId: conv.gizmo_id, signal, maxBytes: 25 * 1024 * 1024 });
      if (!bytes || !a.detected_mime?.startsWith('image/')) continue;
      let bin = '';
      for (let k = 0; k < bytes.length; k += 0x8000) bin += String.fromCharCode(...bytes.subarray(k, k + 0x8000));
      a.archive_path = `data:${a.detected_mime};base64,${btoa(bin)}`;
    }
  }

  async quick(kind: 'md' | 'html' | 'pdf' | 'json' | 'txt' | 'docx' | 'copy' | 'llm' | 'research') {
    if (this.abort) return;
    try {
      const a = await this.analyze();
      const c = a.conv;
      const r = { ...this.settings.render, rootPrefix: '' };
      const name = c.title ?? c.id;
      switch (kind) {
        case 'md': downloadText(renderConversationMarkdown(c, r), archiveName(name, '.md'), 'text/markdown;charset=utf-8'); break;
        case 'txt': downloadText(renderPlainText(c, r), archiveName(name, '.txt')); break;
        case 'docx': downloadBlob(await buildDocx(scrubLive(renderConversationMarkdown(c, { ...r, frontmatter: false })), { title: name }), archiveName(name, '.docx')); break;
        case 'json': {
          const completeness = validateConversation(c, { requested: { ...this.settings.representations }, pagedComplete: a.pagedComplete, assetsRequested: false, researchRequested: true });
          downloadText(jsonStringify({ conversation: c, completeness }), archiveName(name, '.json'), 'application/json'); break;
        }
        case 'copy': await copyText(renderConversationMarkdown(c, { ...r, frontmatter: false })); this.toast('Conversation copied as Markdown'); break;
        case 'llm': await copyText(llmContextPack(c)); this.toast('Copied compact Markdown for another AI'); break;
        case 'research': {
          const runs = c.research.filter(x => x.report.markdown);
          if (!runs.length) { this.toast('No Deep Research reports in this conversation'); break; }
          for (const run of runs) {
            const base = `${run.title ?? 'Deep Research report'}`;
            downloadText(renderResearchDocument(c, run, { ...r, includeResearchActivity: true }), archiveName(base, '.md'), 'text/markdown;charset=utf-8');
            downloadText(renderResearchHtmlDocument(c, run, { render: { ...r, includeResearchActivity: true } }), archiveName(base, '.html'), 'text/html;charset=utf-8');
          }
          break;
        }
        case 'html': case 'pdf': {
          const ac = this.startProgress(kind === 'pdf' ? 'Preparing PDF' : 'Preparing HTML');
          const saved = new Map(c.assets.map(x => [x, { status: x.status, detail: x.status_detail, path: x.archive_path }]));
          try {
            await this.embedImages(c, ac.signal);
            // Single-file exports embed images only; say so instead of reporting other files as failures.
            for (const x of c.assets) {
              if (x.status !== 'pending') continue;
              const run = x.category === 'research' ? c.research.find(r => r.library_file_id && r.library_file_id === x.library_file_id && r.report.markdown) : null;
              x.status = 'skipped';
              x.status_detail = run ? 'Deep Research report content is included in this file' : 'Not embedded in single-file exports (use the lossless archive for original files)';
            }
            const completeness = validateConversation(c, { requested: { ...this.settings.representations }, pagedComplete: a.pagedComplete, assetsRequested: true, researchRequested: true });
            const html = renderConversationHtml(c, { render: r, completeness });
            if (kind === 'html') downloadText(html, archiveName(name, '.html'), 'text/html;charset=utf-8');
            else await chrome.runtime.sendMessage({ type: 'clx-print', html: scrubLive(html), title: name });
            this.progress = null; this.abort = null; this.render();
          } catch (e) { this.finish({ error: isAbortError(e) ? 'Cancelled.' : errorMessage(e) }); }
          finally {
            // The analyzed conversation is cached and reused by later exports: undo the temporary changes.
            for (const [x, o] of saved) { x.status = o.status; x.status_detail = o.detail; x.archive_path = o.path; }
          }
          break;
        }
      }
    } catch (e) {
      if (!isAbortError(e)) this.toast(`Export failed: ${errorMessage(e)}`);
    }
  }

  async exportLossless() {
    const id = this.currentId();
    if (!id || this.abort) return;
    const ac = this.startProgress('Lossless archive');
    try {
      const title = this.analyzed?.id === id ? this.analyzed.data.conv.title : this.currentTitle();
      const { entry, blob } = await exportOneZip({ id, title }, this.settings, { signal: ac.signal, onProgress: this.onProgress });
      this.progress!.entries.push(entry);
      downloadBlob(blob, archiveName(`${entry.title ?? id} — archive`, '.zip'));
      this.finish({ done: `${statusLabel(entry.status)} — ${entry.summary} (${fmtBytes(blob.size)})` });
    } catch (e) {
      this.finish({ error: isAbortError(e) ? 'Cancelled.' : `Export failed: ${errorMessage(e)}` });
    }
  }

  async loadInventory(inc: { archived: boolean; projects: boolean }) {
    if (this.abort) return;
    const ac = this.startProgress('Loading conversation list');
    try {
      const { api } = getEngine();
      this.inventory = await buildInventory(api, { signal: ac.signal, includeArchived: inc.archived, includeProjects: inc.projects, onProgress: (m, n) => this.onProgress({ phase: 'prepare', index: n, total: 0, detail: m }) });
      this.progress = null; this.abort = null;
      this.render();
    } catch (e) {
      this.finish({ error: isAbortError(e) ? 'Cancelled.' : `Could not load the list: ${errorMessage(e)}` });
    }
  }

  async exportEverything() {
    if (!this.inventory) await this.loadInventory({ archived: true, projects: true });
    if (!this.inventory) return;
    await this.exportMany(this.inventory.items, 'entire history');
  }

  async exportMany(items: InventoryItem[], scope: string) {
    if (this.abort || !items.length) return;
    let dir = null;
    if (this.target === 'directory') {
      try { dir = await pickDirectory(); } catch (e) { if ((e as Error)?.name !== 'AbortError') this.toast(errorMessage(e)); return; }
    }
    const job: JobState = {
      id: randomId('job_'), scope, target: this.target, items: items.map(i => ({ id: i.id, title: i.title, update_time: i.update_time, project_name: i.project_name })),
      done: [], failed: [], started_at: nowIso(), updated_at: nowIso(), parts: 0, finished: false, includeAccount: this.includeAccount,
    };
    await saveJob(job);
    this.pendingJob = null;
    await this.run(job, dir);
  }

  private async resumeJob() {
    const job = this.pendingJob;
    if (!job || this.abort) return;
    let dir = null;
    if (job.target === 'directory') {
      try { dir = await pickDirectory(); } catch (e) { if ((e as Error)?.name !== 'AbortError') this.toast(errorMessage(e)); return; }
    }
    this.pendingJob = null;
    await this.run(job, dir);
  }

  private async run(job: JobState, dir: any) {
    const ac = this.startProgress(`Exporting ${job.scope}`);
    try {
      const res = await runArchive(job, this.settings, dir, {
        signal: ac.signal, onProgress: this.onProgress,
        onEntry: e => { this.progress?.entries.push(e); this.renderFootThrottled(); },
        onPart: (n, bytes) => { this.progress?.parts.push({ n, bytes }); },
      });
      const ok = res.entries.filter(e => e.status === 'verified-complete').length;
      const msg = res.cancelled
        ? `Paused after ${job.done.length} of ${job.items.length}. ${job.target === 'zip' ? 'Downloaded part(s) contain the finished conversations. ' : ''}Use Resume to continue.`
        : `Done: ${res.entries.length} conversations (${ok} verified complete${res.skipped ? `, ${res.skipped} unchanged & skipped` : ''}${res.failed ? `, ${res.failed} failed` : ''}).`;
      if (res.cancelled) this.pendingJob = await loadJob();
      this.finish({ done: msg });
    } catch (e) {
      this.pendingJob = await loadJob();
      this.finish({ error: `Export stopped: ${errorMessage(e)}. Your progress is saved — use Resume.` });
    }
  }

  private async importFile(file: File) {
    if (this.abort) return;
    const ac = this.startProgress(`Importing ${file.name}`);
    try {
      this.onProgress({ phase: 'prepare', index: 0, total: 0, detail: 'Reading file…' });
      const src = await readImportSource(file, file.name);
      if (!src.conversations.length) throw new Error('No conversations found in this file.');
      const sink = new ZipSink();
      const session = new ArchiveSession(sink, this.settings, `import of ${file.name}`, { signal: ac.signal, onProgress: this.onProgress, secrets: () => getEngine().client.liveSecrets() });
      const res = await importConversations(src, session, p => this.onProgress({ phase: 'render', index: p.index, total: p.total, title: p.title, detail: p.detail }), ac.signal);
      this.progress!.entries.push(...res.entries);
      for (const i of res.issues) session.addIssue({ severity: 'warning', code: 'import.issue', message: i, scope: 'archive' });
      await session.finalize({ last: true });
      const blob = sink.finish();
      downloadBlob(blob, archiveName(`${file.name.replace(/\.(zip|json)$/i, '')} — rebuilt archive`, '.zip'));
      this.finish({ done: `Imported ${res.entries.length} conversation(s)${res.issues.length ? ` with ${res.issues.length} issue(s)` : ''}. (${fmtBytes(blob.size)})` });
    } catch (e) {
      this.finish({ error: isAbortError(e) ? 'Cancelled.' : `Import failed: ${errorMessage(e)}` });
    }
  }

  private async verifyArchive(file: File) {
    if (this.abort) return;
    const ac = this.startProgress(`Verifying ${file.name}`);
    try {
      const entries = await listZip(file);
      const manifestEntry = entries.find(e => e.name === 'manifest.json');
      if (!manifestEntry) throw new Error('manifest.json not found — not an archive made by this exporter.');
      const manifest = JSON.parse(new TextDecoder().decode(await readZipEntry(file, manifestEntry)));
      const byName = new Map(entries.map(e => [e.name, e]));
      let ok = 0; const bad: string[] = []; const missing: string[] = [];
      let i = 0;
      for (const f of manifest.files ?? []) {
        if (ac.signal.aborted) throw new DOMException('Aborted', 'AbortError');
        i++;
        if (i % 20 === 0) this.onProgress({ phase: 'finalize', index: i, total: manifest.files.length, detail: f.path });
        const e = byName.get(f.path);
        if (!e) { missing.push(f.path); continue; }
        const data = await readZipEntry(file, e);
        const sha = new Sha256().update(data).digestHex();
        if (sha === f.sha256) ok++; else bad.push(f.path);
      }
      const notComplete = (manifest.conversations ?? []).filter((c: any) => c.status !== 'verified-complete');
      this.progress!.entries.push(...notComplete);
      const msg = `${ok} file(s) verified${bad.length ? `, ${bad.length} CORRUPT (${bad.slice(0, 3).join(', ')})` : ''}${missing.length ? `, ${missing.length} missing` : ''}. ${manifest.conversations?.length ?? 0} conversations, ${notComplete.length} not verified complete.`;
      if (bad.length || missing.length) this.finish({ error: msg }); else this.finish({ done: msg });
    } catch (e) {
      this.finish({ error: isAbortError(e) ? 'Cancelled.' : `Verification failed: ${errorMessage(e)}` });
    }
  }

  // ------------------------------------------------------------------ per-message actions

  async messageAction(messageId: string, action: 'copy' | 'md' | 'html' | 'select') {
    try {
      const a = await this.analyze();
      const c = a.conv;
      if (!c.nodes[messageId]) { this.toast('Message not found in the saved conversation (still generating?)'); return; }
      // Include the whole turn for assistant messages? Keep exactly the chosen message.
      const ids = [messageId];
      if (action === 'copy') { await copyText(renderMessagesMarkdown(c, ids, this.settings.render)); this.toast('Message copied as Markdown'); }
      else if (action === 'md') downloadText(renderMessagesMarkdown(c, ids, { ...this.settings.render, frontmatter: false }), archiveName(`${c.title ?? 'message'} — ${slugify(messageId.slice(0, 8))}`, '.md'), 'text/markdown;charset=utf-8');
      else if (action === 'html') downloadText(renderConversationHtml(c, { render: { ...this.settings.render, messageFilter: new Set(ids) } }), archiveName(`${c.title ?? 'message'} — ${messageId.slice(0, 8)}`, '.html'), 'text/html;charset=utf-8');
      else { this.msgSelection.add(messageId); this.open('messages'); }
    } catch (e) {
      if (!isAbortError(e)) this.toast(`Could not export message: ${errorMessage(e)}`);
    }
  }
}
