/**
 * Draws the handoff screen and closes the tab (OSLINK-02): a tab with no past
 * may be closed by its own script.
 */
import { createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { Handoff } from './Handoff';

export function mountHandoff(container: HTMLElement, bootHere: () => void): void {
  const root = createRoot(container);
  root.render(createElement(Handoff, { onStay: () => { root.unmount(); bootHere(); } }));
  window.close();
}
