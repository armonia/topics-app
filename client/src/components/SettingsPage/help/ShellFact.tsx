/**
 * The installed app's own version, when it is not the one on screen. The two are
 * different numbers on a machine that receives the interface by itself, and an
 * update replaces the installed app: without this line the update notice reads
 * as a mistake to whoever looks at the bigger number.
 */
import '../../../lib/i18n-settings-parts-words';
import '../../../lib/i18n-settings-words';
import { useT } from '../../../hooks/useT';
import { PreferenceRow } from '../../Sidebar/PreferenceRow';
import { shellGap } from '../../Sidebar/shellGap';

export function ShellFact({ version, shellVersion, desktop }: { version: string; shellVersion?: string; desktop: boolean }) {
  const tr = useT();
  const gap = shellGap(version, shellVersion, { desktop });
  if (!gap) return null;
  return (
    <PreferenceRow label={tr('version.nativeApp')} hint={tr('statusBar.shellGapTitle', { client: gap.client, shell: gap.shell })} testId="settings-version-shell">
      <span className="text-right text-compact tabular-nums text-app-text-secondary">v{gap.shell}</span>
    </PreferenceRow>
  );
}
