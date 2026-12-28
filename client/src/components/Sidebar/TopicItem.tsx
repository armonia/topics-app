import { useProjectNames } from '../../lib/projectLabel';
import { useCallback, useState, memo, createElement } from 'react';
import { ChevronRight, Pin, AppWindow } from 'lucide-react';
import { cn } from '@/lib/utils';
import { SubagentsChip, SubagentsToggle, type SubagentsToggleState } from './SubagentsToggle';
import type { Topic } from '@/types';
import { useTopicPendingStatus } from '@/contexts/PendingActionContext';
import { PendingActionRing } from '@/components/Shared/PendingActionRing';
import { PendingActionProgressOverlay } from '@/components/Shared/PendingActionProgressOverlay';
import { draggedPaneId, rememberDraggedPane } from '@/lib/dragPayload';
import { startDragPreview } from '@/lib/dragPreview';
import { familyLabelForPath } from '../../lib/boardProjectsStore';
import { DND_TYPES } from '@/lib/dndTypes';
import { useTopicLoading, useTopicInProgress, useTopicAttentionFill } from '@/state/signals';
import { useTopicRunningServices } from '@/state/runningServices';
import { ServerSign } from './ServerSign';
import { NotificationBadge } from '@/components/Shared/NotificationBadge';
import { TopicSubline } from '@/components/Shared/SessionActivity';
import { useTopicSecondLineShown } from '@/hooks/useTopicSecondLineShown';
import { RelativeTime } from '@/components/Shared/RelativeTime';
import { WorkedMinutes } from '@/components/Board/WorkMeter';
import { useSubjectWork } from '@/state/subjectWork';
import { TopicStreamingSpinner } from '@/components/Layout/StreamingIndicator';
import { SwapIce } from '@/components/Shared/SwapIce';
import { SwapFreezeLabel } from '@/components/Shared/SwapFreezeLabel';
import { useSwapFreeze } from '@/state/swapFreeze';
import { rowCommandSequence } from '@/lib/rowCommandOrder';
import { rowCommand } from '@/lib/closedRows';
import { sidebarRowCard, ROW_PX, ROW_GAP, ROW_H, ROW_ACTION_BOX, ROW_ACTION_GLYPH, ROW_CHEVRON, ROW_CHEVRON_SLOT, ROW_CARD, ROW_WIDTH_SCOPE, ROW_CHIPS_BESIDE_QUESTIONS, WIDE_ROW_ONLY, NARROW_ROW_ONLY, ROW_TRAIL, ROW_ACTIONS, ARCHIVED_ROW, TAB_LABEL_TYPE, rowIndent, ON_FILL_TEXT, ON_FILL_TEXT_SOFT } from '@/lib/selectionStyles';
import { RowSplitMap } from './RowSplitMap';
import { ClosedRowArchive } from './TabStateRing';
import { useShiftHeld } from '@/hooks/useShiftHeld';
import { useMobile } from '@/hooks/useMobile';
import { useLongPress, openContextMenuAt } from '@/hooks/useLongPress';
import { useTouchDrag } from '@/hooks/useTouchDrag';
import { useT } from '@/hooks/useT';
import { WorktreeChip } from './WorktreeChip';
import { QuestionsChip } from './QuestionsChip';
import { useQuestionsHere } from './questionPlaces';
import { openChatWithQuestions, NO_QUESTIONS, beyondQuestions, useQuestionsByChat } from '../../state/chatQuestions';
import { ChildrenChip, TopicCardsChip, type TopicCardsChipState } from './TopicCardsNest';
import { RowTail } from './RowTail';
import { TopicPagesChip, type TopicPagesChipState } from './TopicPagesNest';
import { TopicColorDot } from '@/components/Shared/TopicColorDot';
import { CHANNEL_MARKS } from '@/lib/brandIcons';
import { topicColorInk } from '@/lib/topicColor';
import type { WorktreeLabel } from '@/lib/sidebarWorktrees';
import { ROW_EXIT_ATTR, topicRowExitKey } from '@/lib/rowExit';
import { RenameField } from '@/components/Shared/RenameField';
import { endInlineRename, useInlineRename } from '@/state/inlineRename';

/* L'altezza della riga NON è più dichiarata qui: è {@link ROW_H} in
 * `lib/selectionStyles`, importata sopra. Stava in questo file come costante di
 * modulo — quindi TopicTree la ridichiarava e SpaceGroups la ricopiava a mano —
 * e il commento che portava lo ammetteva già («il posto suo è
 * lib/selectionStyles, accanto a ROW_PX e ROW_INSET», SpaceGroups.tsx). Il
 * perché dei due numeri, e perché il predicato è la larghezza e mai `isTouch`,
 * sta accanto alla costante. */

