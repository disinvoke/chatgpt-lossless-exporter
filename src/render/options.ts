// Rendering options (affect only human-readable outputs, never the archived source).

import type { CitationStyle } from '../model/citations.ts';

export interface RenderOptions {
  branch: 'active' | 'all';
  includeHidden: boolean;
  includeReasoning: boolean;
  includeToolActivity: boolean;
  includeSystem: boolean;
  includeResearchActivity: boolean;
  citationStyle: CitationStyle;
  includeSources: boolean;
  timestamps: boolean;
  modelLabels: boolean;
  frontmatter: boolean;
  /** 'link' = relative file links into the archive; 'embed' = data URLs (HTML only); 'omit' */
  images: 'link' | 'embed' | 'omit';
  speakerUser: string;
  speakerAssistant: string;
  toc: boolean;
  theme: 'light' | 'dark' | 'auto';
  codeWrap: boolean;
  /** Message ids to include (selection export). Empty = all. */
  messageFilter?: Set<string> | null;
  roleFilter?: 'all' | 'user' | 'assistant';
  obsidian: boolean;
  /** Archive-relative path prefix from the rendered file to the archive root ('' or '../'). */
  rootPrefix: string;
}

export const DEFAULT_RENDER: RenderOptions = {
  branch: 'active',
  includeHidden: false,
  includeReasoning: true,
  includeToolActivity: true,
  includeSystem: false,
  includeResearchActivity: false,
  citationStyle: 'numeric',
  includeSources: true,
  timestamps: true,
  modelLabels: true,
  frontmatter: true,
  images: 'link',
  speakerUser: 'You',
  speakerAssistant: 'ChatGPT',
  toc: false,
  theme: 'auto',
  codeWrap: false,
  messageFilter: null,
  roleFilter: 'all',
  obsidian: false,
  rootPrefix: '',
};
