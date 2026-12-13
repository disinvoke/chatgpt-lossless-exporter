// Canonical archive data model (schema "clx.*/1"). See docs/ARCHIVE_SCHEMA.md.
//
// Layers (never confused with each other):
//   1. raw      – original response bodies (credential-redacted), with request provenance
//   2. normalized – merged conversation graph; original message objects preserved verbatim,
//                 derived fields kept separately under `derived`
//   3. rendered – Markdown/HTML/etc. generated from (2), never used as a source
//   4. binary   – downloaded original files, hashed, with retrieval status
//   5. indexes  – manifests, search index, statistics
//   6. issues   – everything that is missing, unavailable or uncertain

import type { RequestRecord } from '../provider/client.ts';
import type { RedactionRecord } from '../shared/redact.ts';

export const SCHEMA_VERSION = 1;

export type RepresentationKind = 'batch' | 'classic' | 'paged' | 'share' | 'import';

export interface RawCapture {
  /** Archive path relative to the conversation folder, e.g. "raw/classic.json". */
  path: string;
  kind: 'classic' | 'paged' | 'batch' | 'files' | 'library-file' | 'research-stream' | 'research-state' | 'research-backing' | 'textdocs' | 'share' | 'project' | 'gizmo' | 'download-meta' | 'other';
  description: string;
  captured_at: string;
  status: number | null;
  requests: RequestRecord[];
  /** JSON value (redacted) or text (redacted). */
  json?: unknown;
  text?: string;
  redactions: RedactionRecord[];
}

export type Severity = 'info' | 'warning' | 'error';

export interface Issue {
  severity: Severity;
  code: string;
  message: string;
  scope: 'conversation' | 'graph' | 'node' | 'branch' | 'research' | 'canvas' | 'asset' | 'citation' | 'project' | 'workspace' | 'archive' | 'render';
  ref?: string;
  detail?: unknown;
}

export interface MergeConflict { path: string; kept: RepresentationKind; values: Partial<Record<RepresentationKind, unknown>> }

export interface NodeDerived {
  role: string | null;
  author_name: string | null;
  content_type: string | null;
  recipient: string | null;
  channel: string | null;
  status: string | null;
  create_time: string | null;
  update_time: string | null;
  model: string | null;
  /** Hidden in the ChatGPT UI (is_visually_hidden_from_conversation, system, tool plumbing, etc.). */
  hidden: boolean;
  /** Coarse classification used by renderers. */
  kind: NodeKind;
  /** Plain-text extraction for search/statistics (derived; may be lossy). */
  text: string;
}

export type NodeKind =
  | 'root' | 'system' | 'user' | 'assistant' | 'assistant-tool-call' | 'tool-result'
  | 'reasoning' | 'reasoning-recap' | 'context' | 'research-report' | 'research-control' | 'unknown';

export interface NormNode {
  id: string;
  parent: string | null;
  children: string[];
  /** Parent as reported by the classic endpoint when it differs (hidden nodes pruned there). */
  visible_parent?: string | null;
  /** Representations that contained this node. */
  present_in: RepresentationKind[];
  /** Structural position inferred (not reported by any source). */
  structure_inferred?: boolean;
  /** Original message object, merged across representations (base = fullest source). Null for root placeholders. */
  message: any | null;
  conflicts?: MergeConflict[];
  derived: NodeDerived;
}

export interface BranchInfo {
  index: number;
  leaf: string;
  path: string[];
  is_active: boolean;
  /** First node where this branch diverges from the active branch. */
  divergence_node: string | null;
  visible_message_count: number;
}

export interface CitationOccurrence {
  /** Node (message) the citation occurs in. */
  node_id: string;
  /** Research run id when the citation is inside a research report. */
  research_id?: string;
  marker: string | null;
  start: number | null;
  end: number | null;
  ref_type: string;
  source_ids: string[];
  number: number | null;
  raw_index: number;
  /** Generative-UI citations: the ref ids the tag listed (resolved ones appear in source_ids). */
  refs?: string[];
  /**
   * Set when ChatGPT itself does not display this citation (content_references type "hidden",
   * usually also flagged invalid). The marker is kept in the data and not rendered, as in ChatGPT.
   */
  hidden?: string;
  /** Products the citation's ref ids name in the answer's own product widget (same ref index and name). */
  products?: { ref: string; title: string | null; url: string | null; price: string | null }[];
}

