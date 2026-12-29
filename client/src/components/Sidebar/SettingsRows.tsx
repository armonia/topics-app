/**
 * THE DOOR OF THE SETTINGS PAGE: ONE row of the user menu (SETPAGE-08). The row
 * opens the page; the three marks at its end open the other pages directly, so
 * any setting stays two presses away: the card, then the row or a mark.
 */
import { Bell, Bot, PanelLeft, Settings, type LucideIcon } from 'lucide-react';
import { useT } from '../../hooks/useT';
import { addCatalogue } from '../../lib/i18n';
import SETTINGS_IT from '../../lib/i18n-settings-page-it';
import SETTINGS_EN from '../../lib/i18n-settings-page-en';
import { openSettingsPlace, type SettingsSection } from '../SettingsPage/settingsNav';
import { PressArea } from '../../ui/primitives/Bare';
import { menuRowClass } from './menuRow';

addCatalogue('it', SETTINGS_IT);
addCatalogue('en', SETTINGS_EN);

/** The pages with a mark of their own; the row itself is the first page. */
const MARKS: readonly [SettingsSection, LucideIcon][] = [
  ['sidebar', PanelLeft],
  ['notifications', Bell],
  ['agents', Bot],
];

export function SettingsRows({ isMobile, onClose }: { isMobile: boolean; onClose: () => void }) {
  const tr = useT();
  const open = (section: SettingsSection) => { onClose(); openSettingsPlace(section); };
  const glyph = isMobile ? 18 : 14;
  return (
    <div role="none" data-testid="topics-menu-settings-row" className="flex items-center">
      <PressArea
        role="menuitem"
        data-testid="topics-menu-settings-appearance"
        onClick={() => open('appearance')}
        className={`${menuRowClass(isMobile)} min-w-0 flex-1`}
      >
        <Settings size={glyph} className="flex-shrink-0" aria-hidden="true" />
        <span className="min-w-0 flex-1 truncate text-left">{tr('settingsPage.title')}</span>
      </PressArea>
      {MARKS.map(([section, Icon]) => (
        <PressArea
          key={section}
          role="menuitem"
          data-testid={`topics-menu-settings-${section}`}
          aria-label={tr(`settingsPage.section.${section}`)}
          title={tr(`settingsPage.section.${section}`)}
          onClick={() => open(section)}
          className={`flex flex-none items-center justify-center rounded-md text-app-text-secondary transition-colors hover:bg-app-hover hover:text-app-text ${isMobile ? 'h-11 w-11' : 'h-7 w-7 coarse:h-11 coarse:w-11'}`}
        >
          <Icon size={glyph} aria-hidden="true" />
        </PressArea>
      ))}
      <span className="w-1.5 flex-none" aria-hidden="true" />
    </div>
  );
}
