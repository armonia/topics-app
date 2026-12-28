/**
 * THE DOOR OF THE SETTINGS PAGE: one row per page in the user menu (SETPAGE-08),
 * so that any setting is two presses away, the card and the page it lives on.
 */
import { Bell, Bot, Palette, PanelLeft, type LucideIcon } from 'lucide-react';
import { useT } from '../../hooks/useT';
import { addCatalogue } from '../../lib/i18n';
import SETTINGS_IT from '../../lib/i18n-settings-page-it';
import SETTINGS_EN from '../../lib/i18n-settings-page-en';
import { openSettingsPlace, type SettingsSection } from '../SettingsPage/settingsNav';
import { PressArea } from '../../ui/primitives/Bare';
import { menuRowClass } from './menuRow';

addCatalogue('it', SETTINGS_IT);
addCatalogue('en', SETTINGS_EN);

const PAGES: readonly [SettingsSection, LucideIcon][] = [
  ['appearance', Palette],
  ['sidebar', PanelLeft],
  ['notifications', Bell],
  ['agents', Bot],
];

export function SettingsRows({ isMobile, onClose }: { isMobile: boolean; onClose: () => void }) {
  const tr = useT();
  return (
    <>
      {PAGES.map(([section, Icon]) => (
        <PressArea
          key={section}
          role="menuitem"
          data-testid={`topics-menu-settings-${section}`}
          onClick={() => { onClose(); openSettingsPlace(section); }}
          className={menuRowClass(isMobile)}
        >
          <Icon size={isMobile ? 18 : 14} className="flex-shrink-0" aria-hidden="true" />
          <span className="min-w-0 flex-1 truncate text-left">{tr(`settingsPage.section.${section}`)}</span>
        </PressArea>
      ))}
    </>
  );
}
