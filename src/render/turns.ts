// Turns the conversation graph into an ordered list of renderable turns for a chosen branch.
// Groups each user message with the assistant activity that follows it (reasoning, tool calls,
// tool results, final answer), mirroring how ChatGPT shows a turn.

import type { NormConversation, NormNode, ResearchRun } from '../model/types.ts';
import { contentToBlocks, isPrimaryVisible, type Block } from '../model/content.ts';
import type { RenderOptions } from './options.ts';

export interface RenderItem {
  node: NormNode;
  role: 'user' | 'assistant' | 'tool' | 'system' | 'other';
  /** 'answer' = primary visible content, 'reasoning', 'tool-call', 'tool-result', 'context', 'hidden' */
  kind: 'answer' | 'reasoning' | 'tool-call' | 'tool-result' | 'context' | 'hidden' | 'research';
  blocks: Block[];
  research?: ResearchRun;
}

export interface Turn {
  index: number;
  user: RenderItem | null;
  items: RenderItem[];
  /** Ids of alternative siblings (edits/regenerations) at the user message or the answer. */
  alternatives: { at: string; siblings: string[] }[];
}

export function pathForBranch(conv: NormConversation, leafOrIndex: number | 'active'): string[] {
  if (leafOrIndex === 'active') return conv.active_path;
  return conv.branches[leafOrIndex]?.path ?? conv.active_path;
}

export function buildTurns(conv: NormConversation, path: string[], opts: RenderOptions): Turn[] {
  const turns: Turn[] = [];
  let cur: Turn | null = null;
  const researchByNode = new Map<string, ResearchRun>();
  for (const r of conv.research) {
    for (const id of [r.result_node, r.kickoff_node]) if (id) researchByNode.set(id, r);
  }
  const renderedResearch = new Set<string>();

  const push = (it: RenderItem) => {
    if (!cur) { cur = { index: turns.length, user: null, items: [], alternatives: [] }; turns.push(cur); }
    cur.items.push(it);
  };

  for (const id of path) {
    const node = conv.nodes[id];
    if (!node || !node.message) continue;
    const m = node.message;
    const d = node.derived;
    if (opts.messageFilter && opts.messageFilter.size && !opts.messageFilter.has(id)) continue;
    const role = (d.role === 'user' || d.role === 'assistant' || d.role === 'tool' || d.role === 'system') ? d.role : 'other';
    const blocks = contentToBlocks(m.content, { role: d.role, authorName: d.author_name, recipient: d.recipient, metadata: m.metadata ?? {} });

    // alternatives (siblings) for edits/regenerations
    const parent = node.parent ? conv.nodes[node.parent] : null;
    const alts = parent && parent.children.length > 1 ? parent.children : null;

    if (d.kind === 'user' && !d.hidden) {
      if (opts.roleFilter === 'assistant') { cur = { index: turns.length, user: null, items: [], alternatives: [] }; turns.push(cur); continue; }
      cur = { index: turns.length, user: { node, role: 'user', kind: 'answer', blocks }, items: [], alternatives: [] };
      if (alts) cur.alternatives.push({ at: id, siblings: alts });
      turns.push(cur);
      continue;
    }
    if (opts.roleFilter === 'user') continue;

    const research = researchByNode.get(id);
    if (research && !renderedResearch.has(research.id) && (research.result_node === id || (!research.result_node && research.kickoff_node === id))) {
      renderedResearch.add(research.id);
      push({ node, role: 'assistant', kind: 'research', blocks: [], research });
      if (research.result_node === id) continue;
    }

    let kind: RenderItem['kind'];
    if (d.kind === 'reasoning' || d.kind === 'reasoning-recap') kind = 'reasoning';
    else if (d.kind === 'assistant-tool-call') kind = 'tool-call';
    else if (d.kind === 'tool-result' || d.kind === 'research-control') kind = isPrimaryVisible(m, d.kind) ? 'answer' : 'tool-result';
    else if (d.kind === 'context' || d.kind === 'system') kind = 'context';
    else if (d.hidden) kind = 'hidden';
    else kind = 'answer';

    if (kind === 'answer' && d.hidden) kind = 'hidden';
    if (kind === 'reasoning' && !opts.includeReasoning) continue;
    if ((kind === 'tool-call' || kind === 'tool-result') && !opts.includeToolActivity) continue;
    if (kind === 'context' && !opts.includeSystem) continue;
    if (kind === 'hidden' && !opts.includeHidden) {
      // Hidden assistant commentary is still useful as tool activity
      if (d.role === 'assistant' && d.channel === 'commentary' && opts.includeToolActivity) kind = 'tool-call';
      else continue;
    }
    if (kind === 'answer' && d.role === 'assistant' && alts && !cur?.alternatives.some(a => a.at === id)) {
      (cur ?? (cur = { index: turns.length, user: null, items: [], alternatives: [] }, turns.push(cur), cur)).alternatives.push({ at: id, siblings: alts });
    }
    push({ node, role, kind, blocks });
  }
  return turns;
}

/** Research runs not attached to any node on the path (e.g. Library-only reports). */
export function orphanResearch(conv: NormConversation, path: string[]): ResearchRun[] {
  const set = new Set(path);
  return conv.research.filter(r => !(r.result_node && set.has(r.result_node)) && !(r.kickoff_node && set.has(r.kickoff_node)));
}
