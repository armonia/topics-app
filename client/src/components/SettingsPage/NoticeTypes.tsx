/**
 * WHERE EACH TYPE OF NOTICE ARRIVES, AND WITH WHICH SOUND (NOTIF-ROUTE-04).
 * The choice lives on the server, per person. The row pressed is the type whose
 * sound is chosen below.
 */
import { useEffect, useMemo, useState, type ReactNode } from 'react';
import clsx from 'clsx';
import { Bell, Check, CircleCheck, Eye, Gauge, Laptop, MessageCircleQuestion, Smartphone, TriangleAlert, Volume2, VolumeX, type LucideIcon } from 'lucide-react';
import { NOTICE_TYPES, OWN_SOUND_ID, type NoticeType } from '../../../../shared/notice-routing';
import { useT } from '../../hooks/useT';
import { noticesApi, type NoticePreferencesView, type NoticePreferenceView } from '../../lib/apiNotices';
import { decodeWav, encodeWav } from '../../lib/notify/ownSound';
import { DANGER_TEXT } from '../../lib/popoverStyles';
import { PressArea } from '../../ui/primitives/Bare';
import { usePageRows } from '../Shared/rowLook';
import { SettingGroup } from '../../ui/settings/SettingList';
import { NoticeScene } from './notices/NoticeScene';
import { SendTest } from './notices/SendTest';
import { TickBox } from './notices/TickBox';
import { WaveBars } from './notices/WaveBars';
import { NoticeSounds, type OwnSound } from './NoticeSounds';
import { NOTICE_TYPE_WORDS, NO_SOUND, soundChoice, soundName, soundPatch, type SoundChoice } from './noticeTypesModel';
import { useSoundWaves, waveOf } from './useSoundWaves';

const NOTICE_TYPE_ICONS: Record<NoticeType, LucideIcon> = { decide: MessageCircleQuestion, broken: TriangleAlert, quota: Gauge, look: Eye, finished: CircleCheck };

/** What arrives, then a column per place. The bell's is always ticked, so a narrow page says it once instead. */
const COLUMNS = 'grid grid-cols-[minmax(0,1fr)_3.75rem_3.75rem_4.75rem] @xl:grid-cols-[minmax(0,1fr)_5.25rem_5.25rem_5.25rem_5.75rem]';

function Head({ icon: Icon, className = 'flex', children }: { icon: LucideIcon; className?: string; children: ReactNode }) {
  return <span className={clsx('flex-col items-center gap-1', className)}><Icon size={16} />{children}</span>;
}

