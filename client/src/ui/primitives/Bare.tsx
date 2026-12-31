import type { ComponentPropsWithRef, Ref } from 'react';
import clsx from 'clsx';

/** A pressable surface with no look of its own, for a row, a tile or a word that is a button: the type comes with it, the focus mark is the app's own. */
export function PressArea(props: Omit<ComponentPropsWithRef<'button'>, 'type'>) {
  return <button type="button" {...props} />;
}

/** The system's file picker behind a label that is drawn by the caller. */
export function FileInput({ onFile, accept, disabled, testId, inputRef }: {
  onFile: (file: File) => void; accept?: string; disabled?: boolean; testId?: string;
  /** For a button of its own that opens the picker: the field is then not drawn at all. */
  inputRef?: Ref<HTMLInputElement>;
}) {
  return (
    <input
      ref={inputRef} type="file" className={inputRef ? 'hidden' : 'sr-only'} accept={accept} disabled={disabled} data-testid={testId}
      // Emptied, or picking the same file again would say nothing.
      onChange={(e) => { const file = e.target.files?.[0]; e.target.value = ''; if (file) onFile(file); }}
    />
  );
}

/** The field of a search that drives a list (a combobox): its frame is the caller's, the browser's own cross is not drawn. */
export function SearchInput({ className, ...rest }: Omit<ComponentPropsWithRef<'input'>, 'type'>) {
  return (
    <input
      type="search" role="combobox" aria-autocomplete="list"
      className={clsx('min-w-0 flex-1 bg-transparent text-prose text-app-text outline-none placeholder:text-app-text-placeholder coarse:text-title [&::-webkit-search-cancel-button]:hidden', className)}
      {...rest}
    />
  );
}
