/**
 * WHAT THE ADDRESS FIELD OF A TAB PROPOSES (TABSHEET-01): the rows of ⌘K, worded
 * the same way, narrowed to what an address can be. Untouched it offers where
 * this tab has been, then the sites used most; typed, what the text can become.
 */
import { useMemo, useSyncExternalStore } from 'react';
import { AppWindow, Globe, History } from 'lucide-react';
import { BrowserFavicon } from '../Browser/BrowserFavicon';
import type { NewTabRow } from '../Browser/NewTabRows';
import type { BrowserPaneChrome } from '../../state/browserPaneChrome';
import { pagesSnapshot, rankSites, siteKeyOf, sitesSnapshot, subscribeSites } from '../../state/browserSiteHistory';
import { pagesOfTab } from '../../state/pane/browserPaneUrl';
import { usePaneStore } from '../../state/pane/store';
import { prettyUrl, toNavigableUrl, webSearchUrl } from '../../lib/browserNavUrl';
import { addCatalogue } from '../../lib/i18n';
import NEW_TAB_EN from '../../lib/i18n-new-tab-en';
import NEW_TAB_IT from '../../lib/i18n-new-tab-it';
import { webOnlyRows } from '../../lib/newtabClassify';
import { fieldTarget, seenPagesFirst } from '../../lib/tabAddressField';
import { timeAgo } from '../../lib/timeAgo';
import { useNewTabIndex } from '../../hooks/useNewTabIndex';
import { useT } from '../../hooks/useT';

addCatalogue('it', NEW_TAB_IT);
addCatalogue('en', NEW_TAB_EN);

/** Each list of the untouched field contributes at most this many rows. */
const SUGGESTIONS = 5;
const ICON = 16;

export function useAddressRows({ paneId, chrome, typed, go, forget, onClose }: {
  paneId: string;
  chrome: BrowserPaneChrome;
  /** `null`: the field still says the page's address. */
  typed: string | null;
  go: (url: string) => void;
  forget: (url: string) => void;
  onClose: () => void;
}): NewTabRow[] {
  const t = useT();
  const { index } = useNewTabIndex({ projectPath: undefined, seatPaneId: paneId, canConvert: false });
  const sites = useSyncExternalStore(subscribeSites, sitesSnapshot, sitesSnapshot);
  const pages = useSyncExternalStore(subscribeSites, pagesSnapshot, pagesSnapshot);
  const { history, url: current } = chrome;

  return useMemo(() => {
    const page = (
      key: string, url: string, title: string,
      opts: { favicon?: string; at?: number; mark?: string; forgets?: boolean; site?: boolean },
    ): NewTabRow => {
      const host = siteKeyOf(url);
      const text = title || prettyUrl(url);
      return {
        key, kind: 'url', value: url, text, mark: opts.mark, enter: t('newTab.does.openPage'), run: () => go(url),
        icon: opts.favicon
          ? <BrowserFavicon url={url} faviconUrl={opts.favicon} size={ICON} />
          : opts.at && !opts.site ? <History size={ICON} /> : <Globe size={ICON} />,
        detail: text.includes(host) ? undefined : host,
        aside: opts.site ? undefined : opts.at ? timeAgo(opts.at, undefined, undefined, 'short') : t('newTab.kind.page'),
        forget: opts.forgets ? () => forget(url) : undefined,
      };
    };

    if (typed?.trim()) {
      // The first row IS the text, and the field knows what of the page's own
      // address is not written: a scheme, a `www.`, a host with no dot, which
      // alone would read as a search.
      const target = fieldTarget(typed, current);
      const ownPage = target !== toNavigableUrl(typed);
      const found = webOnlyRows(typed, index);
      return (ownPage ? found : seenPagesFirst(found, typed)).flatMap((c): NewTabRow[] => {
        if (c.key === 'url' || (c.key === 'web' && ownPage)) return [page('url', target, typed.trim(), { mark: typed })];
        if (c.kind === 'url') return [page(c.key, c.url, c.name, { favicon: c.favicon, at: c.at, mark: typed, forgets: !!c.at })];
        if (c.kind === 'web') {
          return [{
            key: c.key, kind: c.kind, value: c.query, icon: <Globe size={ICON} />,
            verb: t('newTab.web.verb'), text: t('newTab.quoted', { text: c.query }), enter: t('newTab.does.web'),
            run: () => go(webSearchUrl(c.query)),
          }];
        }
        if (c.kind === 'tab') {
          return [{
            key: c.key, kind: c.kind, value: c.url, icon: <AppWindow size={ICON} />,
            text: c.name, mark: typed, aside: t('newTab.kind.tab'), enter: t('newTab.does.goto'),
            run: () => { onClose(); usePaneStore.getState().dispatch({ type: 'FOCUS_PANE', payload: { id: c.paneId } }); },
          }];
        }
        return [];
      });
    }

    const been = pagesOfTab(history, current).slice(0, SUGGESTIONS);
    const here = been.map((url) => {
      const seen = pages.find((p) => p.url === url);
      return page(`been:${url}`, url, seen?.title ?? '', { favicon: seen?.favicon, at: seen?.at });
    });
    const elsewhere = rankSites(sites, SUGGESTIONS)
      .filter((s) => s.url !== current && !been.includes(s.url))
      .map((s) => page(`site:${s.host}`, s.url, s.title || s.host, { favicon: s.favicon, at: s.lastVisit, forgets: true, site: true }));
    if (here[0]) here[0].heading = t('tabSheet.address.thisTab');
    if (elsewhere[0]) elsewhere[0].heading = t('tabSheet.address.sites');
    return [...here, ...elsewhere];
  }, [typed, index, history, current, pages, sites, go, forget, onClose, t]);
}
