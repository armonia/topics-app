/**
 * REMOVED FOLDERS (WORKTREE-09): what is in Topics' own Trash, and the button
 * that puts a folder back. Where the system has a Trash and nothing is in ours,
 * there is no section. No confirmation: taking a folder back loses nothing. A
 * folder that waits for a person can also be deleted for good, and then the
 * question names the files: when they cannot be read, nothing is asked.
 */
import '../../../lib/i18n-settings-words';
import { useState } from 'react';
import { ArchiveRestore, Folder, Trash2 } from 'lucide-react';
import { useConfirm } from '../../../hooks/useConfirm';
import { useActiveLocale, useT } from '../../../hooks/useT';
import { apiErrorCode } from '../../../lib/apiBase';
import { removedFoldersApi } from '../../../lib/apiRemovedFolders';
import { DANGER_TEXT } from '../../../lib/popoverStyles';
import { Button } from '../../../ui/primitives/Button';
import { formatSize } from '../../Browser/downloadsModel';
import { NotRead } from '../../Shared/NotRead';
import { Spinner } from '../../Shared/Spinner';
import { EntryRow, TOUCH } from '../EntryRow';
import { SettingSpot } from '../SettingSpot';
import { useNow } from '../useNow';
import { useRead } from '../useRead';
import type { RemovedFolder, RemovedFolderInside, RestoredFolder } from '../../../../../shared/removed-folders';
import { folderFate, folderWords, insideWords, removedFoldersShown, removedWhen, withoutId } from './removedFoldersModel';

/** What happened to a row since the list was read. */
type Taken = { busy: 'restore' | 'delete' } | { back: RestoredFolder } | { deleted: true } | { refused: string; reason: string };

export function RemovedFolders() {
  const tr = useT();
  const { data, state, reread } = useRead(removedFoldersApi.list);
  const [taken, setTaken] = useState<Record<string, Taken | undefined>>({});
  const confirm = useConfirm();

  // Until the first answer nobody can say whether the section belongs on this system.
  if (state === 'reading') return null;
  if (state === 'ok' && (!data || !removedFoldersShown(data))) return null;

  const noteOn = (id: string) => (next: Taken | undefined) => setTaken((all) => ({ ...all, [id]: next }));
  const why = (err: unknown) => (err instanceof Error ? err.message : String(err));

  const restore = async ({ id, chat }: RemovedFolder) => {
    const note = noteOn(id);
    note({ busy: 'restore' });
    try {
      note({ back: await removedFoldersApi.restore(id) });
    } catch (err) {
      note({ refused: chat ? 'removedFolders.refusedChat' : 'removedFolders.refused', reason: why(err) });
    }
  };

  const remove = async (folder: RemovedFolder) => {
    const note = noteOn(folder.id);
    note({ busy: 'delete' });
    let inside: RemovedFolderInside;
    try {
      inside = await removedFoldersApi.inside(folder.id);
    } catch (err) {
      note({ refused: 'removedFolders.notSeen', reason: why(err) });
      return;
    }
    const sure = await confirm({
      title: tr('removedFolders.delete.title', { name: folderWords(folder, tr).heading }),
      body: <WhatIsLost folder={folder} inside={inside} />,
      confirmLabel: tr('removedFolders.delete.confirm'),
      irreversible: true,
    });
    if (!sure) {
      note(undefined);
      return;
    }
    try {
      await removedFoldersApi.delete(folder.id);
      note({ deleted: true });
    } catch (err) {
      note({ refused: 'removedFolders.notDeleted', reason: apiErrorCode(err) === 'person_only' ? tr('removedFolders.needsSignature') : why(err) });
    }
  };

  return (
    <SettingSpot id="removedFolders">
      <div data-testid="removed-folders" className="divide-y divide-app-border">
        {state === 'failed' || !data ? (
          <NotRead source={{ state: 'failed', reread }} title={tr('removedFolders.failed')} testId="removed-folders-retry" />
        ) : (
          <>
            <EntryRow title={tr('removedFolders.title')} sub={tr(data.folders.length ? 'removedFolders.intro' : 'removedFolders.none')} />
            {data.folders.map((folder) => (
              <RemovedRow key={folder.id} folder={folder} taken={taken[folder.id]} onRestore={() => { void restore(folder); }} onDelete={() => { void remove(folder); }} />
            ))}
          </>
        )}
      </div>
    </SettingSpot>
  );
}

