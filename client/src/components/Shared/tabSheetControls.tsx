/**
 * THE ROWS OF THE TAB SHEET THAT ARE CONTROLS, not commands: the page zoom and
 * the device (pressed twice in a row, so they never close the sheet), the
 * console and downloads lists (popovers of their own, marked as the sheet's),
 * the session switches and the rename. `buildTabSheetEntries`
 * places them, `TabSheetBody` draws the rest; loaded with the body.
 */
import '../../lib/i18n-browser-tab-words';
import { useState } from 'react';
import {
  Minus, Plus, MonitorSmartphone, Monitor, Smartphone, Tablet, Maximize, SlidersHorizontal,
  Puzzle, Boxes, MonitorPlay, Edit3, Proportions,
} from 'lucide-react';
import { ConsoleBadge } from '../Browser/BrowserDevControls';
import { DownloadsMenu } from '../Browser/DownloadsMenu';
import type { DeviceMode } from '../Browser/browserDevTypes';
import type { BrowserPaneChrome } from '../../state/browserPaneChrome';
import { POPOVER_ITEM } from '../../lib/popoverStyles';
import type { useT } from '../../hooks/useT';
import type { useToast } from './Toast';
import { startPaneRename } from '../../lib/renamePane';
import { menuRowClass } from '../Sidebar/menuRow';
import type { TabSheetDoor } from '../../state/tabSheet';
import type { TabSheetTarget } from './tabSheetTypes';
import { DEVICE_LABEL_KEY } from './tabSheetEntries';
import { StripKeys } from './tabSheetStrip';
import { useTopics, useWorkspaceProjects } from '../../contexts/TopicsContext';
import { useMoveChat } from '../../hooks/useMoveChat';
import { MoveLevel } from '../Modals/ContextMenu';

/** One glyph per device mode, never the same twice. */
const DEVICE_GLYPH: Record<DeviceMode, typeof Monitor> = {
  desktop: Monitor, mobile: Smartphone, tablet: Tablet, auto: Maximize, custom: SlidersHorizontal,
};

export interface ControlRenderers {
  target: TabSheetTarget;
  chrome: BrowserPaneChrome | undefined;
  owner: string;
  door: TabSheetDoor;
  isMobile: boolean;
  onClose: () => void;
  toast: ReturnType<typeof useToast>;
  t: ReturnType<typeof useT>;
}

/** Where this chat can go: the level of the chat's own menu, unchanged. */
function MoveChatControl({ target, onClose }: { target: TabSheetTarget; onClose: () => void }) {
  const topics = useTopics();
  const projects = useWorkspaceProjects();
  const moveChat = useMoveChat();
  const topic = target.pane.topicId ? topics[target.pane.topicId] : undefined;
  if (!topic) return null;
  return (
    <MoveLevel
      topic={topic}
      parentKey={topic.subagentOf ?? topic.adoptedBy ?? null}
      targets={{ topics, projects }}
      onMove={(to, parentName = null) => { onClose(); void moveChat(topic, to, parentName); }}
    />
  );
}

