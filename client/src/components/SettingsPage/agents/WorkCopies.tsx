/**
 * WORK COPIES: how much disk stays free, how many copies a project keeps, when a
 * branch counts as idle. Everything else (where they live, what the cleanup may
 * touch) waits behind one line that says how many options it holds, and opens by
 * itself when a search or an address leads to one of them.
 */
import '../../../lib/i18n-settings-words';
import { useEffect, useState } from 'react';
import { ChevronDown, ChevronRight } from 'lucide-react';
import { useAppSettingsPatch } from '../../../hooks/useAppSettingsPatch';
import { useT } from '../../../hooks/useT';
import type { AppBehaviorSettings } from '../../../lib/api';
import { worktreesApi } from '../../../lib/apiSystem';
import { DANGER_TEXT } from '../../../lib/popoverStyles';
import { PressArea } from '../../../ui/primitives/Bare';
import { Button } from '../../../ui/primitives/Button';
import { TextField } from '../../../ui/primitives/Field';
import { FloorBar } from '../../../ui/settings/FloorBar';
import { ListSetting } from '../../../ui/settings/ListSetting';
import { SettingLine } from '../../../ui/settings/SettingList';
import { DEFAULT_FINISHED_PHRASES, FINISHED_PHRASES_OFF } from '../../../../../shared/finished-phrases';
import type { WorktreeSummary } from '../../../../../shared/worktree-summary';
import {
  DEFAULT_CARGO_TARGET_MODE, DEFAULT_GC_FOREIGN_MODE, DEFAULT_WORKTREE_ABANDON_DAYS, DEFAULT_WORKTREE_DISK_FLOOR_GB,
  DEFAULT_WORKTREE_MAX_PER_PROJECT, DEFAULT_WORKTREE_QUARANTINE_DAYS, WORKTREE_ABANDON_DAYS_RANGE, WORKTREE_DISK_FLOOR_RANGE,
  WORKTREE_MAX_PER_PROJECT_RANGE, WORKTREE_QUARANTINE_DAYS_RANGE,
} from '../../../../../shared/worktree-settings';
import { rootRefusalCode } from '../../Settings/rootRefusal';
import { WorktreesMachines } from '../../Settings/WorktreesMachines';
import { WorktreesPreview } from '../../Settings/WorktreesPreview';
import { usePageRows } from '../../Shared/rowLook';
import { Select } from '../../Shared/Select';
import { Stepper } from '../../Shared/Stepper';
import { Changed } from '../Changed';
import { CLEANUP_OPTIONS } from '../settingsNav';
import { busiestProject, floorScale, listOf } from './workCopiesModel';

type App = ReturnType<typeof useAppSettingsPatch>;

