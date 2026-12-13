// Content-type handlers. Each handler turns an original message `content` object into
// renderer-neutral "blocks" (and a plain-text extraction). Unknown content types are never
// dropped: they become a `raw` block that renderers show as inspectable JSON.

import { isPlainObject, objectValue } from '../shared/util.ts';
import type { NodeKind } from './types.ts';

export type Block =
  | { type: 'markdown'; text: string; citationsApplied?: boolean }
  | { type: 'code'; language: string | null; text: string; label?: string }
  | { type: 'output'; text: string; label?: string; stream?: 'stdout' | 'stderr' | 'result' }
  | { type: 'image'; pointer: string | null; url?: string | null; alt: string; width?: number | null; height?: number | null; size?: number | null; meta?: unknown }
  | { type: 'audio'; pointer: string | null; format?: string | null; transcript?: string | null; meta?: unknown }
  | { type: 'video'; pointer: string | null; meta?: unknown }
  | { type: 'file'; pointer: string | null; name: string | null; mime?: string | null; size?: number | null }
  | { type: 'quote'; title: string | null; url: string | null; text: string }
  | { type: 'browsing'; title: string | null; items: { title: string | null; url: string | null; text?: string | null }[]; text?: string | null }
  | { type: 'thoughts'; items: { summary: string | null; content: string | null }[]; durationSec?: number | null }
  | { type: 'recap'; text: string }
  | { type: 'error'; name: string | null; text: string }
  | { type: 'context'; text: string; label: string }
  | { type: 'raw'; label: string; json: unknown };

export interface ContentContext {
  role: string | null;
  authorName: string | null;
  recipient: string | null;
  metadata: Record<string, any>;
}

function partToBlocks(p: unknown): Block[] {
  if (typeof p === 'string') return p.length ? [{ type: 'markdown', text: p }] : [];
  if (!isPlainObject(p)) return p === null || p === undefined ? [] : [{ type: 'raw', label: 'part', json: p }];
  const ct = String(p.content_type ?? '');
  switch (ct) {
    case 'image_asset_pointer':
      return [{ type: 'image', pointer: p.asset_pointer ?? null, alt: p.metadata?.dalle?.prompt ?? p.metadata?.generation?.gen_id ?? 'image', width: p.width ?? null, height: p.height ?? null, size: p.size_bytes ?? null, meta: p.metadata ?? null }];
    case 'audio_transcription':
      return [{ type: 'audio', pointer: null, transcript: p.text ?? '', meta: { direction: p.direction, decoding_id: p.decoding_id } }];
    case 'audio_asset_pointer':
      return [{ type: 'audio', pointer: p.asset_pointer ?? null, format: p.format ?? null, meta: p }];
    case 'real_time_user_audio_video_asset_pointer': {
      const out: Block[] = [];
      if (p.audio_asset_pointer) out.push({ type: 'audio', pointer: p.audio_asset_pointer.asset_pointer ?? null, format: p.audio_asset_pointer.format ?? null, meta: p.audio_asset_pointer });
      if (p.video_container_asset_pointer) out.push({ type: 'video', pointer: p.video_container_asset_pointer.asset_pointer ?? null, meta: p.video_container_asset_pointer });
      for (const f of p.frames_asset_pointers ?? []) out.push({ type: 'image', pointer: f.asset_pointer ?? null, alt: 'video frame', width: f.width, height: f.height, size: f.size_bytes, meta: f });
      return out.length ? out : [{ type: 'raw', label: ct, json: p }];
    }
    case 'video_container_asset_pointer':
    case 'video_asset_pointer':
      return [{ type: 'video', pointer: p.asset_pointer ?? null, meta: p }];
    case 'file_asset_pointer':
    case 'canvas_asset_pointer':
      return [{ type: 'file', pointer: p.asset_pointer ?? null, name: p.name ?? p.metadata?.name ?? null, mime: p.mime_type ?? null, size: p.size_bytes ?? null }];
    case 'text':
      return typeof p.text === 'string' ? [{ type: 'markdown', text: p.text }] : [{ type: 'raw', label: ct, json: p }];
    default:
      if (typeof p.asset_pointer === 'string') return [{ type: 'file', pointer: p.asset_pointer, name: p.name ?? null, mime: p.mime_type ?? null, size: p.size_bytes ?? null }];
      return [{ type: 'raw', label: ct || 'part', json: p }];
  }
}

