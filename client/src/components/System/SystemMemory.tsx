/**
 * MEMORIE: three sentences on what a memory is (index, cards, where it holds),
 * a search over every store with the results grouped by store, the list of
 * stores with whom they reach (amber when nobody receives one), and the card
 * itself: type, date, links, text, edit and archive. All of it is Topics' own
 * routes (`/api/memory-stores`); no outside service.
 */
import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { Archive, Search, TriangleAlert } from 'lucide-react';
import { useT } from '../../hooks/useT';
import { readJson } from '../../lib/readJson';
import { apiFetch } from '../../lib/shell/net';
import { WARNING_TEXT } from '../../lib/popoverStyles';
import { useAgentRegistry } from '../../state/agentRegistry';
import { refreshSystemHealth } from '../../state/systemHealth';
import { fileChanged, openLeft, saveFile, saveOver, throwAway, typed, type FileNotice, type FileSource } from '../../lib/fileEdits';
import { useUnsavedText } from '../../hooks/useUnsavedText';
import { UnsavedNotice } from '../Editor/UnsavedNotice';
import { BTN, FIELD, SAVE } from '../Agents/AgentConfigPieces';
import { parseCard, storeLabel } from './memoryCard';
import { openAgentPlace } from './systemNav';

interface Store {
  id: string;
  kind: 'agent' | 'project';
  ownerAgentId: string | null;
  index: { lines: number; overLimit: boolean } | null;
  cards: { file: string; name: string; description: string; type: string }[];
  receivedBy: string[];
  readableBy: string[];
  role?: 'source' | 'reader' | 'index' | 'retired';
}
interface Handoff { id: string; fromSession: string | null; toSession: string | null; toCard: string | null; body: string; createdAt: string; deliveredAt: string | null; deliveredTo: string | null }
interface Problem { storeId: string; kind: string; text: string }
interface Result { storeId: string; file: string; name: string; description: string; type: string; snippet: string }
interface Open { storeId: string; file: string; content: string }

const cardUrl = (storeId: string, file: string) => `/api/memory-stores/${encodeURIComponent(storeId)}/cards/${encodeURIComponent(file)}`;

