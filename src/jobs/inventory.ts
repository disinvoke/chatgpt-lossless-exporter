// Inventory of conversations reachable by the signed-in account (only used for multi-conversation
// scopes — exporting one conversation never lists the account).

import type { ChatGPTApi } from '../provider/api.ts';
import { isAbortError } from '../provider/client.ts';
import { errorMessage, toIso } from '../shared/util.ts';

export interface InventoryItem {
  id: string;
  title: string | null;
  create_time: string | null;
  update_time: string | null;
  is_archived: boolean;
  gizmo_id: string | null;
  project_id: string | null;
  project_name: string | null;
  workspace_id: string | null;
  source: 'history' | 'archived' | 'project' | 'search';
}

export interface Project { id: string; name: string; conversation_count: number | null; raw: unknown }

export interface InventoryOptions {
  signal?: AbortSignal;
  includeArchived: boolean;
  includeProjects: boolean;
  onProgress?(msg: string, count: number): void;
}

export interface InventoryResult { items: InventoryItem[]; projects: Project[]; issues: string[]; complete: boolean }

const PAGE = 100;
const MAX_PAGES = 2000;

function itemOf(c: any, source: InventoryItem['source'], extra: Partial<InventoryItem> = {}): InventoryItem {
  const gizmo = c.gizmo_id ?? null;
  return {
    id: c.id ?? c.conversation_id,
    title: c.title ?? null,
    create_time: toIso(c.create_time),
    update_time: toIso(c.update_time),
    is_archived: !!c.is_archived,
    gizmo_id: gizmo,
    project_id: typeof gizmo === 'string' && gizmo.startsWith('g-p-') ? gizmo : null,
    project_name: null,
    workspace_id: c.workspace_id ?? null,
    source,
    ...extra,
  };
}

/** Pages through /conversations until a short page; `total` from the API is only a lower bound. */
async function listAll(api: ChatGPTApi, archived: boolean, o: InventoryOptions, out: Map<string, InventoryItem>, issues: string[]): Promise<boolean> {
  let offset = 0;
  for (let page = 0; page < MAX_PAGES; page++) {
    const f = await api.listConversations({ offset, limit: PAGE, order: 'updated', is_archived: archived }, { signal: o.signal });
    const items: any[] = f.data?.items ?? [];
    let fresh = 0;
    for (const c of items) {
      const id = c?.id;
      if (!id) continue;
      if (!out.has(id)) fresh++;
      const prev = out.get(id);
      out.set(id, { ...itemOf(c, archived ? 'archived' : 'history'), project_name: prev?.project_name ?? null });
    }
    o.onProgress?.(`${archived ? 'Archived' : 'History'}: ${out.size} conversations`, out.size);
    if (items.length < PAGE) return true;
    if (!fresh && page > 0) { issues.push(`${archived ? 'Archived' : 'History'} listing returned a page with no new conversations at offset ${offset}; stopped to avoid a loop.`); return false; }
    offset += items.length;
  }
  issues.push('Conversation listing hit the safety page limit.');
  return false;
}

export async function listProjects(api: ChatGPTApi, signal?: AbortSignal): Promise<Project[]> {
  const projects: Project[] = [];
  const seen = new Set<string>();
  let cursor: string | null = null;
  for (let i = 0; i < 200; i++) {
    const f = await api.projectsSidebar(cursor, { signal });
    for (const it of f.data?.items ?? []) {
      const g = it?.gizmo?.gizmo ?? it?.gizmo ?? it;
      const id = g?.id;
      if (!id || seen.has(id)) continue;
      seen.add(id);
      projects.push({ id, name: g?.display?.name ?? g?.name ?? id, conversation_count: it?.conversations?.total ?? null, raw: it });
    }
    cursor = f.data?.cursor ?? null;
    if (!cursor) break;
  }
  return projects;
}

export async function projectConversations(api: ChatGPTApi, projectId: string, signal?: AbortSignal): Promise<any[]> {
  const out: any[] = [];
  const seen = new Set<string>();
  let cursor: string | null = null;
  for (let i = 0; i < 500; i++) {
    const f = await api.gizmoConversations(projectId, cursor, { signal });
    if (f.status !== 200) break;
    let fresh = 0;
    for (const c of f.data?.items ?? []) if (c?.id && !seen.has(c.id)) { seen.add(c.id); out.push(c); fresh++; }
    cursor = f.data?.cursor ?? null;
    if (!cursor || !fresh) break;
  }
  return out;
}

export async function buildInventory(api: ChatGPTApi, o: InventoryOptions): Promise<InventoryResult> {
  const map = new Map<string, InventoryItem>();
  const issues: string[] = [];
  let complete = true;
  try {
    complete = (await listAll(api, false, o, map, issues)) && complete;
    if (o.includeArchived) complete = (await listAll(api, true, o, map, issues)) && complete;
  } catch (e) {
    if (isAbortError(e)) throw e;
    issues.push(`Listing conversations failed: ${errorMessage(e)}`);
    complete = false;
  }
  let projects: Project[] = [];
  if (o.includeProjects) {
    try {
      projects = await listProjects(api, o.signal);
      for (const p of projects) {
        o.onProgress?.(`Project “${p.name}”…`, map.size);
        const convs = await projectConversations(api, p.id, o.signal);
        for (const c of convs) {
          const prev = map.get(c.id);
          map.set(c.id, { ...(prev ?? itemOf(c, 'project')), project_id: p.id, project_name: p.name, gizmo_id: p.id });
        }
      }
    } catch (e) {
      if (isAbortError(e)) throw e;
      issues.push(`Listing projects failed: ${errorMessage(e)}`);
      complete = false;
    }
  }
  const items = [...map.values()].sort((a, b) => String(b.update_time ?? '').localeCompare(String(a.update_time ?? '')));
  return { items, projects, issues, complete };
}
