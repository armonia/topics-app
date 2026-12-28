import { useRef, useState, type ReactNode } from 'react';
import clsx from 'clsx';
import { Plus, X } from 'lucide-react';
import { PressArea } from '../primitives/Bare';
import { Button } from '../primitives/Button';
import { TextField } from '../primitives/Field';
import { SettingLine } from './SettingList';

/**
 * A SETTING THAT IS A LIST: what is in it can be read one by one, each goes with
 * its own cross, and a new one is written in a field that opens on request.
 * `onSave` answers whether the list was kept: a refused entry stays in the field,
 * to be corrected, with the reason under it.
 */
export function ListSetting({ id, lit, label, hint, changed, items, mono, error, words, onSave, testId }: {
  id?: string;
  lit?: boolean;
  label: string;
  hint?: ReactNode;
  changed?: ReactNode;
  items: readonly string[];
  /** Paths and codes. */
  mono?: boolean;
  error?: string | null;
  words: { add: string; save: string; cancel: string; placeholder: string; remove: (item: string) => string };
  onSave: (items: string[]) => Promise<boolean>;
  testId?: string;
}) {
  const [draft, setDraft] = useState<string | null>(null);
  const opener = useRef<HTMLButtonElement>(null);
  const close = () => { setDraft(null); opener.current?.focus(); };
  const add = async () => {
    const entry = draft?.trim();
    if (!entry || items.includes(entry)) { close(); return; }
    if (await onSave([...items, entry])) close();
  };
  return (
    <div data-testid={testId}>
      <SettingLine
        id={id} lit={lit} label={label} hint={hint} changed={changed}
        control={<Button size="sm" className="coarse:min-h-11 coarse:min-w-11" icon={Plus} buttonRef={opener} expanded={draft !== null} testId={testId && `${testId}-add`} onClick={() => setDraft(draft === null ? '' : null)}>{words.add}</Button>}
      />
      {items.length > 0 && (
        <ul className="flex flex-wrap gap-1.5 px-3.5 pb-3">
          {items.map((item) => (
            <li key={item} className="flex min-h-7 max-w-full items-center rounded-md bg-app-hover pl-2.5 text-compact text-app-text">
              <span className={clsx('min-w-0 break-words', mono && 'break-all font-mono text-mini')}>{item}</span>
              <PressArea aria-label={words.remove(item)} onClick={() => { void onSave(items.filter((i) => i !== item)); }} className="flex h-7 w-7 flex-none items-center justify-center rounded-md text-app-text-secondary hover:text-app-text coarse:h-11 coarse:w-11">
                <X size={13} aria-hidden="true" />
              </PressArea>
            </li>
          ))}
        </ul>
      )}
      {draft !== null && (
        <div className="flex flex-wrap items-start gap-2 px-3.5 pb-3">
          <TextField
            autoFocus className="min-w-50 flex-1" ariaLabel={words.add} placeholder={words.placeholder} value={draft} onChange={setDraft} testId={testId && `${testId}-field`}
            onEnter={() => { void add(); }} onKeyDown={(e) => { if (e.key === 'Escape') { e.stopPropagation(); close(); } }}
          />
          <Button variant="primary" className="coarse:min-h-11 coarse:min-w-11" testId={testId && `${testId}-save`} onClick={draft.trim() !== '' && (() => { void add(); })}>{words.save}</Button>
          <Button variant="ghost" className="coarse:min-h-11 coarse:min-w-11" onClick={close}>{words.cancel}</Button>
        </div>
      )}
      {error && <p role="alert" className="px-3.5 pb-3 text-compact text-red-600 dark:text-red-400">{error}</p>}
    </div>
  );
}
