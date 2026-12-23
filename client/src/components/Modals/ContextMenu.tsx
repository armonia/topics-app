import { useState, useEffect, useRef } from 'react';
import { useT } from '../../hooks/useT';
import { PenLine, Palette, Archive, ArchiveRestore, Pin, PinOff, ExternalLink, Link2, Square, X, PanelRight, PanelLeft, PanelBottom, PanelTop, LayoutPanelLeft, ChevronRight, FolderInput, CornerDownRight, Unlink, MessageSquare, Folder, type LucideIcon } from 'lucide-react';
import type { SplitSide } from '@/lib/splitCommands';
import { useTopicLoading } from '@/state/signals';
import type { Topic, UpdateTopicRequest } from '@/types';
import { POPOVER_ITEM, POPOVER_ITEM_DANGER } from '@/lib/popoverStyles';
import { useCopyTabLink } from '@/hooks/useCopyTabLink';
import { ContextMenuPortal } from '@/components/Shared/ContextMenuPortal';
import { TOPIC_COLOR_OPTIONS, topicColorInks } from '@/lib/topicColor';
import { TextField } from '@/ui/primitives/Field';
import { chatsBelow, getMoveGrant, setMoveGrant } from '@/lib/chatMove';
import { familyLabelForPath, useBoardProjects } from '@/lib/boardProjectsStore';
import { useToast } from '@/components/Shared/Toast';
import { useMoveChat } from '@/hooks/useMoveChat';
import { Switch } from '@/components/Shared/Switch';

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
  /** Opens the chat beside what is on screen, on that side (lib/splitCommands).
   *  Absent where no split is drawn (the phone). */
  onSplit?: (side: SplitSide) => void;
  /** The move menu (card 43ff321b): the chats it can go under and the projects it
   *  can go into. Absent where the host has no list to offer. */
  moveTargets?: { topics: Record<string, Topic>; projects: readonly string[] };
}

type SubMenu = 'none' | 'rename' | 'color' | 'confirm-delete' | 'layout' | 'move';

/** How many chats the move list shows before asking to narrow it. */
const MOVE_LIST_MAX = 12;

const OPEN_SIDES: Array<{ side: SplitSide; icon: LucideIcon; key: string }> = [
  { side: 'right', icon: PanelRight, key: 'tab.menu.openRight' },
  { side: 'left', icon: PanelLeft, key: 'tab.menu.openLeft' },
  { side: 'down', icon: PanelBottom, key: 'tab.menu.openDown' },
  { side: 'up', icon: PanelTop, key: 'tab.menu.openUp' },
];

