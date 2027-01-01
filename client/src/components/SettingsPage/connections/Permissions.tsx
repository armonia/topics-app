/** How chats ask by default, and the «always allow» rules that belong to no MCP server. */
import { useT } from '../../../hooks/useT';
import { useAppSettingsPatch } from '../../../hooks/useAppSettingsPatch';
import { PERMISSION_POLICY_CHOICES, policyBlurbKey, policyLabelKey } from '../../../lib/permissionPolicy';
import type { PermissionPolicy } from '../../../../../shared/types';
import { DANGER_TEXT } from '../../../lib/popoverStyles';
import { SettingGroup, SettingLine } from '../../../ui/settings/SettingList';
import { Select } from '../../Shared/Select';
import type { useToolGrants } from '../../Settings/useToolGrants';
import { GrantList } from './GrantList';

export function Permissions({ grants }: { grants: ReturnType<typeof useToolGrants> }) {
  const tr = useT();
  const { settings, error, patch } = useAppSettingsPatch();
  const policy = (settings?.defaultPermissionPolicy as PermissionPolicy | null | undefined) ?? 'review';
  const others = (grants.grants ?? []).filter((g) => !g.pattern.startsWith('mcp__'));
  return (
    <div data-testid="settings-permissions-page" className="flex flex-col gap-3">
      <SettingGroup title={tr('scon.permissions')} description={tr('scon.permissions.desc')}>
        <SettingLine
          label={tr('scon.permissions.default')}
          hint={tr(policyBlurbKey(policy))}
          control={(
            <Select
              testId="settings-permission-default" value={policy} disabled={!settings} ariaLabel={tr('scon.permissions.default')} align="right"
              onChange={(v) => { void patch({ defaultPermissionPolicy: v as PermissionPolicy }); }}
              options={PERMISSION_POLICY_CHOICES.map((p) => ({ value: p, label: tr(policyLabelKey(p)) }))}
            />
          )}
        />
      </SettingGroup>
      {(error || grants.error) && <p role="alert" className={`text-compact ${DANGER_TEXT}`}>{grants.error ?? tr('settingsPage.saveFailed')}</p>}
      {others.length > 0 && (
        <section>
          <h3 className="mb-1 text-compact font-medium text-app-text-secondary">{tr('scon.permissions.others')}</h3>
          <GrantList grants={others} busy={grants.busy} onRevoke={(p) => void grants.revoke(p)} />
        </section>
      )}
    </div>
  );
}
