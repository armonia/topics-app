import { useState } from 'react';
import { useT } from '../../hooks/useT';
import { apiFetch } from '../../lib/shell/net';
import { Button } from '../../ui/primitives/Button';
import { TextField } from '../../ui/primitives/Field';

/** A name and a job are enough: the agent starts from the system's own base. */
export function NewAgentForm({ onCreated, onClose }: { onCreated: () => void; onClose: () => void }) {
  const tr = useT();
  const [name, setName] = useState('');
  const [job, setJob] = useState('');
  const [error, setError] = useState<string | undefined>(undefined);
  const create = async () => {
    const r = await apiFetch('/api/agents', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name, job }) });
    if (r.ok) { onCreated(); onClose(); return; }
    const b = await r.json().catch(() => ({})) as { error?: string };
    setError(b.error ?? String(r.status));
  };
  return (
    <div data-testid="agent-overview-new-form" className="flex flex-col gap-2 rounded border border-app-border bg-surface p-3">
      <TextField label={tr('agents.newAgent.name')} value={name} onChange={setName} testId="agent-new-name" />
      <TextField label={tr('agents.newAgent.job')} value={job} onChange={setJob} hint={tr('agents.newAgent.hint')} error={error} testId="agent-new-job" />
      <div className="flex justify-end gap-2">
        <Button variant="ghost" onClick={onClose}>{tr('agents.newAgent.cancel')}</Button>
        <Button variant="primary" testId="agent-new-create" onClick={!name.trim() || !job.trim() ? false : () => { void create(); }}>{tr('agents.newAgent.create')}</Button>
      </div>
    </div>
  );
}