export function WorkCopies() {
  const tr = useT();
  const app = useAppSettingsPatch();
  const page = usePageRows();
  const [here, setHere] = useState<WorktreeSummary | null>(null);
  const [busiest, setBusiest] = useState<{ name: string; count: number } | null>(null);
  const [open, setOpen] = useState(false);

  // An address or a search that leads inside opens the line; each arrival counts, so it opens again after being closed.
  const [arrived, setArrived] = useState(-1);
  if (page?.target && page.arrival !== arrived) {
    setArrived(page.arrival);
    if ((CLEANUP_OPTIONS as readonly string[]).includes(page.target)) setOpen(true);
  }

  useEffect(() => {
    let live = true;
    void worktreesApi.perMachine().then((lines) => { if (live) setHere(lines.find((l) => l.local)?.summary ?? null); }).catch(() => {});
    void worktreesApi.cleanupPreview(false).then((plan) => { if (live) setBusiest(busiestProject(plan.entries)); }).catch(() => {});
    return () => { live = false; };
  }, []);

  const s = app.settings;
  const floor = s?.worktreeDiskFloorGb ?? DEFAULT_WORKTREE_DISK_FLOOR_GB;
  const free = here?.rootFreeGb == null ? null : Math.round(here.rootFreeGb);
  const gb = (n: number) => tr('worktrees.gb', { n });
  return (
    <div data-testid="work-copies" className="divide-y divide-app-border">
      <div id="setting-diskFloor" data-setting="diskFloor" className={`px-3.5 pb-4 pt-3 transition-colors duration-slow ${page?.lit === 'diskFloor' ? 'bg-primary/10' : ''}`}>
        <div className="flex items-start gap-4">
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-prose leading-5 text-app-text">
              {tr('settingsPage.item.diskFloor')}
              <Changed value={floor} initial={DEFAULT_WORKTREE_DISK_FLOOR_GB} say={gb(DEFAULT_WORKTREE_DISK_FLOOR_GB)} onReset={(n) => app.settle({ worktreeDiskFloorGb: n })} />
            </div>
            <p className="text-compact leading-4.5 text-app-text-secondary">
              {free !== null && floor >= free ? tr('worktrees.page.floor.short') : tr('worktrees.page.floor.hint')}
            </p>
          </div>
          <span data-testid="disk-floor-value" className="flex-none text-prose font-semibold tabular-nums text-app-text">{gb(floor)}</span>
        </div>
        <FloorBar
          value={floor} now={free} min={WORKTREE_DISK_FLOOR_RANGE.min} max={floorScale(floor, free, WORKTREE_DISK_FLOOR_RANGE.max)}
          label={tr('settingsPage.item.diskFloor')} valueText={gb(floor)} nowText={tr('worktrees.page.floor.now', { n: free ?? 0 })}
          onChange={(n) => app.settle({ worktreeDiskFloorGb: n })}
        />
      </div>
      <Count
        app={app} id="copiesPerProject" field="worktreeMaxPerProject" initial={DEFAULT_WORKTREE_MAX_PER_PROJECT} range={WORKTREE_MAX_PER_PROJECT_RANGE} say={String}
        hint={busiest ? tr('worktrees.page.max.busiest', { name: busiest.name, n: busiest.count }) : tr('worktrees.page.max.hint')}
      />
      <Count app={app} id="idleBranch" field="worktreeAbandonDays" initial={DEFAULT_WORKTREE_ABANDON_DAYS} range={WORKTREE_ABANDON_DAYS_RANGE} say={(n) => days(tr, n)} hint={tr('worktrees.page.abandon.hint')} />
      <PressArea
        data-testid="work-copies-more" aria-expanded={open} aria-controls={open ? 'work-copies-options' : undefined} onClick={() => setOpen(!open)}
        className="flex min-h-13 w-full items-center gap-2 px-3.5 text-left text-prose text-app-text transition-colors hover:bg-app-hover"
      >
        {open ? <ChevronDown size={14} aria-hidden="true" className="text-app-text-secondary" /> : <ChevronRight size={14} aria-hidden="true" className="text-app-text-secondary" />}
        {tr('worktrees.page.more')}
        {!open && <span className="text-compact text-app-text-secondary">{tr('worktrees.page.more.count', { n: CLEANUP_OPTIONS.length })}</span>}
      </PressArea>
      {open && (
        <div id="work-copies-options" className="divide-y divide-app-border">
          <RootFolder app={app} inUse={here?.root ?? null} />
          <Count app={app} id="quarantineDays" field="worktreeQuarantineDays" initial={DEFAULT_WORKTREE_QUARANTINE_DAYS} range={WORKTREE_QUARANTINE_DAYS_RANGE} say={(n) => days(tr, n)} hint={tr('worktrees.page.quarantine.hint')} />
          <Choice
            id="otherCopies" hint={tr('worktrees.page.foreign.hint')} value={s?.gcForeign ?? DEFAULT_GC_FOREIGN_MODE}
            options={[['off', tr('worktrees.foreign.off')], ['merged', tr('worktrees.foreign.merged')]]}
            onChange={(v) => { void app.patch({ gcForeign: v as AppBehaviorSettings['gcForeign'] }); }}
          />
          <Choice
            id="rustBuild" hint={tr('worktrees.page.cargo.hint')} value={s?.cargoTargetMode ?? DEFAULT_CARGO_TARGET_MODE}
            options={[['shared', tr('worktrees.page.cargo.shared')], ['per-worktree', tr('worktrees.page.cargo.own')]]}
            onChange={(v) => { void app.patch({ cargoTargetMode: v as AppBehaviorSettings['cargoTargetMode'] }); }}
          />
          <DeletableFolders app={app} />
          <FinishedPhrases app={app} />
          <WorktreesMachines />
          <WorktreesPreview />
        </div>
      )}
      {app.error && <p role="alert" className={`px-3.5 py-2 text-compact ${DANGER_TEXT}`}>{tr('settingsPage.saveFailed')}</p>}
    </div>
  );
}

const days = (tr: ReturnType<typeof useT>, n: number) => tr(n === 1 ? 'worktrees.page.day' : 'worktrees.days', { n });

/** A number with its two buttons. */
function Count({ app, id, field, initial, range, say, hint }: {
  app: App;
  id: string;
  field: 'worktreeMaxPerProject' | 'worktreeAbandonDays' | 'worktreeQuarantineDays';
  initial: number;
  range: { min: number; max: number };
  say: (n: number) => string;
  hint: string;
}) {
  const tr = useT();
  const page = usePageRows();
  const value = app.settings?.[field] ?? initial;
  const label = tr(`settingsPage.item.${id}`);
  const set = (n: number) => app.settle({ [field]: n });
  return (
    <SettingLine
      id={id} lit={page?.lit === id} label={label} hint={hint}
      changed={<Changed value={value} initial={initial} say={say(initial)} onReset={set} />}
      control={<Stepper value={value} min={range.min} max={range.max} step={1} onChange={set} ariaLabel={label} format={say} testId={`settings-${id}`} />}
    />
  );
}

function Choice({ id, hint, value, options, onChange }: { id: string; hint: string; value: string; options: Array<[string, string]>; onChange: (v: string) => void }) {
  const tr = useT();
  const page = usePageRows();
  const label = tr(`settingsPage.item.${id}`);
  return (
    <SettingLine
      id={id} lit={page?.lit === id} label={label} hint={hint}
      control={<Select value={value} ariaLabel={label} align="right" testId={`settings-${id}`} onChange={onChange} options={options.map(([v, l]) => ({ value: v, label: l }))} />}
    />
  );
}

