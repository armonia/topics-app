/**
 * SESSION STARTUP: what a new Claude Code session reads before its first word,
 * measured on a real session's first request. The total and where it comes
 * from (session, time, folder, a picker over the last ten), one bar split by
 * group, then each group's rows heaviest first. A tool server has its on/off
 * switch, the built-in tools and the skill listing open into one control per
 * tool or skill, a file says where it is changed. Every switch writes one key
 * of the user's settings through `/api/harness-startup/switch`, and the page
 * redraws from the settings the route answers, never from what it hoped to
 * write.
 */
import { FoldArrow } from '../../ui/primitives/FoldArrow';
import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { Info } from 'lucide-react';
import { useLocale, useT } from '../../hooks/useT';
import { readJson } from '../../lib/readJson';
import { apiFetch } from '../../lib/shell/net';
import { shortTokens } from '../../lib/formatTokens';
import { DANGER_TEXT, WARNING_TEXT } from '../../lib/popoverStyles';
import { Button } from '../../ui/primitives/Button';
import { Select } from '../Shared/Select';
import { Segmented } from '../Shared/Segmented';
import { Switch } from '../Shared/Switch';
import { openSystemPlace } from './systemNav';
import { settingsFrom, startupView, type StartupRow } from './startupView';
import { SKILL_STATES, STARTUP_HARNESSES, type StartupHarness, type HarnessStartupResponse, type HarnessStartupSwitch, type SkillState } from '../../../../shared/harness-startup';

/** One accent in steps, then the neutral greys: the design system has no chart palette of its own. */
const GROUP_COLOR: Record<string, string> = {
  harness: 'bg-primary',
  tools: 'bg-primary/75',
  instructions: 'bg-primary/55',
  memory: 'bg-primary/40',
  listings: 'bg-primary/25',
  style: 'bg-app-text-secondary/60',
  hooks: 'bg-app-text-muted/40',
  prompt: 'bg-app-text-faint/40',
};

/** The layers whose name the page gives in the reader's language; the others carry their own. */
const NAMED_KINDS = new Set(['harness', 'builtin-tools', 'skills', 'deferred-tools', 'agents', 'prompt', 'mcp-instructions']);
/** Layers that are their whole group: alone in it, a row would repeat the group's own line. */
const WHOLE_GROUP_KINDS = new Set(['harness', 'prompt']);

type Load = { state: 'reading' } | { state: 'failed' } | { state: 'ready'; answer: HarnessStartupResponse };
interface RowError { key: string; text: string }

const folderOf = (path: string) => path.split(/[\\/]/).filter(Boolean).at(-1) ?? path;

