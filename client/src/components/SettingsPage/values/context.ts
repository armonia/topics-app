/** The values the page read, for the two blocks that draw them: «Changed» and «Export / Import». */
import { createContext, useContext } from 'react';
import type { SettingsValuesRead } from './useSettingsValues';

export const SettingsValuesContext = createContext<SettingsValuesRead | null>(null);

export function useReadValues(): SettingsValuesRead {
  const read = useContext(SettingsValuesContext);
  if (!read) throw new Error('A block of the settings values is drawn outside the Settings page');
  return read;
}
