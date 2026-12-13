// Deep Research detection, retrieval and normalization.
//
// Flavours observed on chatgpt.com (Dec 2026):
//  legacy-inline  (2025)  research_kickoff_tool.start_research_task tool node with async_task_id
//                         "deepresch_…"; report = assistant node with is_async_task_result_message.
//                         Activity: GET /tasks/{id}/stream?parent_conversation_id&message_id (SSE rows).
//  app-widget     (2026)  api_tool.call_tool node from connector_openai_deep_research; chatgpt_sdk.widget_state
//                         (JSON string) holds plan, status, timings and report_message.
//                         Activity + sources: POST /ecosystem/call_mcp get_state {session_id}.
//  library        (2026)  Report also stored as a Library file (library_artifact_type=deep_research_report);
//                         JSON with report_message, activity_messages, source_searches, backing_conversation_id.
// Every representation is captured raw; the longest complete report wins and all are cross-checked.

import type { ChatGPTApi } from './api.ts';
import { HttpError, isAbortError, type RequestRecord } from './client.ts';
import { redactJson, redactText } from '../shared/redact.ts';
import { errorMessage, nowIso, objectValue, toIso, tryParseJson } from '../shared/util.ts';
import type { ActivityReconciliation, Issue, NormNode, RawCapture, ResearchActivity, ResearchRepresentation, ResearchRun, SourceRecord } from '../model/types.ts';
import { SourceRegistry } from '../model/citations.ts';
import { compareReports } from '../model/reportcompare.ts';

const DR_CONNECTOR = /connector_openai_deep_research|deep[_-]?research/i;

export function isDeepResearchSdk(md: any): boolean {
  const sdk = md?.chatgpt_sdk;
  if (!sdk) return false;
  return DR_CONNECTOR.test(String(sdk.attribution_id ?? '')) || DR_CONNECTOR.test(String(sdk.resolved_pineapple_uri ?? '')) || /deep-research/.test(String(sdk.html_asset_pointer ?? '')) || /Deep Research/i.test(String(sdk.resource_name ?? ''));
}

export function emptyRun(id: string, flavor: ResearchRun['flavor']): ResearchRun {
  return {
    id, flavor, title: null, status: 'unknown', version: null, task_id: null, session_id: null, widget_session_id: null,
    library_file_id: null, document_id: null, backing_conversation_id: null, request_node: null, kickoff_node: null, result_node: null,
    on_active_branch: false, prompt: null, started_at: null, finished_at: null, plan: null,
    report: { message: null, markdown: null, chars: 0, headings: 0, tables: 0, citations: 0, source_of_truth: null },
    activity: [], sources: [], representations: [], consistency: [], issues: [],
  };
}

// Every report text seen per run, by representation (kept in memory for comparison and export).
/** create_time of each run's kickoff message (used to check that fetched state belongs to the run). */
const kickoffTimes = new WeakMap<ResearchRun, number>();

const reportVariants = new WeakMap<ResearchRun, { source: ResearchRepresentation['source']; message: any; text: string; status: string | null }[]>();

function noteReport(run: ResearchRun, source: ResearchRepresentation['source'], msg: any, status: string | null = null) {
  const text = reportText(msg);
  if (!text) return;
  const list = reportVariants.get(run) ?? [];
  if (!list.some(v => v.source === source && v.text === text)) list.push({ source, message: msg, text, status });
  reportVariants.set(run, list);
}

/** All distinct report versions retrieved for a run (one per representation). */
export function reportVersions(run: ResearchRun): { source: ResearchRepresentation['source']; message: any; text: string; status: string | null }[] {
  return reportVariants.get(run) ?? [];
}

function reportText(msg: any): string | null {
  if (!msg) return null;
  if (typeof msg.text === 'string') return msg.text;
  const parts = msg.content?.parts;
  if (Array.isArray(parts)) return parts.filter((p: unknown) => typeof p === 'string').join('\n');
  if (typeof msg.content?.text === 'string') return msg.content.text;
  return null;
}

