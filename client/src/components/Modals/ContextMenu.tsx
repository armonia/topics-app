import '../../lib/i18n-delete-chat-words';
import { useState, useEffect, useRef } from 'react';
import { useT } from '../../hooks/useT';
import { chatLabel } from '../../lib/chatLabel';
import { PenLine, Palette, Archive, ArchiveRestore, Trash2, Pin, PinOff, ExternalLink, Link2, Square, X, PanelRight, PanelLeft, PanelBottom, PanelTop, LayoutPanelLeft, FolderInput, CornerDownRight, Unlink, MessageSquare, Folder, type LucideIcon } from 'lucide-react';
import type { SplitSide } from '@/lib/splitCommands';
import { useTopicLoading } from '@/state/signals';
import type { Topic, UpdateTopicRequest } from '@/types';
import { DANGER_TEXT, POPOVER_ITEM } from '@/lib/popoverStyles';
import { startInlineRename } from '@/state/inlineRename';
import { useConfirm } from '@/hooks/useConfirm';
import { useMobile } from '@/hooks/useMobile';
import { firstMenuItem } from '@/hooks/useMenuKeyboard';
import { menuRowClass } from '@/components/Sidebar/menuRow';
import { SubmenuItem } from '@/components/Shared/SubmenuItem';
import { useCopyTabLink } from '@/hooks/useCopyTabLink';
import { ContextMenuPortal } from '@/components/Shared/ContextMenuPortal';
import { TOPIC_COLOR_OPTIONS, topicColorInks } from '@/lib/topicColor';
import { TextField } from '@/ui/primitives/Field';
import { chatsBelow, getMoveGrant, setMoveGrant } from '@/lib/chatMove';
import { familyLabelForPath, useBoardProjects } from '@/lib/boardProjectsStore';
import { useToast } from '@/components/Shared/Toast';
import { useMoveChat } from '@/hooks/useMoveChat';
import { Switch } from '@/components/Shared/Switch';
import { isInProject, projectRootOf } from '../../state/projectRoots';
import { useDeleteChatAsk } from '@/state/deleteChat';
import { MoveToFolderEntries } from '@/components/Sidebar/MoveToFolderEntries';
import '../../lib/i18n-surface-words';

interface ContextMenuProps {
  x: number;
  y: number;
  topic: Topic;
  onClose: () => void;
  onUpdate: (id: string, data: UpdateTopicRequest) => Promise<Topic | null>;
  /** Archivia o RIPRISTINA. Il secondo argomento c'era già nell'implementazione
   *  (`archiveTopic(id, archived = true)`) ma non nel tipo, quindi da qui si
   *  poteva solo archiviare — ed era il motivo per cui la riga doveva montarsi
   *  un bottone «Ripristina» tutto suo: il menu, che è la porta buona per
   *  gestire lo stato, quella parola non ce l'aveva. */
  onDelete: (id: string, archived?: boolean) => Promise<boolean>;
  /** Pinning (Fissati) — current pin state + toggle ("Fissa" / "Rimuovi dai
   *  Fissati"). Optional so legacy hosts render without the entry. */
  isPinned?: boolean;
  onTogglePin?: () => void;
  /** Sfissare questa chat la archivia anche (semantica «se non la stai
   *  guardando e la togli dai Fissati, non ti serve» — vedi `handleTogglePin`
   *  in App). Cambia le PAROLE della voce, non quello che fa: «Rimuovi dai
   *  Fissati» da solo lascia credere che la riga resti in lista, e invece
   *  sparisce finché non accendi «Mostra archiviate». */
  unpinAlsoArchives?: boolean;
  /** Pop the topic into its own OS window (parity with the pane-header /
   *  tab-menu pop-out). Optional so legacy hosts render without the entry. */
  onPopOut?: () => void;
  /** Interrupt the running turn. THIS IS THE FINGER'S PATH: in the row's
   *  trailing rail the stop is revealed by the pointer, and under `hover: none` a
   *  command revealed by hover is a command that does not exist. This menu
   *  opens on a long press, so this is where the finger finds it. */
  onStopStreaming?: () => void;
  /** Closes the chat's tab, the row's circle: with a finger this menu is where it is. Absent on a closed row. */
  onCloseTab?: () => void;
  /** Opens the chat beside what is on screen, on that side (lib/splitCommands).
   *  Absent where no split is drawn (the phone). */
  onSplit?: (side: SplitSide) => void;
  /** The move menu (card 43ff321b): the chats it can go under and the projects it
   *  can go into. Absent where the host has no list to offer. */
  moveTargets?: { topics: Record<string, Topic>; projects: readonly string[] };
}