/** The rows that are controls: they act in place and keep the level open. */
export function ControlRow({ id, controls }: { id: string; controls: ControlRenderers }) {
  const { chrome, owner, door, t, onClose, target, toast } = controls;
  const c = chrome?.commands;
  const [sizing, setSizing] = useState(false);
  const [cw, setCw] = useState('414');
  const [ch, setCh] = useState('896');

  if (id === 'rename') {
    return (
      <button type="button" role="menuitem" data-testid="tab-sheet-rename" title={t('tab.rename')}
        // The field opens where the name is written, not in the sheet (MENU-03).
        onClick={() => { onClose(); startPaneRename(target.pane, target.actions, toast, t); }} className={menuRowClass(controls.isMobile)}>
        <Edit3 size={14} className="flex-shrink-0" />
        <span className="flex-1 text-left">{t('tab.menu.rename')}</span>
      </button>
    );
  }

  if (id === 'move-chat') return <MoveChatControl target={target} onClose={onClose} />;

  if (!chrome || !c) return null;

  if (id === 'page') {
    // Zoom and device on one row. Controls, not commands: pressed twice in a
    // row, so they never close the sheet (TABSHEET-02).
    const applySize = () => {
      const w = parseInt(cw, 10);
      const h = parseInt(ch, 10);
      if (w > 0 && h > 0) c.setDevice?.('custom', { width: w, height: h });
    };
    const zoom = `${Math.round(chrome.zoom)}%`;
    return (
      <>
        <StripKeys className="px-2 py-0.5 flex items-center" testId="browser-tab-page">
          {c.setZoom && (
            <div className="flex items-center" data-testid="browser-tab-zoom">
              <button type="button" role="menuitem" onClick={() => c.setZoom?.(-1)} title={t('browser.dev.zoomOut')} aria-label={t('browser.dev.zoomOut')} data-testid="browser-tab-zoom-out"
                className="w-7 h-7 coarse:w-11 coarse:h-11 flex items-center justify-center rounded-md hover:bg-app-hover text-app-text-secondary">
                <Minus size={14} />
              </button>
              <button type="button" role="menuitem" onClick={() => c.setZoom?.('reset')} title={t('browser.dev.zoomReset')} aria-label={t('tabSheet.zoomValue', { n: zoom })} data-testid="browser-tab-zoom-reset"
                className={`min-w-11 h-7 coarse:h-11 rounded-md text-mini tabular-nums hover:bg-app-hover ${Math.round(chrome.zoom) !== 100 ? 'text-primary font-medium' : 'text-app-text-secondary'}`}>
                {zoom}
              </button>
              <button type="button" role="menuitem" onClick={() => c.setZoom?.(1)} title={t('browser.dev.zoomIn')} aria-label={t('browser.dev.zoomIn')} data-testid="browser-tab-zoom-in"
                className="w-7 h-7 coarse:w-11 coarse:h-11 flex items-center justify-center rounded-md hover:bg-app-hover text-app-text-secondary">
                <Plus size={14} />
              </button>
            </div>
          )}
          <div className="flex-1" />
          {c.setDevice && (
            <div className="flex items-center" data-testid="browser-tab-device">
              {(['desktop', 'mobile', 'tablet', 'auto', 'custom'] as DeviceMode[]).map((m) => {
                const G = DEVICE_GLYPH[m];
                const on = chrome.deviceMode === m;
                return (
                  <button
                    key={m}
                    type="button"
                    role="menuitem"
                    onClick={() => { if (m === 'custom') setSizing(true); else { setSizing(false); c.setDevice?.(m); } }}
                    title={t('browser.dev.device', { name: t(DEVICE_LABEL_KEY[m]) })}
                    aria-label={t(DEVICE_LABEL_KEY[m])}
                    aria-pressed={on}
                    data-testid={`browser-tab-device-${m}`}
                    className={`w-7 h-7 coarse:w-11 coarse:h-11 flex items-center justify-center rounded-md hover:bg-app-hover ${on ? 'text-primary bg-app-hover' : 'text-app-text-secondary'}`}
                  >
                    <G size={14} />
                  </button>
                );
              })}
            </div>
          )}
        </StripKeys>
        {c.setDevice && (sizing || chrome.deviceMode === 'custom') && (
          <div className="px-3 pb-1 flex items-center gap-1 justify-end" data-testid="browser-tab-device-size">
            <input value={cw} onChange={(e) => setCw(e.target.value)} placeholder="W" inputMode="numeric" aria-label={t('browser.dev.width')}
              className="w-14 px-1 py-0.5 text-mini bg-surface border border-app-border-input rounded text-app-text-heading" />
            <span className="text-app-text-faint text-mini">×</span>
            <input value={ch} onChange={(e) => setCh(e.target.value)} placeholder="H" inputMode="numeric" aria-label={t('browser.dev.height')}
              className="w-14 px-1 py-0.5 text-mini bg-surface border border-app-border-input rounded text-app-text-heading" />
            <button type="button" onClick={applySize} data-testid="browser-tab-device-size-apply"
              className="ml-1 px-1.5 h-6 text-mini rounded bg-primary text-white hover:bg-primary/90">
              {t('tabSheet.device.apply')}
            </button>
          </div>
        )}
      </>
    );
  }

  if (id === 'console' && chrome.consoleEntries && c.clearConsole) {
    return (
      <ConsoleBadge
        entries={chrome.consoleEntries}
        summary={{ errors: chrome.consoleErrors, warnings: chrome.consoleWarnings }}
        onClear={c.clearConsole}
        label={t('browser.tab.console')}
        testId="browser-tab-console"
        popoverOwner={owner}
      />
    );
  }

  if (id === 'downloads' && chrome.downloadsMenu) {
    return (
      <DownloadsMenu
        {...chrome.downloadsMenu}
        // Opened from the cue the list is already down: that click WAS the
        // request. From any other door it must not be.
        requestOpen={door === 'downloads' ? chrome.downloadsOpenRequest : 0}
        label={t('browser.tab.downloads')}
        testId="browser-tab-downloads"
        popoverOwner={owner}
      />
    );
  }

  if (id === 'share' && c.toggleShare) {
    return (
      <button type="button" role="menuitem" className={POPOVER_ITEM} onClick={() => c.toggleShare?.()}
        data-testid="browser-tab-share" data-share-mode={chrome.shareMode ?? (chrome.shared ? 'shared' : 'native')}
        aria-pressed={chrome.shared} title={t('browser.tab.session.hint')}>
        <MonitorSmartphone size={13} className={`shrink-0 ${chrome.shared ? 'text-green-600 dark:text-green-400' : 'text-app-text-tertiary'}`} />
        <span className="flex-1 text-left">
          {chrome.shareMode === 'auto' ? t('browser.tab.session.auto') : chrome.shared ? t('browser.tab.session.shared') : t('browser.tab.session.native')}
        </span>
      </button>
    );
  }

  if (id === 'engine' && c.setEngine) {
    return (
      <button type="button" role="menuitem" className={POPOVER_ITEM}
        onClick={() => c.setEngine?.(chrome.engine === 'chromium' ? 'native' : 'chromium')}
        data-testid="browser-tab-engine" data-engine={chrome.engine ?? 'native'} aria-pressed={chrome.engine === 'chromium'}
        title={chrome.engine === 'chromium' ? t('browser.engine.real', { n: String(chrome.engineExtensions ?? 0) }) : t('browser.engine.native')}>
        <Puzzle size={13} className={`shrink-0 ${chrome.engine === 'chromium' ? 'text-primary' : 'text-app-text-tertiary'}`} />
        <span className="flex-1 text-left">
          {chrome.engine === 'chromium' ? t('browser.tab.engine.chromium', { n: String(chrome.engineExtensions ?? 0) }) : t('browser.tab.engine.playwright')}
        </span>
      </button>
    );
  }

  if (id === 'render' && c.setRenderMode) {
    return (
      <button type="button" role="menuitem" className={POPOVER_ITEM}
        onClick={() => c.setRenderMode?.(chrome.renderMode === 'dom' ? 'video' : 'dom')}
        data-testid="browser-tab-render" data-render-mode={chrome.renderMode ?? 'dom'} aria-pressed={chrome.renderMode === 'dom'}
        title={chrome.renderMode === 'dom' ? t('browser.mode.dom') : t('browser.mode.video')}>
        {chrome.renderMode === 'dom' ? <Boxes size={13} className="shrink-0 text-primary" /> : <MonitorPlay size={13} className="shrink-0 text-app-text-tertiary" />}
        <span className="flex-1 text-left">{chrome.renderMode === 'dom' ? t('browser.tab.render.dom') : t('browser.tab.render.video')}</span>
      </button>
    );
  }

  if (id === 'mirror-layout' && c.setLayout) {
    const own = chrome.layout !== 'page';
    return (
      <button type="button" role="menuitem" className={POPOVER_ITEM} onClick={() => c.setLayout?.(own ? 'page' : 'own')}
        data-testid="browser-tab-layout" data-layout={own ? 'own' : 'page'} aria-pressed={own}
        title={t(own ? 'browser.tab.layout.own.hint' : 'browser.tab.layout.page.hint')}>
        <Proportions size={13} className={`shrink-0 ${own ? 'text-primary' : 'text-app-text-tertiary'}`} />
        <span className="flex-1 text-left">{t(own ? 'browser.tab.layout.own' : 'browser.tab.layout.page')}</span>
      </button>
    );
  }
  return null;
}
