/**
 * WHERE A PREFERENCE ROW IS DRAWN. The same row lives in a menu level (dense,
 * one line) and on the Settings page (a roomy line of a bordered list): the
 * surface says which, so the settings that are already components move onto the
 * page without a second copy of them.
 */
import { createContext, useContext } from 'react';
import { useT } from '../../hooks/useT';

export interface PageRows {
  /** The setting a search or a link just led to. */
  lit: string | null;
  /** The setting asked for, before its row is on screen: a closed part that holds it opens. */
  target: string | null;
  /** Grows at every request, so the same place asked twice counts twice. */
  arrival: number;
}

/** null = a menu or a form panel, the look every row was born with. */
export const PageRowsContext = createContext<PageRows | null>(null);

export const usePageRows = (): PageRows | null => useContext(PageRowsContext);

/** On the Settings page quotas and usage are said in shares of the quota, never as money. */
export const useSharesOnly = (): boolean => usePageRows() !== null;

/**
 * The words of a row on the page. A setting with an address is called there by
 * the name the index and the search use, so a result and the row it leads to
 * never say two different things; in a menu the row keeps its own.
 */
export function useRowWords(setting: string | undefined, label: string, hint: string | undefined): { page: PageRows | null; label: string; hint: string | undefined } {
  const tr = useT();
  const page = usePageRows();
  if (!page || !setting) return { page, label, hint };
  const key = `settingsPage.hint.${setting}`;
  const said = tr(key);
  return { page, label: tr(`settingsPage.item.${setting}`), hint: said === key ? hint : said };
}
