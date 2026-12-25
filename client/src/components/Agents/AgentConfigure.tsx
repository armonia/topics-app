/**
 * CONFIGURE (AGENTS-02): one row for each thing to know of an agent, opening in
 * place on the sections about it. Each section keeps its own address
 * (`agentsNav.ts`), so a link and a reload open the same one.
 */
import { useEffect, useRef, useState } from 'react';
import { Bot, Brain, ChevronDown, ChevronRight, Clock, MessageSquare, Settings2, Sparkles, Wrench } from 'lucide-react';
import { useLocale, useT } from '../../hooks/useT';
import { useTokenText } from '../../hooks/useTokenText';
import { shortTokens } from '../../lib/formatTokens';
import { PERSONA_GROUPS, PERSONA_LAYER_FILE } from '../System/harnessLayers';
import { apiFetch } from '../../lib/shell/net';
import { useChannelPlaces, useChannelTitles } from '../../state/agentGroups';
import { FIELD, SAVE, AgentJobsSection, AgentModelSection, BTN } from './AgentConfigPieces';
import { ChannelTree } from './ChannelTree';
import { InheritedRow } from './InheritedRow';
import type { ConfigureSection } from './configureSections';
import { useConfigSummary } from './configSummary';
import { useStoppedLog } from './useStoppedLog';
import { useAgo } from './useAgo';
import { CHANNEL_MARKS } from '../../lib/brandIcons';
import { Select } from '../Shared/Select';
import { RowButton } from '../../ui/primitives/Button';
import type { Registry } from '../../state/agentRegistry';
import { parseIdentity, writeIdentity } from '../../../../shared/agent-identity';
import { useTextDraft } from '../../hooks/useTextDraft';
import { DraftConflict } from '../Shared/DraftConflict';

type Agent = Registry['agents'][number];
type Post = (kind: string, body: object) => Promise<boolean>;

const CHANNEL_BRAND: Record<string, string> = { discord: 'Discord', whatsapp: 'WhatsApp', telegram: 'Telegram' };


const STOPPED_REASONS = [
  'da_un_nostro_bot', 'senza_menzione', 'bot_senza_menzione', 'gruppo_spento',
  'gruppo_non_ammesso', 'dm_non_ammesso', 'menziona_altri', 'mittente_non_ammesso',
] as const;
const PAGE_SIZE = 10;