export function SystemMemory() {
  const tr = useT();
  const { reg } = useAgentRegistry();
  const [stores, setStores] = useState<Store[] | null>(null);
  const [problems, setProblems] = useState<Problem[]>([]);
  const [query, setQuery] = useState('');
  const [results, setResults] = useState<Result[] | null>(null);
  const [open, setOpen] = useState<Open | null>(null);
  const [draft, setDraft] = useState('');
  const [note, setNote] = useState<string | null>(null);
  // A card is a file: what is typed in it and not saved is kept like any other (WINDOW-08).
  const unsaved = useUnsavedText('memory');
  const [source, setSource] = useState<FileSource | null>(null);
  const [notice, setNotice] = useState<FileNotice | null>(null);
  const [handoffs, setHandoffs] = useState<Handoff[]>([]);
  const [projects, setProjects] = useState<{ name: string; path: string }[]>([]);

  const load = useCallback(async () => {
    const body = await readJson('/api/memory-stores', { cache: 'no-store' }) as { stores?: Store[]; problems?: Problem[] } | null;
    if (body?.stores) { setStores(body.stores); setProblems(body.problems ?? []); }
    const h = await readJson('/api/handoffs', { cache: 'no-store' }) as { handoffs?: Handoff[] } | null;
    if (h?.handoffs) setHandoffs(h.handoffs);
  }, []);
  // eslint-disable-next-line react-hooks/set-state-in-effect -- the read starts on mount; the state is set when the fetch resolves
  useEffect(() => { void load(); }, [load]);

  useEffect(() => {
    let alive = true;
    void readJson('/api/projects').then((b) => { const list = (b as { projects?: { name: string; path: string }[] } | null)?.projects; if (alive && list) setProjects(list); });
    return () => { alive = false; };
  }, []);

  const label = (storeId: string) => storeLabel(storeId, reg?.agents ?? [], projects);
  const nameOf = (id: string) => reg?.agents.find((a) => a.id === id)?.name || id;
  const search = async (e: FormEvent) => {
    e.preventDefault();
    if (!query.trim()) { setResults(null); return; }
    const body = await readJson(`/api/memory-stores/search?q=${encodeURIComponent(query.trim())}`) as { results?: Result[] } | null;
    setResults(body?.results ?? []);
  };
  const read = async (storeId: string, file: string) => {
    const url = cardUrl(storeId, file);
    const current = async () => (await readJson(url, { cache: 'no-store' }) as { content?: string } | null)?.content;
    const content = await current();
    // Not read: an empty text here would be saved over the card.
    if (content === undefined) { setNote(tr('system.memory.failed')); return; }
    if (source) unsaved.letGo(source.openAs);
    const write = async (text: string, expected?: string) => {
      const now = await current() ?? null;
      if (expected !== undefined && now !== expected && now !== text) throw fileChanged(now);
      const r = await apiFetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ content: text }) });
      if (!r.ok) throw new Error(tr('system.memory.failed'));
    };
    const read: FileSource = { file: url, openAs: url, base: content, write, saving: Promise.resolve() };
    const left = await openLeft(unsaved, read);
    setOpen({ storeId, file, content });
    setSource(left?.source ?? read);
    setNotice(left?.notice ?? null);
    setDraft(left?.text ?? content);
    setNote(null);
  };
  const close = () => {
    if (source) unsaved.letGo(source.openAs);
    setSource(null);
    setNotice(null);
    setOpen(null);
  };
  const save = async () => {
    if (!open || !source) return;
    try {
      const next = await (notice ? saveOver(unsaved, source, notice, draft) : saveFile(unsaved, source, draft));
      setNotice(next);
      setNote(next ? null : tr('system.memory.saved'));
      if (!next) setOpen({ ...open, content: draft });
    } catch {
      setNote(tr('system.memory.failed'));
    }
  };
  const archive = async () => {
    if (!open) return;
    const r = await apiFetch(`${cardUrl(open.storeId, open.file)}/archive`, { method: 'POST' });
    if (!r.ok) { setNote(tr('system.memory.failed')); return; }
    // Archived by the person: there is no card left to write.
    if (source) unsaved.settle(source.openAs);
    close();
    setResults(null);
    await load();
    refreshSystemHealth();
  };

  const parsed = open ? parseCard(open.content) : null;
  const store = open ? stores?.find((s) => s.id === open.storeId) : null;
  const byStore = new Map<string, Result[]>();
  for (const r of results ?? []) byStore.set(r.storeId, [...(byStore.get(r.storeId) ?? []), r]);

  return (
    <section data-testid="system-memory" className="max-w-3xl space-y-4">
      <h2 className="text-body font-semibold text-app-text">{tr('system.memory.title')}</h2>
      <p data-testid="memory-explainer" className="text-prose text-app-text-secondary">
        {tr('system.memory.index')} {tr('system.memory.cards')} {tr('system.memory.scope')}
      </p>

      <form onSubmit={(e) => { void search(e); }} className="flex gap-2">
        <input data-testid="memory-search-input" value={query} onChange={(e) => setQuery(e.target.value)} placeholder={tr('system.memory.searchPlaceholder')} className={FIELD} />
        <button type="submit" data-testid="memory-search-go" className={SAVE}><Search size={12} aria-hidden="true" className="mr-1 inline" />{tr('system.memory.search')}</button>
      </form>

      {results && (
        <div data-testid="memory-results" className="space-y-3">
          {results.length === 0 && <p className="text-prose text-app-text-muted">{tr('system.memory.noResults')}</p>}
          {[...byStore.entries()].map(([storeId, list]) => (
            <div key={storeId} data-testid="memory-result-store" data-store={storeId}>
              <h3 className="mb-1 text-mini font-semibold uppercase tracking-wide text-app-text-muted">{label(storeId)}</h3>
              <ul className="space-y-1">
                {list.map((r) => (
                  <li key={r.file}>
                    <button type="button" data-testid="memory-result" onClick={() => { void read(r.storeId, r.file); }} className="w-full rounded border border-app-border p-2 text-left hover:bg-app-hover">
                      <span className="block text-prose text-app-text">{r.name || r.file}</span>
                      <span className="block truncate text-mini text-app-text-muted">{r.snippet}</span>
                    </button>
                  </li>
                ))}
              </ul>
            </div>
          ))}
        </div>
      )}

      {open && parsed && (
        <div data-testid="memory-card" className="space-y-2 rounded border border-app-border p-3">
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-mini text-app-text-muted">
            <span className="font-medium text-app-text">{open.file}</span>
            <span data-testid="memory-card-store">{label(open.storeId)}</span>
            <span data-testid="memory-card-type">{tr('system.memory.type')}: {parsed.type || tr('system.memory.none')}</span>
            <span data-testid="memory-card-date">{tr('system.memory.date')}: {parsed.date ?? tr('system.memory.none')}</span>
          </div>
          <div data-testid="memory-card-links" className="flex flex-wrap items-center gap-1.5 text-mini">
            <span className="text-app-text-muted">{tr('system.memory.links')}:</span>
            {parsed.links.length === 0 && <span className="text-app-text-muted">{tr('system.memory.none')}</span>}
            {parsed.links.map((l) => {
              const target = store?.cards.find((c) => c.file === `${l}.md` || c.name === l);
              return target
                ? <button key={l} type="button" data-testid="memory-card-link" onClick={() => { void read(open.storeId, target.file); }} className="rounded-full border border-app-border px-2 py-0.5 text-app-text hover:bg-app-hover">{l}</button>
                : <span key={l} className="rounded-full border border-dashed border-app-border px-2 py-0.5 text-app-text-muted">{l}</span>;
            })}
          </div>
          {notice && source && (
            <UnsavedNotice notice={notice} text={draft} filename={open.file} onSave={() => { void save(); }} onThrowAway={() => { const text = throwAway(unsaved, source, notice); setDraft(text); setOpen({ ...open, content: text }); setNotice(null); }} />
          )}
          <textarea data-testid="memory-card-text" value={draft} onChange={(e) => { setDraft(e.target.value); if (source) setNotice(typed(unsaved, source, e.target.value, notice)); }} rows={10} className={`${FIELD} font-mono peer-data-[comparing=true]/unsaved:hidden`} />
          <div className="flex items-center gap-2">
            <button type="button" data-testid="memory-card-save" disabled={draft === open.content && !notice} onClick={() => { void save(); }} className={SAVE}>{tr('system.memory.save')}</button>
            <button type="button" data-testid="memory-card-archive" onClick={() => { void archive(); }} className={BTN}><Archive size={12} aria-hidden="true" className="mr-1 inline" />{tr('system.memory.archive')}</button>
            <button type="button" onClick={close} className={BTN}>{tr('system.memory.close')}</button>
            {note && <span className="text-mini text-app-text-muted">{note}</span>}
          </div>
        </div>
      )}

      {handoffs.length > 0 && (
        <div data-testid="memory-handoffs">
          <h3 className="mb-1 text-prose font-semibold text-app-text">{tr('system.memory.handoffs')}</h3>
          <ul className="space-y-1">
            {handoffs.map((h) => (
              <li key={h.id} data-testid="memory-handoff" data-delivered={h.deliveredAt ? 'true' : 'false'} className="rounded border border-app-border p-2 text-mini text-app-text-secondary">
                <span className="text-app-text">{h.toCard ? tr('system.memory.handoffToCard', { id: h.toCard }) : h.toSession ? tr('system.memory.handoffToSession', { id: h.toSession }) : tr('system.memory.handoffNoAddressee')}</span>
                {' · '}
                {h.deliveredAt ? tr('system.memory.handoffDelivered', { at: new Date(h.deliveredAt).toLocaleString(), to: h.deliveredTo ?? '' }) : tr('system.memory.handoffWaiting')}
              </li>
            ))}
          </ul>
        </div>
      )}

      <div>
        <h3 className="mb-1 text-prose font-semibold text-app-text">{tr('system.memory.stores')}</h3>
        {stores === null ? <p className="text-prose text-app-text-muted">{tr('system.reading')}</p> : stores.length === 0 ? (
          <p className="text-prose text-app-text-muted">{tr('system.memory.noStores')}</p>
        ) : (
          <ul className="space-y-2">
            {stores.map((s) => {
              const own = problems.filter((p) => p.storeId === s.id);
              const unreceived = own.some((p) => p.kind === 'unreceived');
              return (
                <li key={s.id} data-testid="memory-store" data-store={s.id} className="rounded border border-app-border p-2.5">
                  <div className="flex flex-wrap items-baseline gap-x-3">
                    <span className="text-prose font-medium text-app-text">{label(s.id)}</span>
                    <span className="text-mini text-app-text-muted">{tr(s.cards.length === 1 ? 'system.memory.cardOne' : 'system.memory.cardCount', { n: s.cards.length })}</span>
                    {s.role && <span data-testid="memory-store-role" className="text-mini text-app-text-muted">{tr(`system.memory.role.${s.role}`)}</span>}
                    <span className="text-mini text-app-text-muted">{s.index ? tr('system.memory.indexLines', { n: s.index.lines }) : tr('system.memory.noIndex')}</span>
                  </div>
                  <p className="text-mini text-app-text-secondary">
                    {s.receivedBy.length > 0 ? tr('system.memory.receivedBy', { who: s.receivedBy.map(nameOf).join(', ') }) : tr('system.memory.receivedByNone')}
                    {s.readableBy.length > 0 && ` · ${tr('system.memory.readableBy', { who: s.readableBy.map(nameOf).join(', ') })}`}
                  </p>
                  {unreceived && (
                    <p data-testid="memory-store-unreceived" className={`mt-1 flex items-center gap-1.5 text-mini ${WARNING_TEXT}`}>
                      <TriangleAlert size={12} aria-hidden="true" />{tr('system.memory.unreceived')}
                      {s.ownerAgentId && <button type="button" data-testid="memory-store-fix" onClick={() => openAgentPlace(s.ownerAgentId!, 'memory')} className={BTN}>{tr('system.memory.openMemory')}</button>}
                    </p>
                  )}
                  {own.filter((p) => p.kind !== 'unreceived').map((p) => <p key={p.kind} className={`mt-1 text-mini ${WARNING_TEXT}`}>{p.text}</p>)}
                  <ul className="mt-1.5 flex flex-wrap gap-1">
                    {s.cards.slice(0, 12).map((c) => (
                      <li key={c.file}><button type="button" data-testid="memory-store-card" onClick={() => { void read(s.id, c.file); }} className="rounded border border-app-border px-1.5 py-0.5 text-mini text-app-text-secondary hover:bg-app-hover">{c.name || c.file}</button></li>
                    ))}
                  </ul>
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </section>
  );
}
