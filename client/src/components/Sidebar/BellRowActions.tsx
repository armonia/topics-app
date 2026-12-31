import { Children, type ReactNode } from 'react';

/**
 * The buttons of a bell row that has more than one. The main one is last, so
 * down the list it is always on the right edge; the others come out on its left
 * when the pointer or the keyboard is on the row, and until then their room is
 * the text's. They are in the row's menu too, which is where a finger finds them.
 * A row with no main button keeps its last one in sight.
 */
export function RowActions({ main, children }: { main?: ReactNode; children?: ReactNode }) {
  const all = Children.toArray(children);
  const shown = main || all[all.length - 1];
  const others = main ? all : all.slice(0, -1);
  return (
    <>
      {others.length > 0 && (
        <span className="hidden items-center gap-1 group-hover/bellrow:flex group-has-[:focus-visible]/bellrow:flex" data-testid="bell-more-actions">{others}</span>
      )}
      {shown}
    </>
  );
}