export function reportStats(md: string | null): { headings: number; tables: number } {
  if (!md) return { headings: 0, tables: 0 };
  let inFence = false; let headings = 0; let tables = 0; let prevPipe = false;
  for (const line of md.split('\n')) {
    if (/^\s{0,3}(```|~~~)/.test(line)) { inFence = !inFence; continue; }
    if (inFence) continue;
    if (/^\s{0,3}#{1,6}\s+\S/.test(line)) headings++;
    const isSep = /^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)+\|?\s*$/.test(line);
    if (isSep && prevPipe) tables++;
    prevPipe = /^\s*\|.*\|\s*$/.test(line) || /\S\s*\|\s*\S/.test(line);
  }
  return { headings, tables };
}

function normalizeForCompare(s: string): string {
  return s.replace(/[-]/g, '').replace(/【[^】]*】/g, '').replace(/\s+/g, ' ').trim();
}

/** Finds the path (active vs not) for run nodes. */
function onPath(activeSet: Set<string>, ...ids: (string | null)[]): boolean { return ids.some(id => !!id && activeSet.has(id)); }

/**
 * Detects research runs in the merged graph (all branches), plus Library reports referenced
 * by the conversation's file listing.
 */
export function detectResearchRuns(nodes: Record<string, NormNode>, order: string[], activePath: string[], files: any[] | null): ResearchRun[] {
  const runs: ResearchRun[] = [];
  const active = new Set(activePath);
  const byTask = new Map<string, ResearchRun>();

  for (const id of order) {
    const n = nodes[id];
    const m = n.message;
    if (!m) continue;
    const md = m.metadata ?? {};
    const name = String(m.author?.name ?? '');

    // ---- legacy kickoff ----
    if (md.async_task_id && (md.async_task_type === 'research' || /^deepresch_/.test(md.async_task_id) || md.deep_research_version) && m.author?.role === 'tool') {
      let run = byTask.get(md.async_task_id);
      if (!run) { run = emptyRun(md.async_task_id, 'legacy-inline'); byTask.set(md.async_task_id, run); runs.push(run); }
      run.task_id = md.async_task_id;
      run.kickoff_node = id;
      run.title = md.async_task_title ?? run.title;
      run.prompt = md.async_task_prompt ?? run.prompt;
      run.version = md.deep_research_version ?? run.version;
      run.backing_conversation_id = md.async_task_conversation_id ?? run.backing_conversation_id;
      run.started_at = toIso(md.async_task_created_at) ?? toIso(m.create_time);
      run.plan = md.async_task_status_messages ? { status_messages: md.async_task_status_messages } : run.plan;
      // request node: closest user ancestor
      let cur = n.parent;
      while (cur && nodes[cur] && nodes[cur].message?.author?.role !== 'user') cur = nodes[cur].parent;
      run.request_node = cur ?? null;
      continue;
    }
    // ---- legacy result ----
    if (md.is_async_task_result_message && md.async_task_id) {
      let run = byTask.get(md.async_task_id);
      if (!run) { run = emptyRun(md.async_task_id, 'legacy-inline'); byTask.set(md.async_task_id, run); runs.push(run); run.task_id = md.async_task_id; }
      run.result_node = id;
      run.title = run.title ?? md.async_task_title ?? null;
      run.finished_at = toIso(m.create_time);
      const text = reportText(m);
      run.representations.push({ source: 'inline-message', raw_path: null, ok: !!text && text.length > 0, report_chars: text?.length ?? 0 });
      noteReport(run, 'inline-message', m, m.status ?? null);
      if (text && (!run.report.markdown || text.length > run.report.markdown.length)) setReport(run, m, 'inline-message');
      continue;
    }
    // ---- app-widget (connector) ----
    if (m.author?.role === 'tool' && isDeepResearchSdk(md)) {
      const ws = objectValue(md.chatgpt_sdk?.widget_state);
      const contentJson = tryParseJson<any>(m.content?.text) ?? {};
      const widgetSession = md.chatgpt_sdk?.widget_session_id ?? null;
      const key = widgetSession ?? contentJson.session_id ?? id;
      const run = emptyRun(`dr_${key}`, 'app-widget');
      run.kickoff_node = id;
      if (Number.isFinite(Number(m.create_time))) kickoffTimes.set(run, Number(m.create_time));
      const trm = objectValue(md.chatgpt_sdk?.tool_response_metadata);
      run.backing_conversation_id = trm?.async_task_conversation_id ?? null;
      run.widget_session_id = widgetSession;
      run.session_id = contentJson.session_id ?? null;
      // assistant call node holds the query
      const parent = n.parent ? nodes[n.parent] : null;
      const callArgs = tryParseJson<any>(parent?.message?.content?.text);
      run.prompt = callArgs?.args?.user_query ?? callArgs?.args?.query ?? null;
      let cur = n.parent;
      while (cur && nodes[cur] && nodes[cur].message?.author?.role !== 'user') cur = nodes[cur].parent;
      run.request_node = cur ?? null;
      if (run.request_node) run.version = nodes[run.request_node].message?.metadata?.deep_research_version ?? null;
      if (ws) {
        run.status = normalizeStatus(ws.status);
        run.plan = ws.plan ? { plan: ws.plan, step_statuses_by_plan: ws.step_statuses_by_plan ?? null, waiting_for_user_response_on_plan_until: ws.waiting_for_user_response_on_plan_until ?? null } : null;
        run.started_at = toIso(ws.research_started_at);
        run.finished_at = toIso(ws.research_stopped_at);
        run.title = ws.plan?.title ?? ws.title ?? null;
        const rm = ws.report_message ?? objectValue(ws.venus_widget_state)?.report_message ?? null;
        const text = reportText(rm);
        run.representations.push({ source: 'widget-state', raw_path: null, ok: !!text, report_chars: text?.length ?? 0, note: `widget status=${ws.status ?? 'n/a'}` });
        noteReport(run, 'widget-state', rm, ws.status ?? null);
        if (text) setReport(run, rm, 'widget-state');
        if (ws.status === 'completed' && !text) run.issues.push(issue('warning', 'research.widget_no_report', 'Widget state says completed but contains no report_message', run.id));
      } else {
        run.issues.push(issue('warning', 'research.no_widget_state', 'Deep Research tool message has no widget_state', run.id));
      }
      // The plan ChatGPT proposed when the research was launched (kept even when no state followed).
      const vp = objectValue(trm?.venus_plan);
      if (vp) {
        run.title = run.title ?? (typeof vp.title === 'string' ? vp.title : null);
        if (!run.plan) run.plan = { plan: vp, source: 'kickoff tool_response_metadata.venus_plan' };
      }
      runs.push(run);
      continue;
    }
    // ---- direct report from a research connector/tool ----
    if ((m.author?.role === 'tool' || m.author?.role === 'assistant') && /deep[_-]?research|research_kickoff/i.test(name)) {
      const text = reportText(m);
      if (text && text.length > 1000 && /^\s*#{1,3}\s+\S/m.test(text)) {
        const run = emptyRun(`direct_${id}`, 'direct-report');
        run.result_node = id;
        run.status = 'completed';
        setReport(run, m, 'inline-message');
        run.representations.push({ source: 'inline-message', raw_path: null, ok: true, report_chars: text.length });
        noteReport(run, 'inline-message', m, m.status ?? null);
        runs.push(run);
      }
    }
  }

  // ---- Library deep_research_report files ----
  for (const f of files ?? []) {
    if (f?.library_artifact_type !== 'deep_research_report') continue;
    const match = runs.find(r => r.library_file_id === f.id)
      ?? runs.find(r => r.report.message?.id && r.report.message.id === f.origination_message_id)
      ?? runs.find(r => r.flavor === 'app-widget' && !r.library_file_id && r.title && f.file_name && sameTitle(r.title, f.file_name));
    const run = match ?? (() => { const r = emptyRun(`lib_${f.id}`, 'library'); runs.push(r); return r; })();
    run.library_file_id = f.id;
    run.title = run.title ?? f.file_name ?? null;
    if (run.status === 'unknown' && f.state === 'ready') run.status = 'completed';
  }

  for (const r of runs) {
    r.on_active_branch = onPath(active, r.kickoff_node, r.result_node, r.request_node);
    if (r.flavor === 'legacy-inline') {
      if (r.result_node) r.status = 'completed';
      else if (r.kickoff_node) r.status = 'unknown';
    }
  }
  return runs;
}

function sameTitle(a: string, b: string): boolean {
  const n = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  return n(a) === n(b);
}

function normalizeStatus(s: unknown): ResearchRun['status'] {
  const v = String(s ?? '').toLowerCase();
  if (v === 'completed' || v === 'complete' || v === 'done' || v === 'succeeded') return 'completed';
  if (v.includes('progress') || v === 'running' || v === 'researching' || v === 'planning' || v === 'streaming' || v === 'pending' || v === 'queued') return 'in_progress';
  if (v.includes('fail') || v === 'error') return 'failed';
  if (v.includes('cancel') || v === 'stopped') return 'cancelled';
  if (v.includes('interrupt')) return 'interrupted';
  return 'unknown';
}

function issue(severity: Issue['severity'], code: string, message: string, ref?: string, detail?: unknown): Issue {
  return { severity, code, message, scope: 'research', ref, detail };
}

function setReport(run: ResearchRun, msg: any, source: ResearchRepresentation['source']) {
  const md = reportText(msg) ?? '';
  const st = reportStats(md);
  const cits = (msg?.metadata?.citations?.length ?? 0) + (msg?.metadata?.content_references?.filter((r: any) => r?.type !== 'sources_footnote' && r?.matched_text?.trim())?.length ?? 0);
  run.report = { message: msg, markdown: md, chars: md.length, headings: st.headings, tables: st.tables, citations: cits, source_of_truth: source };
}

// ------------------------------------------------------------------ retrieval

export interface ResearchRetrievalOptions {
  conversationId: string;
  signal?: AbortSignal;
  useTaskStream: boolean;
  useMcpState: boolean;
  useLibrary: boolean;
  /** Read the run's backing task conversation when no other source holds a report (default on). */
  useBacking?: boolean;
  onProgress?(msg: string): void;
}

export interface ResearchRetrievalResult { raws: RawCapture[]; issues: Issue[] }

function rawJson(path: string, kind: RawCapture['kind'], description: string, status: number | null, data: unknown, reqs: RequestRecord[]): RawCapture {
  const { value, redactions } = redactJson(data);
  return { path, kind, description, captured_at: nowIso(), status, requests: reqs, json: value, redactions };
}

export function researchFolder(run: ResearchRun): string {
  const id = run.task_id ?? run.library_file_id ?? run.widget_session_id ?? run.id;
  return `research/${id.replace(/[^A-Za-z0-9_\-]/g, '_')}`;
}

export async function retrieveResearch(api: ChatGPTApi, runs: ResearchRun[], opts: ResearchRetrievalOptions): Promise<ResearchRetrievalResult> {
  const raws: RawCapture[] = [];
  const issues: Issue[] = [];
  const registryFor = new Map<string, SourceRegistry>();
  const stateOwners = new Map<string, string>(); // get_state message-id fingerprint -> run id

  for (const run of runs) {
    const folder = researchFolder(run);
    const reg = new SourceRegistry();
    registryFor.set(run.id, reg);

    // ---- Library file JSON (modern) ----
    if (opts.useLibrary && run.library_file_id) {
      try {
        opts.onProgress?.(`Downloading Deep Research report “${run.title ?? run.library_file_id}”…`);
        const cu = await api.libraryContentUrl(run.library_file_id, { signal: opts.signal });
        if (cu.status === 200 && cu.data?.content_url) {
          const body = await api.client.text(cu.data.content_url, { bucket: 'binary', signal: opts.signal, noAuth: !cu.data.content_url.startsWith(api.client.origin), timeoutMs: 180_000 });
          const json = tryParseJson<any>(body.data);
          if (json) {
            const rc = rawJson(`${folder}/library-report.raw.json`, 'library-file', `Library deep_research_report ${run.library_file_id} content`, body.status, json, [cu.record, body.record]);
            raws.push(rc);
            applyLibraryJson(run, rc.json, `${folder}/library-report.raw.json`, reg);
          } else {
            const { value, redactions } = redactText(body.data);
            raws.push({ path: `${folder}/library-report.raw.txt`, kind: 'library-file', description: 'Library report (non-JSON body)', captured_at: nowIso(), status: body.status, requests: [cu.record, body.record], text: value, redactions });
            run.issues.push(issue('warning', 'research.library_not_json', 'Library report body was not JSON', run.id));
            run.representations.push({ source: 'library-file', raw_path: `${folder}/library-report.raw.txt`, ok: false, report_chars: null, note: 'non-JSON body' });
          }
        } else {
          run.issues.push(issue('warning', 'research.library_unavailable', `Library content_url returned HTTP ${cu.status}`, run.id, cu.data));
          run.representations.push({ source: 'library-file', raw_path: null, ok: false, report_chars: null, note: `content_url HTTP ${cu.status}` });
        }
      } catch (e) {
        if (isAbortError(e)) throw e;
        run.issues.push(issue('warning', 'research.library_error', `Library report download failed: ${errorMessage(e)}`, run.id));
        run.representations.push({ source: 'library-file', raw_path: null, ok: false, report_chars: null, note: errorMessage(e) });
      }
    }

    // ---- MCP get_state (modern activity + sources) ----
    if (opts.useMcpState && run.session_id && (run.flavor === 'app-widget' || run.flavor === 'library')) {
      try {
        opts.onProgress?.('Fetching Deep Research activity…');
        const f = await api.deepResearchGetState(run.session_id, opts.conversationId, run.kickoff_node, { signal: opts.signal });
        const rc = rawJson(`${folder}/mcp-get-state.raw.json`, 'research-state', 'POST /backend-api/ecosystem/call_mcp get_state {session_id, message_id}', f.status, f.data, [f.record]);
        raws.push(rc);
        if (f.status === 200 && f.data && !f.data.isError) applyMcpState(run, rc.json, `${folder}/mcp-get-state.raw.json`, reg, stateOwners);
        else {
          run.representations.push({ source: 'mcp-get-state', raw_path: `${folder}/mcp-get-state.raw.json`, ok: false, report_chars: null, note: `HTTP ${f.status}${f.data?.isError ? ' isError' : ''}` });
          run.issues.push(issue('info', 'research.mcp_state_unavailable', `get_state returned HTTP ${f.status}`, run.id));
        }
      } catch (e) {
        if (isAbortError(e)) throw e;
        run.issues.push(issue('warning', 'research.mcp_state_error', `get_state failed: ${errorMessage(e)}`, run.id));
        run.representations.push({ source: 'mcp-get-state', raw_path: null, ok: false, report_chars: null, note: errorMessage(e) });
      }
    }

    // ---- legacy task stream ----
    if (opts.useTaskStream && run.task_id && run.kickoff_node) {
      try {
        opts.onProgress?.(`Fetching research activity stream for “${run.title ?? run.task_id}”…`);
        const s = await api.taskStream(run.task_id, opts.conversationId, run.kickoff_node, { signal: opts.signal, deadlineMs: 120_000, idleTimeoutMs: 30_000 });
        const { value, redactions } = redactText(s.text);
        raws.push({ path: `${folder}/task-stream.raw.sse.txt`, kind: 'research-stream', description: `GET /backend-api/tasks/${run.task_id}/stream (Server-Sent Events, verbatim)`, captured_at: nowIso(), status: s.status, requests: [s.record], text: value, redactions });
        if (s.status === 200) applyTaskStream(run, value, s.complete, `${folder}/task-stream.raw.sse.txt`, reg);
        else {
          run.representations.push({ source: 'task-stream', raw_path: `${folder}/task-stream.raw.sse.txt`, ok: false, report_chars: null, note: `HTTP ${s.status}` });
          run.issues.push(issue(s.status === 404 ? 'info' : 'warning', 'research.stream_unavailable', `Task stream returned HTTP ${s.status}`, run.id));
        }
      } catch (e) {
        if (isAbortError(e)) throw e;
        const st = e instanceof HttpError ? e.status : null;
        run.issues.push(issue('warning', 'research.stream_error', `Task stream failed${st ? ` (HTTP ${st})` : ''}: ${errorMessage(e)}`, run.id));
        run.representations.push({ source: 'task-stream', raw_path: null, ok: false, report_chars: null, note: errorMessage(e) });
      }
    }

    // ---- backing task conversation: only when no other source holds a report ----
    const backingId = run.backing_conversation_id ?? (run.flavor === 'app-widget' ? run.session_id : null);
    if (opts.useBacking !== false && !run.report.markdown && backingId && backingId !== opts.conversationId) {
      try {
        opts.onProgress?.('Checking the research task conversation…');
        // Backing conversations are hidden: the single-conversation GET answers "deleted", the batch read returns them.
        const f = await api.batchConversations([backingId], true, { signal: opts.signal });
        const arr = Array.isArray(f.data) ? f.data : (f.data?.items ?? f.data?.conversations ?? []);
        const item = arr.find((c: any) => (c?.id ?? c?.conversation_id) === backingId) ?? null;
        const rc = rawJson(`${folder}/backing-conversation.raw.json`, 'research-backing', `POST /backend-api/conversations/batch {conversation_ids:[${backingId}]} (read-only; the research task's backing conversation)`, f.status, item ?? f.data, [f.record]);
        raws.push(rc);
        if (item?.mapping) applyBackingConversation(run, rc.json, `${folder}/backing-conversation.raw.json`);
        else run.representations.push({ source: 'backing-conversation', raw_path: `${folder}/backing-conversation.raw.json`, ok: false, report_chars: null, note: item ? 'no message graph in the response' : `not returned (HTTP ${f.status})` });
      } catch (e) {
        if (isAbortError(e)) throw e;
        run.representations.push({ source: 'backing-conversation', raw_path: null, ok: false, report_chars: null, note: errorMessage(e) });
      }
    }

    finalizeRun(run, reg);
    issues.push(...run.issues);
  }
  return { raws, issues };
}

export function applyLibraryJson(run: ResearchRun, json: any, rawPath: string, reg: SourceRegistry) {
  const ws = json.widget_state ?? {};
  const rm = ws.report_message ?? null;
  const text = reportText(rm);
  run.representations.push({ source: 'library-file', raw_path: rawPath, ok: !!text, report_chars: text?.length ?? 0, note: `library json v${json.version ?? '?'} status=${ws.status ?? 'n/a'}` });
  noteReport(run, 'library-file', rm, ws.status ?? null);
  run.backing_conversation_id = json.backing_conversation_id ?? run.backing_conversation_id;
  run.widget_session_id = run.widget_session_id ?? json.widget_session_id ?? null;
  run.document_id = rm?.metadata?.deep_research_report?.document_id ?? run.document_id;
  run.title = run.title ?? json.title ?? null;
  if (ws.status) run.status = normalizeStatus(ws.status);
  if (text && (!run.report.markdown || text.length >= run.report.markdown.length)) setReport(run, rm, 'library-file');
  const { events, reconciliation } = buildActivity(json.activity_messages ?? [], 'library-file', rawPath);
  useActivity(run, events, reconciliation);
  const before = run.sources.length;
  for (const s of json.source_searches ?? []) addSourceSearch(run, s, reg);
  reconciliation.sources_listed = (json.source_searches ?? []).length;
  reconciliation.sources_distinct = distinctSources(json.source_searches ?? []);
  reconciliation.sources_new = run.sources.length - before;
}

export function applyMcpState(run: ResearchRun, data: any, rawPath: string, reg: SourceRegistry, owners?: Map<string, string>) {
  const meta = data._meta ?? data.meta ?? data.structuredContent ?? {};
  const msgs: any[] = meta.deep_research_widget_messages ?? [];
  const srcs: any[] = meta.source_searches ?? [];
  // Guard 1: for a session with no state of its own the server returns another session's state.
  // Identical activity message ids mean it belongs to the run that already claimed it.
  const fp = msgs.map(m => String(m?.id ?? '')).filter(Boolean).sort().join(',');
  const owner = fp && owners?.get(fp);
  if (owner && owner !== run.id) {
    run.representations.push({ source: 'mcp-get-state', raw_path: rawPath, ok: false, report_chars: null, note: `the app returned the same state as research run ${owner} (identical activity message ids); not used for this run` });
    run.issues.push(issue('info', 'research.state_duplicate', `The Deep Research app returned another run's state (${owner}) for this one; kept raw, not merged`, run.id));
    return;
  }
  // Guard 2: activity must fall inside this run's window (from its start, or its kickoff message).
  const times = msgs.map(m => Number(m?.create_time)).filter(t => Number.isFinite(t) && t > 0);
  const start = run.started_at ? Date.parse(run.started_at) / 1000 : kickoffTimes.get(run) ?? NaN;
  const stop = run.finished_at ? Date.parse(run.finished_at) / 1000 : NaN;
  if (times.length && Number.isFinite(start)) {
    const lo = Math.min(...times), hi = Math.max(...times);
    const slack = 15 * 60;
    if (hi < start - slack || (Number.isFinite(stop) && lo > stop + slack)) {
      run.representations.push({ source: 'mcp-get-state', raw_path: rawPath, ok: false, report_chars: null, note: 'state belongs to a different research session (timestamps outside this run); not used' });
      run.issues.push(issue('warning', 'research.state_mismatch', 'Deep Research app state did not match this run (timestamps outside the run window); it was preserved raw but not merged', run.id));
      return;
    }
  }
  if (fp) owners?.set(fp, run.id);
  run.representations.push({ source: 'mcp-get-state', raw_path: rawPath, ok: msgs.length > 0 || srcs.length > 0, report_chars: null, note: `${msgs.length} activity messages, ${srcs.length} sources` });
  // MCP activity is the most complete timeline; prefer it over library activity when larger.
  const { events, reconciliation } = buildActivity(msgs, 'mcp-get-state', rawPath);
  useActivity(run, events, reconciliation);
  const before = run.sources.length;
  for (const s of srcs) addSourceSearch(run, s, reg);
  reconciliation.sources_listed = srcs.length;
  reconciliation.sources_distinct = distinctSources(srcs);
  reconciliation.sources_new = run.sources.length - before;
  const rm = meta.report_message ?? objectValue(meta.widget_state)?.report_message;
  noteReport(run, 'mcp-get-state', rm, objectValue(meta.widget_state)?.status ?? null);
  const text = reportText(rm);
  if (text && (!run.report.markdown || text.length > run.report.markdown.length)) setReport(run, rm, 'mcp-get-state');
}

function distinctSources(list: any[]): number {
  return new Set(list.map(s => SourceRegistry.key({ url: s?.url ?? s?.key ?? null, title: s?.title ?? null }))).size;
}

function addSourceSearch(run: ResearchRun, s: any, reg: SourceRegistry) {
  if (!s) return;
  // titles[].key is "<url>-<title>" (an internal id); the readable title is titles[].title.
  const url: string | null = s.url ?? s.key ?? null;
  const title = Array.isArray(s.titles)
    ? (s.titles.map((t: any) => (typeof t === 'string' ? t : t?.title ?? (typeof t?.key === 'string' && url && t.key.startsWith(url + '-') ? t.key.slice(url.length + 1) : t?.key))).find(Boolean) ?? null)
    : (s.title ?? null);
  const item = Array.isArray(s.titles) ? s.titles.flatMap((t: any) => t?.items ?? []).find((x: any) => x?.snippet) : null;
  const rec = reg.add({ url, title, snippet: s.snippet ?? item?.snippet ?? null, attribution: s.domain ?? null });
  if (!run.sources.includes(rec)) run.sources.push(rec);
}

/**
 * Turns Deep Research activity messages into a timeline and accounts for every message.
 * ChatGPT records each web search twice (the model's call with `search_queries`, then the tool's
 * echo with `search_model_queries`); echoes are merged into their search, not dropped silently.
 * Search results (`search_result_groups`) become their own steps. Messages with nothing in them
 * (empty recaps, blank status pings) are listed as excluded with the reason.
 */
export function buildActivity(msgs: any[], source: ActivityReconciliation['source'], rawPath: string | null): { events: ResearchActivity[]; reconciliation: ActivityReconciliation } {
  const rec: ActivityReconciliation = { source, raw_path: rawPath, messages: msgs.length, events: 0, categories: {}, merged: [], excluded: [] };
  const count = (k: string) => { rec.categories[k] = (rec.categories[k] ?? 0) + 1; };
  const keyOf = (qs: unknown[]) => qs.map(q => String(q).trim()).sort().join('\u0001');
  const searches = new Map<string, ResearchActivity>();
  const events: { e: ResearchActivity; i: number }[] = [];
  const echoes: { i: number; qs: string[]; m: any }[] = [];
  msgs.forEach((m, i) => {
    if (!m || typeof m !== 'object') { count('invalid'); rec.excluded.push({ index: i, reason: 'not a message object' }); return; }
    const md = m.metadata ?? {};
    const time = toIso(m.create_time);
    const title: string | null = typeof md.reasoning_title === 'string' ? md.reasoning_title : null;
    const ct = m.content?.content_type;
    if (Array.isArray(md.search_queries) && md.search_queries.length) {
      const qs = md.search_queries.map((q: any) => (typeof q === 'string' ? q : q?.q ?? '')).filter(Boolean);
      const e: ResearchActivity = { kind: 'search', time, title, query: qs, message_index: i };
      searches.set(keyOf(qs), e);
      events.push({ e, i });
      count('search');
      return;
    }
    if (md.search_model_queries?.queries?.length) { echoes.push({ i, qs: md.search_model_queries.queries.map(String), m }); return; }
    if (Array.isArray(md.search_result_groups) && md.search_result_groups.length) {
      const results: NonNullable<ResearchActivity['results']> = [];
      for (const g of md.search_result_groups) for (const en of g?.entries ?? []) if (en?.url) results.push({ url: en.url, title: en.title ?? null, domain: g.domain ?? en.attribution ?? null });
      events.push({ e: { kind: 'search_results', time, title, domains: [...new Set(md.search_result_groups.map((g: any) => g?.domain).filter(Boolean))] as string[], results, message_index: i }, i });
      count('search_results');
      return;
    }
    if (ct === 'reasoning_recap') {
      const text = typeof m.content.content === 'string' ? m.content.content.trim() : '';
      if (!text && !title) { count('empty (excluded)'); rec.excluded.push({ index: i, reason: 'reasoning recap with no text' }); return; }
      events.push({ e: { kind: 'reasoning_recap', time, title, text: text || null, message_index: i }, i });
      count('reasoning_recap');
      return;
    }
    const out = activityFromMessage(m);
    if (!out.length) {
      if (title) { events.push({ e: { kind: 'status', time, title, message_index: i }, i }); count('status'); return; }
      count('empty (excluded)');
      rec.excluded.push({ index: i, reason: `${m.author?.role ?? 'message'}${m.author?.name ? ':' + m.author.name : ''} with no content` });
      return;
    }
    for (const e of out) { e.message_index = i; if (title && !e.title) e.title = title; events.push({ e, i }); }
    // Categories count messages; one message can hold several steps (e.g. a list of thoughts).
    const kinds = [...new Set(out.map(e => e.kind))].join('+');
    count(out.length > 1 ? `${kinds} (${out.length} steps in one record)` : kinds);
  });
  for (const ec of echoes) {
    const hit = searches.get(keyOf(ec.qs));
    const title = typeof ec.m.metadata?.reasoning_title === 'string' ? ec.m.metadata.reasoning_title : null;
    if (hit) {
      if (title && !hit.title) hit.title = title;
      rec.merged.push({ index: ec.i, into: hit.message_index ?? null, reason: 'tool echo of the same search queries' });
      count('search echo (merged)');
    } else {
      const e: ResearchActivity = { kind: 'search', time: toIso(ec.m.create_time), title, query: ec.qs, message_index: ec.i };
      searches.set(keyOf(ec.qs), e);
      events.push({ e, i: ec.i });
      count('search');
    }
  }
  // Chronological, falling back to the order ChatGPT listed them in.
  events.sort((a, b) => (a.e.time && b.e.time && a.e.time !== b.e.time ? (a.e.time < b.e.time ? -1 : 1) : a.i - b.i));
  rec.events = events.length;
  return { events: events.map(x => x.e), reconciliation: rec };
}

/** Keeps the fuller timeline; every representation's accounting is recorded either way. */
function useActivity(run: ResearchRun, events: ResearchActivity[], rec: ActivityReconciliation) {
  run.activity_reconciliation ??= [];
  run.activity_reconciliation.push(rec);
  if (events.length >= run.activity.length) {
    for (const r of run.activity_reconciliation) r.used = r === rec;
    run.activity = events;
  } else rec.used = false;
}

function activityFromMessage(m: any): ResearchActivity[] {
  if (!m || typeof m !== 'object') return [];
  const time = toIso(m.create_time);
  const ct = m.content?.content_type;
  const md = m.metadata ?? {};
  const out: ResearchActivity[] = [];
  if (ct === 'thoughts') for (const t of m.content.thoughts ?? []) out.push({ kind: 'thought', time, title: t?.summary ?? null, text: t?.content ?? null });
  else if (ct === 'reasoning_recap') out.push({ kind: 'reasoning_recap', time, text: m.content.content ?? null });
  else if (ct === 'text' || ct === 'multimodal_text') {
    const text = (m.content.parts ?? []).filter((p: unknown) => typeof p === 'string').join('\n').trim();
    if (text) out.push({ kind: 'message', time, title: `${m.author?.role ?? ''}${m.author?.name ? ':' + m.author.name : ''}${m.channel ? ` (${m.channel})` : ''}`, text });
  } else if (ct === 'code') out.push({ kind: 'message', time, title: `call → ${m.recipient ?? ''}`, text: m.content.text ?? '' });
  else if (ct === 'tether_browsing_display' || ct === 'tether_quote' || ct === 'sonic_webpage') out.push({ kind: 'website_open', time, title: m.content.title ?? null, url: m.content.url ?? null, text: m.content.text ?? m.content.result ?? null });
  else if (ct === 'execution_output') out.push({ kind: 'message', time, title: 'output', text: m.content.text ?? '' });
  else if (!out.length && ct && ct !== 'text' && ct !== 'multimodal_text') out.push({ kind: 'other', time, title: ct, raw: m.content });
  return out;
}

export function parseSse(text: string): { events: any[]; bad: number } {
  const events: any[] = [];
  let bad = 0;
  for (const block of text.split(/\r?\n\r?\n/)) {
    const data = block.split(/\r?\n/).filter(l => l.startsWith('data:')).map(l => l.slice(5).replace(/^ /, '')).join('\n');
    if (!data || data === '[DONE]') continue;
    try { events.push(JSON.parse(data)); } catch { bad++; }
  }
  return { events, bad };
}

export function applyTaskStream(run: ResearchRun, text: string, complete: boolean, rawPath: string, reg: SourceRegistry) {
  const { events, bad } = parseSse(text);
  let final: any = null;
  const acts: ResearchActivity[] = [];
  let taskStatus: string | null = null;
  const rec: ActivityReconciliation = { source: 'task-stream', raw_path: rawPath, messages: events.length + bad, events: 0, categories: {}, merged: [], excluded: [] };
  const cat = (k: string) => { rec.categories[k] = (rec.categories[k] ?? 0) + 1; };
  if (bad) { rec.categories['unparsable (excluded)'] = bad; rec.excluded.push({ index: -1, reason: `${bad} stream event(s) were not valid JSON (kept in the raw file)` }); }
  events.forEach((ev, idx) => {
    if (ev.task_status) taskStatus = ev.task_status;
    const fm = ev.final_message ?? ev.finalMessage;
    if (fm) final = fm.message ?? fm;
    const row = ev.row;
    if (!row) {
      const what = fm ? 'final report message' : ev.task_status ? 'task status update' : 'event without an activity row';
      cat(`${what} (not a step)`);
      rec.excluded.push({ index: idx, reason: what });
      return;
    }
    const time = toIso(row.created_at);
    cat(String(row.type ?? 'other'));
    switch (row.type) {
      case 'summary': acts.push({ kind: 'summary', time, title: row.title ?? null, text: row.summary ?? null }); break;
      case 'search': acts.push({ kind: 'search', time, query: row.query ?? null, urls: row.urls ?? [] }); for (const u of row.urls ?? []) { const s = reg.add({ url: u }); if (!run.sources.includes(s)) run.sources.push(s); } break;
      case 'website_open': acts.push({ kind: 'website_open', time, url: row.url ?? row.sanitized_url ?? null, text: row.row_text ?? null }); if (row.url) { const s = reg.add({ url: row.url, title: row.title ?? null }); if (!run.sources.includes(s)) run.sources.push(s); } break;
      case 'file_open': acts.push({ kind: 'file_open', time, title: row.file_name ?? null, text: row.row_text ?? null }); break;
      default: acts.push({ kind: 'other', time, title: row.type ?? null, raw: row });
    }
  });
  rec.events = acts.length;
  const finalText = reportText(final);
  noteReport(run, 'task-stream', final, taskStatus);
  run.representations.push({ source: 'task-stream', raw_path: rawPath, ok: events.length > 0, report_chars: finalText?.length ?? 0, note: `${events.length} events (${bad} unparsable), task_status=${taskStatus ?? 'n/a'}, ${complete ? 'stream closed' : 'stream cut off by timeout'}` });
  useActivity(run, acts, rec);
  if (taskStatus) { const st = normalizeStatus(taskStatus); if (st !== 'unknown') run.status = st; }
  if (finalText && (!run.report.markdown || finalText.length > run.report.markdown.length)) setReport(run, final, 'task-stream');
  if (!complete) run.issues.push(issue('warning', 'research.stream_incomplete', 'Task stream did not finish within the time limit; activity may be partial', run.id));
}

/**
 * The research task's backing conversation: the request, the plan ChatGPT proposed, the research
 * steps and the report. Used when no other source holds a report: it either supplies the report or
 * shows that research never began (it ends at the plan).
 */
const NOT_STARTED_AFTER_S = 30 * 60;
const lastActivity = (conv: any, m: any) => Math.max(Number(conv?.update_time) || 0, Number(m?.create_time) || 0, Number(m?.update_time) || 0);

export function applyBackingConversation(run: ResearchRun, conv: any, rawPath: string) {
  const mapping = conv?.mapping ?? {};
  const path: any[] = [];
  for (let cur = conv.current_node; cur && mapping[cur]; cur = mapping[cur].parent) if (mapping[cur].message) path.unshift(mapping[cur].message);
  let lastUser = -1;
  path.forEach((m, i) => { if (m?.author?.role === 'user') lastUser = i; });
  const seg = path.slice(lastUser + 1);
  const textOf = (m: any) => (m?.content?.parts ?? []).filter((p: unknown) => typeof p === 'string').join('') || (typeof m?.content?.text === 'string' ? m.content.text : '');
  const firstText = seg.findIndex(m => m?.author?.role === 'assistant' && m?.content?.content_type === 'text' && textOf(m).trim());
  const planMsg = firstText >= 0 && /\bplan\b/i.test(textOf(seg[firstText]).slice(0, 200)) ? seg[firstText] : null;
  const isText = (m: any) => m?.author?.role === 'assistant' && m?.content?.content_type === 'text';
  // Research steps: anything after the plan that is not plain answer text (thoughts, recaps, tool calls and results).
  const isWork = (m: any) => m !== planMsg && m?.author?.role !== 'system' && !isText(m);
  // The report: the last long answer text, and only once research steps precede it.
  let report: any = null;
  for (let i = seg.length - 1; i >= 0 && !report; i--) {
    const m = seg[i];
    if (m !== planMsg && isText(m) && textOf(m).length > 500 && seg.slice(0, i).some(isWork)) report = m;
  }
  const work = seg.filter(m => m !== report && (isWork(m) || (m !== planMsg && isText(m) && textOf(m).trim())));
  if (planMsg && run.plan && typeof run.plan === 'object') (run.plan as any).plan_text = textOf(planMsg);
  else if (planMsg) run.plan = { plan_text: textOf(planMsg), source: 'backing conversation' };
  const text = report ? textOf(report) : '';
  run.representations.push({ source: 'backing-conversation', raw_path: rawPath, ok: !!text, report_chars: text.length, note: report ? 'report message in the task conversation' : planMsg && !work.length ? 'the task conversation ends at the proposed plan' : `${work.length} research message(s), no report` });
  if (report) {
    noteReport(run, 'backing-conversation', report, report.status ?? null);
    if (!run.report.markdown || text.length > run.report.markdown.length) setReport(run, report, 'backing-conversation');
    if (run.status === 'unknown') run.status = 'completed';
  } else if (planMsg && !work.length && (run.status === 'unknown' || run.status === 'in_progress') && Date.now() / 1000 - lastActivity(conv, planMsg) < NOT_STARTED_AFTER_S) {
    // Research starts shortly after the plan is proposed: a fresh plan may still be about to start.
    run.issues.push(issue('info', 'research.plan_pending', 'A research plan was proposed moments before capture; research had not started yet', run.id));
  } else if (planMsg && !work.length && (run.status === 'unknown' || run.status === 'in_progress')) {
    run.status = 'not_started';
    run.issues.push(issue('info', 'research.not_started', 'A research plan was proposed but research never began: the task conversation ends at the plan (no research steps, no report). The plan is kept.', run.id));
  }
}

/** Consistency checks between report representations + completeness assessment. */
export function finalizeRun(run: ResearchRun, reg?: SourceRegistry) {
  compareRunReports(run);
  if (!run.report.markdown) {
    if (run.status === 'completed') run.issues.push(issue('error', 'research.report_missing', 'Research is marked completed but no report body could be retrieved from any representation', run.id));
    else if (run.status === 'in_progress') run.issues.push(issue('warning', 'research.in_progress', 'Research was still in progress at capture time; no final report yet', run.id));
    else if (run.status === 'failed' || run.status === 'cancelled') run.issues.push(issue('info', `research.${run.status}`, `Research ${run.status}; no report expected`, run.id));
    else if (run.status === 'not_started') { /* reported where it was established */ }
    else run.issues.push(issue('error', 'research.report_missing', 'No report body was found for this research run', run.id));
  } else {
    // Truncation heuristics
    const md = run.report.markdown;
    const tail = md.trimEnd().slice(-200);
    if (/(\.\.\.|…)$/.test(tail) && md.length < 2000) run.issues.push(issue('warning', 'research.possibly_truncated', 'Report body is short and ends with an ellipsis (possible preview)', run.id));
    if (run.report.message?.status && run.report.message.status !== 'finished_successfully') run.issues.push(issue('warning', 'research.report_status', `Report message status is ${run.report.message.status}`, run.id));
    if (run.report.message?.metadata?.is_complete === false) run.issues.push(issue('warning', 'research.report_incomplete_flag', 'Report message has is_complete=false', run.id));
  }
  if (run.status === 'not_started') {
    // A run that never began has no state of its own: its missing widget state is expected, not a fault.
    for (const i of run.issues) if (i.code === 'research.no_widget_state') { i.severity = 'info'; i.message = 'No widget state (the research never started)'; }
  } else if (run.flavor === 'app-widget' && !run.representations.some(r => r.source === 'mcp-get-state' && r.ok) && !run.activity.length) {
    const dup = run.representations.some(r => r.source === 'mcp-get-state' && /same state as/.test(r.note ?? ''));
    run.issues.push(issue('info', 'research.no_activity', dup ? 'No research activity of its own: the app returned another run\'s state' : 'No research activity timeline could be retrieved (get_state unavailable)', run.id));
  }
  if (reg) {
    // de-dup sources list
    const seen = new Set<string>();
    run.sources = run.sources.filter(s => { const k = s.url ?? s.title ?? s.id; if (seen.has(k)) return false; seen.add(k); return true; });
  }
}

/**
 * Compares the chosen report with every other version retrieved (content, structure, citations),
 * replacing any earlier comparison. Differences are reported with what differs and where.
 */
export function compareRunReports(run: ResearchRun) {
  const versions = reportVersions(run);
  const chosen = versions.find(v => v.text === run.report.markdown && v.source === run.report.source_of_truth) ?? versions.find(v => v.text === run.report.markdown);
  run.consistency = [];
  run.issues = run.issues.filter(i => i.code !== 'research.representations_differ' && i.code !== 'research.representations_formatting');
  if (!chosen) return;
  for (const v of versions) {
    if (v === chosen) continue;
    const c = compareReports({ source: chosen.source, text: chosen.text, message: chosen.message }, { source: v.source, text: v.text, message: v.message });
    const entry = { ...c, statuses: { [chosen.source]: chosen.status, [v.source]: v.status } };
    run.consistency.push(entry);
    if (!c.canonical_equal || !c.citation_targets_equal || !c.citation_markers_equal) {
      run.issues.push(issue('warning', 'research.representations_differ', `The ${v.source} version of the report differs from the ${chosen.source} version that was kept: ${c.detail}. Both are preserved.`, run.id, { compared: c.compared, first_difference: c.first_difference, statuses: entry.statuses }));
    } else if (!c.identical_text) {
      run.issues.push(issue('info', 'research.representations_formatting', `The ${v.source} and ${chosen.source} versions have the same content and citations but differ in whitespace or line endings`, run.id));
    }
  }
}

export type { SourceRecord };