/** How many chats the move list shows before asking to narrow it. */
const MOVE_LIST_MAX = 12;

const OPEN_SIDES: Array<{ side: SplitSide; icon: LucideIcon; key: string }> = [
  { side: 'right', icon: PanelRight, key: 'tab.menu.openRight' },
  { side: 'left', icon: PanelLeft, key: 'tab.menu.openLeft' },
  { side: 'down', icon: PanelBottom, key: 'tab.menu.openDown' },
  { side: 'up', icon: PanelTop, key: 'tab.menu.openUp' },
];

export function ContextMenu({ x, y, topic, onClose, onUpdate, onDelete, isPinned, onTogglePin, unpinAlsoArchives, onPopOut, onStopStreaming, onCloseTab, onSplit, moveTargets }: ContextMenuProps) {
  const tr = useT();
  const streaming = useTopicLoading(topic.id);
  const confirm = useConfirm();
  const moveChat = useMoveChat();
  // Stesso gesto, stesse parole della tab e della palette ⌘K: due superfici che
  // dicono cose diverse sullo stesso soggetto, qui, sono un bug.
  const { copyTabLink } = useCopyTabLink();

  // The field opens in the row that was right-clicked (`RenameField`), not here:
  // a form in a menu asked for the name far from where it is read.
  const rename = () => {
    onClose();
    startInlineRename(topic.id, (name) => onUpdate(topic.id, { name }));
  };
  // Restoring is safe and asks nothing. Archiving is a question about the chat,
  // not a level of the menu: the app's one dialog asks it, with the menu gone.
  // Not in the danger tone: it can be undone, and the text says so.
  const toggleArchived = async () => {
    onClose();
    if (topic.archived) { void onDelete(topic.id, false); return; }
    const yes = await confirm({
      title: tr('ctx.archive.title'),
      body: <span className="wrap-break-word">{tr('ctx.archive.q1')} <strong>{chatLabel(topic.name, tr)}</strong>{tr('ctx.archive.q2')}</span>,
      confirmLabel: tr('ctx.archive.confirm'),
      irreversible: false,
      tone: 'default',
    });
    if (yes) await onDelete(topic.id);
  };

  const parentKey = topic.subagentOf ?? topic.adoptedBy ?? null;
  const canMove = !!moveTargets && !topic.isGlobalOrchestrator;
  const moveTo: MoveTo = (to, parentName = null) => {
    onClose();
    void moveChat(topic, to, parentName);
  };

  // The shared cursor menu (CTXMENU-01): portal, placement flipped at the
  // edges, one popover at a time, Esc and outside close, focus back on the
  // right-clicked row. Its levels are `SubmenuItem`s: the menu used to swap its
  // own content, with no way back and a different width at each step.
  return (
    <ContextMenuPortal open x={x} y={y} onClose={onClose} ariaLabel={tr('names.actionsFor', { name: chatLabel(topic.name, tr) })}>
      {/* STOP FIRST, ARCHIVE AFTER: the trailing rail's order
          (`rowCommandSequence`), said here by which row comes first. Shown
          only while a turn is working, because a row with nothing to stop
          is a row you read and discard. */}
      {streaming && onStopStreaming && (
        <MenuItem
          icon={Square}
          label={tr('tab.menu.stopTurn')}
          onClick={() => { onStopStreaming(); onClose(); }}
        />
      )}
      {onCloseTab && <MenuItem icon={X} label={tr('tab.menu.close')} onClick={() => { onClose(); onCloseTab(); }} />}
      <MenuItem icon={PenLine} label={tr('tab.menu.rename')} onClick={rename} />
      <SubmenuItem icon={Palette} label={tr('ctx.changeColour')} testId="topic-menu-colour">
        <ColorLevel topic={topic} onPick={(color) => { onClose(); void onUpdate(topic.id, { color }); }} />
      </SubmenuItem>
      {/* Il soggetto è il TOPIC, non la pane: la stessa chat ha due id di
          pane (`<topicId>` in alto, `chat:<topicId>` dentro un progetto) e
          un link con l'id della pane aprirebbe una SECONDA tab della stessa
          chat sulla superficie sbagliata. Qui la riga di sidebar E' il
          topic, quindi il target si costruisce direttamente. */}
      <MenuItem
        icon={Link2}
        label="Copia link"
        onClick={() => { void copyTabLink({ kind: 'chat', key: topic.id }); onClose(); }}
      />
      {onTogglePin && (
        <MenuItem
          icon={isPinned ? PinOff : Pin}
          label={isPinned
            ? (unpinAlsoArchives ? tr('pin.unpinArchive') : tr('pin.unpin'))
            : tr('pin.pin')}
          onClick={() => { onTogglePin(); onClose(); }}
        />
      )}
      {onPopOut && (
        <MenuItem
          icon={ExternalLink}
          label="Apri in nuova finestra"
          onClick={() => { onPopOut(); onClose(); }}
        />
      )}
      {onSplit && (
        <SubmenuItem icon={LayoutPanelLeft} label={tr('tab.menu.layout')} testId="topic-menu-layout">
          {OPEN_SIDES.map(({ side, icon, key }) => (
            <MenuItem key={side} icon={icon} label={tr(key)} onClick={() => { onClose(); onSplit(side); }} />
          ))}
        </SubmenuItem>
      )}
      {canMove && moveTargets && (
        <SubmenuItem icon={FolderInput} label={tr('chatMove.menu.move')} testId="topic-menu-move" className="max-h-[70vh] overflow-y-auto overflow-x-hidden">
          <MoveLevel topic={topic} parentKey={parentKey} targets={moveTargets} onMove={moveTo} />
        </SubmenuItem>
      )}
      {!topic.projectPath && !topic.isGlobalOrchestrator && !topic.archived && (
        <MoveToFolderEntries entry={{ item: topic.id }} onDone={onClose} moveLabel={tr('folders.moveChatTo')} />
      )}
      {moveTargets && <MoveGrantItem sessionKey={topic.sessionKey} label={tr('chatMove.grant.label')} />}
      {canMove && parentKey && (
        <MenuItem icon={Unlink} label={tr('chatMove.menu.detach')} onClick={() => moveTo({ parent: null })} />
      )}
      {!topic.isGlobalOrchestrator && <>
        <div className="border-t border-app-border my-1" />
        {/* NON È UN CESTINO, e per tre anni lo ha detto: `Trash2` in rosso,
            con la stessa grammatica di «elimina». Archiviare qui è la stessa
            identica cosa che fa il cerchio in coda alla riga — «fatto, togli
            dalla lista» — e quel gesto è reversibile, ha tre secondi di
            ripensamento e la sua controparte «Ripristina». Dipingerlo come
            distruttivo faceva evitare la voce che invece serve.
            Il glifo d'archivio resta legittimo QUI: in un menu accompagna
            un'etichetta scritta, non deve dire uno stato da solo (che era il
            suo problema quando stava in testa alla riga). */}
        <MenuItem
          icon={topic.archived ? ArchiveRestore : Archive}
          label={topic.archived ? 'Ripristina' : tr('ctx.archive.confirm')}
          onClick={() => { void toggleArchived(); }}
        />
        <MenuItem
          icon={Trash2}
          label={tr('deleteChat.menu')}
          danger
          onClick={() => { onClose(); useDeleteChatAsk.getState().ask(topic); }}
        />
      </>}
    </ContextMenuPortal>
  );
}

