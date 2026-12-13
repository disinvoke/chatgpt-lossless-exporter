// Canvas (canmore textdocs) and Writing Block extraction.
//
// - Legacy canvas: assistant `code` messages with recipient canmore.create_textdoc / update_textdoc /
//   comment_textdoc; tool responses carry the textdoc_id. Versions are replayed in order.
// - Writing blocks (2026): `<WritingBlock id="…" variant="…">…</WritingBlock>` inside assistant text;
//   `metadata.writing_blocks[id].content` holds the user-edited version when edited in the UI.
//   An unclosed tag (truncated output) is recorded as an issue, never silently dropped.
// - Library writing_block files are attached as assets (category canvas).

import type { CanvasDoc, Issue, NormNode } from './types.ts';
import { toIso, tryParseJson } from '../shared/util.ts';

const WB_RE = /<WritingBlock\b([^>]*)>([\s\S]*?)(<\/WritingBlock>|$)/g;
const ATTR_RE = /(\w[\w-]*)\s*=\s*"([^"]*)"/g;
const DIRECTIVE_RE = /^:::writing\{([^}\n]*)\}[ \t]*\n([\s\S]*?)\n:::[ \t]*$/gm;

export interface WritingBlockMatch { id: string; attrs: Record<string, string>; content: string; closed: boolean; start: number; end: number }

export function parseWritingBlocks(text: string): WritingBlockMatch[] {
  const out: WritingBlockMatch[] = [];
  for (const m of text.matchAll(WB_RE)) {
    const attrs: Record<string, string> = {};
    for (const a of m[1].matchAll(ATTR_RE)) attrs[a[1]] = a[2];
    out.push({ id: attrs.id ?? `wb${out.length + 1}`, attrs, content: m[2], closed: m[3] === '</WritingBlock>', start: m.index!, end: m.index! + m[0].length });
  }
  for (const m of text.matchAll(DIRECTIVE_RE)) {
    const attrs: Record<string, string> = {};
    for (const a of m[1].matchAll(ATTR_RE)) attrs[a[1]] = a[2];
    out.push({ id: attrs.id ?? `wd${out.length + 1}`, attrs, content: m[2], closed: true, start: m.index!, end: m.index! + m[0].length });
  }
  return out.sort((a, b) => a.start - b.start);
}

function applyCanmoreUpdates(content: string, updates: any[]): { content: string; ok: boolean; note?: string } {
  let out = content;
  let ok = true;
  const notes: string[] = [];
  for (const u of updates ?? []) {
    const pattern = u?.pattern;
    const replacement = String(u?.replacement ?? '');
    if (typeof pattern !== 'string') { ok = false; notes.push('update without pattern'); continue; }
    try {
      const re = new RegExp(pattern, u.multiple ? 'gs' : 's');
      if (!re.test(out)) { ok = false; notes.push(`pattern did not match: ${pattern.slice(0, 60)}`); continue; }
      re.lastIndex = 0;
      // Python-style backrefs \1 -> $1
      const rep = replacement.replace(/\$/g, '$$$$').replace(/\\(\d)/g, '$$$1');
      out = out.replace(re, rep);
    } catch (e) {
      ok = false; notes.push(`invalid pattern: ${(e as Error).message}`);
    }
  }
  return { content: out, ok, note: notes.join('; ') || undefined };
}