/** Read before the answer: how many files, what they weigh, ten of them by name. */
function WhatIsLost({ folder, inside }: { folder: RemovedFolder; inside: RemovedFolderInside }) {
  const tr = useT();
  const { lost, commits } = insideWords(inside);
  const more = inside.count - inside.files.length;
  return (
    <div className="space-y-2.5" data-testid="removed-folder-inside">
      <p>{tr(lost, { n: inside.count, size: formatSize(inside.bytes) ?? '' })}</p>
      {inside.files.length > 0 && (
        <ul className="max-h-[min(21rem,45vh)] divide-y divide-app-border overflow-y-auto rounded-lg border border-app-border">
          {inside.files.map((file) => (
            <li key={file.path} className="flex items-baseline justify-between gap-3 px-2.5 py-1.5 text-compact">
              <span className="min-w-0 break-all text-app-text">
                {withoutId(folder, file.path)}
                {file.path.endsWith('/') && <span className="text-app-text-secondary"> {tr('removedFolders.delete.repository')}</span>}
              </span>
              <span className="shrink-0 tabular-nums text-app-text-secondary">{formatSize(file.bytes)}</span>
            </li>
          ))}
          {more > 0 && (
            <li className="px-2.5 py-1.5 text-compact text-app-text-secondary">
              {tr(more === 1 ? 'removedFolders.delete.moreOne' : 'removedFolders.delete.more', { n: more })}
            </li>
          )}
        </ul>
      )}
      {commits && <p>{tr(commits)}</p>}
    </div>
  );
}

function RemovedRow({ folder, taken, onRestore, onDelete }: { folder: RemovedFolder; taken: Taken | undefined; onRestore: () => void; onDelete: () => void }) {
  const tr = useT();
  const locale = useActiveLocale();
  const now = useNow();
  const busy = taken && 'busy' in taken ? taken.busy : null;
  const back = taken && 'back' in taken ? taken.back : null;
  const deleted = !!taken && 'deleted' in taken;
  const refused = taken && 'refused' in taken ? taken : null;
  const fate = folderFate(folder, now);
  const { heading, line } = folderWords(folder, tr);
  return (
    <EntryRow
      data-testid="removed-folder"
      icon={Folder}
      title={<span className="min-w-0 break-words" data-tip={withoutId(folder, folder.from) || undefined}>{heading}</span>}
      sub={
        <>
          {line && <span className="block break-words">{line}</span>}
          {back ? (
            <span role="status" className="block" data-testid="removed-folder-back">
              <span className="block break-all">{folder.chat ? tr('removedFolders.backChat') : tr('removedFolders.back', { path: withoutId(folder, back.path) })}</span>
              {back.outOfGit && <span className="block">{tr('removedFolders.outOfGit')}</span>}
            </span>
          ) : deleted ? (
            <span role="status" className="block" data-testid="removed-folder-deleted">{tr('removedFolders.deleted')}</span>
          ) : (
            <span className="block">
              {tr('removedFolders.removed', { when: removedWhen(Date.parse(folder.at), now, locale) })}{' '}
              <span data-testid="removed-folder-fate" data-tip={folder.keptBecause ? withoutId(folder, folder.keptBecause) : undefined}>{tr(fate.key, fate.n === undefined ? undefined : { n: fate.n })}</span>
            </span>
          )}
          {refused && <span role="alert" className={`block ${DANGER_TEXT}`} data-testid="removed-folder-refused">{tr(refused.refused, { reason: withoutId(folder, refused.reason) })}</span>}
        </>
      }
    >
      {!back && !deleted && (
        <>
          <span className="text-compact tabular-nums text-app-text-secondary">{formatSize(folder.bytes)}</span>
          {folder.keptBy === 'files' && (
            <Button
              variant="danger" icon={busy === 'delete' ? undefined : Trash2} className={TOUCH} testId="removed-folder-delete"
              label={`${tr('removedFolders.delete')} ${heading}`} onClick={busy ? false : onDelete}
            >
              {busy === 'delete' && <Spinner size="sm" box={14} tone="current" />}
              {tr('removedFolders.delete')}
            </Button>
          )}
          <Button
            variant="outline" icon={busy === 'restore' ? undefined : ArchiveRestore} className={TOUCH} testId="removed-folder-restore"
            label={`${tr('removedFolders.restore')} ${heading}`} onClick={busy ? false : onRestore}
          >
            {busy === 'restore' && <Spinner size="sm" box={14} tone="current" />}
            {tr('removedFolders.restore')}
          </Button>
        </>
      )}
    </EntryRow>
  );
}
