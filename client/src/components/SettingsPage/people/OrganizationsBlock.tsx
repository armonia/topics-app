/** One row per organization: how many people, how many here, and the door to its page. */
import { Building2 } from 'lucide-react';
import { useIdentityPresence } from '../../../hooks/useIdentityPresence';
import { useT } from '../../../hooks/useT';
import { apriProfilo, openOrganization } from '../../../state/profileTarget';
import { Button } from '../../../ui/primitives/Button';
import { SettingGroup } from '../../../ui/settings/SettingList';
import { PreferenceRow } from '../../Sidebar/PreferenceRow';
import { GroupNote, GroupNotRead } from '../GroupNote';

export function OrganizationsBlock() {
  const tr = useT();
  const { orgs, pronto, failed, reload } = useIdentityPresence({ orgs: true });
  return (
    <SettingGroup title={tr('settingsPage.item.organizations')}>
      {!pronto || failed ? <GroupNotRead state={failed ? 'failed' : 'reading'} reread={reload} testId="settings-orgs" />
        : orgs.length === 0 ? (
          <div data-testid="settings-orgs-empty" className="flex flex-wrap items-center gap-x-4 gap-y-2 pr-3.5">
            <div className="min-w-60 flex-1"><GroupNote>{tr('settingsPeople.org.none')}</GroupNote></div>
            <Button variant="outline" className="mb-3 ml-3.5 coarse:h-11 @2xl:my-3 @2xl:ml-0" testId="settings-orgs-open" onClick={() => apriProfilo('organization')}>{tr('settingsPeople.org.open')}</Button>
          </div>
        ) : orgs.map((o) => (
          <PreferenceRow
            key={o.id} testId={`settings-org-${o.id}`} icon={<Building2 size={16} />} label={o.nome}
            hint={[o.liveMembers === 1 ? tr('settingsPeople.org.one') : tr('settingsPeople.org.many', { n: o.liveMembers }), o.online > 0 ? tr('settingsPeople.org.here', { n: o.online }) : null].filter(Boolean).join(', ')}
          >
            <Button variant="outline" className="coarse:h-11" testId={`settings-org-manage-${o.id}`} label={`${tr('settingsPeople.org.manage')}: ${o.nome}`} onClick={() => openOrganization(o.id)}>{tr('settingsPeople.org.manage')}</Button>
          </PreferenceRow>
        ))}
    </SettingGroup>
  );
}
