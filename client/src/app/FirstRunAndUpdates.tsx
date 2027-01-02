import { Suspense, useEffect, useState, type ComponentType, type Dispatch, type SetStateAction } from 'react';
import { HomePanelHost } from '../components/Settings/HomePanelHost';
import { DevBundleToast } from '../components/DevBundleToast';
import { ReloadedFlash } from '../components/ReloadedFlash';
import { ToastOutlet } from '../components/Shared/Toast';
import { LateNotice } from '../components/System/LateNotice';
import type { VoiceLoopProps } from '../hooks/useVoiceLoop';
import { keepKeyFrames } from '../lib/personKeyFrames';
import { ChangelogModal, FirstRunHost, PersonKeyNotice, UpdaterToast, VoiceLoop } from './lazyHosts';

interface FirstRunAndUpdatesProps {
  /** The DEV-only pane-store overlay, once loaded. */
  DevOverlay: ComponentType | null;
  /** Announces a task reaching review out loud and listens for the answer. */
  voice: VoiceLoopProps;
  showChangelogFromMenu: string | null;
  setShowChangelogFromMenu: Dispatch<SetStateAction<string | null>>;
}

/** The first-run screen, the update and reload prompts, and the root toast outlet. */
export function FirstRunAndUpdates({
  DevOverlay, showChangelogFromMenu, setShowChangelogFromMenu, voice,
}: FirstRunAndUpdatesProps) {
  // The notice of the key loads after the first drawing: what the server says meanwhile is kept for it.
  const [early] = useState(keepKeyFrames);
  useEffect(() => early.listen(), [early]);
  return (
    <>
      {/* The one host of the forms that live where they are used: providers,
          tools, calendar (SETHOME-01). */}
      <HomePanelHost />
      <LateNotice><FirstRunHost /></LateNotice>

      {import.meta.env.DEV && DevOverlay && <DevOverlay />}

      {/* Phase E · UpdaterToast (rendered at root, listens to electron-updater) */}
      <LateNotice><UpdaterToast /></LateNotice>
      {/* In-page bundle refresh prompt (dev rebuilds + stale-chunk 404s),
          the manual-reload replacement for the old silent auto-reload. */}
      <DevBundleToast />
      {/* The person's signing key: the alarm, the offer to register it, the request to approve on the phone. */}
      <LateNotice><PersonKeyNotice takeEarly={early.take} /></LateNotice>
      {/* Off, nothing of the voice is downloaded. */}
      {voice.mode !== 'off' && <LateNotice><VoiceLoop {...voice} /></LateNotice>}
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
