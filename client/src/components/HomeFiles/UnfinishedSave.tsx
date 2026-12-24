/**
 * A save of this file was cut in half, and the file is not certainly what it
 * left: nothing has been written over it, and the texts wait here (HOME-FILE-04).
 *
 * The editor is a later sibling and hides while the two versions are compared
 * (`peer/unfinished`): it would repeat the left side.
 */
import { Suspense, useState } from 'react';
import { TriangleAlert } from 'lucide-react';
import type { HomeAside } from '../../../../shared/home-files';
import { useT } from '../../hooks/useT';
import { codeOf, homeFilesApi, type HomeAsideTexts } from '../../lib/homeFiles';
import { lazyWarm } from '../../lib/lazyWarm';
import { WARNING_TEXT } from '../../lib/popoverStyles';
import { Button } from '../../ui/primitives/Button';
import { EditorSkeleton } from '../Layout/PaneSkeletons';

const DiffViewer = lazyWarm(() => import('../Editor/DiffViewer'), (m) => m.DiffViewer);

interface UnfinishedSaveProps {
  path: string;
  filename: string;
  aside: HomeAside;
  /** What the editor holds now. */
  now: () => string;
  dark: boolean;
  onUse: (text: string) => void;
  onGone: () => void;
  onFailed: (error: unknown) => void;
}

export function UnfinishedSave({ path, filename, aside, now, dark, onUse, onGone, onFailed }: UnfinishedSaveProps) {
  const tr = useT();
  const [seen, setSeen] = useState<{ now: string; texts: HomeAsideTexts } | null>(null);
  const [side, setSide] = useState<keyof HomeAsideTexts>('after');
  const [secret, setSecret] = useState(false);

  const look = async (confirmed: boolean) => {
    try {
      const texts = await homeFilesApi.aside(path, aside.id, confirmed);
      setSecret(false);
      setSeen({ now: now(), texts });
    } catch (error) { if (codeOf(error) === 'secret_file') setSecret(true); else onFailed(error); }
  };
  const drop = async () => {
    try { await homeFilesApi.dropAside(path, aside.id); onGone(); } catch (error) { onFailed(error); }
  };

  return (
    <>
      <div role="status" data-testid="home-file-unfinished" data-comparing={seen !== null} className="peer/unfinished flex shrink-0 flex-wrap items-center gap-2 border-b border-app-border-light bg-app-bg px-3 py-2 text-prose text-app-text">
        <TriangleAlert size={14} aria-hidden="true" className={`shrink-0 ${WARNING_TEXT}`} />
        <span className="min-w-0 flex-1 basis-48">{tr(secret ? 'homeFiles.secret.body' : 'homeFiles.unfinished')}</span>
        {seen === null ? (
          <Button variant="outline" size="compact" onClick={() => { void look(secret); }}>{tr(secret ? 'homeFiles.secret.show' : 'homeFiles.unfinished.see')}</Button>
        ) : (
          <>
            <Button variant="outline" size="compact" onClick={() => setSide(side === 'after' ? 'before' : 'after')}>{tr(side === 'after' ? 'homeFiles.unfinished.seeBefore' : 'homeFiles.unfinished.seeAfter')}</Button>
            <Button variant="outline" size="compact" onClick={() => { void drop(); }}>{tr('homeFiles.unfinished.drop')}</Button>
            <Button variant="outline" size="compact" onClick={() => setSeen(null)}>{tr('homeFiles.unfinished.back')}</Button>
            <Button variant="primary" size="compact" onClick={() => { onUse(seen.texts[side]); setSeen(null); }}>{tr('homeFiles.unfinished.use')}</Button>
          </>
        )}
      </div>
      {seen !== null && (
        <div data-testid="home-file-compare" className="flex min-h-0 flex-1 flex-col">
          <div className="flex shrink-0 border-b border-app-border-light text-compact text-app-text-secondary">
            <span className="min-w-0 flex-1 px-3 py-1">{tr('homeFiles.unfinished.now')}</span>
            <span className="min-w-0 flex-1 px-3 py-1">{tr(side === 'after' ? 'homeFiles.unfinished.after' : 'homeFiles.unfinished.before')}</span>
          </div>
          <div className="min-h-0 flex-1 overflow-hidden">
            <Suspense fallback={<EditorSkeleton />}>
              <DiffViewer originalContent={seen.now} modifiedContent={seen.texts[side]} filename={filename} darkMode={dark} />
            </Suspense>
          </div>
        </div>
      )}
    </>
  );
}
