/**
 * «System»: how the ground of the agents is, who works on it and what it costs
 * (SETPAGE-13). A long page, so its parts are listed on top; what is polled fast
 * is polled only while its part is on screen.
 */
import { useRef, type ReactNode, type RefObject } from 'react';
import { useT } from '../../hooks/useT';
import { useOnScreen } from '../../hooks/useOnScreen';
import { addCatalogue } from '../../lib/i18n';
import SETTINGS_SYSTEM_IT from '../../lib/i18n-settings-system-it';
import SETTINGS_SYSTEM_EN from '../../lib/i18n-settings-system-en';
import { useHubEverRead } from '../../state/hubLive';
import { useDiskSpace } from '../Settings/useDiskSpace';
import { JumpBar } from './JumpBar';
import { SettingSpot } from './SettingSpot';
import { AgentsJobsPart } from './system/AgentsJobsPart';
import { AgentToolsPart } from './system/AgentToolsPart';
import { DiskPart } from './system/DiskPart';
import { HealthPart } from './system/HealthPart';
import { jumpToPart, partId } from './system/jumpToPart';
import { PerformancePart } from './system/PerformancePart';
import { ProcessesPart } from './system/ProcessesPart';
import { TerminalsPart } from './system/TerminalsPart';
import { useLandOnPart } from './system/useLandOnPart';

addCatalogue('it', SETTINGS_SYSTEM_IT);
addCatalogue('en', SETTINGS_SYSTEM_EN);

const PARTS = ['health', 'agentsJobs', 'performance', 'terminals', 'processes', 'diskSpace', 'agentTools'] as const;
type PartId = (typeof PARTS)[number];

export function SystemSettings() {
  const tr = useT();
  // Processes reads the usage hub: without it there is no row, nor an entry on top.
  const hub = useHubEverRead();
  const healthRef = useRef<HTMLDivElement>(null);
  const performanceRef = useRef<HTMLDivElement>(null);
  const terminalsRef = useRef<HTMLDivElement>(null);
  const diskRef = useRef<HTMLDivElement>(null);
  const healthSeen = useOnScreen(healthRef, false);
  const performanceSeen = useOnScreen(performanceRef, false);
  const terminalsSeen = useOnScreen(terminalsRef, false);
  const diskSeen = useOnScreen(diskRef, false);
  // One reading for the disk's own part and for the bar of the whole computer.
  const disk = useDiskSpace(performanceSeen || diskSeen);
  useLandOnPart(PARTS);
  const parts = PARTS.filter((id) => hub || id !== 'processes');

  return (
    <>
      <JumpBar partId={partId} onJump={jumpToPart} testId="settings-system-jump" label={tr('settingsSystem.jump')} parts={parts.map((id) => ({ id, label: tr(`settingsSystem.jump.${id}`) }))} />
      <Part id="health" area={healthRef}><HealthPart seen={healthSeen} /></Part>
      <Part id="agentsJobs"><AgentsJobsPart /></Part>
      <Part id="performance" area={performanceRef}><PerformancePart seen={performanceSeen} disk={disk} /></Part>
      <Part id="terminals" area={terminalsRef}><TerminalsPart seen={terminalsSeen} /></Part>
      {hub && <Part id="processes"><ProcessesPart /></Part>}
      <Part id="diskSpace" area={diskRef}><DiskPart disk={disk} /></Part>
      <Part id="agentTools"><AgentToolsPart hub={hub} /></Part>
    </>
  );
}

function Part({ id, area, children }: { id: PartId; area?: RefObject<HTMLDivElement | null>; children: ReactNode }) {
  return (
    <div id={partId(id)} ref={area} className="scroll-mt-14">
      <SettingSpot id={id}>{children}</SettingSpot>
    </div>
  );
}
