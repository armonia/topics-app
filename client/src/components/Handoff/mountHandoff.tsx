/**
 * What the browser tab shows once the desktop app took its link (OSLINK-02).
 * It closes itself: a tab with no past may be closed by its own script. Where
 * the browser refuses, the person reads why and can still open it here.
 */
import { createRoot } from 'react-dom/client';
import { useT } from '../../hooks/useT';

function Handoff({ onStay }: { onStay: () => void }) {
  const t = useT();
  return (
    <main className="flex min-h-screen flex-col items-center justify-center gap-4" data-testid="desktop-handoff">
      <p>{t('app.handoff.opened')}</p>
      <button type="button" className="underline" onClick={onStay}>{t('app.handoff.here')}</button>
    </main>
  );
}

export function mountHandoff(container: HTMLElement, bootHere: () => void): void {
  const root = createRoot(container);
  root.render(<Handoff onStay={() => { root.unmount(); bootHere(); }} />);
  window.close();
}
