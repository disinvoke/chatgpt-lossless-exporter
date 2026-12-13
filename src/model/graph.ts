// Merges the batch / classic / paged representations into one conversation graph.
//
// Structure source priority: batch (contains hidden system/tool nodes and true parents)
// > classic (hidden nodes pruned and parents re-linked) > paged (flat; parent inferred).
// Message objects are merged key-by-key: the fullest representation is the base, keys only
// present elsewhere are added, and differing values are recorded as conflicts (never silently
// overwritten). Original objects are never mutated.

import type { BranchInfo, Issue, MergeConflict, NodeDerived, NormNode, RepresentationKind } from './types.ts';
import { blocksToPlainText, classifyNode, contentToBlocks, isHidden } from './content.ts';
import { isPlainObject, toIso } from '../shared/util.ts';

export interface GraphInput {
  batch?: { mapping?: Record<string, any>; current_node?: string | null } | null;
  classic?: { mapping?: Record<string, any>; current_node?: string | null } | null;
  paged?: { messages: any[]; top?: any; complete?: boolean } | null;
  share?: { mapping?: Record<string, any>; current_node?: string | null } | null;
  imported?: { mapping?: Record<string, any>; current_node?: string | null } | null;
}

export interface GraphResult {
  nodes: Record<string, NormNode>;
  roots: string[];
  order: string[];
  current_node: string | null;
  visible_current_node: string | null;
  active_path: string[];
  branches: BranchInfo[];
  issues: Issue[];
}

const MAX_CONFLICTS_PER_NODE = 40;

function clone<T>(v: T): T { return v === undefined ? v : structuredClone(v); }

function same(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== typeof b) return false;
  if (a && b && typeof a === 'object') return JSON.stringify(a) === JSON.stringify(b);
  // numeric timestamps may differ in float precision between representations
  if (typeof a === 'number' && typeof b === 'number') return Math.abs(a - b) < 1e-3;
  return false;
}

/** Adds keys from `other` that `base` lacks; records conflicts. Mutates `base` (which is a clone). */
export function mergeMessageInto(base: any, other: any, kinds: { base: RepresentationKind; other: RepresentationKind }, conflicts: MergeConflict[], path = ''): void {
  if (!isPlainObject(base) || !isPlainObject(other)) return;
  for (const [k, v] of Object.entries(other)) {
    const p = path ? `${path}.${k}` : k;
    if (!(k in base)) { base[k] = clone(v); continue; }
    const bv = base[k];
    if (isPlainObject(bv) && isPlainObject(v)) { mergeMessageInto(bv, v, kinds, conflicts, p); continue; }
    if (!same(bv, v)) {
      // A null/empty base vs populated other: prefer populated (more data), but record it.
      const baseEmpty = bv === null || bv === undefined || (Array.isArray(bv) && bv.length === 0 && Array.isArray(v) && v.length > 0);
      if (conflicts.length < MAX_CONFLICTS_PER_NODE) {
        conflicts.push({ path: p, kept: baseEmpty ? kinds.other : kinds.base, values: { [kinds.base]: preview(bv), [kinds.other]: preview(v) } });
      }
      if (baseEmpty) base[k] = clone(v);
    }
  }
}

function preview(v: unknown): unknown {
  const s = JSON.stringify(v);
  if (s === undefined) return v;
  return s.length > 300 ? `${s.slice(0, 300)}… (${s.length} chars)` : v;
}

export function deriveNode(message: any | null): NodeDerived {
  const kind = classifyNode(message);
  const md = message?.metadata ?? {};
  let text = '';
  if (message) {
    try {
      text = blocksToPlainText(contentToBlocks(message.content, { role: message.author?.role ?? null, authorName: message.author?.name ?? null, recipient: message.recipient ?? null, metadata: md }));
    } catch { text = ''; }
  }
  return {
    role: message?.author?.role ?? null,
    author_name: message?.author?.name ?? null,
    content_type: message?.content?.content_type ?? null,
    recipient: message?.recipient ?? null,
    channel: message?.channel ?? null,
    status: message?.status ?? null,
    create_time: toIso(message?.create_time),
    update_time: toIso(message?.update_time),
    model: md.resolved_model_slug ?? md.model_slug ?? null,
    hidden: isHidden(message),
    kind,
    text,
  };
}

