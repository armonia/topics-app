/**
 * HOW A NOTICE SOUNDS, whatever its sound: how loud, how many times, and the
 * hours it keeps quiet. Moving the volume makes no noise: it is heard only by
 * pressing «Listen», or a card.
 */
import { useEffect, useRef } from 'react';
import { AudioLines } from 'lucide-react';
import { DECIDE_AGAIN_MINUTES, DEFAULT_NOTICE_SOUND, NOTICE_REPEAT_MAX, NOTICE_TYPES, type DecideAgainMinutes, type NoticeType } from '../../../../../shared/notice-routing';
import { useT } from '../../../hooks/useT';
import type { NoticePreferencePatch } from '../../../lib/apiNotices';
import { Button } from '../../../ui/primitives/Button';
import { Slider } from '../../../ui/primitives/Slider';
import { Segmented } from '../../Shared/Segmented';
import { Select } from '../../Shared/Select';
import { Switch } from '../../Shared/Switch';
import { PreferenceRow, SwitchRow } from '../../Sidebar/PreferenceRow';
import { Changed } from '../Changed';
import { NOTICE_TYPE_WORDS } from '../noticeTypesModel';
import { useNow } from '../useNow';
import { isQuietHour, QUIET_START, quietView, quietZone, type Preferences } from './quietHours';

export type ChangeNotices = (types: readonly NoticeType[], patch: NoticePreferencePatch) => Promise<void>;

/** The volume goes to the server once the hand is still, so a drag is one write. */
const SETTLE_MS = 500;
const HOURS = Array.from({ length: 24 }, (_, h) => `${String(h).padStart(2, '0')}:00`);

export function VolumeRow({ saved, draft, onDraft, onSave, onListen }: {
  saved: number | undefined;
  /** The volume under the hand, not saved yet. */
  draft: number | null;
  onDraft: (volume: number | null) => void;
  onSave: (volume: number) => Promise<void>;
  /** Absent: this type has no sound to listen to. */
  onListen?: () => void;
}) {
  const tr = useT();
  const pending = useRef<{ timer: ReturnType<typeof setTimeout>; save: () => void } | null>(null);
  // Leaving the page does not lose the last move.
  useEffect(() => () => { if (pending.current) { clearTimeout(pending.current.timer); pending.current.save(); } }, []);
  const move = (volume: number) => {
    onDraft(volume);
    if (pending.current) clearTimeout(pending.current.timer);
    const save = () => { pending.current = null; void onSave(volume).finally(() => { if (!pending.current) onDraft(null); }); };
    pending.current = { timer: setTimeout(save, SETTLE_MS), save };
  };
  const volume = draft ?? saved ?? DEFAULT_NOTICE_SOUND.volume;
  return (
    <PreferenceRow
      wide setting="noticeVolume" label={tr('settingsPage.item.noticeVolume')} hint={tr('settingsPage.volume.hint')}
      changed={<Changed value={volume} initial={DEFAULT_NOTICE_SOUND.volume} say={`${DEFAULT_NOTICE_SOUND.volume}%`} onReset={move} />}
    >
      <span data-testid="notice-volume" className="flex w-full items-center gap-3 @2xl:w-80">
        <Slider value={volume} min={5} max={100} step={5} disabled={saved === undefined} label={tr('settingsPage.item.noticeVolume')} valueText={`${volume}%`} onChange={move} />
        <span className="w-10 flex-none text-right text-compact tabular-nums text-app-text">{volume}%</span>
        <Button variant="outline" icon={AudioLines} className="flex-none coarse:h-11" testId="notice-listen" onClick={onListen ?? false}>{tr('settingsPage.volume.listen')}</Button>
      </span>
    </PreferenceRow>
  );
}

