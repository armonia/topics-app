/**
 * The list a person rereads of every card an independent reviewer closed in
 * their place: who reviewed, with which verdict, on which proofs. The note
 * text comes from the server as written on the card.
 */
import { FoldArrow } from '../../ui/primitives/FoldArrow';
import '../../lib/i18n-board-words';
import { useEffect, useState } from 'react';
import { boardApi, type DelegatedSightOkItem } from '../../lib/board';
import { useT } from '../../hooks/useT';

/** Presentational part: no fetch, so it renders the same on the server and in tests. */
export function DelegatedSightOkRows({ items }: { items: DelegatedSightOkItem[] | null }) {
  const tr = useT();
  if (items === null) return <p className="text-app-text-muted">{tr('board.settings.delegatedList.loading')}</p>;
  if (items.length === 0) return <p className="text-app-text-muted">{tr('board.settings.delegatedList.empty')}</p>;
  return (
    <ul data-testid="delegated-sight-ok-list" className="flex flex-col gap-2">
      {items.map((it, i) => (
        <li key={`${it.taskId}:${it.at}:${i}`} className="rounded border border-white/10 p-2">
          <div className="font-medium">{it.text}</div>
          <div className="whitespace-pre-line text-app-text-muted">{it.note}</div>
          <time className="text-app-text-muted/70" dateTime={it.at}>{it.at}</time>
        </li>
      ))}
    </ul>
  );
}

export function DelegatedSightOkList({ projectId, fetchItems }: { projectId: string; fetchItems?: (projectId: string) => Promise<DelegatedSightOkItem[]> }) {
  const tr = useT();
  const [items, setItems] = useState<DelegatedSightOkItem[] | null>(null);
  useEffect(() => {
    let alive = true;
    (fetchItems ?? boardApi.delegatedSightOks)(projectId)
      .then((r) => { if (alive) setItems(r); })
      .catch(() => { if (alive) setItems([]); });
    return () => { alive = false; };
  }, [projectId, fetchItems]);
  return (
    <details className="group mt-1">
      <summary className="flex cursor-pointer list-none items-center gap-1"><FoldArrow />{tr('board.settings.delegatedList.title')}{items ? ` (${items.length})` : ''}</summary>
      <div className="mt-1"><DelegatedSightOkRows items={items} /></div>
    </details>
  );
}
