// Account-level artifacts: memories, custom instructions, settings, automations (tasks),
// projects and custom GPT metadata. Read-only; written under account/ in the archive.

import type { ChatGPTApi } from '../provider/api.ts';
import { isAbortError } from '../provider/client.ts';
import type { ArchiveSession } from './exporter.ts';
import { redactJson } from '../shared/redact.ts';
import { errorMessage, jsonStringify } from '../shared/util.ts';
import { listProjects } from './inventory.ts';

export interface AccountExportResult { written: string[]; issues: string[] }

export async function exportAccountArtifacts(api: ChatGPTApi, session: ArchiveSession, signal?: AbortSignal): Promise<AccountExportResult> {
  const written: string[] = [];
  const issues: string[] = [];
  const save = async (name: string, fetcher: () => Promise<{ status: number; data: any }>) => {
    try {
      const f = await fetcher();
      if (f.status !== 200) { issues.push(`${name}: HTTP ${f.status} (not available for this account)`); return null; }
      const path = `account/${name}.json`;
      await session.write(path, jsonStringify(redactJson(f.data).value), 'account');
      written.push(path);
      return f.data;
    } catch (e) {
      if (isAbortError(e)) throw e;
      issues.push(`${name}: ${errorMessage(e)}`);
      return null;
    }
  };
  await save('memories', () => api.memories({ signal }));
  await save('custom-instructions', () => api.customInstructions({ signal }));
  await save('settings', () => api.userSettings({ signal }));
  const autos = await save('automations', () => api.automations({ signal }));
  for (const a of (autos?.items ?? autos?.automations ?? []).slice(0, 200)) {
    if (a?.id) await save(`automation-runs/${a.id}`, () => api.automationRuns(a.id, { signal }));
  }
  try {
    const projects = await listProjects(api, signal);
    await session.write('account/projects.json', jsonStringify(redactJson(projects.map(p => ({ id: p.id, name: p.name, conversation_count: p.conversation_count, raw: p.raw }))).value), 'account');
    written.push('account/projects.json');
    for (const p of projects) {
      const g = await api.gizmo(p.id, { signal });
      if (g.status === 200) {
        await session.write(`account/projects/${p.id}.json`, jsonStringify(redactJson(g.data).value), 'account');
        written.push(`account/projects/${p.id}.json`);
      }
    }
  } catch (e) {
    if (isAbortError(e)) throw e;
    issues.push(`projects: ${errorMessage(e)}`);
  }
  return { written, issues };
}