export function NoticeTypes({ on, heard }: { /** All the notices, on or off. */ on: boolean; /** The sound of Topics, on or off. */ heard: boolean }) {
  const tr = useT();
  const waves = useSoundWaves();
  const [preferences, setPreferences] = useState<Partial<Record<NoticeType, NoticePreferenceView>>>({});
  const [own, setOwn] = useState<OwnSound | null>(null);
  const [type, setType] = useState<NoticeType>(NOTICE_TYPES[0]);
  const [failed, setFailed] = useState(false);
  // The search can land on the row that only «decide» has: pick that type, or there is nothing to show.
  const lit = usePageRows()?.lit;
  const [litSeen, setLitSeen] = useState(lit);
  if (lit !== litSeen) {
    setLitSeen(lit);
    if (lit === 'noticeAgain') setType('decide');
  }

  const show = ({ types }: NoticePreferencesView) => setPreferences(Object.fromEntries(types.map((p) => [p.type, p])));
  useEffect(() => {
    let alive = true;
    noticesApi.list().then(
      (all) => {
        if (!alive) return;
        show(all);
        if (!all.ownSound) return;
        const name = all.ownSound;
        setOwn({ name, samples: null });
        // Without its samples the card has no waveform, and pressing it still plays it.
        noticesApi.ownSound().then((wav) => { if (alive) setOwn({ name, samples: decodeWav(wav) }); }, () => {});
      },
      () => { if (alive) setFailed(true); },
    );
    return () => { alive = false; };
  }, []);

  const saved = async (write: () => Promise<void>) => {
    try {
      await write();
      setFailed(false);
    } catch {
      setFailed(true);
    }
  };
  const choose = (of: NoticeType, patch: Parameters<typeof noticesApi.choose>[1]) => saved(async () => {
    const next = await noticesApi.choose(of, patch);
    setPreferences((all) => ({ ...all, [of]: next }));
  });
  const chooseMany = (types: readonly NoticeType[], patch: Parameters<typeof noticesApi.chooseMany>[1]) => saved(async () => show(await noticesApi.chooseMany(types, patch)));
  const keepOwn = ({ name, samples }: { name: string; samples: Float32Array }) => saved(async () => {
    show(await noticesApi.keepOwnSound(type, name, encodeWav(samples)));
    setOwn({ name, samples });
  });

  const ownWave = useMemo(() => (own?.samples ? waveOf(own.samples) : undefined), [own?.samples]);
  const waveFor = (choice: SoundChoice) => (choice === OWN_SOUND_ID ? ownWave : waves.get(choice));
  const picked = preferences[type];
  const chosen = picked && soundChoice(picked);
  const arrives = { mac: on && !!picked?.mac, phone: on && !!picked?.phone };

  return (
    <div className="flex flex-col gap-7">
      <SettingGroup title={tr('settingsPage.item.noticeTypes')} description={tr('settingsPage.noticeTypes.hint')}>
        <NoticeScene
          example={{ icon: NOTICE_TYPE_ICONS[type], title: tr(`settingsPage.example.${type}.title`), body: tr(`settingsPage.example.${type}.body`) }}
          computer={arrives.mac} phone={arrives.phone}
          sound={heard && chosen && chosen !== NO_SOUND ? { name: soundName(chosen, own?.name ?? null, tr), wave: waveFor(chosen) } : null}
        />
        <div className={clsx(COLUMNS, 'items-end py-2 text-center text-mini font-medium text-app-text-secondary')} aria-hidden="true">
          <span className="pl-3.5 text-left font-normal @xl:invisible">{tr('settingsPage.noticeTypes.bellToo')}</span>
          <Head icon={Bell} className="hidden @xl:flex">{tr('settingsPage.noticeTypes.bell')}</Head>
          <Head icon={Laptop}>{tr('settingsPage.noticeTypes.mac')}</Head>
          <Head icon={Smartphone}>{tr('settingsPage.noticeTypes.phone')}</Head>
          <Head icon={Volume2}>{tr('settingsPage.noticeTypes.sound')}</Head>
        </div>
        {NOTICE_TYPES.map((of) => {
          const preference = preferences[of];
          const name = tr(NOTICE_TYPE_WORDS[of]);
          const Icon = NOTICE_TYPE_ICONS[of];
          const sound = preference && soundChoice(preference);
          const wave = sound && waveFor(sound);
          return (
            <div key={of} data-testid={`notice-type-${of}`} className={clsx(COLUMNS, 'relative min-h-14 items-center', of === type ? 'bg-primary/10' : 'hover:bg-app-hover', !on && 'opacity-50')}>
              {/* The press covers the whole row; the boxes stand above it. */}
              <PressArea aria-pressed={of === type} onClick={() => setType(of)} data-testid={`notice-pick-${of}`} className="flex min-w-0 items-center gap-3 py-2 pl-3.5 text-left after:absolute after:inset-0">
                <Icon size={16} aria-hidden="true" className="flex-none text-app-text-secondary" />
                <span className="min-w-0">
                  <span className="block text-prose leading-5 text-app-text">{name}</span>
                  <span className="hidden text-compact leading-4.5 text-app-text-secondary @xl:block">{tr(`settingsPage.noticeTypes.${of}`)}</span>
                </span>
              </PressArea>
              <span className="hidden justify-center text-app-text-secondary @xl:flex"><Check size={14} aria-hidden="true" /></span>
              {(['mac', 'phone'] as const).map((channel) => (
                <TickBox
                  key={channel} checked={preference?.[channel] ?? false} disabled={!preference || !on} testId={`notice-${channel}-${of}`}
                  label={`${name}: ${tr(`settingsPage.noticeTypes.${channel}`)}`} onChange={(v) => void choose(of, { [channel]: v })}
                />
              ))}
              <span className="flex min-w-0 flex-col items-center gap-0.5 pr-2 text-mini text-app-text-secondary">
                {sound === NO_SOUND ? <VolumeX size={15} aria-hidden="true" /> : <span className="h-4 w-10">{wave && <WaveBars wave={wave} />}</span>}
                <span data-testid={`notice-chosen-${of}`} className="max-w-full truncate">
                  {sound === NO_SOUND ? tr('settingsPage.noticeTypes.silent') : sound && soundName(sound, own?.name ?? null, tr)}
                </span>
              </span>
            </div>
          );
        })}
        <SendTest type={type} on={arrives} />
      </SettingGroup>
      <NoticeSounds
        type={type} onType={setType} preferences={preferences} own={own} onChange={chooseMany}
        onChoose={(choice) => void choose(type, { sound: soundPatch(choice) })} onOwnFile={(file) => void keepOwn(file)}
      />
      {failed && <p role="alert" className={`text-compact ${DANGER_TEXT}`}>{tr('settingsPage.saveFailed')}</p>}
    </div>
  );
}
