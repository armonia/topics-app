/**
 * THE FRAME OF A FORM that lives where it is used and is drawn by
 * `Settings/HomePanelHost` (SETHOME-01), written once:
 *
 *  · A FIXED HEADER and a body that scrolls under the menus' height cap, so a
 *    long page (AI providers) stays on the screen and the name of where you are
 *    in sight. On the phone it is a sheet: the header sticks to its top.
 *  · THE KEYS BELONG TO THE FIELD: Escape closes only this panel, and Tab
 *    cycles inside it instead of leaving for the page behind.
 */
import { Suspense, useContext, useRef, type ReactNode } from 'react';
import { ChevronLeft, X } from 'lucide-react';
import { ErrorBoundary } from '../Shared/ErrorBoundary';
import { useCloseLevel } from '../Shared/levelClose';
import { LevelInsideContext } from '../Shared/levelFrameContext';
import { useMobile } from '@/hooks/useMobile';
import { focusableWithin } from '@/hooks/useModalDialog';
import { stepFocus } from './stepFocus';
import { useT } from '@/hooks/useT';

export type Glyph = React.ComponentType<{ size?: number; className?: string }>;

export function FormPanelFrame({ icon: Icon, label, testId, maxHeight, children }: {
  icon: Glyph;
  label: string;
  /** The frame is `${testId}-form`, its close button `${testId}-close`. */
  testId: string;
  /** A tighter cap than the menu's, in px: the room beside an anchor. */
  maxHeight?: number;
  /** The form, usually a `lazy` component. */
  children: ReactNode;
}) {
  const tr = useT();
  // The level's own close inside a `SubmenuItem`, the panel's inside the host.
  const close = useCloseLevel();
  const { isMobile } = useMobile();
  // In place of its host's rows the way out is the way back: same button, on the left.
  const inside = useContext(LevelInsideContext);
  const frame = useRef<HTMLDivElement>(null);

  // TAB STAYS IN THE FORM, AND STEPS THROUGH EVERY CONTROL. The level is
  // portalled to <body>, so the browser's own Tab order leaves it for the end
  // of the page, which is behind the menu and invisible. And WebKit's own Tab
  // (Safari, the WKWebView the app ships in) skips buttons unless the person
  // turned on «Press Tab to highlight each item»: from the last field it went
  // straight out to <body>, over the buttons beside it. So every Tab is walked
  // here, over the same list a dialog traps (`focusableWithin`).
  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.key !== 'Tab') return;
    const el = frame.current;
    if (!el) return;
    const items = focusableWithin(el);
    if (items.length === 0) return;
    const raw = document.activeElement as HTMLElement | null;
    e.preventDefault();
    stepFocus(items, raw && el.contains(raw) ? raw : null, e.shiftKey).focus();
  };

  const closeLabel = inside ? tr('menu.level.back', { name: label }) : tr('userMenu.level.close', { nome: label });
  const closeButton = (
    <button
      type="button"
      data-roving-skip=""
      data-testid={`${testId}-close`}
      onClick={close}
      aria-label={closeLabel}
      title={closeLabel}
      className="flex h-6 w-6 flex-shrink-0 items-center justify-center rounded text-app-text-tertiary hover:bg-app-hover hover:text-app-text coarse:h-11 coarse:w-11"
    >
      {inside ? <ChevronLeft size={14} /> : <X size={14} />}
    </button>
  );

  return (
    <div
      ref={frame}
      data-testid={`${testId}-form`}
      data-form-frame=""
      // Focusable but not a Tab stop: a panel that opens with the focus on its
      // frame has its first Tab walked by `onKeyDown` above. Focused on the
      // menu's container instead, the keydown never reached this handler and
      // WebKit's own Tab left the panel on the first press.
      tabIndex={-1}
      onKeyDown={onKeyDown}
      // The cap of the menu itself (`ProfileMenu`). On the phone the sheet
      // already caps and scrolls, and the header sticks instead.
      className={`flex flex-col outline-none ${isMobile ? '' : 'max-h-[min(70vh,560px)]'}`}
      style={!isMobile && maxHeight !== undefined ? { maxHeight } : undefined}
    >
      <div
        className={`flex flex-shrink-0 items-center gap-2 border-b border-app-border ${inside ? 'pl-1 pr-3' : 'pl-3 pr-1'} ${isMobile ? 'sticky top-0 z-10 min-h-11' : 'py-1'}`}
        style={isMobile ? { backgroundColor: 'var(--popover-bg, var(--bg-surface))' } : undefined}
      >
        {inside ? closeButton : <Icon size={14} className="flex-shrink-0 text-app-text-tertiary" />}
        <span className="min-w-0 flex-1 truncate text-compact font-semibold text-app-text">{label}</span>
        {!inside && closeButton}
      </div>
      <div className={`min-h-0 flex-1 px-3 py-3 ${isMobile ? '' : 'overflow-y-auto overscroll-contain'}`}>
        {/* A FORM THAT BREAKS TAKES ITS FRAME, NOT THE MENU: the same net the
            Settings window had (a device with no `id` once blew up a whole
            page), now around each form. */}
        <ErrorBoundary fallbackMessageKey="crash.settings">
          <Suspense fallback={<div className="h-24" />}>{children}</Suspense>
        </ErrorBoundary>
      </div>
    </div>
  );
}
