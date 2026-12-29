import '../../lib/i18n-board-words';
import { useCallback, useEffect, useRef, useState } from 'react';
import { CalendarClock, Pencil, Plus, Trash2 } from 'lucide-react';
import { useLocale, useT } from '../../hooks/useT';
import { CLOSER_LABELS, KIND_LABELS, STATUS_LABEL, type TaskLabel } from '../../lib/board';
import { scheduledCardsApi, type ScheduledCard, type ScheduledCardInput } from '../../lib/scheduledCards';
import { fallbackTimeZone, isLocalZone, LOCAL_TIME_ZONE, resolveZone } from '../../../../shared/schedule';
import { Menu } from '../Shared/Menu';
import { Segmented } from '../Shared/Segmented';
import { cronPreset, presetCron, type CronPreset } from '../../lib/schedulePresets';
import { toolbarGlyphClass } from './constants';
import { useTextDraft } from '../../hooks/useTextDraft';
import { DraftConflict } from '../Shared/DraftConflict';

const LABELS: TaskLabel[] = [...CLOSER_LABELS, ...KIND_LABELS];
const COLUMNS: ScheduledCardInput['status'][] = ['backlog', 'todo', 'in_progress', 'review'];
type Preset = CronPreset;
const PRESETS: Preset[] = ['daily', 'weekly', 'hourly', 'custom'];
// A new recurrence follows whoever reads it ("local"): the zone is resolved at every run, so a laptop
// that crosses a border keeps the same wall clock. A fixed name stays possible, for a customer's calendar.
const defaultTimeZone = () => LOCAL_TIME_ZONE;
type ZoneMode = 'local' | 'fixed';

