/** One MCP server: on or off, why it is not there, how much it is used, its tools and what it may do without asking. */
import '../../../lib/i18n-settings-words';
import { useState } from 'react';
import { Plug } from 'lucide-react';
import { useT } from '../../../hooks/useT';
import type { AgentToolsInventory } from '../../../lib/api';
import { Button } from '../../../ui/primitives/Button';
import { Switch } from '../../Shared/Switch';
import type { useAgentTools } from '../../Settings/useAgentTools';
import type { useToolGrants } from '../../Settings/useToolGrants';
import { TOUCH } from '../EntryRow';
import { GrantList } from './GrantList';
import { Mark } from './Mark';

export function McpDetail({ server: m, tools, grants, names, usage }: {
  server: AgentToolsInventory['mcp'][number];
  tools: ReturnType<typeof useAgentTools>;
  grants: ReturnType<typeof useToolGrants>;
  names: string[];
  usage: { sessions: number | null; total: number; days: number } | null;
}) {
  const tr = useT();
  const [asking, setAsking] = useState(false);
  const source = tools.inv?.sources.find((s) => s.kind === 'mcp' && s.label === m.source);
  const busy = tools.busy !== null;
  const mine = (grants.grants ?? []).filter((g) => g.pattern === `mcp__${m.name}` || g.pattern.startsWith(`mcp__${m.name}__`));
  return (
    <div data-testid={`settings-mcp-${m.name}`} data-state={m.state} className="flex flex-col gap-4">
      <div className="flex items-start gap-3">
        <Mark icon={Plug} />
        <div className="min-w-0 flex-1">
          <h3 className="break-all text-title font-semibold text-app-text">{m.name}</h3>
          <p className="text-compact text-app-text-secondary">
            {[tr('scon.server'), m.transport, tr(m.toolCount === 1 ? 'scon.tools.one' : 'scon.tools', { n: m.toolCount }), tr(`agentTools.state.${m.state}`)].filter(Boolean).join(' · ')}
          </p>
        </div>
        {/* Only a server Topics parked can be mounted again: one kept off by a rule has no switch to flip. */}
        <Switch
          testId="settings-mcp-switch" checked={m.state !== 'parked'} label={tr('scon.switch', { name: m.name })}
          disabled={busy || (m.state === 'parked' && !m.parkedByUser)}
          onChange={(on) => { void tools.run(m.name, () => tools.configure(on ? { mount: m.name } : { park: m.name })); }}
        />
      </div>
      {m.reason && <p data-testid="settings-mcp-reason" className="break-words text-compact text-app-text-secondary">{m.reason}</p>}
      {m.state === 'needs-auth' && (
        <div><Button variant="primary" className={TOUCH} testId="settings-mcp-authorize" onClick={busy ? false : () => void tools.authorize(m)}>{tr('agentTools.authorize')}</Button></div>
      )}
      {usage && usage.sessions !== null && usage.total > 0 && (
        <section data-testid="settings-mcp-usage">
          <h4 className="text-compact font-semibold text-app-text">{tr('scon.usage')}</h4>
          <p className="mt-1 text-compact text-app-text">{tr('scon.usage.line', { n: usage.sessions, total: usage.total, days: usage.days })}</p>
          <div aria-hidden="true" className="mt-1.5 h-1.5 overflow-hidden rounded-full bg-app-hover">
            <div className="h-full rounded-full bg-app-text-secondary" style={{ width: `${Math.min(100, Math.round((usage.sessions / usage.total) * 100))}%` }} />
          </div>
        </section>
      )}
      {names.length > 0 && (
        <section>
          <h4 className="text-compact font-semibold text-app-text">{tr('scon.toolList')}</h4>
          <ul data-testid="settings-mcp-tools" className="mt-1 flex max-h-40 flex-wrap gap-1 overflow-y-auto" tabIndex={0} aria-label={tr('scon.toolList')}>
            {names.map((n) => <li key={n} className="max-w-full break-all rounded bg-app-inset px-1.5 py-0.5 font-mono text-mini text-app-text-secondary">{n}</li>)}
          </ul>
        </section>
      )}
      {mine.length > 0 && (
        <section>
          <h4 className="mb-1 text-compact font-semibold text-app-text">{tr('scon.allowed')}</h4>
          <GrantList grants={mine} busy={grants.busy} onRevoke={(p) => void grants.revoke(p)} />
        </section>
      )}
      <div className="flex flex-col items-start gap-2 border-t border-app-border pt-3">
        <p className="break-all text-compact text-app-text-secondary">{tr('scon.definedIn', { source: m.source })}</p>
        {source?.extra && !asking && <Button variant="danger" className={TOUCH} testId="agent-tools-remove-source" onClick={() => setAsking(true)}>{tr('scon.removeFile')}</Button>}
        {asking && (
          <div className="flex flex-wrap items-center gap-2">
            <span className="break-all text-prose text-app-text">{tr('scon.removeFile.ask', { source: m.source })}</span>
            <Button variant="danger" className={TOUCH} testId="settings-mcp-remove-confirm" onClick={() => { setAsking(false); tools.removeSource('mcp', m.source); }}>{tr('scon.removeFile')}</Button>
            <Button variant="outline" autoFocus className={TOUCH} onClick={() => setAsking(false)}>{tr('scon.cancel')}</Button>
          </div>
        )}
      </div>
    </div>
  );
}
