/**
 * What the field can do by name besides opening things: the layout, the theme,
 * the link of the tab in front, every form where it lives, every place of the
 * hub (HUBBR-19, SETHOME-01). One list, for the new tab and for ⌘K.
 */
import { useMemo, type ReactNode } from 'react';
import {
  BarChart3, Bell, Blocks, Bot, Building2, CalendarDays, CreditCard, Gauge, GitBranch, HardDrive, Grid2x2, KeyRound, Layers, Link2, Mail, Monitor, MonitorCog, Moon,
  Palette, Plug, RotateCcw, ScrollText, Server, Settings, ShieldCheck, Sun, Users, Workflow, type LucideIcon,
} from 'lucide-react';
import { describeTabTarget } from '../../../shared/tab-link';
import { openHome, type SettingHome } from '../lib/openHome';
import { openUserMenu } from '../lib/openUserMenu';
import { fieldDoors } from '../lib/newTabLaunch';
import { openSettingsPlace } from '../components/SettingsPage/settingsNav';
import { apriProfilo } from '../state/profileTarget';
import { openSystemPlace } from '../components/System/systemNav';
import { tabTargetForPane } from '../state/pane/adapters';
import { usePaneStore } from '../state/pane/store';
import { openProcessesLog } from '../state/processesLog';
import { useHubEverRead } from '../state/hubLive';
import { useCopyTabLink } from './useCopyTabLink';
import { useMobile } from './useMobile';
import { useT } from './useT';
import { addCatalogue } from '../lib/i18n';
import MAIL_RULES_IT from '../lib/i18n-mail-rules-it';
import MAIL_RULES_EN from '../lib/i18n-mail-rules-en';
import '../lib/i18n-disk-words';

// The panel brings its own words: without them its row would show a bare key, and no name would find it.
addCatalogue('it', MAIL_RULES_IT);
addCatalogue('en', MAIL_RULES_EN);

export interface FieldAction {
  id: string;
  label: string;
  hint: string;
  /** The page of the field's own list it opens (`NEW_TAB_PLACES`). */
  place?: string;
  icon: ReactNode;
  run: () => void;
}

const HOMES: readonly [SettingHome, string, LucideIcon][] = [
  ['providers', 'home.providers', KeyRound],
  ['tools', 'home.tools', Plug],
  ['calendar', 'home.calendar', CalendarDays],
  ['mailRules', 'home.mailRules', Mail],
  ['worktrees', 'home.worktrees', GitBranch],
  ['disk', 'home.disk', HardDrive],
  ['connections', 'home.connections', ShieldCheck],
  ['quota', 'home.quota', Gauge],
  ['plan', 'settings.section.plan', CreditCard],
  ['machines', 'home.machines', Server],
  ['appearance', 'settings.section.appearance', Palette],
  ['notifications', 'settings.section.notifications', Bell],
];

const utility = (type: string) => () => { window.dispatchEvent(new CustomEvent('topics:open-utility', { detail: { type } })); };

/** Yours and always there, whatever the installation has. */
const ALWAYS: readonly [string, string, string, LucideIcon, () => void][] = [
  ['usage', 'usage.open', 'usage.openHint', BarChart3, utility('dashboard')],
  ['friends', 'statusBar.friends.title', 'home.palette.friends', Users, () => { apriProfilo('followers'); }],
  ['organizations', 'statusBar.orgs.title', 'home.palette.organizations', Building2, () => { apriProfilo('organization'); }],
];

/** Views open through the utility bus; the others are levels of a page that is already there. */
const HUB: readonly [string, string, string, LucideIcon, () => void][] = [
  ['accounts', 'accounts.open', 'accounts.openHint', Gauge, utility('accounts')],
  ['processes', 'processes.open', 'processes.openHint', MonitorCog, utility('processes')],
  ['agents', 'agentsJobs.open', 'agentsJobs.openHint', Bot, () => { openUserMenu('agents'); }],
  ['context', 'palette.context', 'palette.contextHint', Layers, () => { openSystemPlace('harness'); }],
  ['features', 'features.open', 'features.openHint', Blocks, utility('features')],
  ['log', 'palette.log', 'palette.logHint', ScrollText, () => { openProcessesLog(); }],
  ['automations', 'automations.open', 'automations.openHint', Workflow, utility('automations')],
  ['agent-sessions', 'agents.open', 'agents.openHint', Bot, utility('agents')],
];

export function useFieldActions(seatPaneId: string | undefined): readonly FieldAction[] {
  const tr = useT();
  const hub = useHubEverRead();
  const { isMobile } = useMobile();
  const { copyTabLink } = useCopyTabLink();
  // The tab in front, unless it is the empty one that asks.
  const front = usePaneStore((s) => (s.focusedPaneId && s.focusedPaneId !== seatPaneId ? s.panes[s.focusedPaneId] ?? null : null));
  const target = useMemo(() => (front ? tabTargetForPane(front) : null), [front]);
  const theme = fieldDoors().themeMode;
  return useMemo(() => {
    const icon = (Icon: LucideIcon) => <Icon size={16} />;
    const emit = (name: string) => () => { window.dispatchEvent(new CustomEvent(name)); };
    return [
      ...(target ? [{ id: 'copy-tab-link', label: tr('newTab.action.copyLink'), hint: describeTabTarget(target), icon: icon(Link2), run: () => { void copyTabLink(target); } }] : []),
      // One column: there is nothing to lay out.
      ...(isMobile ? [] : [
        { id: 'reset-panels', label: tr('newTab.action.resetPanels'), hint: tr('newTab.action.resetPanelsHint'), icon: icon(RotateCcw), run: emit('topics:reset-split-layout') },
        { id: 'auto-tile-panels', label: tr('newTab.action.tile'), hint: tr('newTab.action.tileHint'), icon: icon(Grid2x2), run: emit('topics:auto-tile-layout') },
      ]),
      {
        id: 'theme', label: tr('newTab.action.theme'), run: () => { fieldDoors().toggleTheme(); },
        hint: tr('newTab.action.themeNow', { name: tr(`appearance.theme.${theme === 'light' || theme === 'dark' ? theme : 'system'}`) }),
        icon: icon(theme === 'light' ? Sun : theme === 'dark' ? Moon : Monitor),
      },
      ...(hub ? HUB.map(([id, label, hint, Icon, run]) => ({ id, place: id === 'agent-sessions' ? 'agents' : id === 'automations' ? id : undefined, label: tr(label), hint: tr(hint), icon: icon(Icon), run })) : []),
      ...ALWAYS.map(([id, label, hint, Icon, run]) => ({ id, label: tr(label), hint: tr(hint), icon: icon(Icon), run })),
      { id: 'settings', label: tr('palette.settings'), hint: tr('palette.settingsHint'), icon: icon(Settings), run: () => { openSettingsPlace('appearance'); } },
      ...HOMES.map(([home, label, Icon]) => ({ id: `home-${home}`, place: home, label: tr(label), hint: tr(`home.palette.${home}`), icon: icon(Icon), run: () => { openHome(home); } })),
    ];
  }, [target, copyTabLink, isMobile, hub, theme, tr]);
}
