import { ChangedMark } from '../../ui/settings/SettingList';
import { useT } from '../../hooks/useT';

/** The mark beside a name whose value is not the one the app starts with; nothing when it is. */
export function Changed<T>({ value, initial, say, onReset }: {
  value: T;
  initial: T;
  /** The first value, in words. */
  say: string;
  onReset: (value: T) => void;
}) {
  const tr = useT();
  if (Object.is(value, initial)) return null;
  return <ChangedMark value={say} label={tr('settingsPage.reset', { value: say })} onReset={() => onReset(initial)} />;
}
