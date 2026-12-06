/**
 * TOOL SOURCES: one row per source of tools (user server, gateway child, app
 * connector, built-in tool, skill, the on-request catalog) with its startup
 * weight, the sessions of the last 30 days that called it and its lever. The
 * same list is drawn in Strumenti and in Harness; a switch is written once, by
 * the route that owns it (`/api/harness-startup/switch` for deny rules and
 * skills, `/api/tool-sources/park` for a gateway's children), and the list
 * redraws from a fresh read.
 */
import { useCallback, useEffect, useState } from 'react';
import { useLocale, useT } from '../../hooks/useT';
import { readJson } from '../../lib/readJson';
import { apiFetch } from '../../lib/shell/net';
import { shortTokens } from '../../lib/formatTokens';
import { DANGER_TEXT } from '../../lib/popoverStyles';
import { Segmented } from '../Shared/Segmented';
import { Switch } from '../Shared/Switch';
import { SKILL_STATES, type SkillState } from '../../../../shared/harness-startup';
import type { ToolSource, ToolSourcesResponse } from '../../../../shared/tool-sources';

type Load = { state: 'reading' } | { state: 'failed' } | { state: 'ready'; answer: ToolSourcesResponse };

export function ToolSourceList() {
  const tr = useT();
  const locale = useLocale();
  const [load, setLoad] = useState<Load>({ state: 'reading' });
  const [saving, setSaving] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const read = useCallback(async () => {
    const body = (await readJson('/api/tool-sources', { cache: 'no-store' })) as ToolSourcesResponse | null;
    setLoad(body && Array.isArray(body.sources) ? { state: 'ready', answer: body } : { state: 'failed' });
  }, []);
  useEffect(() => { void read(); }, [read]);

  const write = async (source: ToolSource, url: string, body: unknown) => {
    setSaving(source.id);
    setError(null);
    try {
      const r = await apiFetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
      if (!r.ok) setError(source.id);
      await read();
    } catch {
      setError(source.id);
    } finally {
      setSaving(null);
    }
  };

  if (load.state !== 'ready') {
    return <p data-testid="tool-sources-state" className="text-prose text-app-text-muted">{tr(load.state === 'reading' ? 'system.reading' : 'system.toolSources.unreadable')}</p>;
  }
  const { answer } = load;
  const tokens = (n: number) => tr('system.harness.tokens', { n: shortTokens(n, locale) });

  const lever = (s: ToolSource) => {
    const l = s.lever;
    if (!l) return null;
    const busy = saving !== null;
    switch (l.type) {
      case 'deny':
        return (
          <Switch testId={`tool-source-switch-${s.id}`} checked={l.on} disabled={busy || answer.settingsInvalid} label={tr('system.startup.serverSwitch', { name: s.label })}
            onChange={(on) => { void write(s, '/api/harness-startup/switch', { deny: l.rule, on }); }} />
        );
      case 'park':
        return l.parked === null
          ? <span className="text-mini text-app-text-muted">{tr('system.toolSources.gatewayDown')}</span>
          : (
            <Switch testId={`tool-source-switch-${s.id}`} checked={!l.parked} disabled={busy} label={tr('system.toolSources.mountSwitch', { name: s.label })}
              onChange={(mounted) => { void write(s, '/api/tool-sources/park', { gateway: l.gateway, child: l.child, parked: !mounted }); }} />
          );
      case 'skill':
        return l.state === null ? null : (
          <Segmented<SkillState> testId={`tool-source-skill-${s.label}`} value={l.state} disabled={busy || answer.settingsInvalid} ariaLabel={tr('system.startup.skillControl', { name: s.label })}
            options={SKILL_STATES.map((st) => ({ value: st, label: tr(`system.startup.skill.${st}`) }))}
            onChange={(state) => { void write(s, '/api/harness-startup/switch', { skill: l.skill, state }); }} />
        );
      case 'external':
        return <span className="text-mini text-app-text-muted">{tr('system.toolSources.external')}</span>;
      case 'on-request':
        return <span className="text-mini text-app-text-muted">{tr('system.toolSources.onRequest')}</span>;
    }
  };

  const stateText = (s: ToolSource) => {
    const l = s.lever;
    if (l?.type === 'deny') return tr(l.on ? 'system.startup.onNext' : 'system.startup.offNext');
    if (l?.type === 'park' && l.parked !== null) return tr(l.parked ? 'system.toolSources.parked' : 'system.toolSources.mounted');
    return null;
  };

  return (
    <div data-testid="tool-sources" data-session={answer.measuredSession ?? ''} className="space-y-2">
      {answer.scanPending > 0 && (
        <p data-testid="tool-sources-pending" className="text-mini text-app-text-muted">{tr('system.toolSources.pending', { n: answer.scanPending })}</p>
      )}
      {answer.sources.length === 0 && <p className="text-prose text-app-text-secondary">{tr('system.toolSources.empty')}</p>}
      <ul className="space-y-1.5">
        {answer.sources.map((s) => {
          const never = s.sessions === 0 && answer.sessionsTotal > 0;
          const off = (s.lever?.type === 'deny' && !s.lever.on) || (s.lever?.type === 'park' && s.lever.parked === true);
          return (
            <li key={s.id} data-testid="tool-source" data-id={s.id} data-kind={s.kind} data-sessions={s.sessions ?? ''} data-on={String(!off)}>
              <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5">
                <span className={`min-w-0 flex-1 basis-40 truncate text-prose ${off ? 'text-app-text-muted' : 'text-app-text'}`} title={s.path ?? s.id}>
                  {s.gateway ? `${s.gateway} / ${s.label}` : s.label}
                  <span className="ml-1.5 text-mini text-app-text-muted">{tr(`system.toolSources.kind.${s.kind}`)}</span>
                </span>
                {saving === s.id && <span className="text-mini text-app-text-muted">{tr('system.startup.saving')}</span>}
                <span data-testid="tool-source-tokens" className="flex-shrink-0 text-mini tabular-nums text-app-text-secondary">{s.tokens === null ? '' : tokens(s.tokens)}</span>
                {s.sessions !== null && (
                  <span data-testid="tool-source-usage" className={`flex-shrink-0 text-mini tabular-nums ${never ? 'text-app-text' : 'text-app-text-muted'}`}>
                    {tr('system.toolSources.usage', { n: s.sessions, total: answer.sessionsTotal, days: answer.windowDays })}
                  </span>
                )}
                {lever(s)}
              </div>
              {stateText(s) && <p className="text-mini text-app-text-muted">{stateText(s)}</p>}
              {error === s.id && <p data-testid="tool-source-error" role="alert" className={`text-mini ${DANGER_TEXT}`}>{tr('system.startup.failed')}</p>}
            </li>
          );
        })}
      </ul>
    </div>
  );
}
