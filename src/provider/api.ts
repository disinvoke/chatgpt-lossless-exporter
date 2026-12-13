// Catalogue of ChatGPT backend endpoints used by the exporter. All of them are read-only.
// Paths and parameters were taken from the live chatgpt.com bundle (Dec 2026) where the
// app calls `Request.safeGet("/path/{param}", ...)`. See docs/PROVIDER.md.

import type { ChatGPTClient, Fetched, RequestOptions } from './client.ts';
import { HttpError } from './client.ts';

const enc = encodeURIComponent;

export interface ListConversationsParams { offset: number; limit: number; order?: 'updated' | 'created'; is_archived?: boolean; is_starred?: boolean }

export class ChatGPTApi {
  readonly client: ChatGPTClient;
  constructor(client: ChatGPTClient) { this.client = client; }

  // ---------- account ----------
  accountsCheck(o?: RequestOptions) { return this.client.json<any>('/accounts/check/v4-2023-04-27', { bucket: 'account', ...o }); }
  me(o?: RequestOptions) { return this.client.json<any>('/me', { bucket: 'account', ...o }); }
  memories(o?: RequestOptions) { return this.client.json<any>('/memories?include_memory_entries=true', { bucket: 'account', acceptStatuses: [403, 404], ...o }); }
  customInstructions(o?: RequestOptions) { return this.client.json<any>('/user_system_messages', { bucket: 'account', acceptStatuses: [403, 404], ...o }); }
  userSettings(o?: RequestOptions) { return this.client.json<any>('/settings/user', { bucket: 'account', acceptStatuses: [403, 404], ...o }); }
  automations(o?: RequestOptions) { return this.client.json<any>('/automations', { bucket: 'account', acceptStatuses: [403, 404], ...o }); }
  automationRuns(id: string, o?: RequestOptions) { return this.client.json<any>(`/automation/${enc(id)}/runs`, { bucket: 'account', acceptStatuses: [403, 404], ...o }); }
  models(o?: RequestOptions) { return this.client.json<any>('/models?iim=false&include_icons=false&is_gizmo=false', { bucket: 'account', acceptStatuses: [403, 404], ...o }); }

  // ---------- inventory ----------
  listConversations(p: ListConversationsParams, o?: RequestOptions) {
    const q = new URLSearchParams({ offset: String(p.offset), limit: String(p.limit), order: p.order ?? 'updated' });
    if (p.is_archived !== undefined) q.set('is_archived', String(p.is_archived));
    if (p.is_starred !== undefined) q.set('is_starred', String(p.is_starred));
    return this.client.json<{ items: any[]; total: number | null; limit: number; offset: number; has_missing_conversations?: boolean }>(`/conversations?${q}`, { bucket: 'list', ...o });
  }
  searchConversations(query: string, cursor?: string | null, o?: RequestOptions) {
    const q = new URLSearchParams({ query });
    if (cursor) q.set('cursor', cursor);
    return this.client.json<{ items: any[]; cursor: string | null }>(`/conversations/search?${q}`, { bucket: 'list', ...o });
  }
  projectsSidebar(cursor?: string | null, o?: RequestOptions) {
    const q = new URLSearchParams({ conversations_per_gizmo: '0', limit: '50', owned_only: 'false' });
    if (cursor) q.set('cursor', cursor);
    return this.client.json<{ items: any[]; cursor: string | null }>(`/gizmos/snorlax/sidebar?${q}`, { bucket: 'list', ...o });
  }
  gizmoConversations(gizmoId: string, cursor?: string | null, o?: RequestOptions) {
    const q = new URLSearchParams({ limit: '50', owned_only: 'false' });
    if (cursor) q.set('cursor', cursor);
    return this.client.json<{ items: any[]; cursor: string | null }>(`/gizmos/${enc(gizmoId)}/conversations?${q}`, { bucket: 'list', acceptStatuses: [403, 404], ...o });
  }
  gizmo(gizmoId: string, o?: RequestOptions) { return this.client.json<any>(`/gizmos/${enc(gizmoId)}`, { bucket: 'account', acceptStatuses: [403, 404], ...o }); }
  sharedConversations(offset: number, limit = 100, o?: RequestOptions) {
    return this.client.json<{ items: any[]; total?: number; limit?: number; offset?: number }>(`/shared_conversations?order=created&offset=${offset}&limit=${limit}`, { bucket: 'list', acceptStatuses: [403, 404], ...o });
  }
  share(shareId: string, o?: RequestOptions) { return this.client.json<any>(`/share/${enc(shareId)}`, { bucket: 'detail', acceptStatuses: [403, 404], ...o }); }

  // ---------- conversation detail (three representations) ----------
  classicConversation(id: string, o?: RequestOptions) {
    return this.client.json<any>(`/conversation/${enc(id)}`, { bucket: 'detail', acceptStatuses: [403, 404, 422], ...o });
  }
  pagedConversationFirst(id: string, numTurns = 100, o?: RequestOptions) {
    return this.client.json<any>(`/conversations/${enc(id)}?num_turns=${numTurns}&include_has_versions=true`, { bucket: 'detail', acceptStatuses: [403, 404, 422, 423], ...o });
  }
  pagedConversationBefore(id: string, before: string, numTurns = 100, o?: RequestOptions) {
    return this.client.json<any>(`/conversations/${enc(id)}/messages?before=${enc(before)}&num_turns=${numTurns}&include_has_versions=true`, { bucket: 'detail', acceptStatuses: [403, 404, 422], ...o });
  }
  batchConversations(ids: string[], includeFullHistory = true, o?: RequestOptions) {
    if (ids.length > 10) throw new Error('batch endpoint accepts at most 10 ids');
    return this.client.json<any>('/conversations/batch', { bucket: 'detail', method: 'POST', body: { conversation_ids: ids, include_full_history: includeFullHistory }, ...o });
  }
  streamStatus(id: string, o?: RequestOptions) { return this.client.json<any>(`/conversation/${enc(id)}/stream_status`, { bucket: 'misc', acceptStatuses: [403, 404], ...o }); }
  textdocs(id: string, o?: RequestOptions) { return this.client.json<any>(`/conversation/${enc(id)}/textdocs`, { bucket: 'files', acceptStatuses: [400, 403, 404, 405, 422], ...o }); }

