/** Adding a server is pointing at the file that defines it; the files added can be taken away again. */
import '../../../lib/i18n-settings-words';
import { useState } from 'react';
import { Trash2, type LucideIcon } from 'lucide-react';
import { useT } from '../../../hooks/useT';
import { Button } from '../../../ui/primitives/Button';
import { TextField } from '../../../ui/primitives/Field';
import type { useAgentTools } from '../../Settings/useAgentTools';
import { EntryRow, TOUCH } from '../EntryRow';

export function AddServer({ tools, icon }: { tools: ReturnType<typeof useAgentTools>; icon: LucideIcon }) {
  const tr = useT();
  const [open, setOpen] = useState(false);
  const [path, setPath] = useState('');
  const files = (tools.inv?.sources ?? []).filter((s) => s.kind === 'mcp' && s.extra);
  const add = () => { void tools.addSource('mcp', path, () => { setPath(''); setOpen(false); }); };
  return (
    <div className="mt-3 flex flex-col gap-2">
      <div>
        <Button variant="outline" icon={icon} className={TOUCH} expanded={open} testId="settings-mcp-add" onClick={tools.inv ? () => setOpen((v) => !v) : false}>{tr('scon.add')}</Button>
      </div>
      {open && (
        <div className="flex flex-wrap items-end gap-2">
          <TextField label={tr('scon.add.label')} value={path} onChange={setPath} onEnter={add} placeholder={tr('agentTools.pathPlaceholder')} verbatim autoFocus testId="agent-tools-add-mcp-input" className="min-w-0 flex-1 basis-56 coarse:[&_input]:h-11" />
          <Button variant="primary" className={TOUCH} testId="settings-mcp-add-confirm" onClick={path.trim() && !tools.busy ? add : false}>{tr('scon.add.confirm')}</Button>
          <Button variant="ghost" className={TOUCH} onClick={() => setOpen(false)}>{tr('scon.cancel')}</Button>
        </div>
      )}
      {files.length > 0 && (
        <section data-testid="settings-mcp-files">
          <h3 className="mb-1 text-compact font-medium text-app-text-secondary">{tr('scon.files')}</h3>
          <ul className="divide-y divide-app-border rounded-lg border border-app-border bg-surface">
            {files.map((s) => (
              <li key={s.label}>
                <EntryRow title={<span className="min-w-0 break-all">{s.label}</span>} sub={s.found ? undefined : tr('scon.files.missing')}>
                  <Button variant="danger" icon={Trash2} className={TOUCH} label={`${tr('agentTools.removeSource')} ${s.label}`} testId="settings-mcp-file-remove" onClick={tools.busy ? false : () => tools.removeSource('mcp', s.label)}>{tr('scon.allowed.revoke')}</Button>
                </EntryRow>
              </li>
            ))}
          </ul>
        </section>
      )}
    </div>
  );
}
