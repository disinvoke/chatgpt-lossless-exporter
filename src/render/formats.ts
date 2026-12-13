// Secondary formats derived from the normalized conversation:
//   plain text, messages.jsonl, RAG/LLM chunks, CSV/TSV rows, official-export-compatible JSON,
//   compact LLM context pack.

import type { NormConversation, NormNode } from '../model/types.ts';
import { blocksToPlainText, contentToBlocks } from '../model/content.ts';
import { buildTurns, pathForBranch } from './turns.ts';
import { DEFAULT_RENDER, type RenderOptions } from './options.ts';
import { renderConversationMarkdown, newMdContext, renderBlocks, renderResearchMd } from './markdown.ts';
import { estimateTokens, formatDateTime, jsonStringify, toEpochSeconds } from '../shared/util.ts';
import { stripAllMarkers } from '../model/citations.ts';

function nodeText(n: NormNode): string {
  if (!n.message) return '';
  const blocks = contentToBlocks(n.message.content, { role: n.derived.role, authorName: n.derived.author_name, recipient: n.derived.recipient, metadata: n.message.metadata ?? {} });
  return stripAllMarkers(blocksToPlainText(blocks), n.message);
}

export function renderPlainText(conv: NormConversation, opts: Partial<RenderOptions> = {}, branch: number | 'active' = 'active'): string {
  const o = { ...DEFAULT_RENDER, ...opts };
  const lines: string[] = [];
  lines.push(conv.title ?? 'Untitled conversation');
  lines.push('='.repeat(Math.min(80, Math.max(10, (conv.title ?? '').length))));
  lines.push(`${conv.url}`);
  if (conv.create_time) lines.push(`Created: ${formatDateTime(conv.create_time)}   Updated: ${formatDateTime(conv.update_time)}`);
  lines.push('');
  const turns = buildTurns(conv, pathForBranch(conv, branch), o);
  for (const t of turns) {
    if (t.user) {
      lines.push(`--- ${o.speakerUser}${o.timestamps && t.user.node.derived.create_time ? ` (${formatDateTime(t.user.node.derived.create_time)})` : ''} ---`);
      lines.push(nodeText(t.user.node), '');
    }
    for (const it of t.items) {
      if (it.kind === 'research' && it.research) {
        lines.push(`--- Deep Research: ${it.research.title ?? ''} [${it.research.status}] ---`);
        lines.push(stripAllMarkers(it.research.report.markdown ?? '(report not available)'), '');
        continue;
      }
      if (it.kind !== 'answer') continue;
      const txt = nodeText(it.node);
      if (!txt.trim()) continue;
      lines.push(`--- ${it.role === 'assistant' ? o.speakerAssistant : it.role}${o.modelLabels && it.node.derived.model ? ` [${it.node.derived.model}]` : ''} ---`);
      lines.push(txt, '');
    }
  }
  return lines.join('\n').replace(/\n{4,}/g, '\n\n\n') + '\n';
}

/** One JSON object per message node (all branches), raw message preserved. */
export function messagesJsonl(conv: NormConversation): string {
  const active = new Set(conv.active_path);
  const out: string[] = [];
  for (const id of conv.order) {
    const n = conv.nodes[id];
    if (!n.message) continue;
    out.push(JSON.stringify({
      conversation_id: conv.id, node_id: id, parent: n.parent, children: n.children, on_active_branch: active.has(id),
      role: n.derived.role, author_name: n.derived.author_name, recipient: n.derived.recipient, channel: n.derived.channel,
      kind: n.derived.kind, hidden: n.derived.hidden, model: n.derived.model, create_time: n.derived.create_time,
      content_type: n.derived.content_type, status: n.derived.status, text: n.derived.text, present_in: n.present_in,
      message: n.message,
    }));
  }
  return out.join('\n') + (out.length ? '\n' : '');
}

export interface RagChunk {
  id: string; conversation_id: string; title: string | null; url: string; turn: number; chunk: number;
  roles: string[]; node_ids: string[]; create_time: string | null; model: string | null; project_id: string | null;
  kind: 'turn' | 'research'; research_id?: string; text: string; tokens: number;
}

