/**
 * The «+»: one press and there is a new tab with the field in it
 * (NEWTAB-ARC-06). It had a menu of its own, a second list of what can be
 * created beside the one of the field; now the list is only there.
 */
import type { CSSProperties } from 'react';
import { Plus, SquarePen } from 'lucide-react';
import { BAR_GLYPH, BAR_LABEL_TOP, GLYPH_KBD_PADDING, RAISED_CONTROL, ROW_ACTION_BOX, TAB_BUTTON, TAB_BUTTON_SQUARE, tabButton } from '../../lib/selectionStyles';
import { NO_DRAG_REGION } from '../../lib/shell/dragRegion';
import { useLongPress } from '../../hooks/useLongPress';
import { useMobile } from '../../hooks/useMobile';
import { useT } from '../../hooks/useT';

const TRIGGER_CLASS_PILL =
  `${ROW_ACTION_BOX} edge-lit flex items-center justify-center rounded-lg ${RAISED_CONTROL} text-app-text transition-colors`;


export function NewTabButton({ onNewTab, onNewChat, triggerTitle, triggerVariant = 'pill', triggerKbd, noElectronDrag }: {
  onNewTab: () => void;
  /** The phone's pencil: the press opens a chat at once, the hold the field. */
  onNewChat?: () => void;
  triggerTitle?: string;
  /** Its box, after its neighbours: the tab strip, the header, the phone's bar, the title row. */
  triggerVariant?: 'pill' | 'header' | 'bar' | 'tab';
  triggerKbd?: string;
  /** Inside the window's drag region a press must not drag the window. */
  noElectronDrag?: boolean;
}) {
  const tr = useT();
  const { isMobile, isTouch } = useMobile();
  const hold = useLongPress(onNewTab, { enabled: !!onNewChat && isTouch });
  const title = triggerTitle ?? tr(onNewChat ? 'sidebar.pencilDoorTitle' : 'newTab.title');
  const triggerBase =
    triggerVariant === 'bar'
      ? `edge-lit relative flex flex-1 min-w-0 h-full items-center justify-center rounded-xl px-1 ${RAISED_CONTROL} text-app-text transition-colors`
      : triggerVariant === 'header'
      ? `${TAB_BUTTON} ${isMobile ? TAB_BUTTON_SQUARE : ''} gap-1.5 ${tabButton(false)}`
      : triggerVariant === 'tab'
      ? `${TAB_BUTTON} ${TAB_BUTTON_SQUARE} edge-lit ${RAISED_CONTROL} text-app-text`
      : TRIGGER_CLASS_PILL;
  const style: CSSProperties | undefined = noElectronDrag ? ({ WebkitAppRegion: 'no-drag' } as CSSProperties) : undefined;
  return (
    <button
      type="button"
      onClick={(e) => {
        e.stopPropagation();
        if (onNewChat && hold.consumeClick()) return;
        (onNewChat ?? onNewTab)();
      }}
      {...(onNewChat ? hold.handlers : null)}
      onContextMenu={onNewChat ? (e) => { e.preventDefault(); onNewTab(); } : undefined}
      data-pressing={hold.pressed || undefined}
      className={`${triggerBase} ${onNewChat ? 'select-none' : ''} ${noElectronDrag ? 'app-no-drag' : ''}`}
      style={triggerVariant === 'header' && !isMobile ? { ...GLYPH_KBD_PADDING, ...style } : style}
      {...(noElectronDrag ? NO_DRAG_REGION : {})}
      title={title}
      aria-label={title}
      data-testid="new-tab-button"
    >
      {triggerVariant === 'bar' ? (
        <>
          <SquarePen {...BAR_GLYPH} aria-hidden="true" />
          <span className="pointer-events-none absolute inset-x-0 text-center text-mini font-medium leading-none" style={{ top: BAR_LABEL_TOP }}>{tr('sidebar.pencilDoor')}</span>
        </>
      ) : (
        <>
          <Plus size={isMobile ? 20 : 16} aria-hidden="true" />
          {triggerKbd && !isMobile && <kbd className="kbd kbd-hint flex-shrink-0 hidden md:inline" aria-hidden="true">{triggerKbd}</kbd>}
        </>
      )}
    </button>
  );
}