export function ContextMenu({ x, y, topic, onClose, onUpdate, onDelete, isPinned, onTogglePin, unpinAlsoArchives, onPopOut, onStopStreaming, onSplit, moveTargets }: ContextMenuProps) {
  const tr = useT();
  const streaming = useTopicLoading(topic.id);
  const [subMenu, setSubMenu] = useState<SubMenu>('none');
  const [renameValue, setRenameValue] = useState(topic.name);
  const inputRef = useRef<HTMLInputElement>(null);
  // Stesso gesto, stesse parole della tab e della palette ⌘K: due superfici che
  // dicono cose diverse sullo stesso soggetto, qui, sono un bug.
  const { copyTabLink } = useCopyTabLink();

  useEffect(() => {
    if (subMenu === 'rename') {
      setTimeout(() => inputRef.current?.focus(), 50);
    }
  }, [subMenu]);

  const handleRename = async () => {
    if (renameValue.trim() && renameValue.trim() !== topic.name) {
      await onUpdate(topic.id, { name: renameValue.trim() });
    }
    onClose();
  };

  // An empty string is «no colour»: the server stores it as given, and
  // `topicColorInks` reads it, like a default, as nothing to paint.
  const handleColorChange = async (color: string) => { await onUpdate(topic.id, { color }); onClose(); };
  const chosenColor = topicColorInks(topic.color)?.value ?? null;

  const handleDelete = async () => { await onDelete(topic.id); onClose(); };

  const moveChat = useMoveChat();
  const [moveFilter, setMoveFilter] = useState('');
  const parentKey = topic.subagentOf ?? topic.adoptedBy ?? null;
  const canMove = !!moveTargets && !topic.isGlobalOrchestrator;
  const moveChats = (() => {
    if (!moveTargets || subMenu !== 'move') return [];
    const below = chatsBelow(moveTargets.topics, topic.sessionKey);
    const needle = moveFilter.trim().toLowerCase();
    return Object.values(moveTargets.topics)
      .filter((t) => !t.archived && !t.isGlobalOrchestrator && !below.has(t.sessionKey) && t.sessionKey !== parentKey)
      .filter((t) => !needle || t.name.toLowerCase().includes(needle))
      .sort((a, b) => (b.updatedAt ?? '').localeCompare(a.updatedAt ?? ''));
  })();
  // Every project Topics knows: the registered ones, the workspace folders the
  // host passes, and those its chats already live in. Fetched only once the
  // move list is open.
  const registered = useBoardProjects(subMenu === 'move');
  const moveProjects = (() => {
    if (!moveTargets || subMenu !== 'move') return [];
    const names = new Map<string, string>();
    for (const p of registered ?? []) names.set(p.path, p.name);
    for (const p of moveTargets.projects) if (!names.has(p)) names.set(p, familyLabelForPath(p));
    for (const t of Object.values(moveTargets.topics)) {
      if (t.projectPath && !t.standalone && !names.has(t.projectPath)) names.set(t.projectPath, familyLabelForPath(t.projectPath));
    }
    const needle = moveFilter.trim().toLowerCase();
    return [...names.entries()]
      .filter(([path, name]) => path !== topic.projectPath && (!needle || name.toLowerCase().includes(needle)))
      .sort((a, b) => a[1].localeCompare(b[1]));
  })();
  const moveTo = (to: Parameters<typeof moveChat>[1], parentName: string | null = null) => {
    onClose();
    void moveChat(topic, to, parentName);
  };

  // The shared cursor menu (CTXMENU-01): portal, placement flipped at the
  // edges and redone when a sub-view changes its height, one popover at a
  // time, Esc and outside close, focus back on the right-clicked row. This
  // file used to carry its own copy of each, minus the focus.
  return (
    <ContextMenuPortal open x={x} y={y} onClose={onClose} minWidth={200} ariaLabel={`Azioni per ${topic.name}`}>
      {subMenu === 'none' && (
        <>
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
          <MenuItem icon={PenLine} label="Rinomina" onClick={() => setSubMenu('rename')} />
          <MenuItem icon={Palette} label="Cambia colore" onClick={() => setSubMenu('color')} />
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
                ? (unpinAlsoArchives ? 'Rimuovi dai Fissati e archivia' : 'Rimuovi dai Fissati')
                : 'Fissa'}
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
            <MenuItem icon={LayoutPanelLeft} label={tr('tab.menu.layout')} trailing={ChevronRight} onClick={() => setSubMenu('layout')} />
          )}
          {canMove && (
            <MenuItem icon={FolderInput} label={tr('chatMove.menu.move')} trailing={ChevronRight} onClick={() => setSubMenu('move')} />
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
              label={topic.archived ? 'Ripristina' : 'Archivia'}
              onClick={() => {
                // Ripristinare è sicuro: nessuna conferma, come ovunque nell'app.
                if (topic.archived) { void onDelete(topic.id, false); onClose(); return; }
                setSubMenu('confirm-delete');
              }}
            />
          </>}
        </>
      )}

      {subMenu === 'layout' && onSplit && (
        <>
          <div className="px-3 pt-2 pb-1 text-mini font-semibold text-app-text-muted">{tr('tab.menu.layout')}</div>
          {OPEN_SIDES.map(({ side, icon, key }) => (
            <MenuItem key={side} icon={icon} label={tr(key)} onClick={() => { onSplit(side); onClose(); }} />
          ))}
        </>
      )}

      {subMenu === 'move' && moveTargets && (
        <div className="py-1 max-w-xs" data-testid="chat-move-menu">
          <div className="px-3 pt-2 pb-1 text-mini font-semibold text-app-text-muted">{tr('chatMove.picker.title', { name: topic.name })}</div>
          <div className="px-3 pb-2">
            <TextField /* draft-exempt: a search or filter box, nothing is sent */
              autoFocus
              value={moveFilter}
              onChange={setMoveFilter}
              placeholder={tr('chatMove.picker.search')}
              ariaLabel={tr('chatMove.picker.search')}
              onKeyDown={(e) => { if (e.key === 'Escape') onClose(); }}
            />
          </div>
          {parentKey && (
            <MenuItem icon={Unlink} label={tr('chatMove.picker.detach')} onClick={() => moveTo({ parent: null })} />
          )}
          <div className="px-3 pt-1 pb-1 text-mini text-app-text-muted">{tr('chatMove.picker.underChat')}</div>
          {moveChats.slice(0, MOVE_LIST_MAX).map((t) => (
            <MenuItem key={t.id} icon={CornerDownRight} label={t.name} onClick={() => moveTo({ parent: t.sessionKey }, t.name)} />
          ))}
          {moveChats.length === 0 && <div className="px-3 py-1 text-compact text-app-text-tertiary">{tr('chatMove.picker.noChats')}</div>}
          {moveChats.length > MOVE_LIST_MAX && (
            <div className="px-3 py-1 text-compact text-app-text-tertiary">{tr('chatMove.picker.more', { n: moveChats.length - MOVE_LIST_MAX })}</div>
          )}
          {moveProjects.length > 0 && <>
            <div className="border-t border-app-border my-1" />
            <div className="px-3 pt-1 pb-1 text-mini text-app-text-muted">{tr('chatMove.picker.inProject')}</div>
            {moveProjects.slice(0, MOVE_LIST_MAX).map(([path, name]) => (
              <MenuItem key={path} icon={Folder} label={name} onClick={() => moveTo({ projectPath: path })} />
            ))}
          </>}
          {topic.projectPath && (
            <MenuItem icon={MessageSquare} label={tr('chatMove.picker.outOfProjects')} onClick={() => moveTo({ projectPath: null })} />
          )}
        </div>
      )}

      {subMenu === 'rename' && (
        <div className="p-3">
          <div className="text-mini font-semibold text-app-text-muted mb-2">{tr('ctx.renameTopic')}</div>
          <input /* draft-exempt: a short name, retyped in seconds */
            ref={inputRef}
            type="text"
            value={renameValue}
            onChange={(e) => setRenameValue(e.target.value)}
            onKeyDown={(e) => { if (e.key === 'Enter') handleRename(); if (e.key === 'Escape') onClose(); }}
            className="w-full px-2 py-1.5 border border-app-border-light rounded-lg text-prose focus:outline-none focus:ring-2 focus:ring-primary bg-surface dark:bg-elevated text-app-text transition-colors"
          />
          <div className="flex justify-end gap-2 mt-2">
            <button onClick={onClose} className="text-compact text-app-text-muted hover:text-app-text px-2 py-1 transition-colors">{tr('common.cancel')}</button>
            <button onClick={handleRename} className="text-compact bg-primary text-white px-3 py-1 rounded-lg hover:bg-primary-hover transition-colors">{tr('common.save')}</button>
          </div>
        </div>
      )}

      {subMenu === 'color' && (
        <div className="p-3">
          <div className="text-mini font-semibold text-app-text-muted mb-2">{tr('ctx.pickColour')}</div>
          <div className="grid grid-cols-5 gap-2">
            {TOPIC_COLOR_OPTIONS.map((color) => (
              <button
                key={color}
                onClick={() => handleColorChange(color)}
                aria-label={`Colore ${color}`}
                aria-pressed={chosenColor === color}
                className={`w-10 h-10 md:w-8 md:h-8 rounded-full border-2 transition-transform hover:scale-110 ${
                  chosenColor === color ? 'border-[#1a1a1a] dark:border-[#e5e5e5] scale-110' : 'border-transparent'
                }`}
                style={{ backgroundColor: color }}
              />
            ))}
          </div>
          {/* Taking the colour back is part of choosing it: without this the
              dot, once set, could only be swapped for another colour. */}
          {chosenColor && (
            <button
              onClick={() => handleColorChange('')}
              className={`${POPOVER_ITEM} mt-2`}
            >
              <X size={14} className="text-app-text-tertiary" />
              {tr('ctx.clearColour')}
            </button>
          )}
        </div>
      )}

      {subMenu === 'confirm-delete' && (
        <div className="p-3">
          {/* IL ROSSO SE NE VA ANCHE DA QUI, e non è una questione di gusto: il
              testo che sta due righe sotto dice «puoi riaprirlo quando vuoi»,
              cioè dichiara che l'azione è reversibile, mentre il titolo in rosso
              e il bottone rosso dicono il contrario. Delle due, quella vera è la
              frase. Il colore d'allarme resta per ciò che non si può disfare. */}
          <div className="text-mini font-semibold text-app-text mb-2">Archiviare il topic?</div>
          <p className="text-compact text-app-text-secondary mb-3">
            {tr('ctx.archive.q1')} <strong>{topic.name}</strong>{tr('ctx.archive.q2')}
          </p>
          <div className="flex justify-end gap-2">
            <button onClick={onClose} className="text-compact text-app-text-muted hover:text-app-text px-2 py-1 transition-colors">{tr('common.cancel')}</button>
            <button onClick={handleDelete} className="text-compact bg-primary text-white px-3 py-1 rounded-lg hover:bg-primary-hover transition-colors">Archivia</button>
          </div>
        </div>
      )}

    </ContextMenuPortal>
  );
}

