/**
 * THE DOOR OF THE SETTINGS PAGE: one row of the user menu (SETPAGE-08), with
 * the shortcut that opens the same page. Which page inside it is the index's
 * job, one press further.
 */
import { Settings } from 'lucide-react';
import { useT } from '../../hooks/useT';
import { addCatalogue } from '../../lib/i18n';
import SETTINGS_IT from '../../lib/i18n-settings-page-it';
import SETTINGS_EN from '../../lib/i18n-settings-page-en';
import { shortcut } from '../../lib/shortcutLabel';
import { openSettings } from '../SettingsPage/settingsNav';
import { MenuRowButton } from '../Shared/MenuRowButton';

addCatalogue('it', SETTINGS_IT);
addCatalogue('en', SETTINGS_EN);

export function SettingsRow({ isMobile, onClose }: { isMobile: boolean; onClose: () => void }) {
  const tr = useT();
  return (
    <MenuRowButton testId="topics-menu-settings-row" isMobile={isMobile} onClick={() => { onClose(); openSettings(); }}>
      <Settings size={14} className="flex-shrink-0" aria-hidden="true" />
      <span className="min-w-0 flex-1 truncate text-left">{tr('settingsPage.title')}</span>
      {!isMobile && <kbd aria-hidden="true" className="flex-shrink-0 font-sans text-app-text-secondary coarse:hidden">{shortcut(',')}</kbd>}
    </MenuRowButton>
  );
}