function IdentitySection({ agent, post, onNavigate }: { agent: Agent; post: Post; onNavigate: (s: ConfigureSection) => void }) {
  const tr = useT();
  const [rules, setRules] = useState<string | null>(null);
  useEffect(() => {
    let alive = true;
    void apiFetch(`/api/agent-config/persona?agent=${encodeURIComponent(agent.id)}`, { cache: 'no-store' })
      .then((r) => (r.ok ? r.json() : null))
      .then((body: { layers?: { name: string; content: string }[] } | null) => {
        if (!alive) return;
        setRules(body?.layers?.find((l) => l.name === 'rules')?.content.trim() || '');
      })
      .catch(() => { if (alive) setRules(''); });
    return () => { alive = false; };
  }, [agent.id]);
  const identity = parseIdentity(agent.persona['IDENTITY.md'] ?? '');
  const [name, setName] = useState(identity.name);
  const [soul, setSoul, clearSoul, soulConflict] = useTextDraft(`agent:${agent.id}:soul`, agent.persona['SOUL.md'] ?? '');
  const dirty = name !== identity.name || soul !== (agent.persona['SOUL.md'] ?? '');
  const save = () => {
    void post('persona', { agent: agent.id, file: 'IDENTITY.md', text: writeIdentity(agent.persona['IDENTITY.md'] ?? '', { name }) });
  };
  const saveSoul = () => soulConflict ? undefined : void post('persona', { agent: agent.id, file: 'SOUL.md', text: soul }).then((ok) => { if (ok) clearSoul(soul); });
  return (
    <div className="space-y-4">
      <label className="block text-mini text-app-text-secondary">{tr('agentConfig.identity.name')}
        <input data-testid="agent-identity-name" value={name} onChange={(e) => setName(e.target.value)} className={`mt-1 ${FIELD}`} />
      </label>
      {dirty && name !== identity.name && (
        <button type="button" data-testid="agent-identity-save" onClick={save} className={SAVE}>{tr('agentConfig.save')}</button>
      )}
      <ul>
        <InheritedRow
          title={tr('agentConfig.identity.soul')}
          badge={(agent.persona['SOUL.md'] ?? '').trim() ? tr('agentConfig.tree.own') : tr('agentConfig.inherited.fromBase')}
          detail={(
            <div className="space-y-2">
              <p>{tr('agentConfig.identity.soulBase')}: {tr('agentConfig.inherited.fromBase')}</p>
              <DraftConflict conflict={soulConflict} />
              <label className="block">{tr('agentConfig.identity.soulOwn')}
                <textarea data-testid="agent-soul-own" value={soul} onChange={(e) => setSoul(e.target.value)} rows={5} className={`mt-1 font-mono ${FIELD}`} placeholder={tr('agentConfig.inherited.soulEmpty')} />
              </label>
              <button type="button" data-testid="agent-soul-save" disabled={soul === (agent.persona['SOUL.md'] ?? '') || soul.trim().length < 20} onClick={saveSoul} className={SAVE}>{tr('agentConfig.save')}</button>
            </div>
          )}
          actionLabel={tr('agentConfig.inherited.override')}
          onAction={() => { /* the row's own «Vedi» already opens the editor above */ }}
        />
        <InheritedRow
          title={tr('agentConfig.inherited.rules')}
          badge={tr('agentConfig.inherited.fromUser')}
          detail={rules === null ? null : (rules || tr('agentConfig.inherited.soulEmpty'))}
          actionLabel={tr('agentConfig.inherited.view')}
          onAction={() => { /* read-only here: the user's rules are not an agent-level override */ }}
        />
        <InheritedRow
          title={tr('agentConfig.inherited.tools')}
          badge={tr('agentConfig.tools.all')}
          actionLabel={tr('agentConfig.inherited.filter')}
          onAction={() => onNavigate('tools')}
        />
        <InheritedRow
          title={tr('agentConfig.inherited.memory')}
          badge={tr('agentConfig.memory.own')}
          actionLabel={tr('agentConfig.inherited.filter')}
          onAction={() => onNavigate('memory')}
        />
      </ul>
    </div>
  );
}

function JobSection({ agent, post }: { agent: Agent; post: Post }) {
  const tr = useT();
  const identity = parseIdentity(agent.persona['IDENTITY.md'] ?? '');
  const [job, setJob, clearJob, jobConflict] = useTextDraft(`agent:${agent.id}:job`, identity.job);
  return (
    <label className="block text-mini text-app-text-secondary">{tr('agentConfig.identity.job')}
      <DraftConflict conflict={jobConflict} />
      <input data-testid="agent-job-field" value={job} onChange={(e) => setJob(e.target.value)} className={`mt-1 ${FIELD}`} />
      <button
        type="button" data-testid="agent-job-field-save" disabled={job === identity.job} className={`mt-2 ${SAVE}`}
        onClick={() => jobConflict ? undefined : void post('persona', { agent: agent.id, file: 'IDENTITY.md', text: writeIdentity(agent.persona['IDENTITY.md'] ?? '', { job }) }).then((ok) => { if (ok) clearJob(job); })}
      >{tr('agentConfig.save')}</button>
    </label>
  );
}

function PeopleSection({ agent }: { agent: Agent }) {
  const tr = useT();
  const titles = useChannelTitles();
  const rows = agent.chats.filter((c) => c.chat !== '*' && (c.senders.length || c.denied.length));
  if (rows.length === 0) return <p className="text-mini text-app-text-muted">{tr('agentConfig.tree.noPeople')}</p>;
  return (
    <ul data-testid="agent-people" className="space-y-2">
      {rows.map((c) => {
        const Mark = CHANNEL_MARKS[CHANNEL_BRAND[c.channel] ?? ''];
        return (
          <li key={`${c.channel}:${c.chat}`} className="rounded border border-app-border-light p-2">
            <p className="flex items-center gap-1.5 text-mini font-semibold text-app-text">{Mark && <Mark className="h-3 w-3" aria-hidden />}{titles[c.chat] ?? c.chat}</p>
            {c.senders.map((id) => <p key={`w:${id}`} className="pl-4 text-mini text-app-text-secondary">{id} · {tr('agentConfig.tree.canWrite')}</p>)}
            {c.denied.map((id) => <p key={`d:${id}`} className="pl-4 text-mini text-app-text-secondary">{id} · {tr('agentConfig.tree.excluded')}</p>)}
          </li>
        );
      })}
    </ul>
  );
}

