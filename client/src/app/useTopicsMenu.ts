import { useState, useRef, useEffect, useCallback } from 'react';
import { useUserMenuRequest } from '../hooks/useUserMenuHost';
import { prefetchTopicsMenuItems } from '../components/Sidebar/topicsMenuItemsLazy';
import { useSheetDrag } from '../hooks/useSheetDrag';
import { useDismissable } from '../hooks/useDismissable';
import { useExitGhost } from '../lib/exitGhost';

/**
 * State, refs and effects of the «Topics» title menu: the dropdown on the
 * desktop, the sheet on the phone (where it IS the user menu).
 */
export function useTopicsMenu(isMobile: boolean) {
  const [showTopicsMenu, setShowTopicsMenu] = useState(false);
  const topicsMenuRef = useRef<HTMLDivElement>(null);
  const topicsDropdownRef = useRef<HTMLDivElement>(null);
  const topicsScrimRef = useRef<HTMLDivElement>(null);
  const [topicsMenuPos, setTopicsMenuPos] = useState<{ top: number; left: number }>({ top: 0, left: 0 });

  // Under 768px this menu is a bottom sheet, and a sheet is pushed down
  // with the finger (hooks/useSheetDrag). It does not apply to the desktop card.
  useSheetDrag({
    enabled: showTopicsMenu && isMobile,
    sheetRef: topicsDropdownRef,
    scrimRef: topicsScrimRef,
    onClose: () => { setShowTopicsMenu(false); },
  });

  // Close topics menu on outside click or Escape (canonical useDismissable
  // contract: capture-phase pointer/touch + Escape). Trigger wrapper + dropdown
  // panel both count as "inside". restoreFocus off to preserve prior behaviour.
  useDismissable({
    open: showTopicsMenu,
    onClose: () => { setShowTopicsMenu(false); },
    refs: [topicsMenuRef, topicsDropdownRef],
    restoreFocus: false,
  });
  // The sheet slides back down and its scrim fades with it (lib/exitGhost),
  // as every `Menu` sheet does, instead of both vanishing in one frame.
  useExitGhost(topicsDropdownRef, showTopicsMenu, isMobile ? 'sheet' : 'popover');
  useExitGhost(topicsScrimRef, showTopicsMenu && isMobile, 'modal');

  // On the phone the title menu IS the user menu: it answers `openUserMenu`.
  const openTopicsMenu = useCallback(() => setShowTopicsMenu(true), []);
  const [topicsMenuRequest, resetTopicsMenuRequest] = useUserMenuRequest(isMobile, openTopicsMenu);
  // The phone's title menu rows are a lazy chunk, warmed once the phone layout is up.
  useEffect(() => {
    if (!isMobile) return;
    const timer = setTimeout(prefetchTopicsMenuItems, 0);
    return () => clearTimeout(timer);
  }, [isMobile]);
  return {
    showTopicsMenu, setShowTopicsMenu,
    topicsMenuRef, topicsDropdownRef, topicsScrimRef,
    topicsMenuPos, setTopicsMenuPos,
    topicsMenuRequest, resetTopicsMenuRequest,
  };
}

export type TopicsMenuState = ReturnType<typeof useTopicsMenu>;
