import { AlarmClock, ArchiveRestore, ClipboardList, Copy, MessageSquare, Square, Trash2, X } from 'lucide-react';
import type { BoardTask } from '../../lib/board';
import { POPOVER_DIVIDER, POPOVER_ITEM, POPOVER_ITEM_DANGER } from '../../lib/popoverStyles';
import { STATUS_INK } from '../../lib/statusVisual';
import { useT } from '../../hooks/useT';
import { Button } from '../../ui/primitives/Button';
import { TextField } from '../../ui/primitives/Field';
import { ContextMenuPortal } from '../Shared/ContextMenuPortal';
import { SessionPeek } from './SessionPeek';
import { taskActionWord } from './taskActionWords';
import type { LiveUsage, OpenTask } from './constants';

/** Where the right-click menu opens; `includePeek` adds the session preview (touch long press). */
export type CardMenuAnchor = { x: number; y: number; includePeek?: boolean };
/** The snooze form: where it opens and the `datetime-local` value being picked. */
export type CardSnoozeDraft = { x: number; y: number; value: string };

/** Tomorrow at 9, in the `datetime-local` format. */
function defaultSnoozeValue(): string {
  const d = new Date(Date.now() + 24 * 3600 * 1000);
  d.setHours(9, 0, 0, 0);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** A card's right-click menu and its snooze form. The card mounts it only while one of the two is open. */
export function CardMenu({ task, live, archived, busy, canOpenSession, sessionEnded, agentBusy, menu, setMenu, snoozeDraft, setSnoozeDraft, onOpen, onOpenTopic, onCopy, onStop, onSnooze, onCancelSnooze, onRestore, onArchive }: {
  task: BoardTask;
  live?: LiveUsage;
  archived: boolean;
  busy: boolean;
  canOpenSession: boolean;
  sessionEnded: boolean;
  /** A turn is running: the only case where "stop" has something to cut. */
  agentBusy: boolean;
  menu: CardMenuAnchor | null;
  setMenu: (menu: CardMenuAnchor | null) => void;
  snoozeDraft: CardSnoozeDraft | null;
  setSnoozeDraft: (draft: CardSnoozeDraft | null) => void;
  onOpen: OpenTask;
  onOpenTopic?: (topicId: string) => void;
  onCopy: () => Promise<void>;
  onStop: () => void;
  onSnooze: (at: string) => Promise<void>;
  onCancelSnooze: () => Promise<void>;
  onRestore: () => void;
  onArchive: () => void;
}) {
  const tr = useT();
  // The same words as the card's button row and the drawer, from the same table.
  const stopWord = taskActionWord('stop', tr);
  const dropWord = taskActionWord('drop', tr);
  // Same table as the "archive" it undoes: a door and its way back cannot be
  // named by two different systems.
  const restoreWord = taskActionWord('restore', tr);
  const sendSnooze = (at: string) => { setSnoozeDraft(null); void onSnooze(at); };
  return (
    <>
      {menu && (
        <ContextMenuPortal open x={menu.x} y={menu.y} onClose={() => setMenu(null)}>
          {menu.includePeek && task.assignedTopicId && <SessionPeek taskId={task.id} open live={live} layout="menu" />}
          <button
            role="menuitem"
            onClick={(e) => { e.stopPropagation(); setMenu(null); onOpen(task.id); }}
            className={POPOVER_ITEM}
            // "Open" alone did not say WHICH of the two surfaces: this is the
            // card, the other entry below is the session.
            title={tr('board.task.openCardTitle')}
          ><ClipboardList className="h-3.5 w-3.5 text-app-text-secondary" /> {tr('board.task.openCard')}</button>
          {/* Same text the drawer button copies (`taskCopyText`): title plus
              description. Here it is one right click away because the gesture
              "take this task and paste it elsewhere" almost always starts from
              the card, without opening anything. */}
          <button
            role="menuitem"
            onClick={(e) => { e.stopPropagation(); setMenu(null); void onCopy(); }}
            className={POPOVER_ITEM}
          ><Copy className="h-3.5 w-3.5 text-app-text-secondary" /> {tr('board.card.copyTask')}</button>
          {canOpenSession && (
            <button
              role="menuitem"
              onClick={(e) => { e.stopPropagation(); setMenu(null); onOpenTopic!(task.assignedTopicId!); }}
              className={POPOVER_ITEM}
              title={tr('board.task.openSessionTitle')}
            ><MessageSquare className="h-3.5 w-3.5 text-app-text-secondary" /> {tr('board.task.openSession')}</button>
          )}
          {sessionEnded && (
            <span
              className={`${POPOVER_ITEM} cursor-default text-app-text-faint`}
              title={tr('board.task.sessionGoneTitle')}
            ><MessageSquare className="h-3.5 w-3.5" /> {tr('board.task.sessionGone')}</span>
          )}
          {/* Only when there really is a turn to cut: on a still card the entry
              would be a button that answers 409. `agentBusy` is the same
              question that lights the drawer's "stop" button, so the two
              surfaces appear and disappear together. */}
          {agentBusy && (
            <>
              <div className={POPOVER_DIVIDER} />
              <button
                role="menuitem"
                disabled={busy}
                onClick={(e) => { e.stopPropagation(); setMenu(null); onStop(); }}
                title={stopWord.title}
                className={POPOVER_ITEM}
              ><Square className={`h-3.5 w-3.5 fill-current ${STATUS_INK.danger}`} /> {stopWord.label}</button>
            </>
          )}
          {!archived && task.status !== 'done' && (
            <>
              <div className={POPOVER_DIVIDER} />
              <button
                role="menuitem"
                onClick={(e) => {
                  e.stopPropagation();
                  const at = { x: menu.x, y: menu.y, value: defaultSnoozeValue() };
                  setMenu(null);
                  setSnoozeDraft(at);
                }}
                title={tr('board.task.snoozeTitle')}
                className={POPOVER_ITEM}
              ><AlarmClock className="h-3.5 w-3.5 text-app-text-secondary" /> {tr('board.task.snooze')}</button>
              {task.wakeAt && (
                <button
                  role="menuitem"
                  onClick={(e) => { e.stopPropagation(); setMenu(null); void onCancelSnooze(); }}
                  className={POPOVER_ITEM}
                ><X className="h-3.5 w-3.5 text-app-text-secondary" /> {tr('board.task.snoozeCancel')}</button>
              )}
            </>
          )}
          <div className={POPOVER_DIVIDER} />
          {archived ? (
            <button
              role="menuitem"
              onClick={(e) => { e.stopPropagation(); setMenu(null); onRestore(); }}
              title={restoreWord.title}
              className={POPOVER_ITEM}
            ><ArchiveRestore className="h-3.5 w-3.5 text-app-text-secondary" /> {restoreWord.label}</button>
          ) : (
            <button
              role="menuitem"
              onClick={(e) => { e.stopPropagation(); setMenu(null); onArchive(); }}
              title={dropWord.title}
              className={POPOVER_ITEM_DANGER}
            ><Trash2 className="h-3.5 w-3.5" /> {dropWord.label}</button>
          )}
        </ContextMenuPortal>
      )}
      {snoozeDraft && (
        <ContextMenuPortal open x={snoozeDraft.x} y={snoozeDraft.y} onClose={() => setSnoozeDraft(null)} minWidth={220}>
          <form
            className="flex flex-col gap-2 p-2"
            onClick={(e) => e.stopPropagation()}
            onSubmit={(e) => { e.preventDefault(); sendSnooze(snoozeDraft.value); }}
          >
            <TextField
              type="datetime-local"
              label={tr('board.task.snoozePrompt')}
              autoFocus
              value={snoozeDraft.value}
              onChange={(value) => setSnoozeDraft({ ...snoozeDraft, value })}
              onEnter={() => { if (snoozeDraft.value) sendSnooze(snoozeDraft.value); }}
            />
            <Button variant="primary" onClick={snoozeDraft.value ? () => sendSnooze(snoozeDraft.value) : false}>
              {tr('board.task.snooze')}
            </Button>
          </form>
        </ContextMenuPortal>
      )}
    </>
  );
}
