import '../../lib/i18n-settings-words';
import { useState } from 'react';
import { Plug, RefreshCw, Sparkles, SquareTerminal, Trash2, Unplug } from 'lucide-react';
import { ICON_BUTTON, ROW, TEXT_BUTTON } from '../Sidebar/menuRowStyles';
import { PALLINO_ATTESA, PALLINO_OK } from '../Sidebar/chromeSignals';
import { useT } from '../../hooks/useT';
import { agentToolsApi, mcpApi } from '../../lib/api';
import { useAgentTools } from './useAgentTools';
import { openUserMenu } from '../../lib/openUserMenu';

/**
 * ONE PAGE FOR EVERYTHING THE AGENTS CAN REACH: MCP servers (active, parked,
 * waiting for a sign-in, failed, each with the reason), the skills found on
 * disk, the agent CLIs, and where the machines live. It reads the same
 * inventory an agent gets from `topics tools`, so the screen and the agents
 * never describe two different worlds.
 *
 * Inside System > Tools it gets the agents, and each server then lists who
 * uses it; each agent shows «can use» or «inherited», and «Limit» opens its tool filter.
 */
export function AgentToolsPage({ agents, onLimit }: { agents?: { id: string; name: string }[]; onLimit?: (agentId: string) => void } = {}) {
  const t = useT();
  const { inv, error, busy, run, authorize, addSource, removeSource } = useAgentTools();
  const [extra, setExtra] = useState({ mcp: '', skills: '' });

  const addTyped = (kind: 'mcp' | 'skills') => {
    void addSource(kind, extra[kind], () => setExtra((x) => ({ ...x, [kind]: '' })));
  };

  if (error && !inv) return <p data-testid="agent-tools-error" className="px-3 py-2 text-mini text-app-text-muted">{t('agentTools.error', { message: error })}</p>;
  if (!inv) return <p data-testid="agent-tools-loading" className="px-3 py-2 text-mini text-app-text-muted">{t('agentTools.loading')}</p>;

  const heading = 'flex items-center gap-2 px-3 pt-2 pb-0.5 text-mini font-medium text-app-text-muted';
  const hint = 'px-3 py-1 text-mini text-app-text-muted';
  const link = 'text-app-text underline hover:text-primary';
  // Secondary actions show on hover or focus; on touch they are always there.
  const reveal = 'opacity-0 focus-visible:opacity-100 group-hover:opacity-100 coarse:opacity-100';
  const dot = (state: string) => (state === 'active' ? PALLINO_OK : state === 'needs-auth' ? PALLINO_ATTESA : state === 'failed' ? 'bg-red-600 dark:bg-red-400' : 'bg-app-text-muted/40');

  return (
    <div data-testid="agent-tools-page" className="pb-1">
      <div className={heading}>
        <span className="min-w-0 flex-1 truncate">{t('agentTools.mcp')}</span>
        <button type="button" data-testid="agent-tools-refresh" className={ICON_BUTTON} disabled={busy !== null} aria-label={t('agentTools.refresh')} title={t('agentTools.refresh')} onClick={() => void run('refresh', () => mcpApi.refresh())}>
          <RefreshCw size={12} />
        </button>
      </div>
      {inv.mcp.length === 0 && <p className={hint}>{t('agentTools.none')}</p>}
      <ul>
        {inv.mcp.map((m) => (
          <li key={m.name} data-testid={`agent-tools-mcp-${m.name}`} data-state={m.state} className={`group ${ROW}`}>
            <Plug size={12} className="flex-shrink-0 text-app-text-muted" />
            <span className="min-w-0 flex-1">
              <span className="block truncate text-app-text">{m.name}</span>
              <span className="block truncate text-app-text-muted">
                {m.source} · {t('agentTools.toolCount', { n: m.toolCount })}{m.reason ? ` · ${m.reason}` : ''}
              </span>
              {agents && onLimit && (
                <ul data-testid={`agent-tools-users-${m.name}`} className="mt-1 space-y-0.5">
                  {inv.agents.map((a) => {
                    const allowed = m.agents.includes(a.id);
                    const own = a.filter.mode === 'selected';
                    return (
                      <li key={a.id} data-testid="agent-tools-user" data-access={allowed ? (own ? 'own' : 'inherited') : 'none'} className="flex items-center gap-2">
                        <span className="min-w-0 flex-1 truncate text-app-text">{agents.find((x) => x.id === a.id)?.name || a.name || a.id}</span>
                        <span className="text-app-text-muted">{t(allowed ? (own ? 'system.tools.canUse' : 'system.tools.inherited') : 'system.tools.cannotUse')}</span>
                        <button type="button" data-testid="agent-tools-limit" title={t('system.tools.limitTitle')} onClick={() => onLimit(a.id)} className={`${TEXT_BUTTON} text-app-text hover:bg-app-hover`}>{t('system.tools.limit')}</button>
                      </li>
                    );
                  })}
                  {inv.agents.length === 0 && <li className="text-app-text-muted">{t('system.tools.noUsers')}</li>}
                </ul>
              )}
            </span>
            <span data-testid={`agent-tools-mcp-${m.name}-state`} className="flex-shrink-0 text-app-text-muted">{t(`agentTools.state.${m.state}`)}</span>
            <span className={`h-1.5 w-1.5 flex-shrink-0 rounded-full ${dot(m.state)}`} />
            {m.state === 'needs-auth' && (
              <button type="button" className={`${TEXT_BUTTON} text-app-text hover:bg-app-hover disabled:opacity-50`} disabled={busy === m.name} onClick={() => void authorize(m)}>{t('agentTools.authorize')}</button>
            )}
            {m.state === 'parked' && m.parkedByUser && (
              <button type="button" className={`${ICON_BUTTON} ${reveal}`} disabled={busy === m.name} aria-label={t('agentTools.mount')} title={t('agentTools.mount')} onClick={() => void run(m.name, () => agentToolsApi.configure({ mount: m.name }))}>
                <Plug size={12} />
              </button>
            )}
            {m.state !== 'parked' && (
              <button type="button" className={`${ICON_BUTTON} ${reveal}`} disabled={busy === m.name} aria-label={t('agentTools.disconnect')} title={t('agentTools.disconnect')} onClick={() => void run(m.name, () => agentToolsApi.configure({ park: m.name }))}>
                <Unplug size={12} />
              </button>
            )}
          </li>
        ))}
      </ul>

      <div className={`${heading} border-t border-app-border mt-1`}>{t('agentTools.skills')}</div>
      {inv.skills.length === 0 && <p className={hint}>{t('agentTools.none')}</p>}
      <ul>
        {inv.skills.map((s) => (
          <li key={s.name} data-testid={`agent-tools-skill-${s.name}`} className={ROW}>
            <Sparkles size={12} className="flex-shrink-0 text-app-text-muted" />
            <span className="min-w-0 flex-1">
              <span className="block truncate text-app-text">{s.name}</span>
              <span className="block truncate text-app-text-muted">{s.description || s.source}</span>
            </span>
          </li>
        ))}
      </ul>

      <div className={`${heading} border-t border-app-border mt-1`}>{t('agentTools.clis')}</div>
      {inv.clis.length === 0 && <p data-testid="agent-tools-clis-empty" className={hint}>{t('agentTools.none')}</p>}
      <ul>
        {inv.clis.map((c) => (
          <li key={c.id} data-testid={`agent-tools-cli-${c.id}`} data-installed={c.installed ? 'true' : 'false'} className={ROW}>
            <SquareTerminal size={12} className="flex-shrink-0 text-app-text-muted" />
            <span className="min-w-0 flex-1 truncate text-app-text">{c.name}</span>
            <span className="flex-shrink-0 text-app-text-muted">{c.installed ? t('agentTools.installed') : t('agentTools.missing')}</span>
            <span className={`h-1.5 w-1.5 flex-shrink-0 rounded-full ${c.installed ? PALLINO_OK : 'bg-app-text-muted/40'}`} />
          </li>
        ))}
      </ul>

      <div className={`${heading} border-t border-app-border mt-1`}>{t('agentTools.machines')}</div>
      <p className={hint}>
        {t('agentTools.machinesHint')}{' '}
        <button type="button" data-testid="agent-tools-open-devices" className={link} onClick={() => openUserMenu('devices')}>{t('home.machines')}</button>
      </p>

      <div className={`${heading} border-t border-app-border mt-1`}>{t('agentTools.automations')}</div>
      <p className={hint}>
        {t('agentTools.automationsHint')}{' '}
        <button type="button" data-testid="agent-tools-open-automations" className={link} onClick={() => window.dispatchEvent(new CustomEvent('topics:open-utility', { detail: { type: 'automations' } }))}>{t('automations.open')}</button>
      </p>

      <div className={`${heading} border-t border-app-border mt-1`}>{t('agentTools.sources')}</div>
      {inv.sources.length === 0 && <p className={hint}>{t('agentTools.none')}</p>}
      <ul>
        {inv.sources.map((s) => (
          <li key={`${s.kind}:${s.label}`} className={`group ${ROW} text-app-text-muted`}>
            <span className="min-w-0 flex-1 truncate">
              {s.label}{!s.found ? ` · ${t('agentTools.sourceMissing')}` : ''}{s.extra ? ` · ${t('agentTools.sourceExtra')}` : ''}
            </span>
            {s.extra && (
              <button type="button" data-testid="agent-tools-remove-source" className={`${ICON_BUTTON} ${reveal}`} aria-label={t('agentTools.removeSource')} title={t('agentTools.removeSource')} onClick={() => removeSource(s.kind, s.label)}>
                <Trash2 size={12} />
              </button>
            )}
          </li>
        ))}
      </ul>
      {(['mcp', 'skills'] as const).map((kind) => (
        <form key={kind} className={`${ROW} pt-1`} onSubmit={(e) => { e.preventDefault(); addTyped(kind); }}>
          <input
            data-testid={`agent-tools-add-${kind}-input`}
            value={extra[kind]}
            onChange={(e) => setExtra((x) => ({ ...x, [kind]: e.target.value }))}
            placeholder={t('agentTools.pathPlaceholder')}
            className="min-w-0 flex-1 rounded border border-app-border bg-app-bg px-1.5 py-0.5 text-mini text-app-text coarse:text-compact"
          />
          <button type="submit" className={`${TEXT_BUTTON} text-app-text hover:bg-app-hover`}>{t(kind === 'mcp' ? 'agentTools.addMcp' : 'agentTools.addSkills')}</button>
        </form>
      ))}
    </div>
  );
}
