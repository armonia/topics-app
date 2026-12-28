/**
 * The triage decisions of the boards on screen (`shared/triage.ts`): re-read on
 * `triage:updated`. A server without triage answers 404, and then nothing of it
 * is shown (`available` stays false).
 */
import { useCallback, useEffect, useState } from 'react';
import type { TriageAnswer, TriageDecision, TriageList, TriageMode, TriageModes } from '../../../../shared/triage';
import { req } from '../../lib/board';

const base = (projectId: string) => `/boards/${encodeURIComponent(projectId)}`;

export function useTriage(
  projectIds: readonly string[],
  onMessage?: (handler: (msg: unknown) => void) => (() => void) | void,
  /** A decision moves cards between versions: the caller re-reads its own. */
  onDecided?: () => void,
) {
  const scope = projectIds.join('\u001d');
  const [items, setItems] = useState<TriageDecision[]>([]);
  const [modes, setModes] = useState<TriageModes | null>(null);

  const read = useCallback(async () => {
    const ids = scope ? scope.split('\u001d') : [];
    const lists = await Promise.all(ids.map((id) => req<TriageList>(`${base(id)}/triage?state=all`).catch(() => null)));
    return lists.filter((l): l is TriageList => Array.isArray(l?.items));
  }, [scope]);
  const apply = useCallback((lists: TriageList[]) => {
    setItems(lists.flatMap((l) => l.items).filter((d) => d.state !== 'stale').sort((a, b) => b.createdAt.localeCompare(a.createdAt)));
    setModes(lists[0]?.modes ?? null);
  }, []);
  const reload = useCallback(() => read().then(apply), [read, apply]);

  useEffect(() => { void read().then(apply); }, [read, apply]);
  useEffect(() => onMessage?.((msg) => {
    if ((msg as { type?: string })?.type !== 'triage:updated') return;
    void reload();
    onDecided?.();
  }) ?? undefined, [onMessage, reload, onDecided]);

  const decide = useCallback(async (d: TriageDecision, verb: 'accept' | 'correct' | 'reject' | 'undo', body: Record<string, unknown> = {}) => {
    const answer = await req<TriageAnswer>(`${base(d.projectId)}/triage/${encodeURIComponent(d.id)}/${verb}`, { method: 'POST', body: JSON.stringify(body) });
    // The row stays where it is, now saying what was decided.
    if (answer?.decision) setItems((prev) => prev.map((x) => (x.id === d.id ? answer.decision : x)));
    onDecided?.();
  }, [onDecided]);

  const setMode = useCallback(async (kind: keyof TriageModes, mode: TriageMode) => {
    if (!modes) return;
    // Only the changed choice: the server merges it, and what was not sent keeps
    // following the defaults (which differ once a version is open).
    await req(`${base(projectIds[0]!)}/workflow`, { method: 'PUT', body: JSON.stringify({ triage: { [kind]: mode } }) });
    setModes({ ...modes, [kind]: mode });
  }, [modes, projectIds]);

  return { items, modes, reload, decide, setMode };
}

export type Triage = ReturnType<typeof useTriage>;
