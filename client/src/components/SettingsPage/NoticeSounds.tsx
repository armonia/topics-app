/**
 * THE SOUND OF ONE TYPE OF NOTICE, CHOSEN ON A CARD (NOTIF-ROUTE-04).
 * A sound is heard only by pressing its card: never under the pointer, never
 * with the arrows, never because a file was given.
 */
import { useEffect, useMemo, useState, type CSSProperties } from 'react';
import clsx from 'clsx';
import { Upload, VolumeX } from 'lucide-react';
import { NOTICE_TYPES, OWN_SOUND_ID, type NoticeType } from '../../../../shared/notice-routing';
import { useT } from '../../hooks/useT';
import { playNoticeSound, previewSamples, stopPreviewedSound } from '../../lib/notify/noticeSound';
import { noticeSoundSamples } from '../../lib/notify/noticeSoundSynth';
import { readOwnSound, type OwnSoundProblem } from '../../lib/notify/ownSound';
import { DANGER_TEXT } from '../../lib/popoverStyles';
import { PressArea } from '../../ui/primitives/Bare';
import { RadioMark } from '../../ui/settings/Appearance';
import { SettingGroup } from '../../ui/settings/SettingList';
import { walkRadios } from '../../ui/settings/walkRadios';
import { Segmented } from '../Shared/Segmented';
import { NOTICE_TYPE_WORDS, NO_SOUND, soundCards, soundChoice, soundName, type SoundChoice } from './noticeTypesModel';
import { useSoundWaves, waveOf, type Wave } from './useSoundWaves';
import type { Preferences } from './notices/quietHours';
import { SoundRules, VolumeRow, type ChangeNotices } from './notices/SoundRules';
import { WaveBars } from './notices/WaveBars';

/** The person's own sound; the samples arrive after the name. */
export interface OwnSound { name: string; samples: Float32Array | null }

const PICTURE = 'flex h-10 items-center text-app-text-muted';

export function NoticeSounds({ type, onType, preferences, own, onChoose, onChange, onOwnFile }: {
  type: NoticeType;
  onType: (type: NoticeType) => void;
  preferences: Preferences;
  own: OwnSound | null;
  onChoose: (choice: SoundChoice) => void;
  onChange: ChangeNotices;
  onOwnFile: (file: { name: string; samples: Float32Array }) => void;
}) {
  const tr = useT();
  const preference = preferences[type];
  const [volume, setVolume] = useState<number | null>(null);
  const waves = useSoundWaves();
  const ownWave = useMemo(() => (own?.samples ? waveOf(own.samples) : undefined), [own?.samples]);
  const [played, setPlayed] = useState<{ choice: SoundChoice; times: number } | null>(null);
  useEffect(() => stopPreviewedSound, []);

  const chosen = preference && soundChoice(preference);
  const listen = (choice: SoundChoice) => {
    if (!preference) return;
    if (choice === NO_SOUND) { stopPreviewedSound(); return; }
    const how = { ...preference.sound, volume: volume ?? preference.sound.volume };
    const samples = choice === OWN_SOUND_ID ? own?.samples : noticeSoundSamples(choice);
    if (samples) previewSamples(samples, how);
    else void playNoticeSound({ ...how, id: choice });
    setPlayed((last) => ({ choice, times: (last?.times ?? 0) + 1 }));
  };
  const pick = (choice: SoundChoice) => {
    listen(choice);
    if (preference && choice !== chosen) onChoose(choice);
  };

  const title = tr('settingsPage.noticeSounds.title', { type: tr(NOTICE_TYPE_WORDS[type]) });
  return (
    <SettingGroup
      title={title}
      description={tr('settingsPage.noticeSounds.hint')}
      actions={(
        <Segmented
          className="hidden @2xl:grid" value={type} onChange={onType} ariaLabel={tr('settingsPage.noticeSounds.which')} testId="notice-sound-for"
          options={NOTICE_TYPES.map((t) => ({ value: t, label: tr(NOTICE_TYPE_WORDS[t]) }))}
        />
      )}
    >
      <div className="grid grid-cols-2 gap-2 p-3 @lg:grid-cols-3 @2xl:grid-cols-4">
        <div role="radiogroup" aria-label={title} onKeyDown={(e) => walkRadios(e, false)} className="contents" data-testid="notice-sounds">
          {soundCards(own?.name ?? null).map((choice) => (
            <SoundCard
              key={choice} choice={choice} name={soundName(choice, own?.name ?? null, tr)} about={tr(`settingsPage.sound.${choice}.about`)}
              checked={choice === chosen} disabled={!preference} onPick={() => pick(choice)}
              wave={choice === OWN_SOUND_ID ? ownWave : waves.get(choice)} played={played?.choice === choice ? played.times : 0}
            />
          ))}
        </div>
        <OwnFile key={type} replaces={own !== null} disabled={!preference} onFile={onOwnFile} />
      </div>
      <VolumeRow
        saved={preference?.sound.volume} draft={volume} onDraft={setVolume} onSave={(v) => onChange(NOTICE_TYPES, { sound: { volume: v } })}
        onListen={chosen && chosen !== NO_SOUND ? () => listen(chosen) : undefined}
      />
      <SoundRules type={type} preferences={preferences} onChange={onChange} />
    </SettingGroup>
  );
}

