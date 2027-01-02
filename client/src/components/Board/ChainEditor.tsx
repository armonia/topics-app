/**
 * Changing the chain of one card from the card itself: what it comes after and
 * what comes after it. One menu, a tick per link; a tap adds or removes it.
 */
import { useContext, useRef, useState } from 'react';
import { Check, Link2, Pencil } from 'lucide-react';
import { useT } from '../../hooks/useT';
import { boardApi, type BoardTask } from '../../lib/board';
import { Menu } from '../Shared/Menu';
import { Button, RowButton } from '../../ui/primitives/Button';
import { TextField } from '../../ui/primitives/Field';
import { ChainChangedContext } from './versionContext';
import '../../lib/i18n-board-words';

const beforeIds = (task: BoardTask): string[] =>
  task.blockers?.map((c) => c.id) ?? (task.blockedByTaskId ? [task.blockedByTaskId] : []);

// One blocker or none travels in the single field, which replaces the whole list
// and every server knows; the list only when there is more than one.
const write = (task: BoardTask, ids: string[]) =>
  boardApi.update(task.projectId, task.id, ids.length > 1 ? { blockedByTaskIds: ids } : { blockedByTaskId: ids[0] ?? null });

export function ChainEditor({ task, iconOnly = false }: {
  task: BoardTask;
  /** A glyph in a row that already exists: the open card of a task with no chain spends no line on it. */
  iconOnly?: boolean;
}) {
  const tr = useT();
  const anchor = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const [cards, setCards] = useState<BoardTask[] | null>(null);
  const [query, setQuery] = useState('');
  const [error, setError] = useState<string | null>(null);
  const changed = useContext(ChainChangedContext);
  // A tap computes the new list from what was read: none is taken until the last write is read back.
  const [busy, setBusy] = useState(false);

  const load = async () => {
    try { setCards(await boardApi.list(task.projectId)); }
    catch (e) { setError(e instanceof Error ? e.message : String(e)); }
  };
  const run = async (change: () => Promise<unknown>) => {
    setError(null);
    setBusy(true);
    try { await change(); changed(); } catch (e) { setError(e instanceof Error ? e.message : String(e)); }
    await load();
    setBusy(false);
  };

  const me = cards?.find((c) => c.id === task.id) ?? task;
  const before = beforeIds(me);
  const after = new Set(cards?.filter((c) => beforeIds(c).includes(task.id)).map((c) => c.id) ?? me.blocking?.map((c) => c.id));
  const matches = (c: BoardTask) => c.text.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase());

  const section = (label: string, side: 'before' | 'after') => {
    const linked = (c: BoardTask) => (side === 'before' ? before.includes(c.id) : after.has(c.id));
    const list = (cards ?? [])
      .filter((c) => c.id !== task.id && (linked(c) || (c.status !== 'done' && !c.parentTaskId)) && matches(c))
      .sort((a, b) => Number(linked(b)) - Number(linked(a)));
    const toggle = (other: BoardTask) => {
      if (side === 'before') return write(me, linked(other) ? before.filter((id) => id !== other.id) : [...before, other.id]);
      const theirs = beforeIds(other);
      return write(other, linked(other) ? theirs.filter((id) => id !== task.id) : [...theirs, task.id]);
    };
    return (
      <div data-testid={`chain-edit-${side}`}>
        <p className="border-t border-app-border px-3 pb-1 pt-2 text-mini text-app-text-muted">{label}</p>
        <div className="max-h-44 overflow-y-auto">
          {list.map((c) => (
            <RowButton
              key={c.id} role="menuitemcheckbox" aria-checked={linked(c)} data-task-id={c.id}
              className="flex items-start gap-2 px-3 py-1.5 text-compact text-app-text coarse:min-h-11"
              disabled={busy}
              onClick={() => void run(() => toggle(c))}
            >
              <span className="mt-0.5 h-3.5 w-3.5 shrink-0">{linked(c) && <Check className="h-3.5 w-3.5 text-primary" aria-hidden="true" />}</span>
              <span className="min-w-0 flex-1 break-words">{c.text}</span>
            </RowButton>
          ))}
          {cards && list.length === 0 && <p className="px-3 py-1.5 text-compact text-app-text-secondary">{tr('board.goal.nothingToPick')}</p>}
        </div>
      </div>
    );
  };

  return (
    // The card under it opens on a click: nothing here may reach it. Escape goes on:
    // with the menu closed and the focus back on its key, it closes the open card.
    <span onClick={(e) => e.stopPropagation()} onPointerDown={(e) => e.stopPropagation()} onKeyDown={(e) => { if (e.key !== 'Escape') e.stopPropagation(); }}>
      <Button
        buttonRef={anchor} testId="card-chain-edit" variant="ghost" size="compact"
        {...(iconOnly ? { className: 'h-5 w-6 px-0! tap-expand-y coarse:h-11 coarse:w-11', label: tr('board.chain.edit'), title: tr('board.chain.edit') } : { icon: Pencil, className: 'coarse:min-h-11' })}
        hasPopup="menu" expanded={open}
        onClick={() => { setOpen((v) => !v); setError(null); setQuery(''); if (!open) void load(); }}
      >{iconOnly ? <Link2 className="h-3.5 w-3.5" aria-hidden="true" /> : tr('board.chain.edit')}</Button>
      <Menu open={open} anchorRef={anchor} onClose={() => setOpen(false)} width="list" ariaLabel={tr('board.chain.edit')} testId="chain-menu">
        <div className="px-2 py-1.5">
          <TextField ariaLabel={tr('board.chain.search')} placeholder={tr('board.chain.search')} value={query} onChange={setQuery} />
        </div>
        {error && <p role="alert" className="px-3 pb-1.5 text-compact text-rose-800 dark:text-rose-300">{error}</p>}
        {section(tr('board.chain.editBefore'), 'before')}
        {section(tr('board.chain.editAfter'), 'after')}
      </Menu>
    </span>
  );
}