/** Where the copies live: the folder in use is read, the field opens to change it. The server judges the folder and its reason is shown as it is. */
function RootFolder({ app, inUse }: { app: App; inUse: string | null }) {
  const tr = useT();
  const page = usePageRows();
  const [draft, setDraft] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const saved = app.settings?.worktreeRoot ?? null;
  const save = async (root: string | null) => {
    const refusal = await app.attempt({ worktreeRoot: root });
    if (!refusal) { setDraft(null); setError(null); return; }
    const code = rootRefusalCode(refusal);
    setError(code ? tr(`worktrees.root.refuse.${code}`) : tr('worktrees.root.saveFailed'));
  };
  return (
    <div data-testid="settings-copiesFolder">
      <SettingLine
        id="copiesFolder" lit={page?.lit === 'copiesFolder'} label={tr('settingsPage.item.copiesFolder')}
        hint={<span className="break-all font-mono text-mini">{saved ?? inUse ?? tr('worktrees.root.placeholder')}</span>}
        control={<Button size="sm" expanded={draft !== null} testId="settings-copiesFolder-edit" onClick={() => { setError(null); setDraft(draft === null ? saved ?? '' : null); }}>{tr('worktrees.page.root.change')}</Button>}
      />
      {draft !== null && (
        <div className="flex flex-col gap-2 px-3.5 pb-3">
          <TextField
            autoFocus value={draft} onChange={(v) => { setDraft(v); setError(null); }} ariaLabel={tr('settingsPage.item.copiesFolder')} placeholder={inUse ?? tr('worktrees.root.placeholder')}
            hint={tr('worktrees.page.root.hint')} error={error ?? undefined} testId="settings-copiesFolder-field" onEnter={() => { if (draft.trim()) void save(draft.trim()); }}
          />
          <div className="flex flex-wrap gap-2">
            <Button variant="primary" testId="settings-copiesFolder-save" onClick={draft.trim() !== '' && draft.trim() !== saved && (() => { void save(draft.trim()); })}>{tr('worktrees.root.save')}</Button>
            {saved !== null && <Button variant="ghost" onClick={() => { void save(null); }}>{tr('worktrees.root.reset')}</Button>}
          </div>
        </div>
      )}
    </div>
  );
}

function DeletableFolders({ app }: { app: App }) {
  const tr = useT();
  const page = usePageRows();
  const [refused, setRefused] = useState(false);
  const items = listOf(app.settings?.agentDeletableFolders ?? null);
  return (
    <ListSetting
      id="deletableFolders" lit={page?.lit === 'deletableFolders'} testId="settings-deletableFolders" mono
      label={tr('settingsPage.item.deletableFolders')} hint={tr(items.length ? 'worktrees.page.deletable.hint' : 'worktrees.page.deletable.none')}
      items={items} error={refused ? tr('worktrees.page.deletable.refused') : null}
      words={{ add: tr('worktrees.page.add'), save: tr('worktrees.page.add'), cancel: tr('worktrees.page.cancel'), placeholder: tr('worktrees.page.deletable.example'), remove: (item) => tr('worktrees.page.remove', { item }) }}
      onSave={async (next) => {
        const refusal = await app.attempt({ agentDeletableFolders: next.join('\n') || null });
        setRefused(!!refusal);
        return !refusal;
      }}
    />
  );
}

/** The phrases that archive a chat. An empty list means never, as it reads; the mark beside the name puts the first two back. */
function FinishedPhrases({ app }: { app: App }) {
  const tr = useT();
  const page = usePageRows();
  const [refused, setRefused] = useState(false);
  const stored = app.settings?.finishedSessionPhrases ?? null;
  const items = stored === null ? DEFAULT_FINISHED_PHRASES : stored.trim().toLowerCase() === FINISHED_PHRASES_OFF ? [] : listOf(stored);
  const save = async (value: string | null) => {
    const refusal = await app.attempt({ finishedSessionPhrases: value });
    setRefused(!!refusal);
    return !refusal;
  };
  return (
    <ListSetting
      id="finishedPhrases" lit={page?.lit === 'finishedPhrases'} testId="settings-finishedPhrases"
      label={tr('settingsPage.item.finishedPhrases')} hint={tr(items.length ? 'worktrees.page.finished.hint' : 'worktrees.page.finished.off')}
      changed={<Changed value={stored} initial={null} say={tr('worktrees.page.finished.first')} onReset={() => { void save(null); }} />}
      items={items} error={refused ? tr('settingsPage.saveFailed') : null}
      words={{ add: tr('worktrees.page.add'), save: tr('worktrees.page.add'), cancel: tr('worktrees.page.cancel'), placeholder: tr('worktrees.page.finished.example'), remove: (item) => tr('worktrees.page.remove', { item }) }}
      onSave={(next) => save(next.join('\n') || FINISHED_PHRASES_OFF)}
    />
  );
}
