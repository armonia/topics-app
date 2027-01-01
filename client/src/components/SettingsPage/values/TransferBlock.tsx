/**
 * «Take the settings to another computer»: export writes a file, import shows
 * what it would change, box by box, and changes nothing before «Apply».
 */
import { useRef, useState } from 'react';
import { ArrowRight, Download, Upload } from 'lucide-react';
import { useT } from '../../../hooks/useT';
import { DANGER_TEXT, WARNING_TEXT } from '../../../lib/popoverStyles';
import { FileInput } from '../../../ui/primitives/Bare';
import { Button } from '../../../ui/primitives/Button';
import { SettingGroup } from '../../../ui/settings/SettingList';
import { NOTICE_TYPES } from '../../../../../shared/notice-routing';
import { PartialRead } from '../../Shared/NotRead';
import { EntryRow, TOUCH } from '../EntryRow';
import { NOTICE_TYPE_WORDS } from '../noticeTypesModel';
import { TickBox } from '../notices/TickBox';
import { SETTINGS } from '../settingsIndex';
import { useReadValues } from './context';
import { startImport, useImport } from './importState';
import { buildSettingsFile, FILE_MAX_BYTES, fileReady, planImport, type ImportPlan, type ImportRow } from './settingsFile';
import { mergePatches, writePatch } from './write';

