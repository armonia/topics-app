import type { ComponentPropsWithRef } from 'react';
import clsx from 'clsx';

/** A pressable surface with no look of its own, for a row, a tile or a word that is a button: the type comes with it, the focus mark is the app's own. */
export function PressArea(props: Omit<ComponentPropsWithRef<'button'>, 'type'>) {
  return <button type="button" {...props} />;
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
