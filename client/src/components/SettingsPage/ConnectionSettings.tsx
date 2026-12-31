/** «Connections»: what the agents may reach outside Topics. A list on the left, the chosen one on the right. */
import '../../lib/i18n-settings-words';
import { useState } from 'react';
import { Calendar, ChevronLeft, ChevronRight, Mail, Plug, RefreshCw, Plus } from 'lucide-react';
import { useT } from '../../hooks/useT';
import { useRead } from './useRead';
import { addCatalogue } from '../../lib/i18n';
import CONNECTIONS_IT from '../../lib/i18n-settings-connections-it';
import CONNECTIONS_EN from '../../lib/i18n-settings-connections-en';
import { mcpApi } from '../../lib/api';
import { readJson } from '../../lib/readJson';
import { rulesByMailbox } from '../../lib/mailRules';
import type { ToolSourcesResponse } from '../../../../shared/tool-sources';
import { PressArea } from '../../ui/primitives/Bare';
import { Button } from '../../ui/primitives/Button';
import { usePageRows } from '../Shared/rowLook';
import { NotRead } from '../Shared/NotRead';
import { useAgentTools } from '../Settings/useAgentTools';
import { useCalendarSettings } from '../Settings/useCalendarSettings';
import { useMailRules } from '../Settings/useMailRules';
import { useToolGrants } from '../Settings/useToolGrants';
import { settingsPlaceFromHash, writeSettingsPlace } from './settingsNav';
import { SettingSpot } from './SettingSpot';
import { EmptyLine, TOUCH } from './EntryRow';
import { McpDetail } from './connections/McpDetail';
import { AddServer } from './connections/AddServer';
import { CalendarDetail } from './connections/CalendarDetail';
import { MailRulesDetail } from './connections/MailRulesDetail';
import { Permissions } from './connections/Permissions';

addCatalogue('it', CONNECTIONS_IT);
addCatalogue('en', CONNECTIONS_EN);

const PAGES = ['calendar', 'mailRules'] as const;
type Page = (typeof PAGES)[number];
const isPage = (id: string | null): id is Page => (PAGES as readonly (string | null)[]).includes(id);

async function readUsage(): Promise<ToolSourcesResponse | null> {
  const body = (await readJson('/api/tool-sources', { cache: 'no-store' })) as ToolSourcesResponse | null;
  return body && Array.isArray(body.sources) ? body : null;
}
const readFleet = () => mcpApi.fleet();

