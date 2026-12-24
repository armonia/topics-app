/**
 * What the browser tab shows once the desktop app took its link (OSLINK-02).
 * It closes itself (see `mountHandoff`); where the browser refuses, the person
 * reads why and can still open it here.
 */
import { useT } from '../../hooks/useT';
import { Button } from '../../ui/primitives/Button';

export function Handoff({ onStay }: { onStay: () => void }) {
  const t = useT();
  return (
    <main className="flex min-h-screen flex-col items-center justify-center gap-4" data-testid="desktop-handoff">
      <p>{t('app.handoff.opened')}</p>
      <Button onClick={onStay}>{t('app.handoff.here')}</Button>
    </main>
  );
}
