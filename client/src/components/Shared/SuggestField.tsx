import { useId, useRef, useState } from 'react';
import { TextField } from '@/ui/primitives/Field';
import { RowButton } from '@/ui/primitives/Button';
import { SuggestionMenu } from './SuggestionMenu';

/**
 * A free text field that proposes names already in use, on the app's
 * `SuggestionMenu`. What is typed stays valid: the list only saves typing it.
 * Never the browser's `<datalist>`, which draws its own dropdown.
 *
 * Nothing is preselected: Enter keeps what is written (`onEnter`) until the
 * arrows have put the cursor on a name. Escape closes the list first, and only
 * then reaches the form around the field.
 */
export function SuggestField({ suggestions, value, onChange, onEnter, label, ariaLabel, placeholder, autoFocus, testId, className }: {
  suggestions: readonly string[];
  value: string;
  onChange: (value: string) => void;
  onEnter?: () => void;
  label?: string;
  ariaLabel?: string;
  placeholder?: string;
  autoFocus?: boolean;
  testId?: string;
  /** Classes of the field's box. */
  className?: string;
}) {
  const listId = useId();
  const boxRef = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const [cursor, setCursor] = useState(-1);
  const typed = value.trim().toLocaleLowerCase();
  const matches = suggestions.filter((s) => s.toLocaleLowerCase().includes(typed));
  const visible = open && matches.length > 0;
  const optionId = (index: number) => `${listId}-${index}`;
  const close = () => { setOpen(false); setCursor(-1); };
  const pick = (name: string) => { onChange(name); close(); };
  const name = label ?? ariaLabel ?? placeholder ?? '';

  return (
    <div ref={boxRef} className={className} onClick={() => setOpen(true)} onBlur={close}>
      <TextField
        label={label} ariaLabel={ariaLabel} placeholder={placeholder} autoFocus={autoFocus} testId={testId}
        value={value} className="w-full"
        onChange={(next) => { onChange(next); setOpen(true); setCursor(-1); }}
        combobox={{ expanded: visible, listId, activeId: visible && cursor >= 0 ? optionId(cursor) : undefined }}
        onKeyDown={(e) => {
          if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
            if (matches.length === 0) return;
            e.preventDefault();
            const step = e.key === 'ArrowDown' ? 1 : -1;
            setOpen(true);
            setCursor((i) => (!visible || i < 0 ? (step > 0 ? 0 : matches.length - 1) : (i + step + matches.length) % matches.length));
            return;
          }
          if (e.key === 'Escape' && visible) { e.preventDefault(); e.stopPropagation(); close(); return; }
          if (e.key === 'Enter' && visible && matches[cursor] !== undefined) { e.preventDefault(); pick(matches[cursor]); return; }
          if (e.key === 'Tab') close();
        }}
        onEnter={onEnter}
      />
      <SuggestionMenu
        visible={visible}
        items={matches}
        getKey={(s) => s}
        selectedIndex={cursor}
        onClose={close}
        inputRef={boxRef}
        anchorRef={boxRef}
        listboxId={listId}
        listboxLabel={name}
        headerLabel={name}
        position="below"
        testId="suggest-list"
        renderItem={(s, index, { selected }) => (
          <RowButton
            id={optionId(index)}
            role="option"
            aria-selected={selected}
            tabIndex={-1}
            className={`block break-words px-3 py-1.5 text-compact text-app-text ${selected ? 'bg-app-hover' : ''}`}
            // The field keeps the focus: a press on a row must not blur it.
            onMouseDown={(e) => e.preventDefault()}
            onClick={(e) => { e.stopPropagation(); pick(s); }}
          >
            {s}
          </RowButton>
        )}
      />
    </div>
  );
}