export function ScheduledCardsControl({ projectId, named = false }: { projectId: string; named?: boolean }) {
  const tr = useT();
  const locale = useLocale();
  const buttonRef = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const [cards, setCards] = useState<ScheduledCard[]>([]);
  const [editing, setEditing] = useState<string | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [preset, setPreset] = useState<Preset>('weekly');
  const [presetTime, setPresetTime] = useState('09:00');
  const [labelDraft, setLabelDraft] = useState('');
  const [cardText, setCardText, clearCardText, textConflict] = useTextDraft(`scheduled-card:${projectId}:${editing ?? 'new'}`, cards.find(card => card.id === editing)?.text ?? '');
  const [form, setForm] = useState<ScheduledCardInput>({ text: '', status: 'backlog', labels: [], cron: '0 9 * * 1', timeZone: defaultTimeZone() });
  const zoneNow = fallbackTimeZone();
  const zoneLabel = (zone: string) => (isLocalZone(zone) ? tr('board.scheduled.zoneLocal', { zone: zoneNow }) : zone);

  const refresh = useCallback(async () => {
    try { setCards(await scheduledCardsApi.list(projectId)); }
    catch (cause) { setError((cause as Error).message); }
  }, [projectId]);
  // Read with the menu closed too, and more slowly: the button says when a card waits for a signature.
  useEffect(() => {
    void refresh();
    const timer = window.setInterval(() => { void refresh(); }, open ? 5000 : 60_000);
    return () => window.clearInterval(timer);
  }, [open, refresh]);
  const waiting = cards.filter(card => card.awaitingOwner).length;
  const buttonLabel = waiting ? tr('board.scheduled.titleWaiting', { n: waiting }) : tr('board.scheduled.title');

  const reset = () => {
    setEditing(null); setPreset('weekly'); setPresetTime('09:00');
    setLabelDraft('');
    setForm({ text: '', status: 'backlog', labels: [], cron: '0 9 * * 1', timeZone: defaultTimeZone() });
  };
  const edit = (card: ScheduledCard) => {
    const found = cronPreset(card.cron);
    setEditing(card.id); setPreset(found.preset);
    if (found.time) setPresetTime(found.time);
    setLabelDraft(card.labels.join(', '));
    setForm({ text: card.text, status: card.status, labels: card.labels, cron: card.cron, timeZone: card.timeZone, enabled: card.enabled });
  };
  const submit = async (event: React.FormEvent) => {
    event.preventDefault(); if (textConflict) return; setBusy(true); setError('');
    try {
      const body = { ...form, text: cardText, labels: labelDraft.split(',').map(label => label.trim()).filter((label): label is TaskLabel => LABELS.includes(label as TaskLabel)) };
      if (editing) await scheduledCardsApi.update(projectId, editing, body);
      else await scheduledCardsApi.create(projectId, body);
      clearCardText(cardText); reset(); await refresh();
    } catch (cause) { setError((cause as Error).message); }
    finally { setBusy(false); }
  };
  const choosePreset = (value: Preset) => {
    setPreset(value);
    if (value !== 'custom') setForm({ ...form, cron: presetCron(value, presetTime) });
  };
  const toggle = async (card: ScheduledCard) => {
    try { await scheduledCardsApi.setEnabled(projectId, card.id, !card.enabled); await refresh(); }
    catch (cause) { setError((cause as Error).message); }
  };
  const remove = async (card: ScheduledCard) => {
    try { await scheduledCardsApi.remove(projectId, card.id); if (editing === card.id) reset(); await refresh(); }
    catch (cause) { setError((cause as Error).message); }
  };

  return (
    <>
      <button
        ref={buttonRef}
        type="button"
        aria-label={buttonLabel}
        aria-expanded={open}
        onClick={() => setOpen(value => !value)}
        title={buttonLabel}
        data-testid="scheduled-cards-open"
        className={`relative ${toolbarGlyphClass(named)} ${open ? 'bg-black/10 dark:bg-white/15 text-app-text' : 'text-app-text-secondary hover:bg-black/5 dark:hover:bg-white/5'}`}
      >
        <CalendarClock className="h-3.5 w-3.5" />{named && tr('board.scheduled.title')}
        {waiting > 0 && <span aria-hidden="true" data-testid="scheduled-cards-waiting-dot" className="absolute right-1 top-1 h-1.5 w-1.5 rounded-full bg-amber-500" />}
      </button>
      <Menu open={open} anchorRef={buttonRef} onClose={() => setOpen(false)} align="right" width="panel" unmanagedFocus ariaLabel={tr('board.scheduled.title')} testId="scheduled-cards-menu">
        <div className="max-h-[min(75vh,640px)] overflow-y-auto p-3 text-compact">
          <div className="mb-3 flex items-center justify-between">
            <h2 className="font-medium text-app-text">{tr('board.scheduled.title')}</h2>
            <button type="button" className="flex items-center gap-1 rounded px-2 py-1 text-app-text-secondary hover:bg-black/5 dark:hover:bg-white/10" onClick={reset}>
              <Plus className="h-3 w-3" />{tr('board.scheduled.add')}
            </button>
          </div>
          {cards.length === 0 && <p className="mb-3 text-app-text-muted">{tr('board.scheduled.empty')}</p>}
          <ul className="mb-3 space-y-2">
            {cards.map(card => (
              <li key={card.id} data-testid="scheduled-card-row" className="rounded border border-white/10 bg-black/10 p-2">
                <div className="flex items-start gap-2">
                  <input aria-label={tr('board.scheduled.enabled', { text: card.text })} type="checkbox" checked={card.enabled} onChange={() => void toggle(card)} className="mt-1 accent-primary" />
                  <div className="min-w-0 flex-1">
                    <div className="break-words font-medium text-app-text">{card.text}</div>
                    {card.awaitingOwner && <div data-testid="scheduled-card-waiting" className="text-amber-800 dark:text-amber-300">{tr('board.scheduled.waiting')}</div>}
                    <div className="text-app-text-muted">{card.cron} · {zoneLabel(card.timeZone)}</div>
                    <div className="text-app-text-secondary">{tr('board.scheduled.next', { date: new Date(card.nextRunAt).toLocaleString(locale, { timeZone: resolveZone(card.timeZone) }) })}</div>
                    <div className="text-app-text-secondary">{tr('board.scheduled.last', { result: card.lastResult ? tr(`board.scheduled.result.${card.lastResult}`) : tr('board.scheduled.noResult'), reason: card.lastReason ?? '' })}</div>
                  </div>
                  <button type="button" aria-label={tr('board.scheduled.edit')} onClick={() => edit(card)} className="rounded p-1 text-app-text-secondary hover:bg-black/5 dark:hover:bg-white/10"><Pencil className="h-3.5 w-3.5" /></button>
                  <button type="button" aria-label={tr('board.scheduled.delete')} onClick={() => void remove(card)} className="rounded p-1 text-app-text-secondary hover:bg-rose-500/15 hover:text-rose-300"><Trash2 className="h-3.5 w-3.5" /></button>
                </div>
              </li>
            ))}
          </ul>
          <form onSubmit={submit} className="space-y-2 border-t border-white/10 pt-3">
            <h3 className="font-medium text-app-text">{tr(editing ? 'board.scheduled.editTitle' : 'board.scheduled.newTitle')}</h3>
            <DraftConflict conflict={textConflict} />
            <input required maxLength={240} value={cardText} onChange={event => setCardText(event.target.value)} placeholder={tr('board.scheduled.text')} aria-label={tr('board.scheduled.text')} className="w-full rounded border border-white/15 bg-black/20 px-2 py-1.5 text-app-text" />
            <Segmented
              value={form.status}
              options={COLUMNS.map(status => ({ value: status, label: STATUS_LABEL[status] }))}
              onChange={status => setForm({ ...form, status })}
              ariaLabel={tr('board.scheduled.column')}
              testId="scheduled-card-column"
            />
            <Segmented
              value={preset}
              options={PRESETS.map(value => ({ value, label: tr(`board.scheduled.${value}`) }))}
              onChange={choosePreset}
              ariaLabel={tr('board.scheduled.preset')}
              testId="scheduled-card-preset"
            />
            {(preset === 'daily' || preset === 'weekly') && <input type="time" value={presetTime} aria-label={tr('board.scheduled.time')} onChange={event => {
              const value = event.target.value; setPresetTime(value);
              if (preset === 'daily' || preset === 'weekly') setForm({ ...form, cron: presetCron(preset, value) });
            }} className="rounded border border-white/15 bg-app-bg px-2 py-1.5 text-app-text" />}
            <input required value={form.cron} onChange={event => { setPreset('custom'); setForm({ ...form, cron: event.target.value }); }} aria-label={tr('board.scheduled.cron')} placeholder="0 9 * * 1" className="w-full rounded border border-white/15 bg-black/20 px-2 py-1.5 font-mono text-app-text" />
            <Segmented<ZoneMode>
              value={isLocalZone(form.timeZone) ? 'local' : 'fixed'}
              options={[{ value: 'local', label: tr('board.scheduled.zoneLocal', { zone: zoneNow }) }, { value: 'fixed', label: tr('board.scheduled.zoneFixed') }]}
              onChange={mode => setForm({ ...form, timeZone: mode === 'local' ? LOCAL_TIME_ZONE : zoneNow })}
              ariaLabel={tr('board.scheduled.timeZone')}
              testId="scheduled-card-zone"
            />
            {!isLocalZone(form.timeZone) && <input required value={form.timeZone} onChange={event => setForm({ ...form, timeZone: event.target.value })} aria-label={tr('board.scheduled.timeZone')} className="w-full rounded border border-white/15 bg-black/20 px-2 py-1.5 text-app-text" />}
            <input value={labelDraft} onChange={event => setLabelDraft(event.target.value)} aria-label={tr('board.scheduled.labels')} placeholder={tr('board.scheduled.labels')} className="w-full rounded border border-white/15 bg-black/20 px-2 py-1.5 text-app-text" />
            {error && <p role="alert" className="text-rose-800 dark:text-rose-300">{error}</p>}
            <div className="flex justify-end gap-2">
              {editing && <button type="button" onClick={reset} className="rounded px-2 py-1.5 text-app-text-secondary hover:bg-black/5 dark:hover:bg-white/10">{tr('board.scheduled.cancel')}</button>}
              <button disabled={busy} type="submit" className="rounded bg-primary/20 px-3 py-1.5 text-primary hover:bg-primary/30 disabled:opacity-50">{tr(editing ? 'board.scheduled.save' : 'board.scheduled.create')}</button>
            </div>
          </form>
        </div>
      </Menu>
    </>
  );
}