interface AgentPermissionsData {
  policy: { path: string; rules: string | null };
  owners: string[];
  trusted: string[];
  chats: { channel: string; chat: string; account: string; mention: boolean; senders: string[]; denied: string[] }[];
}

function StoppedRegister({ agentId, allAgents }: { agentId: string; allAgents: { id: string; name: string }[] }) {
  const tr = useT();
  const ago = useAgo();
  const titles = useChannelTitles();
  const [agentFilter, setAgentFilter] = useState(agentId);
  const [reasonFilter, setReasonFilter] = useState('');
  const [page, setPage] = useState(1);
  const { rows, total, pageSize } = useStoppedLog({ agent: agentFilter || undefined, reason: reasonFilter || undefined, page, pageSize: PAGE_SIZE });
  const pages = Math.max(1, Math.ceil(total / pageSize));
  const agentName = (id: string) => allAgents.find((a) => a.id === id)?.name ?? id;
  return (
    <div data-testid="agent-permissions-register" className="space-y-2">
      <h3 className="text-prose font-semibold text-app-text">{tr('agentConfig.permissions.register.title')}</h3>
      <div className="flex flex-wrap gap-2">
        <Select
          testId="agent-permissions-agent-filter"
          value={agentFilter}
          ariaLabel={tr('agentConfig.permissions.register.filterAgent')}
          onChange={(v) => { setAgentFilter(v); setPage(1); }}
          className="max-w-full"
          options={[
            { value: '', label: tr('agentConfig.permissions.register.filterAgentAll') },
            ...allAgents.map((a) => ({ value: a.id, label: a.name })),
          ]}
        />
        <Select
          testId="agent-permissions-reason-filter"
          value={reasonFilter}
          ariaLabel={tr('agentConfig.permissions.register.filterReason')}
          onChange={(v) => { setReasonFilter(v); setPage(1); }}
          className="max-w-full"
          options={[
            { value: '', label: tr('agentConfig.permissions.register.filterReasonAll') },
            ...STOPPED_REASONS.map((r) => ({ value: r, label: tr(`agentConfig.permissions.reason.${r}`) })),
          ]}
        />
      </div>
      {rows.length === 0 ? (
        <p className="text-mini text-app-text-muted">{tr('agentConfig.permissions.register.none')}</p>
      ) : (
        <ul className="space-y-1">
          {rows.map((r, i) => {
            const Mark = CHANNEL_MARKS[CHANNEL_BRAND[r.channel ?? ''] ?? ''];
            return (
              <li key={`${r.created}:${i}`} data-testid="agent-permissions-stopped-row" className="flex min-w-0 flex-wrap items-center gap-1.5 rounded border border-app-border-light px-2 py-1 text-mini text-app-text-secondary">
                <span className="flex-shrink-0 text-app-text-muted">{ago(r.created)}</span>
                {Mark && <Mark className="h-3 w-3 flex-shrink-0" aria-hidden />}
                <span className="min-w-0 flex-1 truncate text-app-text">{r.chatTitle ?? titles[r.chat] ?? r.chat}</span>
                <span className="flex-shrink-0 font-semibold text-app-text">{agentName(r.agent)}</span>
                <span className="w-full basis-full truncate sm:w-auto sm:basis-auto">{tr(`agentConfig.permissions.reason.${r.reason}`) || r.reason}</span>
              </li>
            );
          })}
        </ul>
      )}
      {pages > 1 && (
        <div className="flex items-center gap-2 text-mini text-app-text-secondary">
          <button type="button" data-testid="agent-permissions-register-prev" disabled={page <= 1} onClick={() => setPage((p) => p - 1)} className={BTN}>{tr('agentConfig.permissions.register.prev')}</button>
          <span className="whitespace-nowrap">{tr('agentConfig.permissions.register.page', { page, pages })}</span>
          <button type="button" data-testid="agent-permissions-register-next" disabled={page >= pages} onClick={() => setPage((p) => p + 1)} className={BTN}>{tr('agentConfig.permissions.register.next')}</button>
        </div>
      )}
    </div>
  );
}