function download(name: string, text: string): void {
  const url = URL.createObjectURL(new Blob([text], { type: 'application/json' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = name;
  document.body.appendChild(link);
  link.click();
  link.remove();
  URL.revokeObjectURL(url);
}

export function TransferBlock() {
  const tr = useT();
  const { values, fileSource, refresh } = useReadValues();
  const field = useRef<HTMLInputElement>(null);
  const { text, problem, applied, undone } = useImport();
  const ready = fileReady(values);
  const plan = text !== null && ready ? planImport(text, values) : null;

  const read = async (file: File) => {
    // Never read whole a file far past what an export weighs.
    if (file.size > FILE_MAX_BYTES) { startImport({ problem: 'tooBig' }); return; }
    const content = await file.text().catch(() => null);
    if (content === null) { startImport({ problem: 'unreadable' }); return; }
    // «As it is now» has to be now: another window may have chosen since the page was opened.
    await refresh();
    const first = planImport(content, values);
    startImport('problem' in first ? { problem: first.problem } : { text: content });
  };

  return (
    <div data-testid="settings-transfer" className="flex flex-col gap-3">
      <SettingGroup title={tr('settingsPage.item.transfer')}>
        <EntryRow icon={Download} title={tr('settingsValues.transfer.export')} sub={tr('settingsValues.transfer.export.hint')}>
          <Button
            variant="outline" className={TOUCH} testId="settings-export"
            onClick={ready && (() => download(`topics-settings-${new Date().toISOString().slice(0, 10)}.json`, buildSettingsFile(values)))}
          >
            {tr('settingsValues.transfer.export')}
          </Button>
        </EntryRow>
        <EntryRow icon={Upload} title={tr('settingsValues.transfer.import')} sub={tr('settingsValues.transfer.import.hint')}>
          <FileInput inputRef={field} accept="application/json,.json" testId="settings-import-file" onFile={(file) => void read(file)} />
          <Button variant="outline" className={TOUCH} testId="settings-import" onClick={ready && (() => field.current?.click())}>{tr('settingsValues.transfer.pick')}</Button>
        </EntryRow>
        <PartialRead source={fileSource} testId="settings-transfer-again" />
      </SettingGroup>

      {problem && <p role="alert" data-testid="settings-import-problem" className={`text-compact ${DANGER_TEXT}`}>{tr(`settingsValues.transfer.problem.${problem}`)}</p>}
      {plan && !('problem' in plan) && <Review plan={plan} />}
      {applied && <Done />}
      {undone && <p role="status" data-testid="settings-import-undone" className="text-compact text-app-text-secondary">{tr('settingsValues.transfer.undone')}</p>}
    </div>
  );
}

function Review({ plan }: { plan: ImportPlan }) {
  const tr = useT();
  const { values, writers } = useReadValues();
  const choices = useImport((s) => s.choices);
  const [busy, setBusy] = useState(false);
  const ticked = (row: ImportRow) => choices[row.entry.id] ?? !row.caution;
  const chosen = plan.rows.filter(ticked);
  const names = (list: ReadonlyArray<{ name: (t: typeof tr) => string }>) => list.map((e) => e.name(tr)).join(', ');
  // The entry of a sound is named after its type of notice.
  const soundTypes = NOTICE_TYPES.filter((type) => plan.missingSound.some((e) => e.id === `noticeSound.${type}`)).map((type) => tr(NOTICE_TYPE_WORDS[type])).join(', ');

  const apply = async () => {
    setBusy(true);
    const patch = mergePatches(chosen.map((row) => row.entry.write(row.next, values)), values);
    const { undo, failed } = await writePatch(patch, values, writers);
    const landed = Object.keys(undo).length > 0;
    useImport.setState((s) => (failed && !landed
      // Nothing landed: the review stays, to be applied again.
      ? { applied: { undo, count: 0, failed } }
      : { text: null, choices: {}, applied: { undo, count: chosen.length, failed }, revision: s.revision + 1 }));
    setBusy(false);
  };

  return (
    <SettingGroup title={tr('settingsValues.transfer.review')}>
      {soundTypes && <p data-testid="settings-import-sound" className={`px-3.5 py-2.5 text-compact ${WARNING_TEXT}`}>{tr('settingsValues.transfer.missingSound', { names: soundTypes })}</p>}
      {plan.unknown.length > 0 && <p data-testid="settings-import-unknown" data-tip={plan.unknown.join(', ')} className="px-3.5 py-2.5 text-compact text-app-text-secondary">{tr(plan.unknownCount === 1 ? 'settingsValues.transfer.unknown.one' : 'settingsValues.transfer.unknown', { n: plan.unknownCount })}</p>}
      {plan.refused.length > 0 && <p data-testid="settings-import-refused" className="px-3.5 py-2.5 text-compact text-app-text-secondary">{tr('settingsValues.transfer.refused', { names: names(plan.refused) })}</p>}
      {plan.rows.length === 0 && <p data-testid="settings-import-same" className="px-3.5 py-3 text-prose text-app-text-secondary">{tr('settingsValues.transfer.same')}</p>}
      {plan.rows.map((row) => {
        const { entry, now, next, caution, note } = row;
        const section = SETTINGS.find((s) => s.id === entry.setting)!.section;
        return (
          <div key={entry.id} data-testid={`import-row-${entry.id}`} className="flex items-start gap-1 py-1.5 pl-1.5 pr-3.5">
            <TickBox
              checked={ticked(row)} disabled={busy} testId={`import-tick-${entry.id}`} label={tr('settingsValues.transfer.tick', { name: entry.name(tr) })}
              onChange={(v) => useImport.setState((s) => ({ choices: { ...s.choices, [entry.id]: v } }))}
            />
            <div className="min-w-0 flex-1 py-1">
              <p className="break-words text-prose leading-5 text-app-text">{entry.name(tr)} <span className="text-compact text-app-text-secondary">{tr(`settingsPage.section.${section}`)}</span></p>
              <p className="flex flex-wrap items-center gap-x-1.5 break-words text-compact leading-4.5 text-app-text-secondary">
                <span data-testid={`import-now-${entry.id}`} className="min-w-0 break-words">{entry.say(now, values, tr)}</span>
                <ArrowRight size={12} aria-hidden="true" className="flex-none" />
                <span className="sr-only">{tr('settingsValues.transfer.becomes')}</span>
                <span data-testid={`import-next-${entry.id}`} className="min-w-0 break-words font-medium text-app-text">{entry.say(next, values, tr)}</span>
              </p>
              {caution && <p data-testid={`import-why-${entry.id}`} className={`text-compact ${WARNING_TEXT}`}>{tr(`settingsValues.transfer.caution.${caution}`)}</p>}
              {note && <p data-testid={`import-note-${entry.id}`} className="text-compact text-app-text-secondary">{tr(`settingsValues.transfer.note.${note}`)}</p>}
            </div>
          </div>
        );
      })}
      <div className="flex flex-wrap justify-end gap-2 px-3.5 py-2.5">
        <Button variant="ghost" className={TOUCH} testId="settings-import-dismiss" onClick={() => startImport()}>
          {tr(plan.rows.length ? 'settingsValues.transfer.dismiss' : 'settingsValues.transfer.close')}
        </Button>
        {plan.rows.length > 0 && (
          <Button variant="primary" className={TOUCH} testId="settings-import-apply" onClick={chosen.length > 0 && !busy && (() => { void apply(); })}>
            {tr('settingsValues.transfer.apply', { n: chosen.length })}
          </Button>
        )}
      </div>
    </SettingGroup>
  );
}

function Done() {
  const tr = useT();
  const { values, writers } = useReadValues();
  const applied = useImport((s) => s.applied)!;
  const [busy, setBusy] = useState(false);
  const [stuck, setStuck] = useState(false);
  const landed = Object.keys(applied.undo).length > 0;

  const undo = async () => {
    setBusy(true);
    const { failed } = await writePatch(applied.undo, values, writers);
    setStuck(failed);
    useImport.setState((s) => (failed ? { revision: s.revision + 1 } : { applied: null, undone: true, revision: s.revision + 1 }));
    setBusy(false);
  };

  return (
    <div data-testid="settings-import-done" role="status" className="flex flex-wrap items-center gap-x-3 gap-y-2 rounded-lg border border-app-border bg-surface px-3.5 py-2.5">
      <div className="min-w-0 flex-1 basis-40 text-prose text-app-text">
        {!landed ? <p className={DANGER_TEXT}>{tr('settingsValues.transfer.nothing')}</p> : (
          <>
            <p>{tr(applied.count === 1 ? 'settingsValues.transfer.applied.one' : 'settingsValues.transfer.applied', { n: applied.count })}</p>
            {applied.failed && <p className={`text-compact ${DANGER_TEXT}`}>{tr('settingsValues.transfer.partial')}</p>}
            {stuck && <p className={`text-compact ${DANGER_TEXT}`}>{tr('settingsValues.transfer.undoFailed')}</p>}
          </>
        )}
      </div>
      {landed && <Button variant="outline" className={TOUCH} testId="settings-import-undo" onClick={!busy && (() => { void undo(); })}>{tr('settingsValues.transfer.undo')}</Button>}
    </div>
  );
}
