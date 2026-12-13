// Export settings and presets. Stored in chrome.storage.local (never contains credentials).

import { DEFAULT_RENDER, type RenderOptions } from '../render/options.ts';

export interface FormatToggles {
  markdown: boolean;
  html: boolean;
  normalizedJson: boolean;
  raw: boolean;
  jsonl: boolean;
  txt: boolean;
  rag: boolean;
  csv: boolean;
  officialJson: boolean;
  llmPack: boolean;
  researchSeparate: boolean;
  canvasFiles: boolean;
  allBranches: boolean;
  viewer: boolean;
  /** Word document per conversation. */
  docx: boolean;
  /** data/archive.xlsx with Conversations and Messages sheets. */
  xlsx: boolean;
  /** data/archive.sql, a SQLite script. */
  sql: boolean;
}

export interface ExportSettings {
  version: 1;
  preset: 'lossless' | 'readable' | 'markdown-only' | 'data' | 'custom';
  formats: FormatToggles;
  representations: { batch: boolean; classic: boolean; paged: boolean; files: boolean; textdocs: boolean };
  research: { library: boolean; mcpState: boolean; taskStream: boolean };
  assets: { download: boolean; maxBytes: number };
  render: RenderOptions;
  /** {title} {id} {id8} {date} {datetime} {project} – folder name template. */
  folderTemplate: string;
  /** ZIP target: start a new part after this many bytes (keeps each download manageable). */
  zipPartBytes: number;
  /** Skip conversations already in the destination folder whose update_time is unchanged. */
  incremental: boolean;
  /** Throttle multiplier (1 = default pacing; 2 = twice as slow). */
  pacing: number;
}

export function defaultFormats(): FormatToggles {
  return { markdown: true, html: true, normalizedJson: true, raw: true, jsonl: true, txt: false, rag: false, csv: true, officialJson: true, llmPack: false, researchSeparate: true, canvasFiles: true, allBranches: false, viewer: true, docx: false, xlsx: false, sql: false };
}

export function defaultSettings(): ExportSettings {
  return {
    version: 1,
    preset: 'lossless',
    formats: defaultFormats(),
    representations: { batch: true, classic: true, paged: true, files: true, textdocs: false },
    research: { library: true, mcpState: true, taskStream: true },
    assets: { download: true, maxBytes: 512 * 1024 * 1024 },
    render: { ...DEFAULT_RENDER },
    folderTemplate: '{date} {title} [{id8}]',
    zipPartBytes: 1536 * 1024 * 1024,
    incremental: true,
    pacing: 1,
  };
}

/** Every representation: the full-history graph plus the classic and paged views, kept raw for provenance. */
const FULL_REPS: ExportSettings['representations'] = { batch: true, classic: true, paged: true, files: true, textdocs: false };
/** Full history only (it is the most complete graph); classic is still fetched if full history fails.
 *  Needs about a third of the history requests, which is what bounds export speed. */
const LIGHT_REPS: ExportSettings['representations'] = { batch: true, classic: false, paged: false, files: true, textdocs: false };

export const PRESETS: Record<Exclude<ExportSettings['preset'], 'custom'>, { label: string; description: string; apply(s: ExportSettings): ExportSettings }> = {
  lossless: {
    label: 'Lossless',
    description: 'Everything, including raw data and files',
    apply: s => ({ ...s, preset: 'lossless', formats: { ...defaultFormats(), txt: true, rag: true, llmPack: true, allBranches: true, xlsx: true, sql: true }, representations: FULL_REPS, research: { library: true, mcpState: true, taskStream: true }, assets: { ...s.assets, download: true }, render: { ...s.render, includeResearchActivity: true } }),
  },
  readable: {
    label: 'Readable',
    description: 'Markdown and HTML with images and reports',
    apply: s => ({ ...s, preset: 'readable', formats: { ...defaultFormats(), jsonl: false, csv: false, officialJson: false }, representations: LIGHT_REPS, assets: { ...s.assets, download: true } }),
  },
  'markdown-only': {
    label: 'Markdown only',
    description: 'Markdown plus images; fast and small',
    apply: s => ({ ...s, preset: 'markdown-only', formats: { markdown: true, html: false, normalizedJson: false, raw: false, jsonl: false, txt: false, rag: false, csv: false, officialJson: false, llmPack: false, researchSeparate: true, canvasFiles: true, allBranches: false, viewer: false, docx: false, xlsx: false, sql: false }, representations: LIGHT_REPS, research: { library: true, mcpState: false, taskStream: false } }),
  },
  data: {
    label: 'Data',
    description: 'JSON, CSV, Excel, SQLite and RAG chunks',
    apply: s => ({ ...s, preset: 'data', formats: { markdown: false, html: false, normalizedJson: true, raw: true, jsonl: true, txt: false, rag: true, csv: true, officialJson: true, llmPack: true, researchSeparate: false, canvasFiles: false, allBranches: false, viewer: false, docx: false, xlsx: true, sql: true }, representations: FULL_REPS, assets: { ...s.assets, download: false } }),
  },
};

export function mergeSettings(stored: unknown): ExportSettings {
  const d = defaultSettings();
  if (!stored || typeof stored !== 'object') return d;
  const s = stored as Partial<ExportSettings>;
  return {
    ...d, ...s,
    version: 1,
    formats: { ...d.formats, ...(s.formats ?? {}) },
    representations: { ...d.representations, ...(s.representations ?? {}) },
    research: { ...d.research, ...(s.research ?? {}) },
    assets: { ...d.assets, ...(s.assets ?? {}) },
    render: { ...d.render, ...(s.render ?? {}), messageFilter: null },
  };
}