export function buildGraph(input: GraphInput): GraphResult {
  const issues: Issue[] = [];
  const sources: { kind: RepresentationKind; mapping: Record<string, any> }[] = [];
  if (input.batch?.mapping) sources.push({ kind: 'batch', mapping: input.batch.mapping });
  if (input.classic?.mapping) sources.push({ kind: 'classic', mapping: input.classic.mapping });
  if (input.share?.mapping) sources.push({ kind: 'share', mapping: input.share.mapping });
  if (input.imported?.mapping) sources.push({ kind: 'import', mapping: input.imported.mapping });
  const paged = input.paged?.messages ?? [];
  const pagedById = new Map<string, any>();
  for (const m of paged) if (m?.id) pagedById.set(m.id, m);

  const nodes: Record<string, NormNode> = {};

  // 1) structural nodes from mapping-based sources (priority order)
  for (const src of sources) {
    for (const [id, n] of Object.entries(src.mapping)) {
      if (!n || typeof n !== 'object') continue;
      const existing = nodes[id];
      if (!existing) {
        nodes[id] = {
          id,
          parent: n.parent ?? null,
          children: Array.isArray(n.children) ? [...n.children] : [],
          present_in: [src.kind],
          message: n.message ? clone(n.message) : null,
          derived: undefined as unknown as NodeDerived,
        };
      } else {
        existing.present_in.push(src.kind);
        if ((n.parent ?? null) !== existing.parent) {
          if (src.kind === 'classic') existing.visible_parent = n.parent ?? null;
        }
        for (const c of n.children ?? []) if (!existing.children.includes(c) && src.kind !== 'classic') existing.children.push(c);
        if (n.message) {
          if (!existing.message) existing.message = clone(n.message);
          else {
            const conflicts: MergeConflict[] = existing.conflicts ?? [];
            mergeMessageInto(existing.message, n.message, { base: existing.present_in[0], other: src.kind }, conflicts);
            if (conflicts.length) existing.conflicts = conflicts;
          }
        }
      }
    }
  }

  // 2) paged-only messages and metadata merge
  let prevId: string | null = null;
  for (const m of paged) {
    if (!m?.id) continue;
    const ex = nodes[m.id];
    if (ex) {
      ex.present_in.push('paged');
      if (!ex.message) ex.message = clone(m);
      else {
        const conflicts: MergeConflict[] = ex.conflicts ?? [];
        mergeMessageInto(ex.message, m, { base: ex.present_in[0], other: 'paged' }, conflicts);
        if (conflicts.length) ex.conflicts = conflicts;
      }
    } else {
      const declaredParent = m.metadata?.parent_id ?? null;
      const parent = declaredParent && (nodes[declaredParent] || pagedById.has(declaredParent)) ? declaredParent : prevId;
      nodes[m.id] = { id: m.id, parent, children: [], present_in: ['paged'], message: clone(m), structure_inferred: !declaredParent || declaredParent !== parent || !sources.length, derived: undefined as unknown as NodeDerived };
      if (parent && nodes[parent] && !nodes[parent].children.includes(m.id)) nodes[parent].children.push(m.id);
    }
    prevId = m.id;
  }

  // 3) reconcile children with parent pointers; drop dangling children
  for (const n of Object.values(nodes)) {
    n.children = n.children.filter(c => {
      if (!nodes[c]) {
        issues.push({ severity: 'warning', code: 'graph.missing_child', message: `Node ${n.id} references missing child ${c}`, scope: 'graph', ref: n.id });
        return false;
      }
      return true;
    });
  }
  for (const n of Object.values(nodes)) {
    if (n.parent && nodes[n.parent] && !nodes[n.parent].children.includes(n.id)) nodes[n.parent].children.push(n.id);
    if (n.parent && !nodes[n.parent]) {
      issues.push({ severity: 'error', code: 'graph.missing_parent', message: `Node ${n.id} references missing parent ${n.parent}`, scope: 'graph', ref: n.id });
    }
  }
  // children must point back to us; if a child's parent is someone else (classic re-link), keep the child's own parent
  for (const n of Object.values(nodes)) n.children = n.children.filter(c => nodes[c].parent === n.id);

  // 4) derived fields
  for (const n of Object.values(nodes)) n.derived = deriveNode(n.message);

  // 5) sort children by create time (stable), roots, cycles
  const ctime = (id: string) => (nodes[id]?.message?.create_time as number | undefined) ?? Number.POSITIVE_INFINITY;
  for (const n of Object.values(nodes)) {
    const original = new Map(n.children.map((c, i) => [c, i]));
    n.children.sort((a, b) => {
      const ta = ctime(a), tb = ctime(b);
      if (ta !== tb && Number.isFinite(ta) && Number.isFinite(tb)) return ta - tb;
      return original.get(a)! - original.get(b)!;
    });
  }
  const roots = Object.values(nodes).filter(n => !n.parent || !nodes[n.parent]).map(n => n.id);
  if (roots.length > 1) issues.push({ severity: 'warning', code: 'graph.multiple_roots', message: `Graph has ${roots.length} roots`, scope: 'graph', detail: roots.slice(0, 20) });
  if (!roots.length && Object.keys(nodes).length) issues.push({ severity: 'error', code: 'graph.no_root', message: 'Graph has no root (cycle?)', scope: 'graph' });

  // cycle detection via parent walk
  for (const n of Object.values(nodes)) {
    const seen = new Set<string>();
    let cur: string | null = n.id;
    while (cur && nodes[cur]) {
      if (seen.has(cur)) {
        issues.push({ severity: 'error', code: 'graph.cycle', message: `Cycle detected at node ${cur}`, scope: 'graph', ref: cur });
        nodes[cur].parent = null; // break the cycle so traversal terminates
        break;
      }
      seen.add(cur);
      cur = nodes[cur].parent;
    }
  }

  // 6) order (DFS pre-order)
  const order: string[] = [];
  const visited = new Set<string>();
  const stack = [...roots].reverse();
  while (stack.length) {
    const id = stack.pop()!;
    if (visited.has(id)) continue;
    visited.add(id);
    order.push(id);
    const ch = nodes[id].children;
    for (let i = ch.length - 1; i >= 0; i--) stack.push(ch[i]);
  }
  const unreachable = Object.keys(nodes).filter(id => !visited.has(id));
  if (unreachable.length) {
    issues.push({ severity: 'warning', code: 'graph.unreachable', message: `${unreachable.length} node(s) unreachable from roots`, scope: 'graph', detail: unreachable.slice(0, 50) });
    order.push(...unreachable);
  }

  // 7) current node(s)
  const pick = (...ids: (string | null | undefined)[]) => ids.find(id => id && nodes[id]) ?? null;
  const lastPaged = paged.length ? paged[paged.length - 1]?.id : null;
  const current = pick(input.batch?.current_node, input.classic?.current_node, input.share?.current_node, input.imported?.current_node, input.paged?.top?.current_node, lastPaged);
  for (const [k, id] of [['batch', input.batch?.current_node], ['classic', input.classic?.current_node]] as const) {
    if (id && !nodes[id]) issues.push({ severity: 'error', code: 'graph.current_node_missing', message: `${k} current_node ${id} is not in the graph`, scope: 'graph', ref: id });
  }
  let visibleCurrent = pick(input.classic?.current_node, input.paged?.top?.current_node, input.share?.current_node);
  if (!visibleCurrent && current) {
    let cur: string | null = current;
    while (cur && nodes[cur] && (nodes[cur].derived.hidden || nodes[cur].derived.kind === 'root')) cur = nodes[cur].parent;
    visibleCurrent = cur;
  }

  const pathTo = (id: string | null): string[] => {
    const out: string[] = [];
    const seen = new Set<string>();
    let cur = id;
    while (cur && nodes[cur] && !seen.has(cur)) { seen.add(cur); out.push(cur); cur = nodes[cur].parent; }
    return out.reverse();
  };
  const active_path = pathTo(current);
  if (current && nodes[current]?.children.length) {
    // current node is not a leaf; extend along first child (ChatGPT shows the most recent child)
    let cur = current;
    while (nodes[cur].children.length) { cur = nodes[cur].children[nodes[cur].children.length - 1]; active_path.push(cur); }
  }

  // 8) branches
  const activeSet = new Set(active_path);
  const leaves = order.filter(id => nodes[id].children.length === 0);
  const branches: BranchInfo[] = leaves.map((leaf, i) => {
    const path = pathTo(leaf);
    let divergence: string | null = null;
    for (const id of path) if (!activeSet.has(id)) { divergence = id; break; }
    const visible = path.filter(id => { const d = nodes[id].derived; return !d.hidden && (d.kind === 'user' || d.kind === 'assistant' || d.kind === 'research-report'); }).length;
    return { index: i, leaf, path, is_active: path.every(id => activeSet.has(id)) && activeSet.has(leaf), divergence_node: divergence, visible_message_count: visible };
  });
  // number branches: active first
  branches.sort((a, b) => Number(b.is_active) - Number(a.is_active) || order.indexOf(a.leaf) - order.indexOf(b.leaf));
  branches.forEach((b, i) => { b.index = i; });

  return { nodes, roots, order, current_node: current, visible_current_node: visibleCurrent, active_path, branches, issues };
}

/** Ids of branch points (nodes with >1 child) whose children differ in user-visible content (edits/regenerations). */
export function branchPoints(nodes: Record<string, NormNode>): string[] {
  return Object.values(nodes).filter(n => n.children.length > 1).map(n => n.id);
}
