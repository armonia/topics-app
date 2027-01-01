/**
 * The pages of the System that stay pages: tools, the agents' context, the
 * memories, the log and, with the usage hub, the features. Each row says the
 * figure it has today.
 */
import { Blocks, Database, Layers, ScrollText, Wrench } from 'lucide-react';
import { useLocale, useT } from '../../../hooks/useT';
import { shortTokens } from '../../../lib/formatTokens';
import { useAgentRegistry } from '../../../state/agentRegistry';
import { SettingGroup } from '../../../ui/settings/SettingList';
import { useHubSystemFacts } from '../../Sidebar/useHubSystemFacts';
import { openSystemPlace } from '../../System/systemNav';
import { useSystemCounts } from '../../System/useSystemCounts';
import { DoorRow } from './rows';

export function AgentToolsPart({ hub }: { hub: boolean }) {
  const tr = useT();
  const locale = useLocale();
  const counts = useSystemCounts();
  const { reg } = useAgentRegistry();
  const { base, behind } = useHubSystemFacts(hub);
  const contradictions = reg?.issues.filter((i) => i.type === 'source-contradiction').length ?? 0;
  return (
    <SettingGroup title={tr('settingsPage.item.agentTools')}>
      <DoorRow
        testId="topics-menu-agent-tools" icon={<Wrench size={14} />} label={tr('settingsSystem.tools.tools')} onOpen={() => openSystemPlace('tools')}
        fact={counts.servers !== null ? tr('settingsSystem.fact.tools', { n: counts.servers, m: counts.skills ?? 0 }) : undefined}
      />
      <DoorRow
        testId="settings-open-context" icon={<Layers size={14} />} label={tr('settingsSystem.tools.harness')} onOpen={() => openSystemPlace('harness')}
        fact={[
          base !== null ? tr('hubContext.tail', { n: shortTokens(base, locale) }) : null,
          contradictions > 0 ? tr(contradictions === 1 ? 'settingsSystem.fact.clashOne' : 'settingsSystem.fact.clash', { n: contradictions }) : null,
        ].filter(Boolean).join(' · ') || undefined}
      />
      <DoorRow
        testId="settings-open-memory" icon={<Database size={14} />} label={tr('settingsSystem.tools.memory')} onOpen={() => openSystemPlace('memory')}
        fact={counts.stores !== null ? tr(counts.stores === 1 ? 'settingsSystem.fact.storeOne' : 'settingsSystem.fact.stores', { n: counts.stores }) : undefined}
      />
      <DoorRow testId="settings-open-log" icon={<ScrollText size={14} />} label={tr('settingsSystem.tools.log')} onOpen={() => openSystemPlace('log')} />
      {hub && (
        <DoorRow
          testId="settings-open-features" icon={<Blocks size={14} />} label={tr('settingsSystem.tools.features')}
          onOpen={() => { window.dispatchEvent(new CustomEvent('topics:open-utility', { detail: { type: 'features' } })); }}
          fact={behind !== null ? tr('hubContext.featuresTail', { n: behind }) : undefined}
        />
      )}
    </SettingGroup>
  );
}