/** Converts a message's content into blocks. Never throws; unknown shapes become raw blocks. */
export function contentToBlocks(content: any, ctx: ContentContext): Block[] {
  if (!content || typeof content !== 'object') return content == null ? [] : [{ type: 'raw', label: 'content', json: content }];
  const ct = String(content.content_type ?? '');
  try {
    switch (ct) {
      case 'text':
      case 'multimodal_text': {
        const blocks = (content.parts ?? []).flatMap(partToBlocks);
        return blocks;
      }
      case 'code': {
        const lang = content.language && content.language !== 'unknown' ? content.language : null;
        return [{ type: 'code', language: lang, text: String(content.text ?? ''), label: ctx.recipient && ctx.recipient !== 'all' ? `Call → ${ctx.recipient}` : undefined }];
      }
      case 'execution_output': {
        const out: Block[] = [];
        const text = String(content.text ?? '');
        if (text) out.push({ type: 'output', text, label: ctx.authorName ? `Output (${ctx.authorName})` : 'Output', stream: 'result' });
        const agg = ctx.metadata?.aggregate_result;
        for (const m of agg?.messages ?? []) {
          if (m?.message_type === 'image' && m.image_url) out.push({ type: 'image', pointer: m.image_url, alt: 'output image', width: m.width ?? null, height: m.height ?? null, meta: m });
          else if (m?.message_type === 'stream' && m.text && !text.includes(m.text)) out.push({ type: 'output', text: m.text, stream: m.stream_name === 'stderr' ? 'stderr' : 'stdout', label: m.stream_name ?? 'stream' });
        }
        return out;
      }
      case 'thoughts':
        return [{ type: 'thoughts', items: (content.thoughts ?? []).map((t: any) => ({ summary: t?.summary ?? null, content: t?.content ?? null })) }];
      case 'reasoning_recap':
        return [{ type: 'recap', text: String(content.content ?? '') }];
      case 'tether_quote':
        return [{ type: 'quote', title: content.title ?? null, url: content.url ?? null, text: String(content.text ?? '') }];
      case 'tether_browsing_display': {
        const list = content.metadata?._cite_metadata?.metadata_list ?? ctx.metadata?._cite_metadata?.metadata_list ?? [];
        return [{ type: 'browsing', title: null, items: list.map((x: any) => ({ title: x?.title ?? null, url: x?.url ?? null, text: x?.text ?? null })), text: [content.result, content.summary].filter(Boolean).join('\n\n') || null }];
      }
      case 'sonic_webpage':
        return [{ type: 'quote', title: content.title ?? null, url: content.url ?? null, text: String(content.text ?? content.snippet ?? '') }];
      case 'system_error':
        return [{ type: 'error', name: content.name ?? null, text: String(content.text ?? '') }];
      case 'model_editable_context':
      case 'user_editable_context':
        return [{ type: 'context', label: ct, text: [content.model_set_context, content.user_profile, content.user_instructions, content.repository, content.repo_summary].filter(x => typeof x === 'string' && x).join('\n\n') }];
      case 'computer_output':
        return [{ type: 'raw', label: ct, json: content }];
      default: {
        // Best effort: unknown types with parts/text still yield readable text, plus raw JSON.
        const blocks: Block[] = [];
        if (Array.isArray(content.parts)) blocks.push(...content.parts.flatMap(partToBlocks));
        else if (typeof content.text === 'string' && content.text) blocks.push({ type: 'markdown', text: content.text });
        blocks.push({ type: 'raw', label: ct || 'content', json: content });
        return blocks;
      }
    }
  } catch (e) {
    return [{ type: 'raw', label: `${ct} (handler error: ${(e as Error).message})`, json: content }];
  }
}

