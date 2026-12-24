/**
 * Hands the app's own doors (create a chat, open a project, the strip) to the
 * new tab. The work itself is `lib/newTabLauncher`, which travels with the
 * new-tab page: nothing of it weighs on the first paint.
 */
import { useEffect } from 'react';
import { provideNewTabDeps, type NewTabDeps } from '../lib/newTabLaunch';
import { useToast } from '../components/Shared/Toast';
import { useClaudeSkipPermissions } from './useClaudePrefs';
import { useRefMirror } from './useRefMirror';
import { useT } from './useT';

export function useNewTabLauncher(deps: Omit<NewTabDeps, 'toast' | 'tr' | 'skipPermissions'>): void {
  const toast = useToast();
  const tr = useT();
  const [skipPermissions] = useClaudeSkipPermissions();
  const latest = useRefMirror({ ...deps, toast, tr, skipPermissions });
  useEffect(() => {
    provideNewTabDeps(() => latest.current);
    return () => provideNewTabDeps(null);
  }, [latest]);
}