interface TopicItemProps {
  topic: Topic;
  depth: number;
  hasChildren: boolean;
  isExpanded: boolean;
  isOpen: boolean;
  isFocused: boolean;
  isPreview?: boolean;
  isArchived?: boolean;
  isProject?: boolean;
  /** Unified attention count — server unread OR Claude "needs you". Rendered as
   *  the same NotificationBadge the tab bar uses; the per-Claude phase dot is
   *  gone, folded into this single count. */
  notificationCount?: number;
  onToggle: () => void;
  onClick: (e?: React.MouseEvent) => void;
  onDoubleClick: (e: React.MouseEvent) => void;
  onContextMenu: (e: React.MouseEvent) => void;
  onArchive?: (topicId: string, archive: boolean) => void;
  /** The row's tab is open: the circle CLOSES it instead of archiving. Without
   *  it the circle archives (a closed row) or restores (an archived one), so
   *  the command always follows the state: open, closed, archived. */
  onCloseTab?: () => void;
  /** A row that stands for a tab: its surface says open or closed (see
   *  `sidebarRowCard`). Absent on the rows of sub-agents. */
  tab?: 'open' | 'closed';
  /** The row launched sub-agents: its chevron is their accordion (with
   *  `hasChildren`, `isExpanded` and `onToggle` driving it). */
  subagents?: SubagentsToggleState;
  onStopStreaming?: () => void;
  /** Pinned ("Fissati") — renders the Pin glyph in the trailing rail and the
   *  row survives tab close (see buildSidebarItems pinnedIds gates). */
  pinned?: boolean;
  /* `onTogglePin` non esiste più: il suo unico consumatore era il menu overflow
     a 2 voci che questa riga montava su touch, e quello è sparito quando il
     «...» ha iniziato ad aprire lo STESSO menu del tasto destro (dove il
     «Fissa» c'è già, passato al ContextMenu da App). Restava dichiarata solo
     perché TopicTree continuava a passarla, e quindi andava anche destrutturata
     come `_onTogglePin` per non violare noUnusedLocals: una prop morta che si
     portava dietro due righe di zavorra in due file. */
  /** Set when this topic is open in ANOTHER window (pop-out presence). Renders
   *  the trailing AppWindow glyph; the row click focuses that window. */
  detachedWindowLabel?: string;
  /** IL TRASPORTO DEL DITO. Col mouse la riga si trascina da sé (`draggable` +
   *  `dragstart`), e chi la riceve la fissa. Su iOS quegli eventi da un tocco
   *  non arrivano mai, quindi il gesto va costruito: chi disegna la riga dice
   *  dove finisce il punto, e la riga si limita a portarglielo. Assente ⇒ la
   *  riga non si trascina col dito, e tiene il long-press di sempre.
   *
   *  Le funzioni ricevono l'id della pane invece di chiuderci sopra, così
   *  l'oggetto è UNO per tutta la sidebar e resta identico fra due render: la
   *  riga è `memo`, e una closure nuova per riga la sveglierebbe tutte a ogni
   *  battito. */
  touchDrag?: {
    onLift?: (paneId: string) => void;
    onMove?: (paneId: string, x: number, y: number) => void;
    onDrop?: (paneId: string, x: number, y: number) => void;
    onCancel?: () => void;
  };
  /** The worktree this topic works in, as a chip beside the name. Resolved by
   *  the tree (`worktreeChipFor`, keyed on `topic.worktreeId`), and left out
   *  on a row drawn INSIDE its own worktree section, where the header already
   *  says it. Null/absent = the topic works in the project's own checkout. */
  worktree?: WorktreeLabel | null;
  /** The open cards this chat opened: their count as a chip beside the name,
   *  which opens the chat's children under the row (the tree draws them).
   *  Absent = none. */
  cards?: TopicCardsChipState;
  /** The pages of the chat's browser window, counted like its other children. */
  pages?: TopicPagesChipState;
  /** Move by drag (card 43ff321b): a chat dropped on the middle half of this
   *  row goes under this chat. One object for the whole sidebar (the row is
   *  `memo`); the top and bottom quarters stay the list's reorder. */
  nestDrop?: {
    accepts: (draggedPaneId: string | null, targetTopicId: string) => boolean;
    onNest: (draggedPaneId: string, targetTopicId: string) => void;
  };
  /* `hideIcon` non c'è più: il suo unico compito era spegnere il glifo
     `Archive` sulle sotto-righe di un progetto, e quel glifo non esiste più
     (vedi ARCHIVED_ROW). Una prop che governa una cosa sparita è zavorra in due
     file — quello che la dichiara e quello che continua a passarla. */
}

