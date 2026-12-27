/**
 * The page a chat points at, over the whole screen of a phone
 * (`state/phonePage`). Same browser context as everywhere else, so it is the
 * page the agent left, and a second tap comes back to it.
 */
import { useCallback, useRef, useState } from 'react';
import { X } from 'lucide-react';
import { useT } from '../../hooks/useT';
import { IconButton } from '../../ui/primitives/Button';
import { useModalDialog } from '../../hooks/useModalDialog';
import { useExitGhost } from '../../lib/exitGhost';
import { MODAL_LAYER } from '../../lib/modalStyles';
import { closePhonePage, usePhonePage, type PhonePage } from '../../state/phonePage';
import { pageHost } from '../../../../shared/tool-detail';
import { BrowserPanel } from './BrowserPanel';

function View({ page }: { page: PhonePage }) {
  const tr = useT();
  const [title, setTitle] = useState('');
  const onTitle = useCallback((t: string) => setTitle(t), []);
  const panelRef = useRef<HTMLDivElement>(null);
  useModalDialog({ onClose: closePhonePage, panelRef });
  useExitGhost(panelRef, true, 'modal');
  const name = title || pageHost(page.url) || tr('browser.phonePage.title');
  return (
    <div
      ref={panelRef}
      role="dialog"
      aria-modal="true"
      aria-label={name}
      data-testid="phone-page"
      data-context-id={page.contextId}
      className={`fixed inset-0 ${MODAL_LAYER} flex flex-col bg-app-bg modal-backdrop-enter`}
      style={{ paddingTop: 'var(--sat)', paddingBottom: 'var(--sab)' }}
    >
      <header className="flex shrink-0 items-center gap-2 border-b border-app-border-light py-1 pl-3 pr-1">
        <h2 className="min-w-0 flex-1 truncate text-body-lg font-medium text-app-text">{name}</h2>
        <IconButton icon={X} label={tr('common.close')} className="coarse:h-11 coarse:w-11" onClick={closePhonePage} />
      </header>
      <div className="flex min-h-0 flex-1 flex-col">
        <BrowserPanel contextId={page.contextId} initialUrl={page.url} hasFocus onTitleChange={onTitle} mirrorOnly />
      </div>
    </div>
  );
}

export function PhonePageView() {
  const page = usePhonePage();
  // Keyed: another page is another panel, never the old one navigated.
  return page ? <View key={page.contextId} page={page} /> : null;
}
