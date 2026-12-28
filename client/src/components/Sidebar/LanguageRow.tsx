/** The language of the interface and of the answers, one row of the Settings page. */
import { useEffect, useRef, useSyncExternalStore } from 'react';
import { fetchOutputLanguage, pushOutputLanguage, failedLocales, subscribeCatalogues, type LocalePreference } from '../../lib/i18n';
import { useProvidersSnapshot } from '../../hooks/useProvidersSnapshot';
import { useT } from '@/hooks/useT';
import { Select, type SelectOption } from '../Shared/Select';
import { PreferenceRow } from './PreferenceRow';

// Bilingual on purpose: this is the one control that must stay readable when
// the language in force is the wrong one.
const LANGUAGE_OPTIONS: ReadonlyArray<SelectOption<LocalePreference>> = [
  // One word for both languages: it is read whichever is in force, and fits.
  { value: 'auto', label: 'Auto' },
  { value: 'it', label: 'Italiano' },
  { value: 'en', label: 'English' },
];

/**
 * The language: ONE preference with two stores, kept in agreement.
 *
 * localStorage for the interface (where `t()` reads it synchronously) and the
 * `app_settings` row for the model. The one-off re-alignment on mount serves
 * whoever chose a language before the choice reached the model: it writes only
 * when the server answered and has nothing, so it never overwrites a choice
 * made later in another window.
 */
export function LanguageRow({ value, onChange }: {
  value: LocalePreference;
  onChange: (v: LocalePreference) => void;
}) {
  const tr = useT();
  const { snapshot } = useProvidersSnapshot();
  const mounted = useRef(value);

  useEffect(() => {
    let live = true;
    void (async () => {
      const onServer = await fetchOutputLanguage();
      if (!live) return;
      if (!onServer.known || onServer.value !== null) return;
      if (mounted.current === 'auto') return;
      void pushOutputLanguage(mounted.current);
    })();
    return () => { live = false; };
  }, []);

  const handle = (next: LocalePreference) => {
    onChange(next);
    void pushOutputLanguage(next);
  };

  const support = languageSupport(snapshot, value);
  // Which catalogue did not arrive, if any: without this line, picking English
  // with the lazy chunk unreachable changes nothing and says nothing.
  const failed = useSyncExternalStore(subscribeCatalogues, failedLocales, failedLocales);
  const catalogueMissing = value !== 'auto' && failed.split(',').includes(value);

  return (
    <PreferenceRow
      label={tr('appearance.language')}
      setting="language"
      hint={
        <>
          <span data-testid="settings-language-support" className={support.tone}>{tr(support.key, support.params)}</span>
          {catalogueMissing && (
            <span data-testid="settings-language-catalogue-missing" className="block text-amber-800 dark:text-amber-400">
              {tr('appearance.language.catalogueMissing')}
            </span>
          )}
        </>
      }
    >
      <Select<LocalePreference>
        value={value}
        onChange={handle}
        ariaLabel="Lingua · Language"
        testId="settings-language"
        className="w-31"
        options={LANGUAGE_OPTIONS}
      />
    </PreferenceRow>
  );
}

/**
 * What is known of the default engine's language support. «I do not know» is
 * not «it cannot»: absent or `unknown` is a grey line and nothing else.
 */
function languageSupport(
  snapshot: { providers: Array<{ name: string; label?: string; languages?: { supported: string[] | null; source: string } }>; defaultProvider: string | null } | null,
  value: LocalePreference,
): { key: string; params?: Record<string, string | number>; tone: string } {
  const GREY = 'text-app-text-muted';
  if (value === 'auto') return { key: 'appearance.language.support.none', tone: GREY };
  const entry = snapshot?.providers.find((p) => p.name === snapshot.defaultProvider);
  const declared = entry?.languages;
  if (!declared || declared.source === 'unknown') return { key: 'appearance.language.support.unverified', tone: GREY };
  const named = entry?.label ?? entry?.name ?? null;
  // `supported: null` with a real source means "all of them".
  const ok = declared.supported === null || declared.supported.includes(value);
  const good = 'text-green-800 dark:text-green-400';
  const warn = 'text-amber-800 dark:text-amber-400';
  if (named === null) {
    return ok
      ? { key: 'appearance.language.support.confirmedAnon', tone: good }
      : { key: 'appearance.language.support.missingAnon', tone: warn };
  }
  return ok
    ? { key: 'appearance.language.support.confirmed', params: { engine: named }, tone: good }
    : { key: 'appearance.language.support.missing', params: { engine: named }, tone: warn };
}