  // ---------- files ----------
  conversationFiles(id: string, cursor?: string | null, o?: RequestOptions) {
    const q = new URLSearchParams({ limit: '200' });
    if (cursor) q.set('cursor', cursor);
    return this.client.json<{ items: any[]; cursor: string | null }>(`/conversations/${enc(id)}/files?${q}`, { bucket: 'files', acceptStatuses: [403, 404], ...o });
  }
  libraryContentUrl(libId: string, o?: RequestOptions) { return this.client.json<{ content_url: string }>(`/files/library/files/${enc(libId)}/content_url`, { bucket: 'files', acceptStatuses: [403, 404], ...o }); }
  libraryDownloadUrl(libId: string, o?: RequestOptions) { return this.client.json<{ download_url: string }>(`/files/library/files/${enc(libId)}/download_url`, { bucket: 'files', acceptStatuses: [403, 404], ...o }); }
  libraryVersions(libId: string, o?: RequestOptions) { return this.client.json<any>(`/files/library/files/${enc(libId)}/versions?limit=50`, { bucket: 'files', acceptStatuses: [403, 404], ...o }); }
  libraryFile(libId: string, o?: RequestOptions) { return this.client.json<any>(`/files/library/files/${enc(libId)}`, { bucket: 'files', acceptStatuses: [403, 404], ...o }); }
  fileDownload(fileId: string, ctx: { conversationId?: string; gizmoId?: string; postId?: string } = {}, o?: RequestOptions) {
    const q = new URLSearchParams({ inline: 'false' });
    if (ctx.conversationId) q.set('conversation_id', ctx.conversationId);
    if (ctx.gizmoId) q.set('gizmo_id', ctx.gizmoId);
    if (ctx.postId) q.set('post_id', ctx.postId);
    return this.client.json<any>(`/files/download/${enc(fileId)}?${q}`, { bucket: 'files', acceptStatuses: [400, 403, 404, 410, 422], ...o });
  }
  fileSimple(fileId: string, o?: RequestOptions) { return this.client.json<any>(`/files/${enc(fileId)}/simple`, { bucket: 'files', acceptStatuses: [400, 403, 404, 422], ...o }); }
  interpreterDownload(conversationId: string, messageId: string, sandboxPath: string, o?: RequestOptions) {
    const q = new URLSearchParams({ message_id: messageId, sandbox_path: sandboxPath });
    return this.client.json<any>(`/conversation/${enc(conversationId)}/interpreter/download?${q}`, { bucket: 'files', acceptStatuses: [400, 403, 404, 410, 422, 500], ...o });
  }
  attachmentDownload(conversationId: string, fileId: string, o?: RequestOptions) {
    return this.client.json<any>(`/conversation/${enc(conversationId)}/attachment/${enc(fileId)}/download`, { bucket: 'files', acceptStatuses: [400, 403, 404, 410, 422], ...o });
  }
  shareFile(shareId: string, fileId: string, o?: RequestOptions) {
    return this.client.json<any>(`/share/${enc(shareId)}/file/${enc(fileId)}`, { bucket: 'files', acceptStatuses: [400, 403, 404, 410], ...o });
  }

  // ---------- research ----------
  taskStream(taskId: string, parentConversationId: string, messageId: string, o?: RequestOptions & { deadlineMs?: number; idleTimeoutMs?: number }) {
    const q = new URLSearchParams({ parent_conversation_id: parentConversationId, message_id: messageId });
    return this.client.sse(`/tasks/${enc(taskId)}/stream?${q}`, { bucket: 'research', acceptStatuses: [400, 403, 404, 410], ...o });
  }
  /** Read-only `get_state` call on the Deep Research app; returns the activity timeline and sources. */
  // The state is scoped by message_id (the widget's tool message); without it the server returns
  // the conversation's first research session regardless of session_id (verified Dec 2026).
  deepResearchGetState(sessionId: string, conversationId: string, messageId: string | null, o?: RequestOptions) {
    const body: Record<string, unknown> = { app_uri: 'connectors://connector_openai_deep_research', conversation_id: conversationId, launcher_host: 'chatgpt', method: 'tools/call', params: { name: 'get_state', arguments: { session_id: sessionId } } };
    if (messageId) body.message_id = messageId;
    return this.client.json<any>('/ecosystem/call_mcp', { bucket: 'research', method: 'POST', acceptStatuses: [400, 403, 404, 409, 422], body, ...o });
  }
}

/** True when an HttpError / response says the conversation is gone. */
export function isDeletedResponse(f: Fetched<any> | HttpError): boolean {
  if (f instanceof HttpError) return f.status === 404 && /deleted|not_found|conversation_inaccessible/.test(f.code ?? f.body ?? '');
  const code = f.data?.detail?.code;
  return f.status === 404 && (code === 'conversation_deleted' || code === 'conversation_not_found');
}

export function errorCodeOf(f: Fetched<any>): string | null {
  const d = f.data?.detail;
  if (d && typeof d === 'object') return d.code ?? null;
  return f.data?.error_code ?? f.data?.code ?? null;
}