/** The row of the levels beside it (`SubmenuItem`): one list, one column of labels. */
function MenuItem({ icon: Icon, label, onClick, danger }: { icon: LucideIcon; label: string; onClick: () => void; danger?: boolean }) {
  const { isMobile } = useMobile();
  return (
    <button type="button" role="menuitem" onClick={onClick} className={`${menuRowClass(isMobile)}${danger ? ` ${DANGER_TEXT}` : ''}`}>
      <Icon size={14} className="flex-shrink-0" />
      <span className="min-w-0 flex-1 truncate text-left" title={label}>{label}</span>
    </button>
  );
}

function ColorLevel({ topic, onPick }: { topic: Topic; onPick: (color: string) => void }) {
  const tr = useT();
  const chosen = topicColorInks(topic.color)?.value ?? null;
  return (
    <>
      <div className="grid grid-cols-5 justify-items-center gap-2 p-3">
        {TOPIC_COLOR_OPTIONS.map((color) => (
          <button
            key={color}
            onClick={() => onPick(color)}
            aria-label={tr('names.color', { color })}
            aria-pressed={chosen === color}
            className={`h-8 w-8 coarse:h-9 coarse:w-9 rounded-full border-2 transition-transform hover:scale-110 ${
              chosen === color ? 'border-[#1a1a1a] dark:border-[#e5e5e5] scale-110' : 'border-transparent'
            }`}
            style={{ backgroundColor: color }}
          />
        ))}
      </div>
      {/* Taking the colour back is part of choosing it: without this the dot,
          once set, could only be swapped for another colour. An empty string is
          «no colour»: the server stores it as given. */}
      {chosen && <MenuItem icon={X} label={tr('ctx.clearColour')} onClick={() => onPick('')} />}
    </>
  );
}