export interface SourceRecord {
  id: string;
  url: string | null;
  title: string | null;
  domain: string | null;
  snippet: string | null;
  pub_date: string | null;
  attribution: string | null;
  kind: 'webpage' | 'file' | 'image' | 'product' | 'entity' | 'connector' | 'other';
  numbers: number[];
  occurrences: number;
  /** Ref ids ("turn12search3") under which ChatGPT listed this source; citations point at these. */
  refs?: string[];
  /** Other spellings of the same address that were merged into this source. */
  aliases?: string[];
}

export type ResearchFlavor = 'legacy-inline' | 'app-widget' | 'library' | 'direct-report' | 'unknown';

export interface ResearchRepresentation {
  source: 'inline-message' | 'widget-state' | 'library-file' | 'task-stream' | 'mcp-get-state' | 'backing-conversation' | 'dom-frame';
  raw_path: string | null;
  ok: boolean;
  report_chars: number | null;
  note?: string;
}

export interface ResearchActivity {
  kind: 'summary' | 'search' | 'search_results' | 'website_open' | 'file_open' | 'thought' | 'reasoning_recap' | 'status' | 'plan' | 'message' | 'other';
  time: string | null;
  title?: string | null;
  text?: string | null;
  query?: string[] | string | null;
  url?: string | null;
  urls?: string[];
  /** search_results: the pages the search returned. */
  results?: { url: string; title: string | null; domain: string | null }[];
  domains?: string[];
  /** Position of the source message in the raw activity list. */
  message_index?: number;
  raw?: unknown;
}

/** How a raw activity list became the timeline: every message is counted, merged or excluded. */
export interface ActivityReconciliation {
  source: 'mcp-get-state' | 'library-file' | 'task-stream';
  raw_path: string | null;
  messages: number;
  events: number;
  /** Messages per category, e.g. { search: 12, 'search echo (merged)': 12, search_results: 7, … }. */
  categories: Record<string, number>;
  merged: { index: number; into: number | null; reason: string }[];
  excluded: { index: number; reason: string }[];
  sources_listed?: number;
  sources_distinct?: number;
  /** Sources this representation added that earlier ones had not. */
  sources_new?: number;
  /** Whether this representation's timeline is the one shown. */
  used?: boolean;
}

export interface ResearchRun {
  id: string;
  flavor: ResearchFlavor;
  title: string | null;
  /** not_started: a plan was proposed but research never began (its backing conversation ends at the plan). */
  status: 'completed' | 'in_progress' | 'failed' | 'cancelled' | 'interrupted' | 'not_started' | 'unknown';
  version: string | null;
  task_id: string | null;
  session_id: string | null;
  widget_session_id: string | null;
  library_file_id: string | null;
  document_id: string | null;
  backing_conversation_id: string | null;
  /** Node where the run was requested / kicked off / delivered. */
  request_node: string | null;
  kickoff_node: string | null;
  result_node: string | null;
  on_active_branch: boolean;
  prompt: string | null;
  started_at: string | null;
  finished_at: string | null;
  plan: unknown | null;
  report: {
    message: any | null;
    markdown: string | null;
    chars: number;
    headings: number;
    tables: number;
    citations: number;
    source_of_truth: ResearchRepresentation['source'] | null;
  };
  activity: ResearchActivity[];
  activity_reconciliation?: ActivityReconciliation[];
  sources: SourceRecord[];
  representations: ResearchRepresentation[];
  /** One entry per other report version, compared against the kept one (see model/reportcompare.ts). */
  consistency: ({ compared: string[]; equal: boolean | null; detail?: string } & Partial<import('./reportcompare.ts').ReportComparison> & { statuses?: Record<string, string | null> })[];
  issues: Issue[];
}

export type AssetCategory = 'upload' | 'generated-image' | 'image' | 'sandbox' | 'research' | 'canvas' | 'audio' | 'video' | 'library' | 'project' | 'gpt-knowledge' | 'attachment' | 'citation-file' | 'other';

export interface AssetReference {
  /** Message node referencing the asset (null for conversation-level files). */
  node_id: string | null;
  json_path: string;
  how: string;
}

