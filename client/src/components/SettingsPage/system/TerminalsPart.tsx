/**
 * THE TERMINALS RUNNING ON THE COMPUTER, outside Topics too: opening one shows
 * its screen and the field to write into it. Nothing is read while the section
 * is not on screen.
 */
import { useState } from 'react';
import { SquareTerminal } from 'lucide-react';
import { useT } from '../../../hooks/useT';
import { DANGER_TEXT } from '../../../lib/popoverStyles';
import { groupLiveTerminals, liveTerminalDetail, liveTerminalLabel, type LiveTerminal } from '../../../lib/liveTerminals';
import { PressArea } from '../../../ui/primitives/Bare';
import { Button } from '../../../ui/primitives/Button';
import { FoldArrow } from '../../../ui/primitives/FoldArrow';
import { SettingGroup } from '../../../ui/settings/SettingList';
import { NotRead, PartialRead } from '../../Shared/NotRead';
import { openTopicsTerminal, useLiveTerminalList, useTerminalScreen } from '../../Shared/useLiveTerminals';
import { Said, SubHead } from './rows';

/** Rows a group shows before it is asked for the rest: thirty shells would push the disk off the page. */
const FIRST = 6;

export function TerminalsPart({ seen }: { seen: boolean }) {
  const tr = useT();
  const { rows, failed, reread } = useLiveTerminalList(seen);
  const [shown, setShown] = useState<ReadonlySet<string>>(new Set());
  const [openId, setOpenId] = useState<string | null>(null);
  const groups = rows ? groupLiveTerminals(rows) : [];

  return (
    <SettingGroup title={tr('settingsPage.item.terminals')} description={tr('settingsSystem.terminals.hint')}>
      <div data-testid="settings-terminals" className="divide-y divide-app-border">
        {rows === null && <NotRead source={{ state: failed ? 'failed' : 'reading', reread }} testId="settings-terminals-retry" />}
        {rows !== null && failed && <PartialRead source={{ state: 'failed', reread }} testId="settings-terminals-retry" />}
        {rows !== null && rows.length === 0 && <Said testId="live-terminals-empty">{tr('settingsSystem.terminals.empty')}</Said>}
        {groups.map((g) => (
          <div key={g.source} role="group" aria-label={tr(`liveTerminals.source.${g.source}`)} data-testid={`live-terminals-group-${g.source}`} className="divide-y divide-app-border">
            <SubHead>{tr(`liveTerminals.source.${g.source}`)}</SubHead>
            {(shown.has(g.source) ? g.rows : g.rows.slice(0, FIRST)).map((t) => (
              <Terminal key={t.id} terminal={t} open={openId === t.id} seen={seen} onToggle={() => setOpenId(openId === t.id ? null : t.id)} />
            ))}
            {!shown.has(g.source) && g.rows.length > FIRST && (
              <PressArea
                data-testid={`settings-terminals-more-${g.source}`} onClick={() => setShown(new Set([...shown, g.source]))}
                className="flex min-h-11 w-full items-center px-3.5 text-left text-compact text-app-text-secondary hover:bg-app-hover"
              >
                {tr('settingsSystem.terminals.more', { n: g.rows.length - FIRST })}
              </PressArea>
            )}
          </div>
        ))}
      </div>
    </SettingGroup>
  );
}

function Terminal({ terminal, open, seen, onToggle }: { terminal: LiveTerminal; open: boolean; seen: boolean; onToggle: () => void }) {
  const tr = useT();
  const name = liveTerminalLabel(terminal);
  return (
    <div>
      <div className="flex items-center">
        <PressArea
          data-testid={`live-terminals-row-${terminal.id}`} aria-expanded={open} onClick={onToggle}
          className="flex min-h-13 min-w-0 flex-1 items-center gap-3 px-3.5 py-2 text-left transition-colors hover:bg-app-hover coarse:min-h-14"
        >
          <SquareTerminal size={14} className="flex-none text-app-text-secondary" aria-hidden="true" />
          <span className="min-w-0 flex-1">
            <span className="block truncate text-prose text-app-text" title={name}>{name}</span>
            <span className="block truncate text-compact text-app-text-secondary">
              {[liveTerminalDetail(terminal), terminal.busy ? tr('settingsSystem.terminals.working') : null].filter(Boolean).join(' · ')}
            </span>
          </span>
          <FoldArrow open={open} />
        </PressArea>
        {terminal.source === 'topics' && (
          <Button variant="outline" size="compact" className="mr-3.5 coarse:h-11" testId="settings-terminal-tab" onClick={() => openTopicsTerminal(terminal)}>
            {tr('settingsSystem.terminals.openTab')}
          </Button>
        )}
      </div>
      {open && <Screen id={terminal.id} seen={seen} />}
    </div>
  );
}

function Screen({ id, seen }: { id: string; seen: boolean }) {
  const tr = useT();
  const { screen, gone, text, setText, sending, error, preRef, send } = useTerminalScreen(id, seen);
  return (
    <div className="flex flex-col gap-2 px-3.5 pb-3" data-testid="live-terminals-peek">
      {/* A terminal is dark in both themes, like the menu's peek. */}
      <pre
        ref={preRef}
        tabIndex={0}
        className="max-h-80 min-h-30 overflow-auto whitespace-pre-wrap break-words rounded-md bg-black/85 p-2.5 font-mono text-mini leading-snug text-zinc-100"
        data-testid="live-terminals-screen"
      >
        {gone ? tr('liveTerminals.gone') : screen ?? tr('liveTerminals.loading')}
      </pre>
      <form
        className="flex items-center gap-2"
        onSubmit={(e) => { e.preventDefault(); if (!sending) void send(text); }}
      >
        <input
          value={text}
          onChange={(e) => setText(e.target.value)}
          placeholder={tr('liveTerminals.inputPlaceholder')}
          aria-label={tr('liveTerminals.inputPlaceholder')}
          className="min-w-0 flex-1 rounded-md border border-app-border bg-app-bg px-2.5 py-1 font-mono text-compact text-app-text coarse:min-h-11"
          disabled={gone}
          data-testid="live-terminals-input"
        />
        {/* With an empty field it sends a bare Enter: confirms a prompt, wakes a shell. */}
        <Button variant="outline" size="compact" className="coarse:h-11" testId="live-terminals-enter" label={tr('liveTerminals.enter')} onClick={sending || gone ? false : () => { void send(text); }}>
          {tr('settingsSystem.terminals.send')}
        </Button>
      </form>
      {error && <p className={`text-compact ${DANGER_TEXT}`} role="alert">{error}</p>}
    </div>
  );
}
