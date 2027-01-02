/**
 * THE ADDRESS OR THE PATH, EDITED WHERE IT IS WRITTEN (TABSHEET-01).
 *
 * The tab becomes the field: this surface stands exactly on it, with the icon
 * and the name where they were and the address (or the path) in an input whose text has the
 * same x, the same y and the same size (`lib/tabAddressPlacement`). It then
 * widens over its neighbours, which do not move, and the suggestions hang
 * under it.
 *
 * PORTALLED to <body>: the strip clips and has a transformed ancestor, and a
 * text field inside a `role="tab"` is not one for a screen reader.
 * `glass-surface` is what the native occlusion watcher looks for.
 */
import '../../lib/i18n-browser-tab-words';
import { Fragment, useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { MoreVertical, X } from 'lucide-react';
import { BrowserFavicon } from '../Browser/BrowserFavicon';
import { NewTabKeys } from '../Browser/NewTabKeys';
import { NewTabOption, type NewTabRow } from '../Browser/NewTabRows';
import { setFramesInteractive } from '../Browser/hostedIframe';
import type { BrowserPaneChrome } from '../../state/browserPaneChrome';
import { forgetSite, siteKeyOf } from '../../state/browserSiteHistory';
import { displayUrl, prettyUrl } from '../../lib/browserNavUrl';
import { keepSystemMenuOffPanel } from '../../lib/contextMenuOrigin';
import { useExitGhost } from '../../lib/exitGhost';
import { isComposingKey } from '../../lib/isComposingKey';
import { MOTION } from '../../lib/motion';
import { Z_POPOVER } from '../../lib/popoverStyles';
import { prefersReducedMotion } from '../../lib/reducedMotion';
import { fieldTarget } from '../../lib/tabAddressField';
import { placeField, type FieldPlacement } from '../../lib/tabAddressPlacement';
import { useMobile } from '../../hooks/useMobile';
import { useT } from '../../hooks/useT';
import { useAddressRows } from './useAddressRows';

/** iOS zooms the page on a field written smaller than this. */
const TOUCH_FONT = 16;

const stop = (e: React.SyntheticEvent) => e.stopPropagation();

/** What one kind of tab writes in its field, and what it proposes under it. */
export interface FieldSource {
  /** What the field says before anything is typed, written short. */
  short: string;
  /** What copying all of `short` gives. */
  whole: string;
  icon: React.ReactNode;
  label: string;
  placeholder: string;
  testId: string;
  /** `null`: the field still says `short`, and follows it. */
  typed: string | null;
  setTyped: (text: string) => void;
  rows: NewTabRow[];
  /** Enter with no row chosen. */
  commit: (text: string) => void;
}

/** A line height with its unit: a bare number would be a multiple of the size. */
const px = (n: number) => `${n}px`;

export function TabField({ anchor, panelRef, inputRef, source, onCommands, onClose }: {
  /** The tab, or the phone's title. */
  anchor: () => HTMLElement | null;
  panelRef: React.RefObject<HTMLDivElement | null>;
  inputRef: React.RefObject<HTMLInputElement | null>;
  source: FieldSource;
  onClose: () => void;
  /** The dots: the commands in place of the field. */
  onCommands: () => void;
}) {
  const t = useT();
  const { isMobile, isTouch } = useMobile();
  const { short, whole, rows, typed } = source;
  const activeRef = useRef<HTMLDivElement>(null);
  const listId = useId();
  const [place, setPlace] = useState<FieldPlacement | null>(null);
  const [motion, setMotion] = useState<'rest' | 'growing' | 'settled'>(() => (prefersReducedMotion() ? 'settled' : 'rest'));
  const [active, setActive] = useState(-1);
  useExitGhost(panelRef, true, 'popover');

  // Placed every frame: a neighbour that closes slides the tab with no resize.
  useLayoutEffect(() => {
    let frame = 0;
    let last = '';
    const follow = () => {
      const tab = anchor();
      if (tab) {
        const next = placeField(tab);
        const key = JSON.stringify(next);
        if (key !== last) { last = key; setPlace(next); }
      }
      frame = requestAnimationFrame(follow);
    };
    follow();
    return () => cancelAnimationFrame(frame);
  }, [anchor]);

  // The width eases once, on opening; after that the surface follows its tab at once.
  const placed = place !== null;
  useEffect(() => {
    if (!placed || motion === 'settled') return;
    if (motion === 'rest') {
      const frame = requestAnimationFrame(() => setMotion('growing'));
      return () => cancelAnimationFrame(frame);
    }
    const timer = setTimeout(() => setMotion('settled'), MOTION.fast + 30);
    return () => clearTimeout(timer);
  }, [placed, motion]);

  const value = typed ?? short;
  // In the layout phase of the gesture itself: iOS opens the keyboard only then.
  useLayoutEffect(() => {
    const input = inputRef.current;
    if (!placed || typed !== null || !input) return;
    input.focus({ preventScroll: true });
    input.select();
    input.scrollLeft = 0;
  }, [placed, typed, short, inputRef]);

  // A hosted frame does not tell the app it was clicked: see `TabSheetBody`.
  useEffect(() => {
    setFramesInteractive(false);
    return () => setFramesInteractive(true);
  }, []);

  const current = Math.min(active, rows.length - 1);
  useEffect(() => { activeRef.current?.scrollIntoView({ block: 'nearest' }); }, [current]);

  const onKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    // The tab, the pane and the app have keys of their own.
    e.stopPropagation();
    if (isComposingKey(e)) return;
    if (e.key === 'Escape') {
      e.preventDefault();
      onClose();
    } else if (e.key === 'Enter') {
      e.preventDefault();
      const row = rows[current];
      if (row) row.run();
      else if (value.trim()) source.commit(value);
    } else if ((e.key === 'ArrowDown' || e.key === 'ArrowUp') && rows.length > 0) {
      e.preventDefault();
      const step = e.key === 'ArrowDown' ? 1 : -1;
      setActive(current < 0 ? (step > 0 ? 0 : rows.length - 1) : (current + step + rows.length) % rows.length);
    }
  };

  // It is written short, so all of it copied is the whole one.
  const onCopy = (e: React.ClipboardEvent<HTMLInputElement>) => {
    const { selectionStart, selectionEnd, value: text } = e.currentTarget;
    if (!text || text !== short || selectionStart !== 0 || selectionEnd !== text.length) return;
    e.preventDefault();
    e.clipboardData.setData('text/plain', whole);
  };

  if (typeof document === 'undefined') return null;
  const box = place && (motion === 'rest' && !place.onPhone ? place.rest : place.span);
  // On a phone the surface is as wide as the screen and only its two parts are drawn: the row's own buttons stay in use.
  const phone = place?.onPhone ?? false;
  const part = phone ? 'pointer-events-auto glass-surface' : '';
  const font = place?.font;
  const scale = font && isTouch && font.size < TOUCH_FONT ? font.size / TOUCH_FONT : 1;
  return createPortal(
    <div
      ref={panelRef}
      data-testid="tab-address-field"
      className={`fixed ${phone ? 'pointer-events-none' : 'glass-surface overflow-hidden rounded-lg shadow-lg ring-1 ring-app-border'}`}
      style={{
        zIndex: Z_POPOVER,
        top: place?.top ?? -9999,
        left: phone ? 0 : box?.left ?? -9999,
        width: phone ? '100%' : box?.width,
        transition: motion === 'growing' ? `left ${MOTION.fast}ms ease-out, width ${MOTION.fast}ms ease-out` : undefined,
      }}
      onContextMenu={keepSystemMenuOffPanel}
      // The tab's own gestures must not hear these through the React tree.
      // A press on what is no field (the name, the icon) keeps the focus in it.
      onMouseDown={(e) => { e.stopPropagation(); if (e.target !== inputRef.current) e.preventDefault(); }}
      onClick={stop}
      onDoubleClick={stop}
      onTouchStart={stop}
      onDragStart={stop}
    >
      {place && font && (
        // On a phone it covers the title in the title row's own colour: a sheet's grey there began in the middle of the row.
        <div className={`relative ${phone ? 'pointer-events-auto' : ''}`} style={{ height: place.height, marginLeft: phone ? box?.left : undefined, backgroundColor: phone ? 'var(--bar-ground)' : undefined }}>
          {place.icon && (
            <span aria-hidden className="absolute flex items-center justify-center" style={place.icon}>
              {source.icon}
            </span>
          )}
          {place.name && (
            <span
              aria-hidden
              data-testid="tab-address-name"
              className="absolute truncate font-medium text-app-text-secondary"
              style={{ left: place.name.left, top: place.name.top, width: place.name.width, height: place.name.height, fontSize: font.size, lineHeight: px(font.line) }}
            >
              {place.name.text}
            </span>
          )}
          <input
            ref={inputRef}
            data-testid={source.testId}
            // The tab is the field: nothing is drawn around the words (DESIGN.md, the only field of its surface).
            data-sole-field=""
            role="combobox"
            aria-label={source.label}
            aria-autocomplete="list"
            aria-expanded={rows.length > 0}
            aria-controls={rows.length > 0 ? listId : undefined}
            aria-activedescendant={current >= 0 ? `${listId}-${current}` : undefined}
            value={value}
            onChange={(e) => { source.setTyped(e.target.value); setActive(e.target.value.trim() ? 0 : -1); }}
            onKeyDown={onKeyDown}
            onCopy={onCopy}
            placeholder={source.placeholder}
            spellCheck={false}
            autoComplete="off"
            autoCapitalize="none"
            autoCorrect="off"
            enterKeyHint="go"
            className="absolute m-0 border-0 bg-transparent p-0 font-normal text-app-text outline-none placeholder-app-text-faint"
            // Drawn at the size it was read at; on a touch screen written at 16
            // and scaled down to it, or iOS zooms the page on the focus.
            style={{
              left: place.text.left,
              top: place.text.top,
              width: place.text.width / scale,
              height: place.text.height / scale,
              fontFamily: font.family,
              fontSize: font.size / scale,
              lineHeight: px(font.line / scale),
              letterSpacing: font.spacing,
              transform: scale === 1 ? undefined : `scale(${scale})`,
              transformOrigin: '0 0',
            }}
          />
          <button
            type="button"
            data-testid="tab-address-menu"
            title={t(phone ? 'common.close' : 'browser.tab.menu')}
            aria-label={t(phone ? 'common.close' : 'browser.tab.menu')}
            aria-haspopup={phone ? undefined : 'dialog'}
            onClick={phone ? onClose : onCommands}
            className="tap-expand absolute right-2 inset-y-0 my-auto flex h-4 w-4 items-center justify-center rounded text-app-text-secondary hover:bg-app-hover hover:text-app-text"
          >
            {phone ? <X size={16} /> : <MoreVertical size={13} />}
          </button>
        </div>
      )}
      <span role="status" className="sr-only">
        {typed !== null && rows.length > 0 ? t(rows.length === 1 ? 'newTab.count.one' : 'newTab.count', { n: String(rows.length) }) : ''}
      </span>
      {place && rows.length > 0 && (
        <div className={`@container/newtab overflow-y-auto overscroll-contain border-t border-app-border ${phone ? `${part} rounded-b-lg shadow-lg` : ''}`} style={{ maxHeight: place.listMax }}>
          <div id={listId} role="listbox" aria-label={t('newTab.results')} data-testid="tab-address-suggestions" className="p-1.5">
            {rows.map((row, i) => (
              <Fragment key={row.key}>
                {row.heading && <div role="presentation" data-testid="tab-address-heading" className="px-2.5 pt-1.5 pb-0.5 text-mini text-app-text-muted">{row.heading}</div>}
                <NewTabOption
                  // With a finger the cross of each row would stand right under the one that closes the field.
                  row={phone ? { ...row, forget: undefined } : row}
                  id={`${listId}-${i}`}
                  optionRef={i === current ? activeRef : undefined}
                  active={i === current}
                  tall={isMobile}
                  forgetLabel={row.forget && !phone ? t('newTab.forget', { host: siteKeyOf(row.value) }) : ''}
                  onHover={() => setActive(i)}
                />
              </Fragment>
            ))}
          </div>
          <NewTabKeys inField enter={t('newTab.does.open')} more={[{ key: 'Esc', does: t('tabSheet.address.restore') }]} />
        </div>
      )}
    </div>,
    document.body,
  );
}