/** Plain text for search/statistics. */
export function blocksToPlainText(blocks: Block[]): string {
  const out: string[] = [];
  for (const b of blocks) {
    switch (b.type) {
      case 'markdown': out.push(b.text); break;
      case 'code': out.push(b.text); break;
      case 'output': out.push(b.text); break;
      case 'quote': out.push([b.title, b.text].filter(Boolean).join('\n')); break;
      case 'browsing': out.push([b.text, ...b.items.map(i => [i.title, i.url].filter(Boolean).join(' '))].filter(Boolean).join('\n')); break;
      case 'thoughts': out.push(b.items.map(i => [i.summary, i.content].filter(Boolean).join('\n')).join('\n')); break;
      case 'recap': out.push(b.text); break;
      case 'error': out.push(b.text); break;
      case 'context': out.push(b.text); break;
      case 'audio': if (b.transcript) out.push(b.transcript); break;
      case 'image': out.push(`[image${b.alt && b.alt !== 'image' ? `: ${b.alt}` : ''}]`); break;
      case 'file': out.push(`[file${b.name ? `: ${b.name}` : ''}]`); break;
      default: break;
    }
  }
  return out.filter(Boolean).join('\n\n');
}

export function classifyNode(message: any | null): NodeKind {
  if (!message) return 'root';
  const role = message.author?.role;
  const ct = message.content?.content_type;
  const name = String(message.author?.name ?? '');
  const md = message.metadata ?? {};
  if (ct === 'model_editable_context' || ct === 'user_editable_context') return 'context';
  if (role === 'system') return 'system';
  if (role === 'user') return 'user';
  if (role === 'assistant') {
    if (md.is_async_task_result_message) return 'research-report';
    if (ct === 'thoughts') return 'reasoning';
    if (ct === 'reasoning_recap') return 'reasoning-recap';
    if (message.recipient && message.recipient !== 'all') return 'assistant-tool-call';
    return 'assistant';
  }
  if (role === 'tool') {
    if (/^research_kickoff_tool/.test(name)) return 'research-control';
    return 'tool-result';
  }
  if (role === 'critic' || role === 'developer') return 'system';
  return 'unknown';
}

export function isHidden(message: any | null): boolean {
  if (!message) return true;
  const md = message.metadata ?? {};
  if (md.is_visually_hidden_from_conversation) return true;
  if (message.author?.role === 'system') return true;
  const ct = message.content?.content_type;
  if (ct === 'model_editable_context' || ct === 'user_editable_context') return true;
  return false;
}

/** True when an assistant text message is the visible answer users see in the UI. */
export function isPrimaryVisible(message: any | null, kind: NodeKind): boolean {
  if (!message || isHidden(message)) return false;
  if (kind === 'user') return true;
  if (kind === 'assistant' || kind === 'research-report') {
    const ct = message.content?.content_type;
    if (ct === 'text' || ct === 'multimodal_text') {
      const txt = (message.content?.parts ?? []).map((p: any) => (typeof p === 'string' ? p : 'x')).join('');
      return txt.trim().length > 0 || (message.content?.parts ?? []).some((p: any) => typeof p === 'object');
    }
    return true;
  }
  if (kind === 'tool-result') {
    // Image generations and similar tool outputs are shown in the UI.
    const parts = message.content?.parts ?? [];
    if (message.content?.content_type === 'multimodal_text' && parts.some((p: any) => p?.content_type === 'image_asset_pointer')) return true;
    if (message.content?.content_type === 'execution_output' && (message.metadata?.aggregate_result?.messages ?? []).some((m: any) => m?.message_type === 'image')) return true;
  }
  return false;
}

/** Reads widget_state that may be a JSON string. */
export function widgetState(md: any): Record<string, any> | undefined {
  return objectValue(md?.chatgpt_sdk?.widget_state);
}
