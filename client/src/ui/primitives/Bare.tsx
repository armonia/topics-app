import type { ComponentPropsWithRef } from 'react';
import clsx from 'clsx';
import { FOCUS_RING } from '../shell/pressable';

/** A pressable surface with no look of its own, for a row, a tile or a word that is a button: the focus ring and the type come with it. */
export function PressArea({ className, ...rest }: Omit<ComponentPropsWithRef<'button'>, 'type'>) {
  return <button type="button" className={clsx(FOCUS_RING, className)} {...rest} />;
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