function PermissionsSection({ agent, allAgents, onNavigate }: { agent: Agent; allAgents: { id: string; name: string }[]; onNavigate: (s: ConfigureSection) => void }) {
  const tr = useT();
  const titles = useChannelTitles();
  const [data, setData] = useState<AgentPermissionsData | null>(null);
  useEffect(() => {
    let alive = true;
    void apiFetch(`/api/agent-permissions?agent=${encodeURIComponent(agent.id)}`, { cache: 'no-store' })
      .then((r) => (r.ok ? r.json() : null))
      .then((body: AgentPermissionsData | null) => { if (alive) setData(body ?? { policy: { path: '', rules: null }, owners: [], trusted: [], chats: [] }); })
      .catch(() => { if (alive) setData({ policy: { path: '', rules: null }, owners: [], trusted: [], chats: [] }); });
    return () => { alive = false; };
  }, [agent.id]);
  if (!data) return null;
  return (
    <div data-testid="agent-permissions" className="space-y-4">
      <ul>
        <InheritedRow
          title={tr('agentConfig.permissions.policy')}
          badge={data.policy.path || tr('agentConfig.permissions.policyNone')}
          detail={data.policy.path ? (data.policy.rules ?? tr('agentConfig.permissions.policyUnreadable')) : undefined}
          actionLabel={tr('agentConfig.inherited.view')}
          onAction={() => { /* the row's own «Vedi» already opens the detail above; the policy module itself is out of scope here */ }}
        />
        <InheritedRow
          title={tr('agentConfig.permissions.owners')}
          badge={tr('agentConfig.permissions.count', { n: data.owners.length })}
          detail={data.owners.length ? data.owners.join(', ') : tr('agentConfig.permissions.none')}
          actionLabel={tr('agentConfig.inherited.view')}
          onAction={() => { /* owners are set in config.json, not editable from this read-only view */ }}
        />
        <InheritedRow
          title={tr('agentConfig.permissions.trusted')}
          badge={tr('agentConfig.permissions.count', { n: data.trusted.length })}
          detail={data.trusted.length ? data.trusted.join(', ') : tr('agentConfig.permissions.none')}
          actionLabel={tr('agentConfig.inherited.view')}
          onAction={() => { /* same as owners: shown, not edited, here */ }}
        />
      </ul>
      {data.chats.length === 0 ? (
        <p className="text-mini text-app-text-muted">{tr('agentConfig.permissions.noChats')}</p>
      ) : (
        <ul data-testid="agent-permissions-chats" className="space-y-2">
          {data.chats.map((c) => {
            const Mark = CHANNEL_MARKS[CHANNEL_BRAND[c.channel] ?? ''];
            return (
              <li key={`${c.channel}:${c.chat}`} className="rounded border border-app-border-light p-2">
                <div className="flex min-w-0 items-center justify-between gap-2">
                  <p className="flex min-w-0 flex-1 items-center gap-1.5 truncate text-mini font-semibold text-app-text">
                    {Mark && <Mark className="h-3 w-3 flex-shrink-0" aria-hidden />}<span className="truncate">{titles[c.chat] ?? c.chat}</span>
                  </p>
                  <button type="button" data-testid="agent-permissions-override" onClick={() => onNavigate('channels')} className="flex-shrink-0 text-mini text-app-text-secondary hover:text-app-text">{tr('agentConfig.inherited.override')}</button>
                </div>
                <p className="text-mini text-app-text-secondary">{c.mention ? tr('agentConfig.permissions.mentionRequired') : tr('agentConfig.permissions.mentionNotRequired')}</p>
                {c.senders.map((id) => <p key={`w:${id}`} className="pl-4 text-mini text-app-text-secondary">{id} · {tr('agentConfig.tree.canWrite')}</p>)}
                {c.denied.map((id) => <p key={`d:${id}`} className="pl-4 text-mini text-app-text-secondary">{id} · {tr('agentConfig.tree.excluded')}</p>)}
              </li>
            );
          })}
        </ul>
      )}
      <StoppedRegister agentId={agent.id} allAgents={allAgents} />
    </div>
  );
}