export function SystemStartup() {
  const tr = useT();
  const locale = useLocale();
  const [harness, setHarness] = useState<StartupHarness>('claude-code');
  const [session, setSession] = useState<string | null>(null);
  const [load, setLoad] = useState<Load>({ state: 'reading' });
  const [touched, setTouched] = useState<ReadonlySet<string>>(() => new Set());
  const [saving, setSaving] = useState<string | null>(null);
  const [error, setError] = useState<RowError | null>(null);
  const [open, setOpen] = useState<ReadonlySet<string>>(() => new Set());

  useEffect(() => {
    let alive = true;
    const query = `?harness=${harness}${session ? `&session=${encodeURIComponent(session)}` : ''}`;
    void readJson(`/api/harness-startup${query}`, { cache: 'no-store' }).then((body) => {
      if (!alive) return;
      const answer = body as HarnessStartupResponse | null;
      setLoad(answer && 'latest' in answer && settingsFrom(answer.settings) ? { state: 'ready', answer } : { state: 'failed' });
    });
    return () => { alive = false; };
  }, [session, harness]);

  const answer = load.state === 'ready' ? load.answer : null;
  const view = useMemo(() => (answer?.latest ? startupView(answer.latest, answer.settings, touched, answer.serverNames) : null), [answer, touched]);

  const when = (iso: string | null) => (iso ? new Date(iso).toLocaleString(locale, { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) : '');
  const tokens = (n: number) => tr('system.harness.tokens', { n: shortTokens(n, locale) });
  const percent = (n: number) => `${n.toLocaleString(locale, { maximumFractionDigits: 1 })}%`;
  const groupName = (group: string) => tr(`system.startup.group.${group}`);
  const rowLabel = (row: StartupRow) => (NAMED_KINDS.has(row.kind) ? tr(`system.startup.layer.${row.kind}`, { name: row.label }) : row.label);
  const toggle = (key: string) => setOpen((o) => { const next = new Set(o); if (!next.delete(key)) next.add(key); return next; });

  /** One write, one key: the route answers the settings as they are on disk now. */
  const write = async (key: string, body: HarnessStartupSwitch) => {
    setSaving(key);
    setError(null);
    try {
      const r = await apiFetch('/api/harness-startup/switch', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
      const next = r.ok ? settingsFrom(await r.json().catch(() => null)) : null;
      if (!next) { setError({ key, text: tr(r.status === 409 ? 'system.startup.invalidSettings' : 'system.startup.failed') }); return; }
      setLoad((l) => (l.state === 'ready' ? { state: 'ready', answer: { ...l.answer, settings: next } } : l));
      if ('deny' in body) setTouched((t) => new Set(t).add(body.deny));
    } catch {
      setError({ key, text: tr('system.startup.failed') });
    } finally {
      setSaving(null);
    }
  };

  const latest = answer?.latest ?? null;
  const header = (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
      <h3 className="text-prose font-semibold text-app-text">{tr('system.startup.title')}</h3>
      <Select
        testId="startup-harness"
        value={harness}
        onChange={(h) => { setHarness(h as StartupHarness); setSession(null); setTouched(new Set()); setOpen(new Set()); setError(null); setLoad({ state: 'reading' }); }}
        ariaLabel={tr('system.startup.harness')}
        options={STARTUP_HARNESSES.map((h) => ({ value: h, label: tr(`system.startup.harness.${h}`) }))}
      />
      {answer && latest && answer.recent.length > 0 && (
        <Select
          testId="startup-pick"
          className="ml-auto min-w-0 max-w-full"
          align="right"
          value={latest.session}
          onChange={(s) => { setSession(s); setTouched(new Set()); setOpen(new Set()); setError(null); }}
          ariaLabel={tr('system.startup.pick')}
          options={[
            ...answer.recent.map((r) => ({ value: r.session, label: `${when(r.at) || r.session.slice(0, 8)} · ${tokens(r.total)}`, hint: r.cwd ? folderOf(r.cwd) : undefined })),
            ...(answer.recent.some((r) => r.session === latest.session) ? [] : [{ value: latest.session, label: `${when(latest.at) || latest.session.slice(0, 8)} · ${tokens(latest.total)}` }]),
          ]}
        />
      )}
    </div>
  );

  if (!answer || !latest || !view) {
    return (
      <div data-testid="startup" className="space-y-2">
        {header}
        {load.state === 'reading' && <p className="text-prose text-app-text-muted">{tr('system.reading')}</p>}
        {load.state === 'failed' && <p data-testid="startup-unreadable" className="text-prose text-app-text-secondary">{tr('system.startup.unreadable')}</p>}
        {answer && (
          <p data-testid="startup-missing" data-harness={answer.harness} className="text-prose text-app-text-secondary">
            {answer.harness === 'claude-code'
              ? tr('system.startup.missing', { version: answer.recordedSince })
              : tr(`system.startup.missing.${answer.missing?.reason ?? 'no-request'}`, { harness: tr(`system.startup.harness.${answer.harness}`), how: answer.missing?.how ?? '' })}
          </p>
        )}
      </div>
    );
  }

  const weighed = view.groups.filter((g) => g.tokens > 0);
  const dot = (group: string) => <span aria-hidden="true" className={`h-2 w-2 flex-shrink-0 rounded-full ${GROUP_COLOR[group]}`} />;
  const errorLine = (key: string) => error?.key === key && (
    <p data-testid="startup-error" role="alert" className={`mt-0.5 text-mini ${DANGER_TEXT}`}>{error.text}</p>
  );
  const savingLine = (key: string) => saving === key && <span className="text-mini text-app-text-muted">{tr('system.startup.saving')}</span>;
  const nextLine = (on: boolean) => (
    <p data-testid="startup-row-next" className="text-mini text-app-text-muted">{tr(on ? 'system.startup.onNext' : 'system.startup.offNext')}</p>
  );
  const denySwitch = (rule: string, on: boolean, name: string) => (
    <Switch
      testId={`startup-switch-${rule}`}
      checked={on}
      disabled={saving !== null}
      label={tr('system.startup.serverSwitch', { name })}
      onChange={(next) => { void write(`deny:${rule}`, { deny: rule, on: next }); }}
    />
  );
  const figures = (tokenCount: number | null, share: number | null, muted: boolean) => (
    <>
      <span data-testid="startup-row-tokens" className={`flex-shrink-0 text-mini tabular-nums ${muted ? 'text-app-text-muted' : 'text-app-text-secondary'}`}>{tokenCount === null ? '' : tokens(tokenCount)}</span>
      <span className="w-11 flex-shrink-0 text-right text-mini tabular-nums text-app-text-muted @max-xs:hidden">{share === null ? '' : percent(share)}</span>
    </>
  );

  const skillList = (row: StartupRow) => (
    <ul data-testid="startup-skills" className="mt-1.5 space-y-1.5 pl-5 @max-xs:pl-0">
      {row.skills!.map((skill) => (
        <li key={skill.name} data-testid="startup-skill" data-skill={skill.name} data-state={skill.state ?? 'other'}>
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
            <span className="min-w-0 flex-1 basis-32 truncate text-mini text-app-text">{skill.name}</span>
            {skill.tokens !== null && <span className="flex-shrink-0 text-mini tabular-nums text-app-text-muted">{tokens(skill.tokens)}</span>}
            {savingLine(`skill:${skill.name}`)}
            <Segmented<SkillState>
              testId={`startup-skill-state-${skill.name}`}
              className="@max-xs:w-full @max-xs:[&>[role=radio]]:px-1"
              value={skill.state ?? 'on'}
              unset={skill.state === null}
              disabled={saving !== null}
              ariaLabel={tr('system.startup.skillControl', { name: skill.name })}
              options={SKILL_STATES.map((s) => ({ value: s, label: tr(`system.startup.skill.${s}`) }))}
              onChange={(state) => { void write(`skill:${skill.name}`, { skill: skill.name, state }); }}
            />
          </div>
          {errorLine(`skill:${skill.name}`)}
        </li>
      ))}
    </ul>
  );

  const toolList = (row: StartupRow) => (
    <ul data-testid="startup-tools" className="mt-1.5 space-y-1 pl-5 @max-xs:pl-0">
      {row.tools!.map((tool) => (
        <li key={tool.name} data-testid="startup-tool" data-tool={tool.name} data-on={String(tool.on)}>
          <div className="flex min-w-0 items-center gap-2">
            <span className={`min-w-0 flex-1 truncate text-mini ${tool.on ? 'text-app-text' : 'text-app-text-muted'}`}>{tool.name}</span>
            {savingLine(`deny:${tool.name}`)}
            <span className="flex-shrink-0 text-mini tabular-nums text-app-text-muted">{tokens(tool.tokens)}</span>
            {tool.deny && denySwitch(tool.deny, tool.on, tool.name)}
          </div>
          {tool.nextSession && saving !== `deny:${tool.name}` && nextLine(tool.on)}
          {errorLine(`deny:${tool.name}`)}
        </li>
      ))}
    </ul>
  );

  const rowView = (group: string, row: StartupRow) => {
    const off = row.on === false;
    const list = row.skills ?? row.tools;
    const expanded = open.has(row.key);
    const saveKey = row.deny ? `deny:${row.deny}` : row.key;
    let title: ReactNode = (
      <span className={`min-w-0 flex-1 truncate text-prose ${off ? 'text-app-text-muted' : 'text-app-text'}`} title={row.path ?? row.label}>{rowLabel(row)}</span>
    );
    if (list) {
      title = (
        // The wrapper carries the test id and takes the row's free width; the label inside it truncates.
        <span data-testid={`startup-expand-${row.kind}`} data-open={String(expanded)} className="flex min-w-0 flex-1">
          <Button
            variant="ghost" expanded={expanded} onClick={() => toggle(row.key)}
            className="-ml-2.5 max-w-full"
            trailing={<span className="flex-shrink-0 font-normal text-mini text-app-text-muted @max-xs:hidden">{tr(row.skills ? 'system.startup.skillsCount' : 'system.startup.toolsCount', { n: list.length })}</span>}
          >
            <FoldArrow open={expanded} className="text-app-text-muted" />
            <span className="min-w-0 truncate">{rowLabel(row)}</span>
          </Button>
        </span>
      );
    }
    return (
      <li key={row.key} data-testid="startup-row" data-key={row.key} data-kind={row.kind} data-group={group} data-on={row.on === undefined ? undefined : String(row.on)}>
        <div className="flex min-w-0 items-center gap-2">
          {title}
          {savingLine(saveKey)}
          {figures(row.tokens, row.percent, off)}
          {row.deny && denySwitch(row.deny, !off, rowLabel(row))}
        </div>
        {row.nextSession && saving !== saveKey && nextLine(!off)}
        {row.path && (
          <div data-testid="startup-row-where" className="flex flex-wrap items-center gap-x-1 text-mini text-app-text-muted">
            <span className="min-w-0 [overflow-wrap:anywhere]">{tr('system.harness.changeAt')}: {row.path}</span>
            {row.kind === 'memory-index' && (
              <span data-testid="startup-where-memory" className="inline-flex">
                <Button variant="ghost" size="sm" onClick={() => openSystemPlace('memory')}>{tr('system.startup.whereMemory')}</Button>
              </span>
            )}
          </div>
        )}
        {row.conflicts?.map((text) => (
          <p key={text} data-testid="startup-row-conflict" className={`text-mini ${WARNING_TEXT}`}>{tr('system.startup.conflict', { text })}</p>
        ))}
        {errorLine(saveKey)}
        {expanded && row.skills && skillList(row)}
        {expanded && row.tools && toolList(row)}
      </li>
    );
  };

  return (
    // A container: in the narrowest column (768 px with the sidebar open, about 250 px) the rows drop the
    // share and the count and the skill control takes a line of its own, instead of hiding the names.
    <div data-testid="startup" data-session={latest.session} className="@container space-y-3">
      {header}
      <p className="text-prose text-app-text-secondary">{tr('system.startup.intro')}</p>
      {answer.settingsInvalid && (
        <p data-testid="startup-settings-invalid" role="alert" className={`text-prose ${WARNING_TEXT}`}>{tr('system.startup.settingsInvalid')}</p>
      )}

      <div>
        <p className="flex flex-wrap items-baseline gap-x-2">
          <span data-testid="startup-total" data-estimated={String(view.estimated)} className="text-display font-semibold tabular-nums text-app-text">{view.total.toLocaleString(locale)}</span>
          <span className="text-prose text-app-text-secondary">{tr('system.startup.unit')}</span>
        </p>
        <p data-testid="startup-total-kind" className="text-mini text-app-text-muted">{tr(view.estimated ? 'system.startup.estimate' : 'system.startup.exact')}</p>
        <p data-testid="startup-from" className="text-mini text-app-text-secondary" title={latest.cwd ?? undefined}>
          {latest.cwd
            ? tr('system.startup.from', { when: when(latest.at) || latest.session.slice(0, 8), project: folderOf(latest.cwd) })
            : tr('system.startup.fromNoProject', { when: when(latest.at) || latest.session.slice(0, 8) })}
        </p>
      </div>

      <div
        data-testid="startup-bar" role="img"
        aria-label={tr('system.startup.bar', { groups: weighed.map((g) => `${groupName(g.group)} ${tokens(g.tokens)}`).join(', ') })}
        className="flex h-2.5 w-full gap-px overflow-hidden rounded-full bg-app-inset"
      >
        {weighed.map((g) => (
          // Grown by weight rather than sized in percent: the one-pixel gaps then come out of the segments, not past the end.
          <span key={g.group} data-testid={`startup-bar-${g.group}`} className={`h-full min-w-px basis-0 ${GROUP_COLOR[g.group]}`} style={{ flexGrow: g.tokens }} />
        ))}
      </div>
      <ul data-testid="startup-legend" className="flex flex-wrap gap-x-3 gap-y-1">
        {weighed.map((g) => (
          <li key={g.group} className="flex items-center gap-1.5 text-mini text-app-text-secondary">
            {dot(g.group)}
            {groupName(g.group)}
            <span className="tabular-nums text-app-text-muted">{shortTokens(g.tokens, locale)}</span>
          </li>
        ))}
      </ul>

      <div className="space-y-2">
        {view.groups.map((g) => (
          <section key={g.group} data-testid={`startup-group-${g.group}`} className="rounded border border-app-border p-3">
            <div className="flex items-center gap-2">
              {dot(g.group)}
              <h4 className="min-w-0 flex-1 truncate text-prose font-medium text-app-text">{groupName(g.group)}</h4>
              <span data-testid="startup-group-tokens" className="flex-shrink-0 text-mini tabular-nums text-app-text-secondary">{tokens(g.tokens)}</span>
              <span className="w-11 flex-shrink-0 text-right text-mini tabular-nums text-app-text-muted @max-xs:hidden">{percent(g.percent)}</span>
            </div>
            {!(g.rows.length === 1 && WHOLE_GROUP_KINDS.has(g.rows[0].kind)) && (
              <ul className="mt-2 space-y-1.5">{g.rows.map((row) => rowView(g.group, row))}</ul>
            )}
          </section>
        ))}
      </div>

      {answer.switchable ? (
      <p data-testid="startup-next-session" className="flex items-center gap-1.5 text-mini text-app-text-secondary">
        <Info size={12} aria-hidden="true" className="flex-shrink-0" />
        {tr('system.startup.nextSession')}
      </p>
      ) : (
        <p data-testid="startup-measure-only" className="text-mini text-app-text-secondary">{tr('system.startup.measureOnly', { harness: tr(`system.startup.harness.${answer.harness}`) })}</p>
      )}
    </div>
  );
}