type MoveTo = (to: Parameters<ReturnType<typeof useMoveChat>>[1], parentName?: string | null) => void;

/** Where the chat can go, here and in the tab's sheet. Mounted with its level, so the projects are asked for only then. */
export function MoveLevel({ topic, parentKey, targets, onMove }: {
  topic: Topic;
  parentKey: string | null;
  targets: NonNullable<ContextMenuProps['moveTargets']>;
  onMove: MoveTo;
}) {
  const tr = useT();
  const [filter, setFilter] = useState('');
  const listRef = useRef<HTMLDivElement>(null);
  const needle = filter.trim().toLowerCase();
  const below = chatsBelow(targets.topics, topic.sessionKey);
  const chats = Object.values(targets.topics)
    .filter((t) => !t.archived && !t.isGlobalOrchestrator && !below.has(t.sessionKey) && t.sessionKey !== parentKey)
    .filter((t) => !needle || t.name.toLowerCase().includes(needle))
    .sort((a, b) => (b.updatedAt ?? '').localeCompare(a.updatedAt ?? ''));
  // Every project Topics knows: the registered ones, the workspace folders the
  // host passes, and those its chats already live in.
  const names = new Map<string, string>();
  for (const p of useBoardProjects(true) ?? []) names.set(p.path, p.name);
  for (const p of targets.projects) if (!names.has(p)) names.set(p, familyLabelForPath(p));
  for (const t of Object.values(targets.topics)) {
    const path = t.projectPath && !t.standalone ? projectRootOf(t.projectPath) : null;
    if (path && !names.has(path)) names.set(path, familyLabelForPath(path));
  }
  // The index may arrive after the level opens: what it adds goes after the
  // projects already listed, never between them.
  const [atOpening] = useState(() => new Set(names.keys()));
  const projects = [...names.entries()]
    .filter(([path, name]) => !isInProject(topic.projectPath, path) && (!needle || name.toLowerCase().includes(needle)))
    .sort((a, b) => Number(atOpening.has(b[0])) - Number(atOpening.has(a[0])) || a[1].localeCompare(b[1]));

  return (
    <div data-testid="chat-move-menu">
      <div className="px-3 pb-2 pt-1" data-level-focus="">
        <TextField
          value={filter}
          onChange={setFilter}
          placeholder={tr('chatMove.picker.search')}
          ariaLabel={tr('chatMove.picker.search')}
          onKeyDown={(e) => {
            if (e.key !== 'ArrowDown' || !listRef.current) return;
            e.preventDefault();
            firstMenuItem(listRef.current)?.focus();
          }}
        />
      </div>
      <div ref={listRef}>
        {parentKey && (
          <MenuItem icon={Unlink} label={tr('chatMove.picker.detach')} onClick={() => onMove({ parent: null })} />
        )}
        {topic.projectPath && (
          <MenuItem icon={MessageSquare} label={tr('chatMove.picker.outOfProjects')} onClick={() => onMove({ projectPath: null })} />
        )}
        <div className="px-3 pt-1 pb-1 text-mini text-app-text-muted">{tr('chatMove.picker.underChat')}</div>
        {chats.slice(0, MOVE_LIST_MAX).map((t) => (
          <MenuItem key={t.id} icon={CornerDownRight} label={t.name} onClick={() => onMove({ parent: t.sessionKey }, t.name)} />
        ))}
        {chats.length === 0 && <div className="px-3 py-1 text-compact text-app-text-tertiary">{tr('chatMove.picker.noChats')}</div>}
        {chats.length > MOVE_LIST_MAX && (
          <div className="px-3 py-1 text-compact text-app-text-tertiary">{tr('chatMove.picker.more', { n: chats.length - MOVE_LIST_MAX })}</div>
        )}
        {projects.length > 0 && <>
          <div className="border-t border-app-border my-1" />
          <div className="px-3 pt-1 pb-1 text-mini text-app-text-muted">{tr('chatMove.picker.inProject')}</div>
          {projects.slice(0, MOVE_LIST_MAX).map(([path, name]) => (
            <MenuItem key={path} icon={Folder} label={name} onClick={() => onMove({ projectPath: path })} />
          ))}
        </>}
      </div>
    </div>
  );
}

