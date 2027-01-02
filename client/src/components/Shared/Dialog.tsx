import { useCallback, useId, useRef, useState, type ButtonHTMLAttributes, type ReactNode, type Ref, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import { MODAL_BACKDROP, MODAL_LAYER, MODAL_PANEL, MODAL_SHEET } from '../../lib/modalStyles';
import { DIALOG_COLUMNS_H, DIALOG_MAX_H, MOBILE_SHEET_MAX_H, dialogWidthCss, type DialogWidth } from '../../lib/popoverStyles';
import { DialogLayerContext } from '../../lib/dialogLayer';
import { useExitGhost } from '../../lib/exitGhost';
import { useConfirm } from '../../hooks/confirmContext';
import { useModalDialog } from '../../hooks/useModalDialog';
import { useMobile } from '../../hooks/useMobile';
import { useSheetDrag } from '../../hooks/useSheetDrag';
import { useT } from '../../hooks/useT';
import { TextButton } from '../../ui/primitives/Button';
import type { MainKey } from '../../lib/answerKeys';
import { DialogCloseButton } from '../../ui/primitives/Dialog';
import { MainKeyHint, mainAnswerProps } from '../../ui/primitives/MainKey';
import { SheetGrabber } from './SheetGrabber';

/** A `sheet` leaves in sight, over it, what it was opened from. */
const SHEET_MAX_H = 'calc(var(--visible-h) * 0.7)';

/**
 * THE shell of every dialog (DIALOG-01): veil, card, title, scrolling body,
 * actions, close button, Escape, focus trap and return, and the phone's bottom
 * sheet. A dialog brings its content and picks a width by role; it writes none
 * of this again. `dialogShell.test.ts` refuses a dialog drawn outside it.
 *
 * Mount it to open, unmount it to close: the exit is played by a copy
 * (`lib/exitGhost`).
 */
interface DialogProps {
  title: string;
  onClose: () => void;
  children: ReactNode;
  /** A role of the one scale (`DIALOG_WIDTH`). On the phone it is a full-width sheet. */
  width?: DialogWidth;
  /** Beside the title: an icon before it, a badge or a line after it. */
  icon?: ReactNode;
  titleExtra?: ReactNode;
  /** Commands of the header, before the close button. */
  headerActions?: ReactNode;
  /** The answers, at the end of the footer. One that closes takes the `close` it is given: `unsaved` guards it. */
  footer?: ReactNode | ((close: () => void) => ReactNode);
  /** Something written that closing would lose: every way out asks first, the finger's flick too. */
  unsaved?: boolean;
  /** A question: title and text with no header bar, closed by its own answers. */
  question?: boolean;
  /** A sheet from the foot of the window at every width, as tall as its content and with no title bar: the title is its name only. The content scrolls itself. */
  sheet?: boolean;
  /** The body lays itself out (columns that scroll on their own), at a fixed height. */
  ownLayout?: boolean;
  closeLabel?: string;
  initialFocusRef?: RefObject<HTMLElement | null>;
  /** Asked from inside a popover that keeps its questions: it stays open behind. */
  insidePopover?: boolean;
  testId?: string;
}

export function Dialog({
  title,
  onClose,
  children,
  width = 'form',
  icon,
  titleExtra,
  headerActions,
  footer,
  unsaved = false,
  question = false,
  sheet = false,
  ownLayout = false,
  closeLabel,
  initialFocusRef,
  insidePopover = false,
  testId,
}: DialogProps) {
  const tr = useT();
  const { isMobile } = useMobile();
  const low = isMobile || sheet;
  const layerRef = useRef<HTMLDivElement | null>(null);
  const [layer, setLayer] = useState<HTMLElement | null>(null);
  // Stable: a new callback on every render would set the state on every render.
  const attachLayer = useCallback((el: HTMLDivElement | null) => { layerRef.current = el; setLayer(el); }, []);
  const bodyId = useId();
  const veilRef = useRef<HTMLDivElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const confirm = useConfirm();
  const close = () => {
    if (!unsaved) { onClose(); return; }
    void confirm({ title: tr('topic.unsaved.title'), body: tr('topic.unsaved.body'), confirmLabel: tr('topic.unsaved.confirm'), irreversible: true })
      .then((leave) => { if (leave) onClose(); });
  };
  useModalDialog({ onClose: close, panelRef, initialFocusRef, shelterRef: insidePopover ? layerRef : undefined });
  useSheetDrag({ enabled: low, sheetRef: panelRef, scrimRef: veilRef, onClose: close, asksFirst: unsaved });
  useExitGhost(layerRef, true, 'modal');
  const closeWord = closeLabel ?? tr('common.close');

  // On <body>: a pane has `contain: layout`, and a `fixed` element inside it is
  // held by the pane instead of covering the window.
  return createPortal(
    <div
      ref={attachLayer}
      data-dialog-layer=""
      className={`fixed inset-x-0 top-(--visible-top) bottom-(--visible-bottom) ${MODAL_LAYER} flex justify-center ${low ? 'items-end' : 'items-center p-4'}`}
      // A portal still bubbles through React to the row that opened it.
      onClick={(e) => e.stopPropagation()}
    >
      <div ref={veilRef} className={MODAL_BACKDROP} onClick={close} aria-hidden="true" />
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-label={title}
        // The focus of a question starts on the card: its text is read with its title.
        aria-describedby={question ? bodyId : undefined}
        tabIndex={-1}
        data-testid={testId}
        className={`relative flex min-h-0 flex-col outline-none ${low ? `w-full ${MODAL_SHEET}` : `max-h-full ${MODAL_PANEL}`}`}
        style={low
          ? { maxWidth: isMobile ? undefined : dialogWidthCss(width), maxHeight: sheet ? SHEET_MAX_H : MOBILE_SHEET_MAX_H, height: ownLayout ? MOBILE_SHEET_MAX_H : undefined, paddingBottom: 'var(--sab)' }
          : { width: dialogWidthCss(width), height: ownLayout ? DIALOG_COLUMNS_H : undefined, maxHeight: DIALOG_MAX_H }}
      >
        {sheet
          // No title bar, so no close button there: the grabber is one, for who cannot drag it.
          ? <TextButton tone="quiet" aria-label={closeWord} onClick={close} className="flex shrink-0 justify-center pt-2"><SheetGrabber /></TextButton>
          : isMobile && <div className="shrink-0 pt-2"><SheetGrabber /></div>}
        <DialogLayerContext.Provider value={layer}>
          {sheet ? null : question ? (
            <h2 className="shrink-0 px-5 pt-5 text-title font-semibold text-app-text-heading">{title}</h2>
          ) : (
            <header className="flex min-h-12 shrink-0 items-center gap-2 border-b border-app-border py-2 pl-5 pr-3">
              {icon}
              <h2 className="min-w-0 truncate text-title font-semibold text-app-text-heading">{title}</h2>
              {titleExtra}
              <div className="ml-auto flex shrink-0 items-center gap-1">
                {headerActions}
                <DialogCloseButton label={closeWord} title={closeWord} onClick={close} />
              </div>
            </header>
          )}
          {ownLayout || sheet ? children : (
            <div id={bodyId} className={`min-h-0 flex-1 overflow-y-auto overscroll-contain px-5 ${question ? 'pb-1 pt-2 text-compact leading-4 text-app-text-body' : 'py-4'}`}>
              {children}
            </div>
          )}
          {footer && (
            <footer className={`flex shrink-0 items-center justify-end gap-2 px-5 py-3 ${question ? '' : 'border-t border-app-border'}`}>
              {typeof footer === 'function' ? footer(close) : footer}
            </footer>
          )}
        </DialogLayerContext.Provider>
      </div>
    </div>,
    document.body,
  );
}

const TONE = {
  quiet: 'border border-app-border text-app-text-body enabled:hover:bg-app-hover',
  primary: 'bg-primary text-white enabled:hover:bg-primary-hover',
  danger: 'bg-red-600 text-white enabled:hover:bg-red-700',
} as const;

/** One of the answers in a dialog's footer. The main one says with which key it is given (`mainKey`). */
export function DialogButton({ tone = 'quiet', mainKey, ref, className = '', children, ...rest }: ButtonHTMLAttributes<HTMLButtonElement> & {
  tone?: keyof typeof TONE;
  mainKey?: MainKey;
  ref?: Ref<HTMLButtonElement>;
}) {
  return (
    <button
      ref={ref}
      type="button"
      className={`inline-flex min-h-8 coarse:min-h-11 items-center justify-center gap-2 rounded-md px-3.5 text-prose transition-colors disabled:opacity-40 ${TONE[tone]} ${className}`}
      {...(mainKey && mainAnswerProps(mainKey))}
      {...rest}
    >
      {children}
      {mainKey && <MainKeyHint mainKey={mainKey} fill={tone !== 'quiet'} />}
    </button>
  );
}