/** Turn-aligned chunks for retrieval pipelines; long turns are split on paragraph boundaries. */
export function ragChunks(conv: NormConversation, maxTokens = 800): RagChunk[] {
  const o = { ...DEFAULT_RENDER, includeReasoning: false, includeToolActivity: false };
  const turns = buildTurns(conv, conv.active_path, o);
  const chunks: RagChunk[] = [];
  const split = (text: string): string[] => {
    if (estimateTokens(text) <= maxTokens) return [text];
    const paras = text.split(/\n{2,}/);
    const out: string[] = [];
    let cur = '';
    for (const p of paras) {
      if (cur && estimateTokens(cur + '\n\n' + p) > maxTokens) { out.push(cur); cur = p; }
      else cur = cur ? `${cur}\n\n${p}` : p;
      while (estimateTokens(cur) > maxTokens * 1.5) { const cut = Math.floor(cur.length * (maxTokens / estimateTokens(cur))); out.push(cur.slice(0, cut)); cur = cur.slice(cut); }
    }
    if (cur) out.push(cur);
    return out;
  };
  for (const t of turns) {
    const parts: string[] = [];
    const ids: string[] = [];
    const roles: string[] = [];
    let model: string | null = null;
    if (t.user) { parts.push(`User: ${nodeText(t.user.node)}`); ids.push(t.user.node.id); roles.push('user'); }
    for (const it of t.items) {
      if (it.kind === 'research' && it.research?.report.markdown) {
        split(stripAllMarkers(it.research.report.markdown)).forEach((txt, i) => chunks.push({
          id: `${conv.id}:r:${it.research!.id}:${i}`, conversation_id: conv.id, title: conv.title, url: conv.url, turn: t.index, chunk: i,
          roles: ['assistant'], node_ids: [it.node.id], create_time: it.research!.finished_at, model: null, project_id: conv.project_id,
          kind: 'research', research_id: it.research!.id, text: `Deep Research report: ${it.research!.title ?? ''}\n\n${txt}`, tokens: estimateTokens(txt),
        }));
        continue;
      }
      if (it.kind !== 'answer') continue;
      const txt = nodeText(it.node);
      if (!txt.trim()) continue;
      parts.push(`Assistant: ${txt}`);
      ids.push(it.node.id);
      roles.push(it.role);
      model = model ?? it.node.derived.model;
    }
    if (!parts.length) continue;
    split(parts.join('\n\n')).forEach((txt, i) => chunks.push({
      id: `${conv.id}:t${t.index}:${i}`, conversation_id: conv.id, title: conv.title, url: conv.url, turn: t.index, chunk: i,
      roles: [...new Set(roles)], node_ids: ids, create_time: (t.user ?? t.items[0])?.node.derived.create_time ?? null, model, project_id: conv.project_id,
      kind: 'turn', text: txt, tokens: estimateTokens(txt),
    }));
  }
  return chunks;
}

/** Compact Markdown meant to be pasted into another LLM (no reasoning/tool noise, inline links). */
export function llmContextPack(conv: NormConversation): string {
  return renderConversationMarkdown(conv, { includeReasoning: false, includeToolActivity: false, includeResearchActivity: false, citationStyle: 'inline-link', includeSources: false, timestamps: false, modelLabels: false, frontmatter: false, images: 'omit' });
}

function csvCell(v: unknown, sep: string): string {
  const s = v === null || v === undefined ? '' : String(v);
  // Neutralize spreadsheet formula injection.
  const safe = /^[=+\-@\t\r]/.test(s) ? `'${s}` : s;
  if (sep === '\t') return safe.replace(/[\t\r\n]+/g, ' ');
  return /[",\r\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
}

export const MESSAGE_COLUMNS = ['conversation_id', 'conversation_title', 'node_id', 'parent_id', 'on_active_branch', 'role', 'author_name', 'recipient', 'kind', 'hidden', 'model', 'create_time', 'content_type', 'status', 'chars', 'text'] as const;

export function messageRows(conv: NormConversation): Record<(typeof MESSAGE_COLUMNS)[number], unknown>[] {
  const active = new Set(conv.active_path);
  return conv.order.filter(id => conv.nodes[id].message).map(id => {
    const n = conv.nodes[id];
    return {
      conversation_id: conv.id, conversation_title: conv.title, node_id: id, parent_id: n.parent, on_active_branch: active.has(id),
      role: n.derived.role, author_name: n.derived.author_name, recipient: n.derived.recipient, kind: n.derived.kind, hidden: n.derived.hidden,
      model: n.derived.model, create_time: n.derived.create_time, content_type: n.derived.content_type, status: n.derived.status,
      chars: n.derived.text.length, text: n.derived.text,
    };
  });
}

export function toDelimited(rows: Record<string, unknown>[], columns: readonly string[], sep: ',' | '\t' = ','): string {
  const head = columns.map(c => csvCell(c, sep)).join(sep);
  const body = rows.map(r => columns.map(c => csvCell(r[c], sep)).join(sep));
  return '﻿' + [head, ...body].join('\r\n') + '\r\n';
}

export const CONVERSATION_COLUMNS = ['id', 'title', 'create_time', 'update_time', 'project_id', 'gizmo_id', 'is_archived', 'models', 'visible_messages', 'nodes', 'branches', 'research_runs', 'canvases', 'assets', 'assets_downloaded', 'citations', 'est_tokens', 'status', 'url', 'folder'] as const;

/**
 * Entry shaped like an item in OpenAI's official `conversations.json` data export, built from the
 * full-history mapping (batch representation preferred) so it can be consumed by existing tools.
 */
export function officialExportEntry(conv: NormConversation): Record<string, unknown> {
  const mapping: Record<string, unknown> = {};
  for (const id of conv.order) {
    const n = conv.nodes[id];
    mapping[id] = { id, message: n.message ?? null, parent: n.parent, children: n.children };
  }
  for (const [id, n] of Object.entries(conv.nodes)) if (!mapping[id]) mapping[id] = { id, message: n.message ?? null, parent: n.parent, children: n.children };
  const top = (conv.top_level.batch ?? conv.top_level.classic ?? {}) as Record<string, unknown>;
  return {
    ...top,
    title: conv.title,
    create_time: toEpochSeconds(conv.create_time),
    update_time: toEpochSeconds(conv.update_time),
    mapping,
    moderation_results: (top as any).moderation_results ?? [],
    current_node: conv.current_node,
    conversation_id: conv.id,
    id: conv.id,
    gizmo_id: conv.gizmo_id,
    is_archived: conv.is_archived ?? false,
    default_model_slug: conv.default_model_slug,
  };
}

export function researchMarkdownForPack(conv: NormConversation): string {
  const ctx = newMdContext(conv, { includeResearchActivity: true });
  return conv.research.map(r => renderResearchMd(ctx, r, 2)).join('\n\n');
}

export { renderBlocks, jsonStringify };