export function extractCanvases(nodes: Record<string, NormNode>, order: string[], textdocs?: any): CanvasDoc[] {
  const docs = new Map<string, CanvasDoc>();
  let lastCanmore: CanvasDoc | null = null;
  const issues: Issue[] = [];

  for (const id of order) {
    const m = nodes[id]?.message;
    if (!m) continue;
    const recip = String(m.recipient ?? '');
    const name = String(m.author?.name ?? '');
    const time = toIso(m.create_time);

    // ---- legacy canmore calls ----
    if (/^canmore\./.test(recip) && m.content?.content_type === 'code') {
      const args = tryParseJson<any>(m.content.text) ?? {};
      if (recip === 'canmore.create_textdoc') {
        // id comes from the following tool response; provisional key until then
        const doc: CanvasDoc = { id: `pending_${id}`, title: args.name ?? null, type: args.type ?? null, language: /^code\/(.+)/.exec(args.type ?? '')?.[1] ?? null, source: 'canmore', versions: [{ version: 1, node_id: id, time, content: String(args.content ?? ''), op: 'create' }], comments: [], issues: [] };
        docs.set(doc.id, doc);
        lastCanmore = doc;
      } else if (recip === 'canmore.update_textdoc' || recip === 'canmore.rewrite_textdoc') {
        const target: CanvasDoc | null = (args.textdoc_id && docs.get(args.textdoc_id)) || lastCanmore;
        if (!target) { issues.push({ severity: 'warning', code: 'canvas.orphan_update', message: 'Canvas update without a known document', scope: 'canvas', ref: id }); continue; }
        const prev = target.versions[target.versions.length - 1]?.content ?? '';
        if (recip === 'canmore.rewrite_textdoc' || typeof args.content === 'string') {
          target.versions.push({ version: target.versions.length + 1, node_id: id, time, content: String(args.content ?? ''), op: 'rewrite' });
        } else {
          const r = applyCanmoreUpdates(prev, args.updates);
          target.versions.push({ version: target.versions.length + 1, node_id: id, time, content: r.content, op: 'update', replay_ok: r.ok, note: r.note });
          if (!r.ok) target.issues.push({ severity: 'warning', code: 'canvas.replay_mismatch', message: `Could not fully replay canvas update (${r.note}); version content is best-effort`, scope: 'canvas', ref: id });
        }
        lastCanmore = target;
      } else if (recip === 'canmore.comment_textdoc') {
        const target: CanvasDoc | null = (args.textdoc_id && docs.get(args.textdoc_id)) || lastCanmore;
        if (target) target.comments.push({ node_id: id, time, raw: args });
      }
      continue;
    }
    // tool response assigning the real textdoc id
    if (/^canmore\./.test(name) && m.author?.role === 'tool') {
      const meta = m.metadata ?? {};
      const tdId = meta.canvas?.textdoc_id ?? tryParseJson<any>(typeof m.content?.parts?.[0] === 'string' ? m.content.parts[0] : '')?.textdoc_id ?? (typeof m.content?.parts?.[0] === 'string' ? /textdoc_id[^\w]+([0-9a-f]{20,})/.exec(m.content.parts[0])?.[1] : undefined);
      if (tdId && lastCanmore && lastCanmore.id.startsWith('pending_')) {
        docs.delete(lastCanmore.id);
        lastCanmore.id = tdId;
        docs.set(tdId, lastCanmore);
      }
      if (meta.canvas?.version && lastCanmore) {
        const v = lastCanmore.versions[lastCanmore.versions.length - 1];
        if (v) (v as any).server_version = meta.canvas.version;
      }
      continue;
    }

    // ---- writing blocks in assistant text ----
    if (m.author?.role === 'assistant' && (m.content?.content_type === 'text' || m.content?.content_type === 'multimodal_text')) {
      const text = (m.content.parts ?? []).filter((p: unknown) => typeof p === 'string').join('\n');
      if (!text.includes('<WritingBlock') && !text.includes(':::writing')) continue;
      const edited: Record<string, any> = m.metadata?.writing_blocks ?? {};
      for (const wb of parseWritingBlocks(text)) {
        const key = `wb_${id}_${wb.id}`;
        const doc: CanvasDoc = { id: key, title: wb.attrs.title ?? wb.attrs.subject ?? firstHeading(wb.content), type: 'writing_block', language: wb.attrs.language ?? null, variant: wb.attrs.variant ?? null, source: 'writing-block', versions: [{ version: 1, node_id: id, time, content: wb.content, op: 'snapshot' }], comments: [], issues: [] };
        if (!wb.closed) doc.issues.push({ severity: 'warning', code: 'canvas.writing_block_unclosed', message: `Writing block ${wb.id} has no closing tag (the response was likely cut off); content preserved as-is`, scope: 'canvas', ref: id });
        const e = edited[wb.id];
        if (e && typeof e.content === 'string' && e.content !== wb.content) {
          doc.versions.push({ version: 2, node_id: id, time: toIso(m.update_time) ?? time, content: e.content, op: 'user-edit', note: e.edited ? 'edited in ChatGPT' : 'metadata.writing_blocks content differs from message text' });
        }
        docs.set(key, doc);
      }
    }
  }

  // ---- textdocs endpoint snapshot (if supported) ----
  const list = Array.isArray(textdocs) ? textdocs : (textdocs?.items ?? textdocs?.textdocs ?? []);
  for (const td of list ?? []) {
    if (!td?.id) continue;
    const existing = docs.get(td.id);
    const content = String(td.content ?? td.text ?? '');
    if (existing) {
      const last = existing.versions[existing.versions.length - 1];
      if (last?.content !== content) existing.versions.push({ version: existing.versions.length + 1, node_id: null, time: toIso(td.updated_at ?? td.update_time), content, op: 'snapshot', note: `server textdoc version ${td.version ?? '?'}` });
    } else {
      docs.set(td.id, { id: td.id, title: td.title ?? td.name ?? null, type: td.textdoc_type ?? td.type ?? null, language: null, source: 'textdocs', versions: [{ version: 1, node_id: null, time: toIso(td.updated_at ?? td.update_time), content, op: 'snapshot' }], comments: [], issues: [] });
    }
  }

  const out = [...docs.values()];
  if (issues.length && out[0]) out[0].issues.push(...issues);
  return out;
}

function firstHeading(s: string): string | null {
  const m = s.match(/^\s{0,3}#{1,6}\s+(.+)$/m);
  return m ? m[1].trim().slice(0, 120) : null;
}

export function canvasExtension(doc: CanvasDoc): string {
  const lang = (doc.language ?? '').toLowerCase();
  const map: Record<string, string> = { python: '.py', javascript: '.js', typescript: '.ts', tsx: '.tsx', jsx: '.jsx', html: '.html', css: '.css', java: '.java', c: '.c', cpp: '.cpp', 'c++': '.cpp', csharp: '.cs', 'c#': '.cs', go: '.go', rust: '.rs', ruby: '.rb', php: '.php', swift: '.swift', kotlin: '.kt', lua: '.lua', luau: '.luau', sql: '.sql', bash: '.sh', shell: '.sh', powershell: '.ps1', json: '.json', yaml: '.yaml', markdown: '.md', r: '.r' };
  if (map[lang]) return map[lang];
  if (doc.type?.startsWith('code')) return '.txt';
  return '.md';
}
