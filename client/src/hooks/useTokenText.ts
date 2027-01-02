/**
 * A TOKEN WEIGHT, SPELLED THE SAME WAY WHEREVER THE CONTEXT IS SHOWN: the chat
 * inspector, System > Harness and the agent page. It brings the System
 * catalogue with it because the layer names and the token unit live there, and
 * two of the three screens load without that page.
 */
import { useCallback } from 'react';
import { addCatalogue } from '../lib/i18n';
import SYSTEM_IT from '../lib/i18n-system-it';
import SYSTEM_EN from '../lib/i18n-system-en';
import { shortTokens } from '../lib/formatTokens';
import { useLocale, useT } from './useT';

addCatalogue('it', SYSTEM_IT);
addCatalogue('en', SYSTEM_EN);

export function useTokenText(): (n: number) => string {
  const tr = useT();
  const locale = useLocale();
  return useCallback((n: number) => tr('system.harness.tokens', { n: shortTokens(n, locale) }), [tr, locale]);
}
