// ChatGPT can stream one answer as several hidden "fragment" messages and then store a merged
// message holding all of them (fragment metadata: is_message_fragment, merged_message_id).
// A fragment whose merged message exists and contains its text is a duplicate of that text:
// counting both would double every citation, image and statistic. A fragment whose merged message
// is missing, or does not contain it, is treated as an ordinary message so nothing is lost.

const textOf = (m: any): string => (m?.content?.parts ?? []).filter((p: unknown) => typeof p === 'string').join('');

/**
 * Messages that ARE a Deep Research report (legacy inline reports, direct reports): their
 * citations are processed once, as the report's, not a second time as an ordinary answer.
 */
export function reportNodeIds(nodes: Record<string, { message?: any }>, research: { result_node: string | null; report: { markdown: string | null } }[]): Set<string> {
  const out = new Set<string>();
  for (const r of research) {
    if (!r.result_node || !r.report.markdown) continue;
    if (textOf(nodes[r.result_node]?.message) === r.report.markdown) out.add(r.result_node);
  }
  return out;
}

export function mergedInto(nodes: Record<string, { message?: any }>, id: string): string | null {
  const md = nodes[id]?.message?.metadata;
  if (!md?.is_message_fragment || typeof md.merged_message_id !== 'string') return null;
  const merged = nodes[md.merged_message_id]?.message;
  if (!merged || merged === nodes[id]?.message) return null;
  const own = textOf(nodes[id].message);
  return !own || textOf(merged).includes(own) ? md.merged_message_id : null;
}
