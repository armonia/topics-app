/** «Help and version»: the version that runs, the keys, and who to ask. */
import '../../lib/i18n-settings-words';
import '../../lib/i18n-first-run-words';
import { addCatalogue } from '../../lib/i18n';
import HELP_IT from '../../lib/i18n-settings-help-it';
import HELP_EN from '../../lib/i18n-settings-help-en';
import { HelpRows } from './help/HelpRows';
import { ShortcutsBlock } from './help/ShortcutsBlock';
import { VersionBlock } from './help/VersionBlock';
import { WhatsNew } from './help/WhatsNew';
import { SettingSpot } from './SettingSpot';
import { TransferBlock } from './values/TransferBlock';

addCatalogue('it', HELP_IT);
addCatalogue('en', HELP_EN);

export function HelpSettings() {
  return (
    <>
      <SettingSpot id="version" className="flex flex-col gap-7"><VersionBlock /><WhatsNew /></SettingSpot>
      <SettingSpot id="shortcuts"><ShortcutsBlock /></SettingSpot>
      <SettingSpot id="transfer"><TransferBlock /></SettingSpot>
      <HelpRows />
    </>
  );
}
