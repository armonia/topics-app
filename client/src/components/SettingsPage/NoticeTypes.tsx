/**
 * WHERE EACH TYPE OF NOTICE ARRIVES, AND WITH WHICH SOUND (NOTIF-ROUTE-04).
 * The choice lives on the server, per person. The row pressed is the type whose
 * sound is chosen below.
 */
import { useEffect, useState } from 'react';
import clsx from 'clsx';
import { NOTICE_TYPES, type NoticeType } from '../../../../shared/notice-routing';
import { useT } from '../../hooks/useT';
import { noticesApi, type NoticePreferencesView, type NoticePreferenceView } from '../../lib/apiNotices';
import { decodeWav, encodeWav } from '../../lib/notify/ownSound';
import { DANGER_TEXT } from '../../lib/popoverStyles';
import { PressArea } from '../../ui/primitives/Bare';
import { SettingGroup, SettingLine } from '../../ui/settings/SettingList';
import { Switch } from '../Shared/Switch';
import { NoticeSounds, type OwnSound } from './NoticeSounds';
import { NOTICE_TYPE_WORDS, NO_SOUND, soundChoice, soundName, soundPatch } from './noticeTypesModel';

export function NoticeTypes() {
  const tr = useT();
  const [preferences, setPreferences] = useState<Partial<Record<NoticeType, NoticePreferenceView>>>({});
  const [own, setOwn] = useState<OwnSound | null>(null);
  const [type, setType] = useState<NoticeType>(NOTICE_TYPES[0]);
  const [failed, setFailed] = useState(false);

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
  const keepOwn = ({ name, samples }: { name: string; samples: Float32Array }) => saved(async () => {
    show(await noticesApi.keepOwnSound(type, name, encodeWav(samples)));
    setOwn({ name, samples });
  });

  return (
    <div className="flex flex-col gap-7">
      <SettingGroup title={tr('settingsPage.item.noticeTypes')} description={tr('settingsPage.noticeTypes.hint')}>
        {NOTICE_TYPES.map((of) => {
          const preference = preferences[of];
          const name = tr(NOTICE_TYPE_WORDS[of]);
          const sound = preference && soundChoice(preference);
          return (
            <div
              key={of} data-testid={`notice-type-${of}`}
              className={clsx('relative first:rounded-t-lg last:rounded-b-lg', of === type ? 'bg-primary/10' : 'hover:bg-app-hover')}
            >
              <SettingLine
                wide
                // The press covers the whole row; the switches stand above it.
                label={(
                  <PressArea aria-pressed={of === type} onClick={() => setType(of)} data-testid={`notice-pick-${of}`} className="text-left after:absolute after:inset-0">
                    {name}
                  </PressArea>
                )}
                control={(
                  <div className="flex flex-wrap items-center justify-end gap-x-3 gap-y-2">
                    {(['mac', 'phone'] as const).map((channel) => (
                      <span key={channel} className="relative flex items-center gap-1.5 text-compact text-app-text-secondary coarse:min-h-11">
                        {tr(`settingsPage.noticeTypes.${channel}`)}
                        <Switch
                          checked={preference?.[channel] ?? false} disabled={!preference} testId={`notice-${channel}-${of}`}
                          label={`${name}: ${tr(`settingsPage.noticeTypes.${channel}`)}`}
                          onChange={(v) => void choose(of, { [channel]: v })}
                        />
                      </span>
                    ))}
                    <span data-testid={`notice-chosen-${of}`} className="w-24 truncate text-right text-compact text-app-text">
                      {sound === NO_SOUND ? tr('settingsPage.noticeTypes.silent') : sound && soundName(sound, own?.name ?? null, tr)}
                    </span>
                  </div>
                )}
              />
            </div>
          );
        })}
      </SettingGroup>
      <NoticeSounds
        type={type} onType={setType} preference={preferences[type]} own={own}
        onChoose={(choice) => void choose(type, { sound: soundPatch(choice) })} onOwnFile={(file) => void keepOwn(file)}
      />
      {failed && <p role="alert" className={`text-compact ${DANGER_TEXT}`}>{tr('settingsPage.saveFailed')}</p>}
    </div>
  );
}
