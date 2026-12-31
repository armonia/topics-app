/** The first lines of this version's changes, and the door to the whole history. */
import { lazy, Suspense, useEffect, useState } from 'react';
import { Sparkles } from 'lucide-react';
import { useLocale, useT } from '../../../hooks/useT';
import { apiFetch } from '../../../lib/shell/net';
import { Button } from '../../../ui/primitives/Button';
import { SettingGroup } from '../../../ui/settings/SettingList';
import { useChangelog } from '../../changelogData';
import { GroupNote, GroupNotRead } from '../GroupNote';

const ChangelogModal = lazy(async () => {
  const { ChangelogModal: Body } = await import('../../ChangelogModal');
  return { default: Body };
});

declare const __APP_VERSION__: string;

/** How many lines the page shows; the rest is in the window. */
const SHOWN = 3;

export function WhatsNew() {
  const tr = useT();
  const locale = useLocale();
  const { versions, failed, reread } = useChangelog();
  const [open, setOpen] = useState(false);
  const [running, setRunning] = useState(typeof __APP_VERSION__ !== 'undefined' ? __APP_VERSION__ : '');
  // The server re-reads the version file, so it is the truth right after a release.
  useEffect(() => {
    let alive = true;
    void apiFetch('/api/version', { cache: 'no-store' })
      .then((r) => (r.ok ? r.json() : null))
      .then((d: { version?: string } | null) => { if (alive && d?.version) setRunning(d.version); })
      .catch(() => {});
    return () => { alive = false; };
  }, []);

  const mine = versions?.find((v) => v.version === running);
  const shown = mine ?? versions?.[0];
  const lines = shown ? [...shown.sections.new, ...shown.sections.fixes, ...shown.sections.perf].slice(0, SHOWN) : [];
  return (
    <SettingGroup
      title={tr(versions && !mine ? 'settingsHelp.latestNews' : 'settingsHelp.news')}
      actions={<Button variant="ghost" className="coarse:h-11" label={tr('settingsHelp.allNews')} testId="settings-changelog-all" onClick={() => setOpen(true)}>{tr('settingsHelp.all')}</Button>}
    >
      {!versions ? <GroupNotRead state={failed ? 'failed' : 'reading'} reread={reread} testId="settings-changelog" />
        : lines.length === 0 ? <GroupNote testId="settings-changelog-empty">{tr('settingsHelp.noNews')}</GroupNote>
        : lines.map((entry, i) => (
          <p key={i} data-testid="settings-changelog-line" className="flex gap-3 px-3.5 py-2.5 text-prose text-app-text wrap-anywhere">
            <Sparkles size={14} aria-hidden="true" className="mt-0.5 flex-none text-app-text-muted" />
            <span className="min-w-0">{(locale === 'en' && entry.en) || entry.it}</span>
          </p>
        ))}
      {open && <Suspense fallback={null}><ChangelogModal currentVersion={running} onClose={() => setOpen(false)} /></Suspense>}
    </SettingGroup>
  );
}