function SoundCard({ choice, name, about, checked, disabled, onPick, wave, played }: {
  choice: SoundChoice;
  name: string;
  about: string;
  checked: boolean;
  disabled: boolean;
  onPick: () => void;
  wave: Wave | undefined;
  /** How many times it was pressed: each one fills the waveform again. */
  played: number;
}) {
  return (
    <PressArea
      role="radio" aria-checked={checked} tabIndex={checked ? 0 : -1} disabled={disabled} onClick={onPick} data-testid={`notice-sound-${choice}`}
      className={clsx(
        'flex min-w-0 flex-col gap-2 rounded-lg p-2.5 text-left ring-inset transition-shadow',
        checked ? 'ring-2 ring-primary' : 'ring-1 ring-app-border hover:ring-app-text-muted',
      )}
    >
      {choice === NO_SOUND ? <span className={PICTURE}><VolumeX size={18} aria-hidden="true" /></span> : (
        <span className={clsx(PICTURE, 'relative')}>
          {wave && <WaveBars wave={wave} />}
          {wave && played > 0 && (
            <span key={played} className="sound-played absolute inset-0 text-primary" style={{ '--sound-length': `${wave.seconds}s` } as CSSProperties}>
              <WaveBars wave={wave} />
            </span>
          )}
        </span>
      )}
      <span className="flex min-w-0 items-center gap-2">
        <RadioMark checked={checked} />
        <CardWords name={name} about={about} />
      </span>
    </PressArea>
  );
}

function CardWords({ name, about }: { name: string; about: string }) {
  return (
    <span className="min-w-0 flex-1">
      <span className="block truncate text-prose font-medium leading-4.5 text-app-text">{name}</span>
      <span className="block text-compact leading-4 text-app-text-secondary">{about}</span>
    </span>
  );
}

function OwnFile({ replaces, disabled, onFile }: {
  replaces: boolean;
  disabled: boolean;
  onFile: (file: { name: string; samples: Float32Array }) => void;
}) {
  const tr = useT();
  const [problem, setProblem] = useState<OwnSoundProblem | null>(null);
  const read = async (file: File | undefined) => {
    if (!file) return;
    setProblem(null);
    const result = await readOwnSound(file);
    if ('problem' in result) setProblem(result.problem);
    else onFile(result);
  };
  return (
    <label className={clsx('flex min-w-0 flex-col gap-2 rounded-lg bg-app-inset p-2.5 focus-within:focus-mark hover:bg-app-hover', disabled ? 'opacity-50' : 'cursor-pointer')}>
      <input
        type="file" accept="audio/*" className="sr-only" disabled={disabled} data-testid="notice-own-file"
        // Emptied, or picking the same file again would say nothing.
        onChange={(e) => { const file = e.target.files?.[0]; e.target.value = ''; void read(file); }}
      />
      <span className={PICTURE}><Upload size={18} aria-hidden="true" /></span>
      <span className="min-w-0">
        <span className="block text-prose font-medium leading-4.5 text-app-text">{tr(replaces ? 'settingsPage.ownSound.replace' : 'settingsPage.ownSound.pick')}</span>
        <span role="status" data-testid="notice-own-file-says" className={clsx('block text-compact leading-4', problem ? DANGER_TEXT : 'text-app-text-secondary')}>
          {tr(`settingsPage.ownSound.${problem ?? 'limit'}`)}
        </span>
      </span>
    </label>
  );
}
