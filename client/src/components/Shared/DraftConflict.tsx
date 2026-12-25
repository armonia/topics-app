/**
 * Under a field whose saved value changed while a draft of it was kept: it
 * shows what is there now and asks which of the two stays. Until then the draft
 * is not written over the new value.
 */
import { TriangleAlert } from 'lucide-react';
import { Button } from '../../ui/primitives/Button';
import { useT } from '../../hooks/useT';
import { WARNING_TEXT } from '../../lib/popoverStyles';
import { addCatalogue } from '../../lib/i18n';
import UNSAVED_IT from '../../lib/i18n-unsaved-it';
import UNSAVED_EN from '../../lib/i18n-unsaved-en';
import type { DraftConflictState } from '../../hooks/useTextDraft';

addCatalogue('it', UNSAVED_IT);
addCatalogue('en', UNSAVED_EN);

export function DraftConflict({ conflict }: { conflict: DraftConflictState | null }) {
  const t = useT();
  if (!conflict) return null;
  return (
    // Focus stays in the field: leaving it is what saves, in some of them.
    <div data-testid="draft-conflict" data-draft-conflict="" role="status" onMouseDown={(e) => e.preventDefault()} className="flex flex-wrap items-center gap-2 py-1 text-compact text-app-text-secondary">
      <TriangleAlert size={12} aria-hidden="true" className={`flex-shrink-0 ${WARNING_TEXT}`} />
      <span className="min-w-0 flex-1 basis-48">{t('draft.conflict.words')}</span>
      <Button variant="outline" size="compact" onClick={conflict.keep}>{t('draft.conflict.keep')}</Button>
      <Button variant="outline" size="compact" onClick={conflict.drop}>{t('draft.conflict.theirs')}</Button>
      <p className="line-clamp-3 w-full whitespace-pre-wrap break-words text-app-text-muted">
        {conflict.saved ? t('draft.conflict.now', { text: conflict.saved }) : t('draft.conflict.empty')}
      </p>
    </div>
  );
}
