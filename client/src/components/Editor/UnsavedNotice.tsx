/**
 * Over a file whose text is not saved and needs a word (WINDOW-08): it was taken
 * up again, there is no room to keep it, or the file changed on disk meanwhile.
 *
 * The editor is its next sibling and hides while the two versions are compared
 * (`peer/unsaved`): it would repeat the right side.
 */
import { lazy, Suspense, useState } from 'react';
import { TriangleAlert } from 'lucide-react';
import { Button } from '../../ui/primitives/Button';
import { useT } from '../../hooks/useT';
import { WARNING_TEXT } from '../../lib/popoverStyles';
import type { FileNotice } from '../../lib/fileEdits';
import { isNeverKept } from '../../lib/unsavedText';
import { addCatalogue } from '../../lib/i18n';
import UNSAVED_IT from '../../lib/i18n-unsaved-it';
import UNSAVED_EN from '../../lib/i18n-unsaved-en';
import { EditorSkeleton } from '../Layout/PaneSkeletons';

addCatalogue('it', UNSAVED_IT);
addCatalogue('en', UNSAVED_EN);

const DiffViewer = lazy(() => import('./DiffViewer').then((m) => ({ default: m.DiffViewer })));

interface UnsavedNoticeProps {
  notice: FileNotice;
  text: string;
  filename: string;
  darkMode?: boolean;
  onSave: () => void;
  onThrowAway: () => void;
}

export function UnsavedNotice({ notice, text, filename, darkMode, onSave, onThrowAway }: UnsavedNoticeProps) {
  const t = useT();
  const [comparing, setComparing] = useState(false);
  const disk = notice.kind === 'conflict' ? notice.disk : null;
  const conflict = notice.kind === 'conflict';
  const words = conflict
    ? t(disk === null ? 'editor.unsaved.gone' : 'editor.unsaved.conflict')
    : t(notice.kind === 'restored' ? 'editor.unsaved.restored' : isNeverKept(filename) ? 'editor.unsaved.neverKept' : 'editor.unsaved.unprotected');
  return (
    <>
      <div data-testid="unsaved-notice" data-kind={notice.kind} data-comparing={comparing && disk !== null} role="status" className="peer/unsaved flex flex-shrink-0 flex-wrap items-center gap-2 border-b border-app-border bg-elevated px-3 py-1.5 text-compact text-app-text-secondary">
        {notice.kind !== 'restored' && <TriangleAlert size={12} aria-hidden="true" className={`flex-shrink-0 ${WARNING_TEXT}`} />}
        <span className="min-w-0 flex-1 basis-48">{words}</span>
        {disk !== null && (
          <Button variant="outline" size="compact" onClick={() => setComparing((v) => !v)}>
            {t(comparing ? 'editor.unsaved.write' : 'editor.unsaved.compare')}
          </Button>
        )}
        <Button variant="outline" size="compact" onClick={onThrowAway}>
          {t(conflict ? 'editor.unsaved.useDisk' : 'editor.unsaved.throwAway')}
        </Button>
        <Button variant="outline" size="compact" onClick={onSave}>
          {t(conflict ? 'editor.unsaved.saveMine' : 'editor.unsaved.save')}
        </Button>
      </div>
      {comparing && disk !== null && (
        <div data-testid="unsaved-compare" className="min-h-60 flex-1 overflow-hidden">
          <Suspense fallback={<EditorSkeleton />}>
            <DiffViewer originalContent={disk} modifiedContent={text} filename={filename} darkMode={darkMode} originalName={t('editor.unsaved.inFile')} modifiedName={t('editor.unsaved.mine')} />
          </Suspense>
        </div>
      )}
    </>
  );
}
