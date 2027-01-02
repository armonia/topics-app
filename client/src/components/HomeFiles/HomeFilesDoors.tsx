/**
 * The page when there is no list to show: opened from another device, before the
 * person has said yes, or with a permission of the system in between.
 */
import { useState, type ReactNode } from 'react';
import { ExternalLink, FolderOpen, HardDrive, House, LockKeyhole } from 'lucide-react';
import { useT } from '../../hooks/useT';
import { Button } from '../../ui/primitives/Button';
import { Spinner } from '../Shared/Spinner';
import { codeOf, homeFilesApi } from '../../lib/homeFiles';

const MAC = /mac/i.test(navigator.platform);

function Door({ children, testId }: { children: ReactNode; testId: string }) {
  return (
    <div data-testid={testId} className="flex h-full min-w-0 flex-1 items-center justify-center overflow-y-auto bg-surface p-4">
      <div className="w-full max-w-115 rounded-lg border border-app-border bg-surface-elevated p-6 max-sm:p-5">{children}</div>
    </div>
  );
}

const TITLE = 'text-headline font-semibold leading-tight text-app-text text-balance';
const BODY = 'mt-2 text-prose leading-relaxed text-app-text-secondary';

export function ElsewhereCard() {
  const tr = useT();
  return (
    <Door testId="home-files-elsewhere">
      <HardDrive size={26} className="mb-3 text-app-text-tertiary" aria-hidden="true" />
      <h1 className={TITLE}>{tr('homeFiles.elsewhere.title')}</h1>
      <p className={BODY}>{tr('homeFiles.elsewhere.body')}</p>
      <Button variant="primary" size="lg" icon={FolderOpen} className="mt-5" onClick={() => window.dispatchEvent(new CustomEvent('topics:open-project-picker'))}>{tr('homeFiles.elsewhere.action')}</Button>
    </Door>
  );
}

export function ConsentCard() {
  const tr = useT();
  const [state, setState] = useState<'asking' | 'waiting' | 'refused' | 'failed'>('asking');
  const agree = () => {
    setState('waiting');
    // Not signed: the person closed the request, or the key of this computer is not registered yet (the shell offers it by itself).
    homeFilesApi.unlock().catch((error: unknown) => setState(codeOf(error) === 'person_only' ? 'refused' : 'failed'));
  };
  return (
    <Door testId="home-files-consent">
      <h1 className={TITLE}>{tr('homeFiles.consent.title')}</h1>
      <p className={BODY}>{tr('homeFiles.consent.body')}</p>
      <ul className="mt-5 divide-y divide-app-border-light rounded-lg border border-app-border">
        {([[House, 'homeFiles.consent.home', 'homeFiles.consent.homeHint'], [LockKeyhole, 'homeFiles.consent.keys', 'homeFiles.consent.keysHint']] as const).map(([Icon, title, hint]) => (
          <li key={title} className="flex gap-3 px-3.5 py-3">
            <Icon size={16} className="mt-0.5 shrink-0 text-app-text-secondary" aria-hidden="true" />
            <div className="min-w-0">
              <p className="text-prose font-medium text-app-text">{tr(title)}</p>
              <p className="text-compact text-app-text-secondary">{tr(hint)}</p>
            </div>
          </li>
        ))}
      </ul>
      <div className="mt-5 flex items-center justify-end gap-3">
        <p role="status" className="min-w-0 flex-1 text-compact text-app-text-secondary">
          {state === 'refused' ? tr('homeFiles.consent.refused') : state === 'failed' ? tr('homeFiles.error.failed') : state === 'waiting' ? tr(MAC ? 'homeFiles.consent.waitingMac' : 'homeFiles.consent.waiting') : ''}
        </p>
        <Button variant="primary" size="lg" testId="home-files-agree" onClick={state === 'waiting' ? undefined : agree}>{tr('homeFiles.consent.agree')}</Button>
      </div>
      <p className="mt-4 text-compact text-app-text-tertiary">{tr(MAC ? 'homeFiles.consent.noteMac' : 'homeFiles.consent.note')}</p>
    </Door>
  );
}

export function PermissionCard({ waiting, panel, name, onRetry }: { waiting: boolean; panel?: string; name: string; onRetry: () => void }) {
  const tr = useT();
  return (
    <Door testId="home-files-permission">
      <h1 className={TITLE}>{tr(waiting ? 'homeFiles.permission.waiting' : 'homeFiles.permission.title', { name })}</h1>
      <p className={BODY}>{tr(waiting ? 'homeFiles.permission.waitingBody' : panel === 'files' ? 'homeFiles.permission.files' : 'homeFiles.permission.disk')}</p>
      <div className="mt-5 flex items-center justify-end gap-2">
        {waiting ? <Spinner size="sm" /> : (
          <>
            <Button variant="outline" onClick={onRetry}>{tr('homeFiles.retry')}</Button>
            <Button variant="primary" icon={ExternalLink} testId="home-files-panel" onClick={() => { void homeFilesApi.permissionPanel(panel ?? 'disk').catch(() => {}); }}>{tr('homeFiles.permission.open')}</Button>
          </>
        )}
      </div>
    </Door>
  );
}