function MenuItem({ icon: Icon, label, onClick, danger, trailing: Trailing }: { icon: LucideIcon; label: string; onClick: () => void; danger?: boolean; trailing?: LucideIcon }) {
  return (
    <button
      role="menuitem"
      onClick={onClick}
      className={`${danger ? POPOVER_ITEM_DANGER : POPOVER_ITEM}`}
    >
      {/* Sul ramo distruttivo l'icona NON si dipinge: lucide usa
          `stroke="currentColor"`, quindi eredita il rosso del bottone. Dandogli
          un `text-red-500` suo si avevano due rossi diversi a otto pixel di
          distanza. */}
      <Icon size={14} className={danger ? undefined : 'text-app-text-tertiary'} />
      {label}
      {Trailing && <Trailing size={14} className="ml-auto text-app-text-tertiary" />}
    </button>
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
  if (granted === null) return null;
  const flip = (next: boolean) => { setGranted(next); void setMoveGrant(sessionKey, next).catch((err: unknown) => {
    setGranted(!next);
    toast.error(tr('chatMove.grant.writeFailed', { error: err instanceof Error ? err.message : String(err) }));
  }); };
  return (
    <div className={`${POPOVER_ITEM} justify-between`} data-testid="move-grant-row">
      <span>{label}</span>
      <Switch checked={granted} label={label} onChange={flip} testId="move-grant-switch" />
    </div>
  );
}