export function TabAddressField({ paneId, anchor, panelRef, chrome, onClose, onCommands }: {
  paneId: string;
  anchor: () => HTMLElement | null;
  panelRef: React.RefObject<HTMLDivElement | null>;
  chrome: BrowserPaneChrome;
  onClose: () => void;
  onCommands: () => void;
}) {
  const t = useT();
  const inputRef = useRef<HTMLInputElement>(null);
  // Until the person types the field FOLLOWS the page: one still restoring its
  // address must not freeze on an empty field.
  const [typed, setTyped] = useState<string | null>(null);
  const navigate = chrome.commands.navigate;
  const go = useCallback((url: string) => { onClose(); if (url) navigate?.(url); }, [navigate, onClose]);
  const forget = useCallback((url: string) => {
    forgetSite(siteKeyOf(url));
    inputRef.current?.focus({ preventScroll: true });
  }, []);
  const rows = useAddressRows({ paneId, chrome, typed, go, forget, onClose });
  const source: FieldSource = {
    short: prettyUrl(chrome.url),
    whole: displayUrl(chrome.url),
    icon: <BrowserFavicon url={chrome.url} faviconUrl={chrome.faviconUrl} size={16} />,
    label: t('browser.tab.sheet.address'),
    placeholder: t('browser.url.placeholder'),
    testId: 'browser-tab-address-input',
    typed,
    setTyped,
    rows,
    commit: (text) => go(fieldTarget(text, chrome.url)),
  };
  return <TabField anchor={anchor} panelRef={panelRef} inputRef={inputRef} source={source} onClose={onClose} onCommands={onCommands} />;
}
