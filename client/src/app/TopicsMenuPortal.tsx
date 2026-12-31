import { Suspense, type Dispatch, type SetStateAction } from 'react';
import { createPortal } from 'react-dom';
import { ConfirmInsidePopoverContext } from '../hooks/confirmInsidePopover';
import type { useMenuPreferences } from '../hooks/useUserMenuHost';
import { SheetGrabber } from '../components/Shared/SheetGrabber';
import { MobileUserMenu } from '../components/Sidebar/mobileUserMenuLazy';
import { MOBILE_SHEET_MAX_H, POPOVER_SURFACE, POPOVER_MARGIN, POPOVER_SHEET, Z_POPOVER, Z_POPOVER_SCRIM, menuWidthCss } from '../lib/popoverStyles';
import { LevelFrame } from '../components/Shared/LevelFrame';
import type { TopicsMenuState } from './useTopicsMenu';

interface TopicsMenuPortalProps {
  isMobile: boolean;
  topicsMenu: TopicsMenuState;
  menuPreferences: ReturnType<typeof useMenuPreferences>;
  setShowChangelogFromMenu: Dispatch<SetStateAction<string | null>>;
}

/** The «Topics» title menu, portaled to the body to escape the sidebar's overflow. */
export function TopicsMenuPortal({
  isMobile, topicsMenu, menuPreferences, setShowChangelogFromMenu,
}: TopicsMenuPortalProps) {
  const {
    showTopicsMenu, setShowTopicsMenu,
    topicsDropdownRef, topicsScrimRef, topicsMenuPos, topicsMenuRequest,
  } = topicsMenu;
  return (
    <>
      {/* Portal dropdowns (rendered outside sidebar to escape overflow-hidden) */}
      {showTopicsMenu && createPortal(
        <>
        {/* The bottom sheet's scrim, as in `Menu`: under 768px this menu is no
            longer a card hung from the title but a sheet, and a sheet without a
            scrim stands on its edge alone (measured elsewhere: 1.04:1 in light
            theme). */}
        {isMobile && (
          <div ref={topicsScrimRef} className="fixed inset-0 bg-scrim modal-backdrop-enter" style={{ zIndex: Z_POPOVER_SCRIM }} onClick={() => setShowTopicsMenu(false)} />
        )}
        <div
          ref={topicsDropdownRef}
          data-testid="sidebar-topics-menu-panel"
          // Height cap + scroll, and a left clamp. This menu opened at
          // `trigger.bottom + 4` with NO bound of any kind: it has ~12 rows and
          // simply ran off the bottom on a short window, with the overflowing
          // rows unreachable. Capping to the space actually below the trigger
          // (and clamping the left edge to the shared POPOVER_MARGIN) keeps
          // every row reachable without a measure-then-place pass.
          className={
            isMobile
              // BOTTOM SHEET, and the entries go down into the band instead of
              // leaving it empty: it is the same law as the status bar,
              // `max(sab − 12, 8)`, not an `env()` stuck underneath, which
              // would leave a dead strip a third of a row high.
              // Under 768px this is THE phone's menu: the account lives here too,
              // so it must reach the thumb.
              ? `fixed bottom-(--visible-bottom) left-0 right-0 ${POPOVER_SHEET} overflow-y-auto overscroll-contain`
              : `${POPOVER_SURFACE} overflow-y-auto overscroll-contain`
          }
          style={
            isMobile
              ? {
                  zIndex: Z_POPOVER,
                  paddingBottom: 'max(calc(var(--sab) - 12px), 8px)',
                  maxHeight: MOBILE_SHEET_MAX_H,
                }
              : {
                  position: 'fixed',
                  width: menuWidthCss('list'),
                  top: topicsMenuPos.top,
                  left: Math.max(POPOVER_MARGIN, topicsMenuPos.left),
                  maxHeight: `calc(100vh - ${topicsMenuPos.top + POPOVER_MARGIN}px)`,
                  zIndex: Z_POPOVER,
                }
          }
        >
          {isMobile && <SheetGrabber />}
          {/* A question asked in here (a form's «remove?», «sign out?») is part
              of the menu: the dialog leaves it open (`useConfirm`). */}
          <ConfirmInsidePopoverContext.Provider value={true}>
          <LevelFrame width="list">
          {/* The same body as the desktop card's menu (USERMENU-09). */}
          <Suspense fallback={null}>
            <MobileUserMenu
              key={topicsMenuRequest.n}
              preferences={menuPreferences}
              openLevel={topicsMenuRequest.level}
              onClose={() => setShowTopicsMenu(false)}
              onOpenChangelog={setShowChangelogFromMenu}
            />
          </Suspense>
          </LevelFrame>
          </ConfirmInsidePopoverContext.Provider>
        </div>
        </>,
        document.body
      )}
    </>
  );
}