function ToolsRow({ agentId }: { agentId: string }) {
  const tr = useT();
  const [mode, setMode] = useState<'all' | 'selected' | null>(null);
  const [servers, setServers] = useState<string[]>([]);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  useEffect(() => {
    let alive = true;
    void apiFetch(`/api/agent-tools?agent=${encodeURIComponent(agentId)}`, { cache: 'no-store' })
      .then((r) => (r.ok ? r.json() : null))
      .then((body: { filter?: { mode?: string; servers?: string[] }; servers?: { name: string }[] } | null) => {
        if (!alive || !body) return;
        setMode(body.filter?.mode === 'selected' ? 'selected' : 'all');
        setSelected(new Set(body.filter?.servers ?? []));
        setServers((body.servers ?? []).map((s) => s.name));
      })
      .catch(() => { if (alive) setMode('all'); });
    return () => { alive = false; };
  }, [agentId]);
  const save = (nextMode: 'all' | 'selected', nextServers: Set<string>) => {
    setMode(nextMode);
    void apiFetch('/api/agent-tools/agent-filter', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ agent: agentId, mode: nextMode, servers: [...nextServers] }),
    });
  };
  if (mode === null) return <p className="text-mini text-app-text-muted">{tr('agentConfig.tools.loading')}</p>;
  return (
    <div data-testid="agent-tools-filter" className="space-y-2">
      <div className="flex gap-2">
        <button type="button" data-testid="agent-tools-all" onClick={() => save('all', selected)} className={mode === 'all' ? SAVE : BTN}>{tr('agentConfig.tools.all')}</button>
        <button type="button" data-testid="agent-tools-selected" onClick={() => save('selected', selected)} className={mode === 'selected' ? SAVE : BTN}>{tr('agentConfig.tools.selected')}</button>
      </div>
      {mode === 'selected' && (
        <ul className="space-y-1">
          {servers.map((name) => (
            <li key={name} className="flex items-center gap-2 text-mini text-app-text-secondary">
              <input
                type="checkbox" checked={selected.has(name)}
                onChange={(e) => {
                  const next = new Set(selected);
                  if (e.target.checked) next.add(name); else next.delete(name);
                  setSelected(next);
                  save('selected', next);
                }}
              />
              {name}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function MemorySection({ agentId }: { agentId: string }) {
  const tr = useT();
  const [stores, setStores] = useState<{ id: string; scope: string }[] | null>(null);
  useEffect(() => {
    let alive = true;
    void apiFetch('/api/memory-stores', { cache: 'no-store' })
      .then((r) => (r.ok ? r.json() : null))
      .then((body: { stores?: { id: string; owners?: string[]; scope?: string }[] } | null) => {
        if (!alive || !body) return;
        setStores((body.stores ?? []).filter((s) => !s.owners || s.owners.includes(agentId)).map((s) => ({ id: s.id, scope: s.scope ?? 'own' })));
      })
      .catch(() => { if (alive) setStores([]); });
    return () => { alive = false; };
  }, [agentId]);
  if (stores === null) return null;
  if (stores.length === 0) return <p className="text-mini text-app-text-muted">{tr('agentConfig.memory.none')}</p>;
  return (
    <ul data-testid="agent-memory-stores" className="space-y-1">
      {stores.map((s) => (
        <li key={s.id} className="flex items-center justify-between text-mini text-app-text-secondary">
          <span className="text-app-text">{s.id}</span>
          <span>{tr(`agentConfig.memory.${s.scope === 'shared' ? 'shared' : s.scope === 'readonly' ? 'readonly' : 'own'}` as 'agentConfig.memory.own')}</span>
        </li>
      ))}
    </ul>
  );
}

const CONTEXT_SNAPSHOT_KEY = (agentId: string) => `topics.agentContext.${agentId}`;

function ContextSection({ agentId }: { agentId: string }) {
  const tr = useT();
  const locale = useLocale();
  const tokens = useTokenText();
  const [layers, setLayers] = useState<{ name: string; tokens: number; files?: { name: string; tokens: number }[] }[] | null>(null);
  const [prev, setPrev] = useState<number | null>(null);
  useEffect(() => {
    let alive = true;
    void apiFetch(`/api/agent-config/persona?agent=${encodeURIComponent(agentId)}`, { cache: 'no-store' })
      .then((r) => (r.ok ? r.json() : null))
      .then((body: { layers?: { name: string; tokens: number; files?: { name: string; tokens: number }[] }[] } | null) => {
        if (!alive || !body?.layers) return;
        const total = body.layers.reduce((s, l) => s + l.tokens, 0);
        try {
          const prevTotal = window.localStorage.getItem(CONTEXT_SNAPSHOT_KEY(agentId));
          setPrev(prevTotal === null ? null : Number(prevTotal));
          window.localStorage.setItem(CONTEXT_SNAPSHOT_KEY(agentId), String(total));
        } catch { /* no localStorage (private mode): just skip the comparison */ }
        setLayers(body.layers);
      })
      .catch(() => { if (alive) setLayers([]); });
    return () => { alive = false; };
  }, [agentId]);
  if (layers === null) return null;
  const total = layers.reduce((s, l) => s + l.tokens, 0);
  const delta = prev === null ? null : total - prev;
  return (
    <div data-testid="agent-context" className="space-y-2">
      <p data-testid="agent-context-total" className="text-prose text-app-text">{tokens(total)}</p>
      <p className="text-mini text-app-text-muted">
        {delta === null ? tr('agentConfig.context.vsPrev.none') : delta > 0 ? tr('agentConfig.context.vsPrev.more', { n: shortTokens(delta, locale) }) : delta < 0 ? tr('agentConfig.context.vsPrev.less', { n: shortTokens(-delta, locale) }) : tr('agentConfig.context.vsPrev.same')}
      </p>
      <ul className="space-y-1">
        {PERSONA_GROUPS.map((group) => {
          const own = layers.filter((l) => (group.names as readonly string[]).includes(l.name));
          const files = own.flatMap((l) => l.files ?? (PERSONA_LAYER_FILE[l.name] && l.tokens > 0 ? [{ name: PERSONA_LAYER_FILE[l.name], tokens: l.tokens }] : []));
          const weight = own.reduce((sum, l) => sum + l.tokens, 0);
          return (
            <li key={group.id}>
              <p className="flex items-center justify-between text-mini text-app-text-secondary">
                <span className="text-app-text">{tr(`system.harness.${group.id}`)}</span>
                <span data-testid={`agent-context-layer-${group.id}`} data-tokens={weight} className="tabular-nums">{tokens(weight)}</span>
              </p>
              {files.length > 0 && (
                <ul className="ml-3">
                  {files.map((f) => (
                    <li key={f.name} className="flex items-center justify-between text-mini text-app-text-muted">
                      <span>{f.name}</span><span className="tabular-nums">{tokens(f.tokens)}</span>
                    </li>
                  ))}
                </ul>
              )}
            </li>
          );
        })}
      </ul>
    </div>
  );
}

function FilesSection({ agent }: { agent: Agent }) {
  const tr = useT();
  return (
    <div className="space-y-1 text-mini text-app-text-secondary">
      <p>{tr('agentConfig.files.workspace')}: <span className="text-app-text">{agent.workspace.replace(/^\/Users\/[^/]+/, '~')}</span></p>
      <p className="text-app-text-muted">{tr('agentConfig.files.backups')}</p>
    </div>
  );
}

/** Six things to know of an agent, plus its timed jobs: each row holds the sections about it. */
const ROWS: readonly { id: ConfigureSection; Icon: typeof Bot; sections: readonly ConfigureSection[] }[] = [
  { id: 'identity', Icon: Bot, sections: ['identity', 'job'] },
  { id: 'channels', Icon: MessageSquare, sections: ['channels', 'people', 'permissions'] },
  { id: 'jobs', Icon: Clock, sections: ['jobs'] },
  { id: 'tools', Icon: Wrench, sections: ['tools'] },
  { id: 'memory', Icon: Brain, sections: ['memory'] },
  { id: 'model', Icon: Sparkles, sections: ['model'] },
  { id: 'context', Icon: Settings2, sections: ['context', 'files'] },
];

export function AgentConfigure({
  agent, allAgents, post, section, onSection,
}: {
  agent: Agent; allAgents: { id: string; name: string }[]; post: Post;
  /** The section the address names: its row is open. */
  section: ConfigureSection; onSection: (s: ConfigureSection) => void;
}) {
  const tr = useT();
  const titles = useChannelTitles();
  const places = useChannelPlaces();
  const summary = useConfigSummary(agent);
  // The row of the address opens; closing it leaves them all shut.
  const [shut, setShut] = useState(false);
  const at = useRef<HTMLDivElement | null>(null);
  // A link to a section inside a row lands on that section, not on the row's top.
  useEffect(() => {
    if (section !== 'identity') at.current?.querySelector(`[data-section="${section}"]`)?.scrollIntoView({ block: 'nearest' });
  }, [section]);

  const content = (id: ConfigureSection) => {
    switch (id) {
      case 'identity': return <IdentitySection agent={agent} post={post} onNavigate={onSection} />;
      case 'job': return <JobSection agent={agent} post={post} />;
      case 'channels': return <ChannelTree agent={agent} post={post} allAgents={allAgents} titles={titles} places={places} />;
      case 'people': return <PeopleSection agent={agent} />;
      case 'permissions': return <PermissionsSection agent={agent} allAgents={allAgents} onNavigate={onSection} />;
      case 'jobs': return <AgentJobsSection agent={agent} post={post} />;
      case 'tools': return <ToolsRow agentId={agent.id} />;
      case 'memory': return <MemorySection agentId={agent.id} />;
      case 'model': return <AgentModelSection agent={agent} />;
      case 'context': return <ContextSection agentId={agent.id} />;
      case 'files': return <FilesSection agent={agent} />;
    }
  };

  return (
    <div ref={at} data-testid="agent-configure" className="overflow-hidden rounded border border-app-border bg-surface">
      {ROWS.map(({ id, Icon, sections }) => {
        const open = !shut && sections.includes(section);
        const Chevron = open ? ChevronDown : ChevronRight;
        return (
          <section key={id} data-testid="agent-configure-row" data-row={id} className="border-b border-app-border-subtle last:border-b-0">
            <RowButton
              data-testid="agent-configure-section" aria-expanded={open}
              onClick={() => { if (open) setShut(true); else { setShut(false); onSection(id); } }}
              className="flex min-h-12 items-center gap-3 px-3 py-2"
            >
              <Icon size={16} className="flex-none text-app-text-secondary" aria-hidden="true" />
              <span className="min-w-0 flex-1 text-compact font-medium text-app-text">{tr(`ag.configure.${id}`)}</span>
              {summary[id] && <span data-testid="agent-configure-summary" className="truncate text-mini text-app-text-secondary">{summary[id]}</span>}
              <Chevron size={14} className="flex-none text-app-text-muted" aria-hidden="true" />
            </RowButton>
            {open && (
              <div data-testid="agent-configure-content" className="space-y-5 px-3 pb-4 pl-10 @max-3xl:pl-3">
                {sections.map((s) => (
                  <div key={s} data-section={s}>
                    {sections.length > 1 && <h3 className="m-0 mb-2 text-compact font-semibold text-app-text">{tr(`agentConfig.section.${s}` as 'agentConfig.section.identity')}</h3>}
                    {content(s)}
                  </div>
                ))}
              </div>
            )}
          </section>
        );
      })}
    </div>
  );
}