export function SoundRules({ type, preferences, onChange }: { type: NoticeType; preferences: Preferences; onChange: ChangeNotices }) {
  const tr = useT();
  const sound = preferences[type]?.sound;
  const repeat = sound?.repeat ?? DEFAULT_NOTICE_SOUND.repeat;
  const again = preferences.decide?.sound.againMin ?? null;
  const setAgain = (againMin: DecideAgainMinutes | null) => void onChange(['decide'], { sound: { againMin } });
  const quiet = quietView(preferences);
  const ready = Object.keys(preferences).length > 0;
  const hours = (from: string, to: string) => ({ sound: { quietHours: { from, to, tz: quietZone(window.location.origin, Intl.DateTimeFormat().resolvedOptions().timeZone) } } });
  const now = new Date(useNow());
  const passes = tr('settingsPage.quiet.decide', { type: tr(NOTICE_TYPE_WORDS.decide) });
  const rest = NOTICE_TYPES.filter((of) => of !== 'decide');
  const clock = (value: string) => String(Number(value.slice(0, 2))) + value.slice(2);
  const time = (edge: 'from' | 'to') => quiet && (
    <Select
      value={quiet[edge]} ariaLabel={tr(`settingsPage.quiet.${edge}`)} testId={`notice-quiet-${edge}`} align="right"
      onChange={(v) => void onChange(quiet.quiet, edge === 'from' ? hours(v, quiet.to) : hours(quiet.from, v))}
      // The same hour twice is no window at all.
      options={[...new Set([...HOURS, quiet[edge]])].sort().filter((h) => h !== quiet[edge === 'from' ? 'to' : 'from']).map((h) => ({ value: h, label: clock(h) }))}
    />
  );
  return (
    <>
      <PreferenceRow
        wide setting="noticeRepeat" label={tr('settingsPage.item.noticeRepeat')} hint={tr('settingsPage.repeat.hint', { type: tr(NOTICE_TYPE_WORDS[type]) })}
        changed={<Changed value={repeat} initial={DEFAULT_NOTICE_SOUND.repeat} say={String(DEFAULT_NOTICE_SOUND.repeat)} onReset={(v) => void onChange([type], { sound: { repeat: v } })} />}
      >
        <Segmented
          value={String(repeat)} ariaLabel={tr('settingsPage.item.noticeRepeat')} testId="notice-repeat" onChange={(v) => void onChange([type], { sound: { repeat: Number(v) } })}
          options={Array.from({ length: NOTICE_REPEAT_MAX }, (_, i) => ({ value: String(i + 1), label: String(i + 1) }))}
        />
      </PreferenceRow>
      {type === 'decide' && (
        <PreferenceRow
          wide setting="noticeAgain" label={tr('settingsPage.item.noticeAgain')} hint={tr(again ? 'settingsPage.again.on' : 'settingsPage.again.off')}
          changed={<Changed value={again} initial={null} say={tr('settingsPage.never')} onReset={setAgain} />}
        >
          <Segmented
            value={String(again ?? 0)} ariaLabel={tr('settingsPage.item.noticeAgain')} testId="notice-again" unset={!ready}
            onChange={(v) => setAgain(DECIDE_AGAIN_MINUTES.find((n) => String(n) === v) ?? null)}
            options={[{ value: '0', label: tr('settingsPage.never') }, ...DECIDE_AGAIN_MINUTES.map((n) => ({ value: String(n), label: tr('settingsPage.again.minutes', { n }) }))]}
          />
        </PreferenceRow>
      )}
      <SwitchRow
        setting="quietHours" label={tr('settingsPage.item.quietHours')} hint={tr(quiet ? 'settingsPage.quiet.on' : 'settingsPage.quiet.off')} testId="notice-quiet"
        checked={quiet !== null} disabled={!ready}
        onChange={(on) => void onChange(on ? rest : quiet!.quiet, on ? hours(QUIET_START.from, QUIET_START.to) : { sound: { quietHours: null } })}
      />
      {quiet && (
        <div data-testid="notice-quiet-window" className="flex flex-col gap-3 px-3.5 py-3">
          <div className="flex flex-wrap items-center gap-x-4 gap-y-2 text-prose text-app-text">
            <span className="flex items-center gap-2"><span aria-hidden="true">{tr('settingsPage.quiet.from')}</span>{time('from')}</span>
            <span className="flex items-center gap-2"><span aria-hidden="true">{tr('settingsPage.quiet.to')}</span>{time('to')}</span>
            <span className="ml-auto flex items-center gap-2 text-compact text-app-text-secondary">
              <span aria-hidden="true">{passes}</span>
              <Switch
                checked={!quiet.quiet.includes('decide')} label={passes} testId="notice-quiet-decide"
                onChange={(on) => void onChange(['decide'], on ? { sound: { quietHours: null } } : hours(quiet.from, quiet.to))}
              />
            </span>
          </div>
          <div aria-hidden="true">
            <div className="relative grid grid-cols-24 gap-0.5">
              {HOURS.map((h, i) => <span key={h} data-quiet={isQuietHour(i, quiet.from, quiet.to)} className="h-4.5 rounded-xs bg-app-border data-[quiet=true]:bg-primary" />)}
              <span className="absolute -inset-y-1 w-0.5 rounded-full bg-app-text" style={{ left: `${(now.getHours() * 60 + now.getMinutes()) / 14.4}%` }} />
            </div>
            <div className="mt-1 flex justify-between text-mini tabular-nums text-app-text-secondary">{[0, 6, 12, 18, 24].map((h) => <span key={h}>{h}</span>)}</div>
          </div>
          {/* Who gets through, in words: a silence with an exception nobody mentions is a surprise at three in the morning. */}
          <p data-testid="notice-quiet-says" className="text-compact text-app-text-secondary">
            {quiet.heard.length === 0
              ? tr('settingsPage.quiet.nobody', { from: clock(quiet.from), to: clock(quiet.to) })
              : tr('settingsPage.quiet.heard', { from: clock(quiet.from), to: clock(quiet.to), types: quiet.heard.map((of) => `«${tr(NOTICE_TYPE_WORDS[of])}»`).join(', ') })}
            {' '}{tr('settingsPage.quiet.phone')}
          </p>
        </div>
      )}
    </>
  );
}