export const TopicItem = memo(function TopicItem({
  topic,
  depth,
  hasChildren,
  isExpanded,
  isOpen,
  isFocused,
  isPreview,
  isArchived,
  isProject: _isProject,
  notificationCount = 0,
  onToggle,
  onClick,
  onDoubleClick,
  onContextMenu,
  onArchive,
  onCloseTab,
  tab,
  subagents,
  onStopStreaming,
  pinned,
  detachedWindowLabel,
  touchDrag,
  worktree,
  cards,
  pages,
  nestDrop,
}: TopicItemProps) {
  useProjectNames();
  // Depth indent lives on the LEFT MARGIN, not padding — so a sub-tab's CARD
  // shifts right (leaving an empty gutter) instead of just indenting its text
  // inside a full-width card. Base = the card's own inset (ROW_INSET),
  // so depth-0 children line up with the card edge.
  const marginLeft = rowIndent(depth);
  // Fonte UNICA di «siamo su touch». Prima era una costante di modulo, valutata
  // una volta all'import: non reagiva mai — né a un iPad che cambia modalità né
  // a una finestra spostata su un altro schermo — e diceva la sua a ogni riga.
  const { isTouch, hasHover } = useMobile();
  // Canonical streaming signal — same context the chat tab reads. No
  // upstream prop needed; deduplicates the wiring across surfaces.
  const tr = useT();
  const isStreaming = useTopicLoading(topic.id);
  // In progress: a turn open, or work its last turn left running (attention
  // `working`, the frame the fill reads too). One ring for both; only a turn
  // gets the row's Stop, the job's Stop is the composer's.
  const inProgress = useTopicInProgress(topic.id);
  // A server the chat started stays up on purpose: its own sign, never work
  // in progress and never attention (BGVIS-08).
  const servers = useTopicRunningServices(topic.id);
  /** Topics is holding a command of this chat stopped: the row frosts over. */
  const swapFreeze = useSwapFreeze({ topicId: topic.id });
  const secondLineShown = useTopicSecondLineShown(topic.id);
  /** The card this chat works for, or the sub-agent it is: its row says for how long, against what. */
  const work = useSubjectWork(topic.id);
  const hasSecondLine = !!swapFreeze || secondLineShown;
  // Attention TIER: amber 'needs-you' (a question, a permission, a plan), red
  // 'error', blue 'done', or null. The server's attention state, the same one
  // the chat tab reads, so the sidebar row and the tab can't drift (tabbar ≡
  // sidebar invariant).
  //
  // The FILL goes when the chat has been SEEN, in any window: the seen is the
  // server's (ATTN-06), and a seen subject is not lit. The row arms no dwell
  // of its own: the one seen event is the window's focused pane
  // (`useSeenFocusedPane`).
  const attentionTier = useTopicAttentionFill(topic.id);
  const onFill = attentionTier !== null;
  const questions = useQuestionsByChat().get(topic.id) ?? NO_QUESTIONS;
  /** Its own, and those of a chat folded away under it. */
  const here = useQuestionsHere(topic.id);
  const asks = here.length > 0;
  /** The number of news beside them; none on the chat in front. */
  const shownCount = isFocused ? 0 : beyondQuestions(notificationCount, questions);
  /** In a narrow row the two counts of its children make one chip, for the name's sake. */
  const foldsChildren = asks && !!subagents && subagents.count > 0 && !!cards;
  const channelMark = CHANNEL_MARKS[topic.icon];
  // `data-attention` and `data-attention-fill` say the same thing now: the
  // tier is lit or it is not. Both stay, so a test reads one state on the row
  // and on the tab (PaneTabBar exposes the pair).
  const rawAttentionTier = attentionTier;

  // NO `useSortable` HERE, and its absence is the point.
  //
  // It was here, and for months it did nothing. The `sortable` prop was never
  // passed - the only call site is `TopicTree.tsx`, fourteen props and that one
  // is not among them - so `disabled` was always true, and `@dnd-kit/core`
  // returns `listeners: undefined` when disabled. The sidebar mounts neither a
  // `DndContext` nor a `SortableContext`, so `transform` came from the null
  // context and was `null`, `transition` `undefined`, `isDragging` `false`. The
  // topic reordering that hook served was deleted along with its scenario
  // (TOPIC-12), and `topicsApi.reorder` has no callers left.
  //
  // It cost 17 KB gz on the CRITICAL PATH of every cold start, not by itself
  // but because it kept the `'dnd-kit'` entry in `manualChunks` alive: an
  // object-form entry forces the chunk to exist, and Rollup parks the react-dom
  // CJS stub inside it, giving `react-vendor` a static arc to it. Removing the
  // hook WITHOUT removing the entry is worth 113 bytes; removing both takes the
  // critical path from 6 files to 5.
  //
  // The row's own drag never went through here and has not changed: mouse via
  // `draggable` + `handleDragStart`, finger via `useLongPress`/`useTouchDrag`.
  const sortableStyle = { marginLeft };
  const saveName = useInlineRename(topic.id);

  // Tieni premuto = tasto destro. Su touch il menu contestuale non aveva altra
  // porta, e quella che c'era — il «...» con dentro Fissa e Archivia — era un
  // SOTTOINSIEME muto delle 6 voci del tasto destro (mancavano Rinomina, Cambia
  // colore, Copia link, Apri in nuova finestra). `openContextMenuAt` sintetizza
  // l'evento `contextmenu` che l'`onContextMenu` qui sotto già ascolta: un menu
  // solo, per costruzione, che non può più divergere.
  // ...e MUOVENDO il dito la riga si trascina, dove chi la disegna ha un
  // trasporto da offrire (oggi: la griglia dei fissati). È lo stesso gesto in
  // due esiti, quello della schermata Home: `useTouchDrag` serve il menu al
  // rilascio senza spostamento, e il trascinamento se il dito si muove. Senza
  // un `touchDrag` la riga non ha dove andare, e resta il long-press di prima:
  // lì il menu si apre al timer, col dito ancora giù, ed è il gesto che ogni
  // altra superficie della sidebar ha oggi.
  const lpMenu = useLongPress(openContextMenuAt, { enabled: isTouch && !touchDrag });
  const lpDrag = useTouchDrag({
    enabled: isTouch && !!touchDrag,
    onPress: openContextMenuAt,
    onLift: touchDrag ? () => touchDrag.onLift?.(topic.id) : undefined,
    onMove: touchDrag ? (x, y) => touchDrag.onMove?.(topic.id, x, y) : undefined,
    onDrop: touchDrag ? (x, y) => touchDrag.onDrop?.(topic.id, x, y) : undefined,
    onCancel: touchDrag ? () => touchDrag.onCancel?.() : undefined,
  });
  const lp = touchDrag ? lpDrag : lpMenu;

  // UN PREDICATO SOLO PER «ARCHIVIATA», e prima erano due.
  //
  // La riga leggeva `isArchived` (la prop, che TopicTree calcola dall'item) per
  // il tono e per il glifo in testa, e `topic.archived` (il campo) per il
  // comando in coda. Coincidono quasi sempre, ed è proprio questo il guaio: nel
  // momento in cui divergono — un aggiornamento ottimistico, una riga costruita
  // da una lista non ancora riconciliata — la riga si dipinge da ARCHIVIATA e in
  // coda ti offre «Archivia». Due sorgenti per un booleano non sono ridondanza,
  // sono un bug che aspetta.
  const archived = isArchived ?? !!topic.archived;

  // v3 foundations sidebar↔topbar sync: aggregate the topic-level closing
  // countdown across BOTH surfaces. The sidebar row shows the progress
  // overlay whether the close was initiated from:
  //   - il cerchio in coda alla riga         → `archive-topic:<id>`
  //   - the X on the open chat tab (topbar)  → `close-tab:chat:<id>`
  // Without this aggregation the sidebar stays static when the user closes
  // the tab from the topbar, even though the chat-pane countdown is running.
  const pendingArchiveStatus = useTopicPendingStatus(topic.id, {
    isArchived: archived,
  });

  // Un solo verso, deciso dallo stato: aperta → archivia, archiviata →
  // ripristina. Prima erano due handler con due etichette e due glifi; il
  // cerchio non ha bisogno di sapere quale dei due sta facendo, perché la sua
  // forma lo dice già.
  const toggleArchive = useCallback(() => {
    onArchive?.(topic.id, !archived);
  }, [topic.id, archived, onArchive]);
  // Open tab → close, closed row → archive, archived → restore.
  const ringCommand = rowCommand({ open: !!onCloseTab, archived });
  // A closed row has no command at rest: its archive is the right-click menu,
  // or the archive glyph while Shift is held (see TabStateRing).
  const shiftHeld = useShiftHeld();
  const closedAtRest = ringCommand === 'archive' && !pendingArchiveStatus && !shiftHeld;

  // Native HTML5 drag SOURCE for the sidebar row (restores the drag that a
  // dnd-kit migration + DndContext removal left dead — see PanelGrid's sidebar
  // drop path). Carries PANEL_ID so the grid's cell drop-targets can OPEN the
  // topic and MERGE it into the group it's dropped on ("raggruppa da sidebar").
  // The middle half of the row is the "under this chat" target; the quarters
  // above and below are left to the list, which places the row there.
  const [nestHover, setNestHover] = useState(false);
  const inNestZone = (e: React.DragEvent) => {
    const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
    return e.clientY > r.top + r.height / 4 && e.clientY < r.bottom - r.height / 4;
  };
  const handleNestOver = (e: React.DragEvent) => {
    if (!nestDrop || !e.dataTransfer.types.includes(DND_TYPES.PANEL_ID)) return;
    const ok = inNestZone(e) && nestDrop.accepts(draggedPaneId(), topic.id);
    if (ok !== nestHover) setNestHover(ok);
    if (!ok) return;
    e.preventDefault();
    e.stopPropagation();
    e.dataTransfer.dropEffect = 'move';
  };
  const handleNestDrop = (e: React.DragEvent) => {
    if (!nestDrop || !nestHover) return;
    setNestHover(false);
    const paneId = e.dataTransfer.getData(DND_TYPES.PANEL_ID) || draggedPaneId();
    if (!paneId || !nestDrop.accepts(paneId, topic.id)) return;
    e.preventDefault();
    e.stopPropagation();
    nestDrop.onNest(paneId, topic.id);
  };

  const handleDragStart = useCallback((e: React.DragEvent) => {
    e.dataTransfer.setData(DND_TYPES.PANEL_ID, topic.id);
    rememberDraggedPane(topic.id);
    e.dataTransfer.effectAllowed = 'move';
    // COSA HO IN MANO: la scheda intera, decisa in un posto solo
    // (`lib/dragPreview`). La riga porta un nome, il progetto in cui vive e i
    // segnali che la stanno chiamando: chi trascina deve riconoscere la cosa,
    // e fra due chat omonime di due progetti diversi il nome da solo non basta.
    // No glyph: the row has none (only agent sessions carry a brand mark).
    // The accent is the topic's colour only when a person CHOSE it, the same
    // condition under which the row paints its dot (`TopicColorDot`); a default
    // colour is invented and stays off both. A preview that shows what the
    // thing does not have is not a preview of the thing.
    startDragPreview(e, {
      title: topic.name,
      // The ink of the theme on screen, the one the row's dot is painted
      // with: the stored value is the light swatch, and on the dark chrome it
      // is the very shade `topicColor` replaces for being too dark to see.
      accent: topicColorInk(topic.color, document.documentElement.classList.contains('dark')),
      subtitle: topic.projectPath ? familyLabelForPath(topic.projectPath) : undefined,
      badges: [
        notificationCount > 0 ? String(notificationCount) : '',
        archived ? 'archiviata' : '',
      ].filter(Boolean),
    });
  }, [topic.id, topic.name, topic.color, topic.projectPath, notificationCount, archived]);

  // THE COLOUR THE PERSON CHOSE (TOPIC-02), and only that: a default colour
  // draws nothing. It never takes a column of its own, because a column is what
  // moves the name (LAYOUT-27, one name column): it leads the quiet rail.
  const trailDot = <TopicColorDot color={topic.color} onFill={onFill} />;

  return (
    <div
      {...lp.handlers}
      data-pressing={lp.pressed || undefined}
      // Il drag nativo si spegne solo dove NON c'è un puntatore: il lift di
      // HTML5 contende lo stesso dito del long-press, e vince lui.
      //
      // `!isTouch` non basta come condizione, ed era lo stesso errore che il
      // blocco in cima a `useMobile` racconta: su un ibrido (portatile
      // touchscreen, iPad col trackpad) `isTouch` è vero MA il mouse c'è, e
      // spegnere lì il drag toglie l'unico trasporto che la riga ha: resta
      // solo `handleDragStart`. Trascinare una chat nella
      // griglia diventava impossibile con il mouse, su una macchina che il mouse
      // ce l'ha. Con `hasHover` il dito ha il suo gesto e il mouse il suo.
      draggable={(hasHover || !isTouch) && !archived && !saveName}
      onDragStart={handleDragStart}
      onDragOver={nestDrop ? handleNestOver : undefined}
      onDragLeave={nestDrop ? () => { if (nestHover) setNestHover(false); } : undefined}
      onDrop={nestDrop ? handleNestDrop : undefined}
      data-nest-target={nestHover || undefined}
      role="treeitem"
      aria-selected={isFocused}
      aria-expanded={hasChildren ? isExpanded : undefined}
      aria-label={topic.name}
      tabIndex={isFocused ? 0 : -1}
      data-pinned={pinned ? 'true' : undefined}
      data-attention={rawAttentionTier ?? undefined}
      data-attention-fill={attentionTier ?? undefined}
      data-tab-state={tab}
      {...{ [ROW_EXIT_ATTR]: topicRowExitKey(topic.id) }}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          onClick(e as unknown as React.MouseEvent);
        }
        if (e.key === 'ArrowRight' && hasChildren && !isExpanded) {
          e.preventDefault();
          onToggle();
        }
        if (e.key === 'ArrowLeft' && hasChildren && isExpanded) {
          e.preventDefault();
          onToggle();
        }
        if (e.key === 'ArrowDown') {
          e.preventDefault();
          const next = (e.currentTarget as HTMLElement).nextElementSibling as HTMLElement;
          next?.focus();
        }
        if (e.key === 'ArrowUp') {
          e.preventDefault();
          const prev = (e.currentTarget as HTMLElement).previousElementSibling as HTMLElement;
          prev?.focus();
        }
      }}
      className={cn(
        // Card rows — same visual language as the tab-bar tabs: a rounded,
        // self-contained surface with its own faint fill, not a full-bleed
        // list row with hairline dividers. `overflow-hidden` clips the
        // soft-archive progress fill to the rounded corners.
        // Shared card styling (see sidebarRowCard) — same look for every
        // sidebar row type. No border (hairlines read as dividing lines); a
        // filled inset rounded surface makes each row a tab-like card.
        // L'altezza è quella di TUTTE le righe d'albero (ROW_H): questa faceva
        // eccezione con 40/34 mentre le sorelle stavano a 44/32, e su touch 40px
        // sono sotto il minimo di tap target di iOS.
        // `ROW_CARD` è il primo dei tre pezzi del contratto della coda (vedi
        // ROW_ACTIONS in selectionStyles): senza, il comando in coda non si
        // accende al passaggio del mouse. Il `relative` che gli serve lo porta
        // già `sidebarRowCard`.
        `group ${ROW_CARD} ${ROW_WIDTH_SCOPE} flex items-center ${ROW_GAP} ${ROW_H} ${ROW_PX} cursor-pointer ${TAB_LABEL_TYPE} select-none`,
        sidebarRowCard({ focused: isFocused, open: isOpen, attention: attentionTier, tab }),
        // Preview panels show italic name
        isPreview && 'italic',
        archived && ARCHIVED_ROW,
        // The drop target of a move: the ring says "it goes under this chat".
        nestHover && 'ring-2 ring-primary ring-inset'
      )}
      style={sortableStyle}
      // Il clic che il browser sintetizza dopo un long-press andato a segno si
      // mangia qui: senza, il menu si aprirebbe e la riga si attiverebbe sotto.
      onClick={(e) => { if (lp.consumeClick()) return; onClick(e); }}
      onDoubleClick={onDoubleClick}
      onContextMenu={onContextMenu}
    >
      {/* Pending-action progress fill — runs over the whole row L→R during
          the 3 s soft-archive countdown. Sits behind everything (no z
          index) so the sidebar accent border + content render on top. */}
      {pendingArchiveStatus && (
        <PendingActionProgressOverlay status={pendingArchiveStatus} />
      )}

      {/* "Awaiting feedback" is the row's own electric-blue background now
          (see sidebarRowCard awaiting flag), not an overlay. */}

      {/* THE ROW'S FROST: rime on the edges, never over the name. First child,
          under everything else (`.swap-ice-host`). */}
      <SwapIce freeze={swapFreeze} size="mini" />

      {/* THE ACCORDION BOX ONLY WHERE THERE IS AN ACCORDION (LAYOUT-26).
          Since the project chevron moved to the right of its name, no row at
          the top of the tree opens in a left column any more: an empty box
          there put 16px of air before a chat with nothing to expand, and the
          row read as a child of the project above it (card 7a60e80e). */}
      {subagents ? (
        <SubagentsToggle state={subagents} onFill={onFill} />
      ) : hasChildren ? (
        <button
          onClick={(e) => { e.stopPropagation(); onToggle(); }}
          aria-label={isExpanded ? tr('names.fold') : tr('common.expand')}
          aria-expanded={isExpanded}
          // The SHARED accordion slot, same box as the project row and the
          // pinned tile: the chevron ink starts at the row inset, so the three
          // chevrons of the column line up instead of landing at 8, 10 and 11.
          className={`${ROW_CHEVRON_SLOT} tap-expand-y h-full transition-colors`}
        >
          <ChevronRight
            size={ROW_CHEVRON}
            className={cn('transition-transform duration-fast', isExpanded && 'rotate-90')}
          />
        </button>
      ) : null}

      {/* IL GLIFO D'ARCHIVIO IN TESTA NON C'È PIÙ, ed è la metà visibile della
          decisione «uno stato solo» (vedi ARCHIVED_ROW in selectionStyles).
          Diceva una terza volta ciò che il tono della riga e il cerchio in coda
          dicono già, e lo diceva nell'unico posto che costa una COLONNA: con
          quel glifo il nome di una chat archiviata partiva a 36px dal bordo
          della card e quello di una chat viva a 8 — due incolonnamenti nella
          stessa lista, per una differenza che non è di tipo ma di stato.
          Adesso ogni chat comincia allo stesso pixel, archiviata o no.

          Una chat viva non ha e non ha mai avuto un glifo di testa: i marchi
          (Claude / Codex) stanno solo sulle sessioni agente vere, le righe
          terminale, mai su una chat. */}

      {/* NO RESERVED COLUMN ON A CHAT (richiesta del 29/08: «vedo ancora spazio
          prima delle label nelle tab della sidebar»).

          The empty 18px box used to be kept so that every name in the sidebar
          started at the same pixel - a column is read down, and the ragged
          left edge was more visible than the air saved. That trade was made
          against the alignment; it has now been made against the space, and
          the space wins: a chat draws no glyph, so it starts at the row's own
          padding. Rows that DO have a glyph still render it in the shared slot,
          so their column is unchanged. */}

      {/* Nome + subline. La subline dice SEMPRE qualcosa (vedi TopicSubline):
          lo stato live mentre la sessione è viva, l'ultimo messaggio quando è
          ferma — che è il caso di gran lunga più comune, e prima lasciava la
          riga muta. Sul telefono, dove la sidebar è a tutto schermo, è la
          superficie principale per capire di cosa parla una chat.
          On an attention fill the name goes white (fixes grey-on-blue). */}
      {/* A gap and not an `mt-0.75` on the subline: both lines use
          `truncate-tight`, which spends its vertical margin to widen the
          clipping zone without moving the line, and an `mt` on the child would
          overwrite it and bring the clipped descenders back.
          THE GAP IS EVEN, AND THAT IS THE WHOLE POINT: this block is centred
          inside a row that is 34px (44 on a phone), so its own height has to be
          even too or the two lines land on a HALF pixel and rasterise soft.
          The parts are 14 + 4 + 12 = 30: `truncate-tight` rounds each line box
          up to an even number of pixels (see its note in `index.css`), and the
          gap follows. With the old 13 + 3 + 11 = 27 the name started at 1.5px
          from the top of the row, measured on 28/08. */}
      {/* THE ONE EXCEPTION to "a chat draws no glyph" (request of 03/11): a chat
          that arrives from WhatsApp, Discord or Telegram through jarvis-channels
          shows the channel's own mark in the channel's colour, so the channel
          is read before the name. Any other chat keeps starting at the padding. */}
      {channelMark && createElement(channelMark, {
        size: 14,
        'aria-label': topic.icon,
        className: cn('flex-shrink-0', onFill && ON_FILL_TEXT),
        style: onFill ? undefined : { color: topic.color },
      })}
      <div className="flex-1 min-w-0 flex flex-col justify-center gap-1">
        {saveName ? (
          // Taller than the line it replaces, by as much as its margins take back.
          <RenameField
            value={topic.name}
            onSave={saveName}
            onDone={() => endInlineRename(topic.id)}
            ariaLabel={tr('ctx.renameTopic')}
            className="-my-0.75 -ml-1 h-5 w-full"
          />
        ) : <span data-row-name="chat" title={topic.name} className={cn(
          "truncate-tight",
          onFill && cn("font-semibold", ON_FILL_TEXT),
          !onFill && notificationCount > 0 && !isFocused && "font-semibold text-app-text"
        )}>
          {topic.name}
        </span>}
        {/* FROZEN: the second line says it in words, in place of the preview.
            The rail has no room for a sentence and a lone snowflake there
            meant nothing to anybody; the subline is the row's own place for
            "what is going on", and the name above keeps all its width. */}
        {swapFreeze
          ? <SwapFreezeLabel freeze={swapFreeze} variant="line" />
          : <TopicSubline topicId={topic.id} onFill={onFill} />}
      </div>

      {/* The worktree this topic works in — an attribute of the row, outside
          the quiet rail. Same source of truth as
          the changed-files strip: `topic.worktreeId`, resolved by the tree. */}
      {/* The chat's children, counted in the row itself (17/12): its
          sub-agents and the cards it opened, one chip each, the same chip.
          The chat stays one row; closed, these counts are all that is left of
          the children, and a chip opens them under it like the chevron. The
          questions come first: they alone wait for the person. */}
      <span className={here.length > 0 ? ROW_CHIPS_BESIDE_QUESTIONS : 'contents'}>
      <QuestionsChip topicIds={here} ownId={topic.id} onFill={onFill} onOpen={(id) => (id === topic.id ? onClick() : openChatWithQuestions(id))} />
      <span className={foldsChildren ? WIDE_ROW_ONLY : 'contents'}>
        {subagents && subagents.count > 0 && <SubagentsChip state={subagents} onFill={onFill} />}
        {cards && <TopicCardsChip state={cards} onFill={onFill} />}
        {pages && <TopicPagesChip state={pages} onFill={onFill} />}
      </span>
      {foldsChildren && <span className={NARROW_ROW_ONLY}><ChildrenChip subagents={subagents} cards={cards} onFill={onFill} /></span>}
      {worktree && <WorktreeChip worktree={worktree} onFill={onFill} yields={asks} />}
      </span>

      {/* Split position — the same proportional mini-map every other sidebar
          row shows, this topic's cell lit, and it comes from the ONE component
          that decides tone and placement for all of them (see RowSplitMap).
          Rendered BEFORE the spinner/timestamp slot so the streaming spinner
          lands at the row's trailing edge (see below). */}
      <RowSplitMap paneId={topic.id} onFill={onFill} />

      {/* THE QUIET RAIL: badge, pinned, window, time, and LAST the spinner.
          A fixed order, IDENTICAL to the tab's in the bar (see PaneTabBar):
          count, pin, time, loading last. A new signal joins HERE, it does not
          invent a slot of its own (ruling 3.1). The glyphs inherit the on-fill
          treatment through ON_FILL_TEXT_SOFT, never a fixed colour on an
          attention fill.

          THE SPINNER USED TO SIT OUTSIDE, and the contract called it its one
          exception: stopping a turn and archiving the chat are two different
          actions in the same instant, and fading the first to make room for the
          second would take the only way to stop a live turn out of the column.
          That held while stopping was possible ONLY by hovering the glyph.
          Stopping is a real command in the rail now, before Archive (see
          rowCommandSequence), so the exception is spent: the glyph is a signal
          again and fades with the others, under the commands that take its
          place. The pin, which used to sit between the loader and the time, no
          longer does.

          These do NOT move and do not take turns disappearing: they fade
          together under the command that passes over them. The timestamp used
          to be `group-hover:hidden` INSIDE the command's own span, four
          occupants for one position, and the slot changed width with every
          state (the ink of the time, then 36, then 28), so the button turned up
          at a different x every time. */}
      {/* LAYOUT-USAB-08: the trail rides the NAME line. With one line the row's
          own centring does it; with two, the block's first line starts a little
          below the top edge and the trail follows it there. Decided here and not
          with `:has` on the block: WebKit kept the two-line style after the
          second line had left, 5 to 7 px off the name. */}
      <div className={`${ROW_TRAIL} flex items-center ${hasSecondLine ? 'self-start h-3.5 mt-1.75 md:mt-0.5 coarse:mt-1.75' : ''} ${ROW_GAP} flex-shrink-0 empty:hidden`}>
        {trailDot}
        {pinned && (
          <span
            className={cn('flex-shrink-0 flex items-center', onFill ? ON_FILL_TEXT_SOFT : 'text-app-text-tertiary')}
            title={tr('sidebar.pinned')}
            aria-label={tr('sidebar.pinned')}
          >
            <Pin size={12} />
          </span>
        )}
        {detachedWindowLabel !== undefined && (
          <span
            className={cn('flex-shrink-0 flex items-center', onFill ? ON_FILL_TEXT_SOFT : 'text-app-text-tertiary')}
            title={tr('topic.openElsewhere')}
            aria-label={tr('topic.openElsewhere')}
            // Un segnale che non parla nessuna lingua, per chi deve TROVARE questo
            // glifo. `sidebar.spec.ts` lo cercava per `aria-label`, cioe' su una
            // frase tradotta: quella riga congelava il testo, perche' riscriverlo
            // faceva rosso — e infatti sta nella tabella dei letterali bloccati in
            // tests/e2e/CONVENTIONS.md. L'etichetta resta, ed e' giusto che resti:
            // serve a chi usa uno screen reader. Ma non e' un identificatore.
            data-elsewhere="true"
          >
            <AppWindow size={12} />
          </span>
        )}
        <ServerSign services={servers} onFill={onFill} />
      </div>
      {/* No count while the chat is in front: it is being read. */}
      <RowTail
        className={hasSecondLine ? 'self-start mt-1.5 md:mt-px coarse:mt-1.5' : ''}
        count={<NotificationBadge count={shownCount} variant={onFill ? 'onFill' : 'default'} />}
      >
        {/* The SAME shared loader the tab bar renders, in the same 16px slot —
            so the sidebar chat row and its tab can't drift in glyph, animation
            or size. Read-only on both: stopping is a command now, not a hover
            state of a status glyph. */}
        {/* Frozen: no working glyph, because a command Topics has stopped is
            not working. The words are on the second line (above). */}
        {inProgress && !swapFreeze && (
          <TopicStreamingSpinner
            topicId={topic.id}
            variant="labeled"
            lastActivity={new Date(topic.updatedAt || topic.createdAt).getTime()}
            // La durata del turno la dice già `SessionActivity` sotto al nome. Qui
            // resta il solo campanello dello STALLO — vedi `quiet`.
            quiet
            onFill={onFill}
            className="flex-shrink-0"
          />
        )}
        {/* Narrow, with questions and the number of news both on the line, the name takes the time's place: "59m ago" alone is three letters of it. */}
        {(work || !inProgress) && (
          <span className={asks && shownCount > 0 ? WIDE_ROW_ONLY : 'contents'}>
            {work ? <WorkedMinutes work={work} onFill={onFill} /> : (
              <RelativeTime
                at={topic.updatedAt}
                suffix={tr('activity.updatedAgo', { label: '{label}' })}
                className={cn('flex-shrink-0 text-mini tabular-nums', onFill ? ON_FILL_TEXT_SOFT : 'text-app-text-tertiary')}
              />
            )}
          </span>
        )}
      </RowTail>

      {/* THE COMMANDS, LAST IN THE DOM AND ALWAYS AT THE SAME x.
          An empty ○ = open, one click archives (3 s to change your mind); a
          filled ◉ = archived, one click restores. No `Archive` and no
          `ArchiveRestore`: those two glyphs stay in the MENU, where they come
          with a written label instead of having to say a state on their own.

          AND WHILE A TURN IS WORKING, THE STOP COMES FIRST. Same order as the tab
          in the bar, out of the same function (`rowCommandSequence`): you stop,
          then you decide whether to archive. The command is the composer's own,
          `stopSession`, which the row already receives as `onStopStreaming`.

          `data-pending` tiene acceso il comando mentre il conto scorre: un'azione
          ancora annullabile deve restare annullabile anche se sposti il mouse. */}
      {(((onArchive || onCloseTab) && !closedAtRest) || (isStreaming && onStopStreaming)) && !topic.isGlobalOrchestrator && (
        <span
          className={`${ROW_ACTIONS} ${isStreaming && onStopStreaming && (onArchive || onCloseTab) ? 'h-9 md:h-7 w-auto' : ROW_ACTION_BOX}`}
          data-pending={pendingArchiveStatus ? 'true' : undefined}
          data-stop={isStreaming && onStopStreaming ? 'true' : undefined}
        >
          {rowCommandSequence(isStreaming && !!onStopStreaming, !!(onArchive || onCloseTab) && !closedAtRest).map((command) => command === 'stop' ? (
            <button
              key="stop"
              onClick={(e) => { e.stopPropagation(); onStopStreaming!(); }}
              className={`${ROW_ACTION_BOX} tap-expand-y flex-shrink-0 inline-flex items-center justify-center rounded-full hover:bg-black/10 dark:hover:bg-white/10 transition-colors cursor-pointer`}
              title={tr('tab.stopTurn')}
              aria-label={tr('tab.stopTurnOn', { name: topic.name })}
              data-testid="topic-row-stop"
            >
              {/* The filled square is the very sign the loader glyph used to
                  show on hover: the affordance moved, the sign did not. */}
              <span className="bg-app-text rounded-[2px]" style={{ width: 8, height: 8 }} />
            </button>
          ) : ringCommand === 'archive' && !pendingArchiveStatus ? (
            <ClosedRowArchive key="close" label={`${tr('sidebar.archiveRow')} ${topic.name}`} onArchive={toggleArchive} testId="topic-row-archive" />
          ) : (
          // Open tab → the circle closes it; closed row → archives it; archived
          // → restores it. It used to archive an OPEN chat and leave its tab
          // standing, so the row ticked «done» and the tab had to be closed a
          // second time (24/11).
          <PendingActionRing
            key="close"
            testId={ringCommand === 'close' ? 'topic-row-close' : 'topic-row-archive'}
            status={pendingArchiveStatus}
            done={archived}
            size={ROW_ACTION_GLYPH}
            boxClassName={ROW_ACTION_BOX}
            onIdleClick={ringCommand === 'close' ? onCloseTab : toggleArchive}
            onDoneClick={toggleArchive}
            idleTitle={ringCommand === 'close' ? tr('sidebar.closeTab') : tr('sidebar.archiveRow')}
            idleAriaLabel={`${ringCommand === 'close' ? tr('sidebar.closeTab') : tr('sidebar.archiveRow')} ${topic.name}`}
            pendingTitle={tr('sidebar.undoPending')}
            pendingAriaLabel={`${tr('sidebar.undoPending')} ${topic.name}`}
            doneTitle={tr('names.restore')}
            doneAriaLabel={tr('names.restoreNamed', { name: topic.name })}
          />
          ))}
        </span>
      )}
    </div>
  );
});