export interface AssetRecord {
  id: string;
  category: AssetCategory;
  /** Stable server identifier (file_xxx / file-xxx / libfile_ / sandbox path). */
  server_id: string | null;
  pointer: string | null;
  library_file_id: string | null;
  sandbox_path: string | null;
  message_id: string | null;
  name: string | null;
  declared_mime: string | null;
  declared_size: number | null;
  width?: number | null;
  height?: number | null;
  references: AssetReference[];
  status: 'pending' | 'downloaded' | 'unavailable' | 'expired' | 'forbidden' | 'error' | 'skipped' | 'not-downloadable';
  status_detail?: string;
  detected_mime?: string | null;
  size?: number | null;
  sha256?: string | null;
  archive_path?: string | null;
  /** True when the stored bytes are a preview/thumbnail rather than the original. */
  is_substitute?: boolean;
  substitute_reason?: string;
  attempts?: number;
  resolved_via?: string;
  mime_conflict?: boolean;
  /** Other asset records (other references or names) whose downloaded bytes are identical. */
  same_content_as?: string[];
  /**
   * Set when this record is the code sandbox's copy of a file that IS archived (an uploaded image the
   * sandbox opened as /mnt/data/<name>): its own download failed, and the archived file has the same
   * name and exactly the declared byte size. The record keeps its real status; this is the evidence.
   */
  copy_of?: { asset_id: string; archive_path: string | null; basis: string };
}

export interface CanvasDoc {
  id: string;
  title: string | null;
  type: string | null;
  language: string | null;
  variant?: string | null;
  source: 'canmore' | 'writing-block' | 'textdocs' | 'library';
  versions: { version: number; node_id: string | null; time: string | null; content: string; op: 'create' | 'update' | 'rewrite' | 'snapshot' | 'user-edit'; replay_ok?: boolean; note?: string }[];
  comments: { node_id: string | null; time: string | null; raw: unknown }[];
  issues: Issue[];
}

export interface ConversationStats {
  nodes: number;
  messages: number;
  visible_messages: number;
  user_messages: number;
  assistant_messages: number;
  tool_messages: number;
  hidden_messages: number;
  branches: number;
  branch_points: number;
  models: Record<string, number>;
  content_types: Record<string, number>;
  /** Generative-UI components seen in assistant text (Cite, Link, CodeBlock, layout tags …). */
  components?: Record<string, number>;
  /** Hidden answer fragments whose text is fully contained in a merged message (not double-counted). */
  fragments_merged?: number;
  /** <Cite> refs checked against the URLs ChatGPT itself recorded for them (genui_components). */
  cite_ref_check?: { refs: number; confirmed: number; from_chatgpt: number; mismatched: number };
  research_runs: number;
  canvases: number;
  assets: number;
  citations: number;
  sources: number;
  chars: number;
  est_tokens: number;
}

export interface NormConversation {
  schema: 'clx.conversation/1';
  id: string;
  title: string | null;
  create_time: string | null;
  update_time: string | null;
  workspace_id: string | null;
  gizmo_id: string | null;
  gizmo_type: string | null;
  project_id: string | null;
  is_archived: boolean | null;
  is_temporary_chat: boolean | null;
  default_model_slug: string | null;
  conversation_origin: string | null;
  share_id?: string | null;
  url: string;
  /** Union of all top-level non-mapping fields from every representation, keyed by representation. */
  top_level: Partial<Record<RepresentationKind, Record<string, unknown>>>;
  current_node: string | null;
  visible_current_node: string | null;
  roots: string[];
  nodes: Record<string, NormNode>;
  order: string[];
  active_path: string[];
  branches: BranchInfo[];
  research: ResearchRun[];
  canvases: CanvasDoc[];
  assets: AssetRecord[];
  citations: CitationOccurrence[];
  sources: SourceRecord[];
  stats: ConversationStats;
  representations: { kind: RepresentationKind; ok: boolean; node_count: number | null; raw_path: string | null; note?: string }[];
  issues: Issue[];
  captured_at: string;
  exporter: { name: string; version: string };
}

export type CompletenessStatus =
  | 'verified-complete'
  | 'complete-with-partial-assets'
  | 'complete-messages-incomplete-research'
  | 'partial-graph'
  | 'partial-supplemental'
  | 'in-progress-snapshot'
  | 'inaccessible'
  | 'extraction-failed'
  | 'verification-inconclusive';

export interface CompletenessReport {
  schema: 'clx.completeness/1';
  conversation_id: string;
  status: CompletenessStatus;
  summary: string;
  checks: { id: string; label: string; result: 'pass' | 'warn' | 'fail' | 'n/a'; detail?: string }[];
  counts: Record<string, number>;
  missing: { kind: string; ref: string; reason: string }[];
  issues: Issue[];
  known_limitations: string[];
  generated_at: string;
}