/** The person's switch for card 43ff321b: lets this chat's agent move chats that are not its own. */
function MoveGrantItem({ sessionKey, label }: { sessionKey: string; label: string }) {
  const toast = useToast();
  const tr = useT();
  const [granted, setGranted] = useState<boolean | null>(null);
  useEffect(() => {
    let live = true;
    void getMoveGrant(sessionKey).then((g) => { if (live) setGranted(g); })
      .catch((err: unknown) => { if (live) toast.error(tr('chatMove.grant.readFailed', { error: err instanceof Error ? err.message : String(err) })); });
    return () => { live = false; };
  }, [sessionKey, toast, tr]);
  const flip = (next: boolean) => { setGranted(next); void setMoveGrant(sessionKey, next).catch((err: unknown) => {
    setGranted(!next);
    toast.error(tr('chatMove.grant.writeFailed', { error: err instanceof Error ? err.message : String(err) }));
  }); };
  return (
    <div className={`${POPOVER_ITEM} justify-between`} data-testid="move-grant-row">
      <span>{label}</span>
      {/* The row is there from the start and only the switch waits for the
          answer: drawn on arrival, it made every open chat menu a row taller. */}
      {granted === null
        ? <span className="invisible" aria-hidden="true"><Switch checked={false} label={label} onChange={() => {}} disabled /></span>
        : <Switch checked={granted} label={label} onChange={flip} testId="move-grant-switch" />}
    </div>
  );
}
