/**
 * A save of this file was cut in half, and the file is not certainly what it
 * left: nothing has been written over it, and the texts wait here (HOME-FILE-04).
 *
 * The editor is a later sibling and hides while the two versions are compared
 * (`peer/unfinished`). The left side is the file on the disk, never the editor:
 * what was typed and not saved is said in the line, and is covered only after a yes.
 */
import { Suspense, useState } from 'react';
import { TriangleAlert } from 'lucide-react';
import type { HomeAside } from '../../../../shared/home-files';
import { useConfirm } from '../../hooks/useConfirm';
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
  /** The editor holds changes that are not in the file. */
  dirty: boolean;
  dark: boolean;
  onUse: (text: string) => void;
  onGone: () => void;
  onFailed: (error: unknown) => void;
}

export function UnfinishedSave({ path, filename, aside, dirty, dark, onUse, onGone, onFailed }: UnfinishedSaveProps) {
  const tr = useT();
  const confirm = useConfirm();
  const [seen, setSeen] = useState<{ onDisk: string; texts: HomeAsideTexts } | null>(null);
  const [side, setSide] = useState<keyof HomeAsideTexts>('after');
  const [secret, setSecret] = useState(false);

  const look = async (confirmed: boolean) => {
    try {
      const [texts, file] = await Promise.all([homeFilesApi.aside(path, aside.id, confirmed), homeFilesApi.text(path, confirmed)]);
      setSecret(false);
      setSeen({ onDisk: file.content, texts });
    } catch (error) { if (codeOf(error) === 'secret_file') setSecret(true); else onFailed(error); }
  };
  const drop = async () => {
    try { await homeFilesApi.dropAside(path, aside.id); onGone(); } catch (error) { onFailed(error); }
  };

  const use = async (text: string) => {
    if (dirty && !await confirm({
      title: tr('homeFiles.unfinished.cover.title'), body: tr('homeFiles.unfinished.cover.body', { name: filename }), confirmLabel: tr('homeFiles.unfinished.use'), irreversible: true,
    })) return;
    onUse(text);
    setSeen(null);
  };

  return (
    <>
      <div role="status" data-testid="home-file-unfinished" data-comparing={seen !== null} className="peer/unfinished flex shrink-0 flex-wrap items-center gap-2 border-b border-app-border-light bg-app-bg px-3 py-2 text-prose text-app-text">
        <TriangleAlert size={14} aria-hidden="true" className={`shrink-0 ${WARNING_TEXT}`} />
        <span className="min-w-0 flex-1 basis-48">{tr(secret ? 'homeFiles.secret.body' : dirty ? 'homeFiles.unfinished.unsaved' : 'homeFiles.unfinished')}</span>
        {seen === null ? (
          <Button variant="outline" size="compact" onClick={() => { void look(secret); }}>{tr(secret ? 'homeFiles.secret.show' : 'homeFiles.unfinished.see')}</Button>
        ) : (
          <>
            <Button variant="outline" size="compact" onClick={() => setSide(side === 'after' ? 'before' : 'after')}>{tr(side === 'after' ? 'homeFiles.unfinished.seeBefore' : 'homeFiles.unfinished.seeAfter')}</Button>
            <Button variant="outline" size="compact" onClick={() => { void drop(); }}>{tr('homeFiles.unfinished.drop')}</Button>
            <Button variant="outline" size="compact" onClick={() => setSeen(null)}>{tr('homeFiles.unfinished.back')}</Button>
            <Button variant="primary" size="compact" onClick={() => { void use(seen.texts[side]); }}>{tr('homeFiles.unfinished.use')}</Button>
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
              <DiffViewer originalContent={seen.onDisk} modifiedContent={seen.texts[side]} filename={filename} darkMode={dark} />
            </Suspense>
          </div>
        </div>
      )}
    </>
  );
}