export function ConnectionSettings() {
  const tr = useT();
  const tools = useAgentTools();
  const usage = useRead(readUsage);
  const fleet = useRead(readFleet);
  const calendar = useCalendarSettings();
  const mail = useMailRules();
  const grants = useToolGrants();

  // The address opens its own page; on a phone that is the detail, not the list.
  const [first] = useState(() => settingsPlaceFromHash(window.location.hash)?.setting ?? null);
  const [picked, setPicked] = useState<string | null>(isPage(first) ? first : null);
  const [open, setOpen] = useState(isPage(first));
  // A search reaching a setting while the section is already open lights it: follow the light.
  const lit = usePageRows()?.lit ?? null;
  const [seen, setSeen] = useState(lit);
  if (lit !== seen) {
    setSeen(lit);
    if (isPage(lit)) { setPicked(lit); setOpen(true); }
    else if (lit === 'mcpServers') { setPicked(null); setOpen(false); }
  }

  const servers = tools.inv?.mcp ?? [];
  const server = isPage(picked) ? null : servers.find((m) => `server:${m.name}` === picked) ?? servers[0] ?? null;
  const current = isPage(picked) ? picked : server ? `server:${server.name}` : 'calendar';

  const pick = (id: string) => {
    setPicked(id);
    setOpen(true);
    writeSettingsPlace('connections', isPage(id) ? id : 'mcpServers');
  };

  const sessionsOf = (name: string) => usage.data?.sources.find((s) => s.id === `server:${name}`)?.sessions ?? null;
  const serverSub = (m: (typeof servers)[number]) => {
    if (m.state === 'parked') return tr('scon.off');
    if (m.state === 'needs-auth') return tr('scon.needsAuth');
    if (m.state === 'failed') return tr('scon.failed');
    const n = sessionsOf(m.name);
    if (n) return tr(n === 1 ? 'scon.sessions.one' : 'scon.sessions', { n });
    return tr(m.toolCount === 1 ? 'scon.tools.one' : 'scon.tools', { n: m.toolCount });
  };
  const rulesOn = rulesByMailbox(mail.rules ?? []).flatMap((g) => g.rules).filter((r) => r.enabled).length;

  const entry = (id: string, icon: typeof Plug, name: string, sub: string, broken = false, off = false) => {
    const Icon = icon;
    return (
      <PressArea
        data-testid={`connection-item-${id}`} aria-current={current === id ? 'true' : undefined} onClick={() => pick(id)}
        className={`flex min-h-12 w-full items-center gap-3 rounded-md px-2.5 py-1.5 text-left hover:bg-app-hover ${current === id ? '@2xl:bg-app-hover' : ''}`}
      >
        <Icon size={16} aria-hidden="true" className="flex-none text-app-text-secondary" />
        <span className="min-w-0 flex-1">
          <span className={`block truncate text-prose ${off ? 'text-app-text-secondary' : 'text-app-text'}`}>{name}</span>
          <span className={`block truncate text-compact ${broken ? 'text-red-700 dark:text-red-400' : 'text-app-text-secondary'}`}>{sub}</span>
        </span>
        {broken && <span aria-hidden="true" className="h-2 w-2 flex-none rounded-full bg-red-600 dark:bg-red-400" />}
        <ChevronRight size={14} aria-hidden="true" className="flex-none text-app-text-muted @2xl:hidden" />
      </PressArea>
    );
  };

  return (
    <div className="@container flex min-w-0 flex-col gap-7">
      <div className="min-w-0">
        <div className="min-w-0 rounded-lg border border-app-border bg-surface @2xl:grid @2xl:grid-cols-[16rem_minmax(0,1fr)]">
          <div data-testid="connections-list-pane" className={`min-w-0 p-1.5 @2xl:border-r @2xl:border-app-border ${open ? 'hidden @2xl:block' : ''}`}>
            <SettingSpot id="mcpServers">
              <div className="flex items-center justify-between gap-2 pl-2.5">
                <h2 className="text-compact font-medium text-app-text-secondary">{tr('settingsPage.item.mcpServers')}</h2>
                <Button variant="ghost" size="sm" icon={RefreshCw} className={TOUCH} testId="agent-tools-refresh" onClick={tools.busy ? false : () => void tools.run('refresh', () => mcpApi.refresh())}>{tr('agentTools.refresh')}</Button>
              </div>
              {!tools.inv && <NotRead source={{ state: tools.error ? 'failed' : 'reading', reread: () => tools.load() }} testId="settings-mcp-retry" />}
              {fleet.data && !fleet.data.enabled && <EmptyLine testId="mcp-fleet-off">{tr('scon.mcpOff')}</EmptyLine>}
              {tools.inv && servers.length === 0 && <EmptyLine testId="settings-mcp-empty">{tr('scon.servers.empty')}</EmptyLine>}
              <ul>
                {servers.map((m) => (
                  <li key={m.name}>{entry(`server:${m.name}`, Plug, m.name, serverSub(m), m.state === 'failed' || m.state === 'needs-auth', m.state === 'parked')}</li>
                ))}
              </ul>
            </SettingSpot>
            <div className="mt-1 border-t border-app-border pt-1">
              <SettingSpot id="calendar">
                {entry('calendar', Calendar, tr('scon.calendar'), tr(calendar.enabled ? 'scon.cal.on' : calendar.configured ? 'scon.off' : 'scon.cal.none'))}
              </SettingSpot>
              <SettingSpot id="mailRules">
                {entry('mailRules', Mail, tr('scon.mail'), rulesOn > 0 ? tr(rulesOn === 1 ? 'scon.mail.rules.one' : 'scon.mail.rules', { n: rulesOn }) : tr('scon.mail.none'))}
              </SettingSpot>
            </div>
          </div>
          <div data-testid="connection-detail" data-detail={current} className={`min-w-0 p-4 ${open ? '' : 'hidden @2xl:block'}`}>
            <Button variant="ghost" icon={ChevronLeft} className={`-ml-2 mb-2 @2xl:hidden ${TOUCH}`} testId="connection-back" onClick={() => setOpen(false)}>{tr('scon.back')}</Button>
            {tools.error && tools.inv && <p role="alert" data-testid="agent-tools-error" className="mb-2 text-compact text-red-700 dark:text-red-400">{tr('agentTools.error', { message: tools.error })}</p>}
            {current === 'calendar' && <CalendarDetail calendar={calendar} />}
            {current === 'mailRules' && <MailRulesDetail mail={mail} />}
            {server && (
              <McpDetail
                key={server.name} server={server} tools={tools} grants={grants}
                names={fleet.data?.servers.find((s) => s.name === server.name)?.tools ?? []}
                usage={usage.data ? { sessions: sessionsOf(server.name), total: usage.data.sessionsTotal, days: usage.data.windowDays } : null}
              />
            )}
          </div>
        </div>
        <AddServer tools={tools} icon={Plus} />
      </div>
      <Permissions grants={grants} />
    </div>
  );
}
