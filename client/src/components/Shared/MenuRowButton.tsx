/**
 * A plain row of a menu level that does one thing on click: the button the
 * levels of the user menu draw by hand (account quotas, the appearance
 * shortcuts, the system door), with the menu's own gap and padding, so its
 * label starts on the same column as the rows around it.
 */
import type { ReactNode } from 'react';
import { menuRowClass } from '../Sidebar/menuRow';

export function MenuRowButton({ onClick, title, testId, isMobile = false, children }: {
  onClick: () => void;
  title?: string;
  testId?: string;
  isMobile?: boolean;
  children: ReactNode;
}) {
  return (
    <button type="button" data-testid={testId} title={title} onClick={onClick} className={menuRowClass(isMobile)}>
      {children}
    </button>
  );
}
