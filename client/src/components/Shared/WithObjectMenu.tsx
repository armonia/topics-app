import type { ReactNode } from 'react';
import { useObjectMenu, type ObjectMenuOptions, type ObjectMenuTarget } from './ObjectMenu';

/**
 * The same, for an object drawn inside a `.map` (where a hook cannot be
 * called): `<WithObjectMenu {...opts}>{(menuTarget) => <li {...menuTarget}>…</li>}</WithObjectMenu>`.
 * The parameter is named `menuTarget` at the call sites: that is what the rail reads.
 */
export function WithObjectMenu({ children, ...options }: ObjectMenuOptions & { children: (menuTarget: ObjectMenuTarget) => ReactNode }) {
  const { target, menu } = useObjectMenu(options);
  return <>{children(target)}{menu}</>;
}
