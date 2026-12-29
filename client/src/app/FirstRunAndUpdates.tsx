import { Suspense, type ComponentType, type Dispatch, type SetStateAction } from 'react';
import { HomePanelHost } from '../components/Settings/HomePanelHost';
import { DevBundleToast } from '../components/DevBundleToast';
import { PersonKeyNotice } from '../components/PersonKeyNotice';
import { ReloadedFlash } from '../components/ReloadedFlash';
import { ToastOutlet } from '../components/Shared/Toast';
import { LateNotice } from '../components/System/LateNotice';
import { ChangelogModal, FirstRunHost, UpdaterToast } from './lazyHosts';

interface FirstRunAndUpdatesProps {
  /** The DEV-only pane-store overlay, once loaded. */
  DevOverlay: ComponentType | null;
  showChangelogFromMenu: string | null;
  setShowChangelogFromMenu: Dispatch<SetStateAction<string | null>>;
}

/** The first-run screen, the update and reload prompts, and the root toast outlet. */
export function FirstRunAndUpdates({
  DevOverlay, showChangelogFromMenu, setShowChangelogFromMenu,
}: FirstRunAndUpdatesProps) {
  return (
    <>
      {/* The one host of the forms that live where they are used: providers,
          tools, calendar (SETHOME-01). */}
      <HomePanelHost />
      <Suspense fallback={null}><FirstRunHost /></Suspense>

      {import.meta.env.DEV && DevOverlay && <DevOverlay />}

      {/* Phase E · UpdaterToast (rendered at root, listens to electron-updater) */}
      <LateNotice><UpdaterToast /></LateNotice>
      {/* In-page bundle refresh prompt (dev rebuilds + stale-chunk 404s),
          the manual-reload replacement for the old silent auto-reload. */}
      <DevBundleToast />
      {/* The person's signing key: the alarm, the offer to register it, the request to approve on the phone. */}
      <PersonKeyNotice />
      {/* «Reloaded» ACK after a user-requested reload: a reload that redraws
          the same screen, without a word, reads as «it is broken». */}
      <ReloadedFlash />

      {/* Root-level fallback outlet for global notifications (e.g. agent
          completion). When a scoped outlet (ProjectWindow's) is mounted,
          this one stays hidden to avoid double-rendering, the scoped
          outlet wins and toasts appear inside the project pane. */}
      <ToastOutlet fixed fallback />

      {/* The changelog, opened from the phone menu's «Version» entry.
          Same modal as the desktop: on the Mac it is reached from the number in
          the status bar, which under 768px no longer exists. */}
      {showChangelogFromMenu !== null && (
        <Suspense fallback={null}>
          <ChangelogModal currentVersion={showChangelogFromMenu} onClose={() => setShowChangelogFromMenu(null)} />
        </Suspense>
      )}
    </>
  );
}
