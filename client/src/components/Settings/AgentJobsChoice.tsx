import '../../lib/i18n-settings-parts-words';
import { useEffect, useRef, useState } from 'react';
import { appSettingsApi } from '../../lib/api';
import { agentJobsStartAlone, withAgentJobs } from '../../lib/agentJobsSetting';
import { DANGER_TEXT } from '../../lib/popoverStyles';
import { useT } from '../../hooks/useT';
import { ToggleRow } from './ToggleRow';

/**
 * Whether the automations agents create start on their own. Turning it on is the
 * person's (the server refuses it unsigned, the app then asks for the gesture);
 * off until they do.
 */
export function AgentJobsChoice() {
  const tr = useT();
  const [on, setOn] = useState<boolean | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const alive = useRef(true);

  useEffect(() => {
    alive.current = true;
    void appSettingsApi.get()
      .then((s) => { if (alive.current) setOn(agentJobsStartAlone(s.scheduledDelivery)); })
      .catch(() => { if (alive.current) setError(tr('agentJobs.readFailed')); });
    return () => { alive.current = false; };
  }, [tr]);

  async function save(next: boolean) {
    setSaving(true);
    setError(null);
    try {
      // Read again just before writing: the same JSON holds the delivery settings, which others may have changed since.
      const { scheduledDelivery } = await appSettingsApi.get();
      const saved = await appSettingsApi.update({ scheduledDelivery: withAgentJobs(scheduledDelivery, next) });
      if (alive.current) setOn(agentJobsStartAlone(saved.scheduledDelivery));
    } catch {
      if (alive.current) setError(tr('agentJobs.saveFailed'));
    } finally {
      if (alive.current) setSaving(false);
    }
  }

  return (
    <div data-testid="settings-agent-jobs">
      <ToggleRow
        label={tr('agentJobs.label')}
        description={tr('agentJobs.blurb')}
        value={on === true}
        disabled={on === null || saving}
        onChange={(next) => { void save(next); }}
      />
      {error && <div role="alert" className={`pb-1 text-compact ${DANGER_TEXT}`}>{error}</div>}
    </div>
  );
}
