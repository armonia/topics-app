/**
 * WHERE EACH TYPE OF NOTICE ARRIVES, AND WITH WHICH SOUND (NOTIF-ROUTE-04).
 * The choice lives on the server, per person. Nothing here sounds by itself:
 * only a press of «Listen» does.
 */
import { useEffect, useState } from 'react';
import { Volume2 } from 'lucide-react';
import { NOTICE_SOUNDS, NOTICE_TYPES, type NoticeType } from '../../../../shared/notice-routing';
import { useT } from '../../hooks/useT';
import { noticesApi, type NoticePreferenceView } from '../../lib/apiNotices';
import { playNoticeSound } from '../../lib/notify/noticeSound';
import { DANGER_TEXT } from '../../lib/popoverStyles';
import { Button } from '../../ui/primitives/Button';
import { SettingGroup, SettingLine } from '../../ui/settings/SettingList';
import { Select } from '../Shared/Select';
import { Switch } from '../Shared/Switch';
import { NOTICE_TYPE_WORDS, NO_SOUND, soundChoice, soundPatch } from './noticeTypesModel';

export function NoticeTypes() {
  const tr = useT();
  const [preferences, setPreferences] = useState<Partial<Record<NoticeType, NoticePreferenceView>>>({});
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let alive = true;
    noticesApi.list().then(
      ({ types }) => { if (alive) setPreferences(Object.fromEntries(types.map((p) => [p.type, p]))); },
      () => { if (alive) setFailed(true); },
    );
    return () => { alive = false; };
  }, []);

  const choose = async (type: NoticeType, patch: Parameters<typeof noticesApi.choose>[1]) => {
    try {
      const next = await noticesApi.choose(type, patch);
      setPreferences((all) => ({ ...all, [type]: next }));
      setFailed(false);
    } catch {
      setFailed(true);
    }
  };

  const sounds = [NO_SOUND, ...Object.keys(NOTICE_SOUNDS)].map((id) => ({ value: id, label: tr(`settingsPage.sound.${id}`) }));

  return (
    <>
      <SettingGroup title={tr('settingsPage.item.noticeTypes')} description={tr('settingsPage.noticeTypes.hint')}>
        {NOTICE_TYPES.map((type) => {
          const preference = preferences[type];
          const name = tr(NOTICE_TYPE_WORDS[type]);
          return (
            <div key={type} data-testid={`notice-type-${type}`}>
              <SettingLine
                wide
                label={name}
                control={(
                  <div className="flex flex-wrap items-center justify-end gap-x-3 gap-y-2">
                    {(['mac', 'phone'] as const).map((channel) => (
                      <span key={channel} className="flex items-center gap-1.5 text-compact text-app-text-secondary coarse:min-h-11">
                        {tr(`settingsPage.noticeTypes.${channel}`)}
                        <Switch
                          checked={preference?.[channel] ?? false} disabled={!preference} testId={`notice-${channel}-${type}`}
                          label={`${name}: ${tr(`settingsPage.noticeTypes.${channel}`)}`}
                          onChange={(v) => void choose(type, { [channel]: v })}
                        />
                      </span>
                    ))}
                    <Select
                      value={preference ? soundChoice(preference) : ''} disabled={!preference} align="right" testId={`notice-sound-${type}`}
                      ariaLabel={`${name}: ${tr('settingsPage.noticeTypes.sound')}`} options={sounds} className="min-w-32"
                      onChange={(v) => void choose(type, { sound: soundPatch(v) })}
                    />
                    <Button
                      size="compact" variant="outline" icon={Volume2} className="coarse:h-11" testId={`notice-listen-${type}`}
                      label={tr('settingsPage.noticeTypes.listenFor', { type: name })}
                      onClick={preference?.sound.on ? () => { playNoticeSound(preference.sound); } : false}
                    >
                      {tr('settingsPage.noticeTypes.listen')}
                    </Button>
                  </div>
                )}
              />
            </div>
          );
        })}
      </SettingGroup>
      {failed && <p role="alert" className={`text-compact ${DANGER_TEXT}`}>{tr('settingsPage.saveFailed')}</p>}
    </>
  );
}
