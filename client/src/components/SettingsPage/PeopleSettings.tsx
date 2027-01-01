/** «Profile and plan»: you, your plan, your people, and what others see of you. */
import '../../lib/i18n-people-words';
import '../../lib/i18n-settings-words';
import { addCatalogue } from '../../lib/i18n';
import PEOPLE_IT from '../../lib/i18n-settings-people-it';
import PEOPLE_EN from '../../lib/i18n-settings-people-en';
import { useSelf } from '../Profile/useSelf';
import { FriendsBlock } from './people/FriendsBlock';
import { OrganizationsBlock } from './people/OrganizationsBlock';
import { OutsideBlock } from './people/OutsideBlock';
import { PlanBlock } from './people/PlanBlock';
import { PrivacyBlock } from './people/PrivacyBlock';
import { ProfileCard } from './people/ProfileCard';
import { SettingSpot } from './SettingSpot';

addCatalogue('it', PEOPLE_IT);
addCatalogue('en', PEOPLE_EN);

export function PeopleSettings() {
  // One read of who you are, for the card, the counters and the privacy switches.
  const self = useSelf();
  return (
    <>
      <SettingSpot id="profileCard"><ProfileCard self={self} /></SettingSpot>
      <SettingSpot id="plan"><PlanBlock /></SettingSpot>
      <SettingSpot id="friends"><FriendsBlock self={self} /></SettingSpot>
      <SettingSpot id="organizations"><OrganizationsBlock /></SettingSpot>
      <SettingSpot id="privacy"><PrivacyBlock self={self} /></SettingSpot>
      <SettingSpot id="outside"><OutsideBlock /></SettingSpot>
    </>
  );
}
