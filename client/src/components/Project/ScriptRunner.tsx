import { useState, useEffect, useCallback, useRef } from 'react';
import { STATUS_CHIP } from '../../lib/statusVisual';
import { SparkLoader } from '../Layout/StreamingIndicator';
import { TREE_ROW_CARD } from '@/lib/selectionStyles';
import { Copy, ExternalLink, FileText, Link2, Play, Square, Terminal } from 'lucide-react';
import { scriptsApi } from '../../lib/api';
import { useDetectedScripts } from '../../hooks/useDetectedScripts';
import type { DetectedScript } from '../../types';
import type { ScriptProcessInfo } from '../../lib/api';
import { useScripts } from '../../hooks/useScripts';
import { lastFailureByScript } from '../../lib/processFailure';
import { commandOutcome, commandRows } from '../../lib/commandOutcome';
import { useT } from '../../hooks/useT';
import { Spinner } from '../Shared/Spinner';
import { openLink, isExternalLinkGesture } from '../../lib/openLink';
import { useObjectMenu, useCopyWithToast, type ObjectMenuEntry } from '../Shared/ObjectMenu';
import { WithObjectMenu } from '../Shared/WithObjectMenu';
import '../../lib/i18n-code-words';

type Tr = ReturnType<typeof useT>;

/**
 * The verbs of a process row (command, auto-detected server, background
 * shell): the same ones its click and its Stop button already offer, plus
 * copying what it runs. One builder so the three kinds of row agree.
 */
function processMenuItems(tr: Tr, copy: (text: string) => Promise<void>, sp: ScriptProcessInfo, opts: {
  canOpen: boolean;
  onOpen?: () => void;
  /** Absent: the row has nothing to stop (ended, or already stopping). */
  onStop?: () => void;
  stopDisabledTitle?: string;
}): Array<ObjectMenuEntry | false> {
  return [
    !!opts.onOpen && { id: 'open', label: tr('objectMenu.open'), icon: FileText, run: opts.onOpen, disabled: !opts.canOpen },
    !!opts.onStop && {
      id: 'stop', label: tr('objectMenu.stop'), icon: Square, run: opts.onStop, danger: true,
      disabled: !!opts.stopDisabledTitle, title: opts.stopDisabledTitle,
    },
    { id: 'copy-command', label: tr('objectMenu.copyCommand'), icon: Terminal, run: () => copy(sp.command), separated: true },
    { id: 'copy-name', label: tr('objectMenu.copyName'), icon: Copy, run: () => copy(sp.scriptName) },
  ];
}

interface ScriptRunnerProps {
  projectPath: string;
  onRunScript?: (command: string) => void;
  onOpenProcessLog?: (processId: string, scriptName: string) => void;
}

function getScriptColor(name: string): string {
  if (name.match(/^(dev|start|serve)/)) return 'text-green-500';
  if (name.match(/^(build|compile)/)) return 'text-blue-500';
  if (name.match(/^(test|spec|e2e|cypress)/)) return 'text-yellow-500';
  if (name.match(/^(lint|format|prettier|eslint)/)) return 'text-purple-500';
  return 'text-app-text-muted';
}

/**
 * La spia dell'ATTESA.
 *
 * Un agente puo' chiedere al server di svegliarlo quando questo processo
 * finisce (`wait_for_process`). Da fuori, un agente che aspetta e un agente
 * piantato si assomigliano molto: questa clessidra e' l'unica differenza
 * visibile fra i due, e per questo sta sulla riga del processo e non in un
 * pannello a parte — la si legge dove si legge lo stato.
 */
function AwaitedChip({ watchers }: { watchers?: { label: string; since: string; until?: string }[] }) {
  const tr = useT();
  if (!watchers || watchers.length === 0) return null;
  const chi = watchers.map(w => (w.until ? `${w.label} · /${w.until}/` : w.label)).join('\n');
  const testa = watchers.length === 1
    ? tr('processes.awaited.one')
    : tr('processes.awaited.many', { n: watchers.length });
  return (
    <span
      data-testid="process-awaited"
      // A chat waits on this process: the pending tone (`statusVisual`), not
      // the amber of "your turn", and a still link, not a pulse of its own.
      className={`flex items-center gap-1 text-mini uppercase tracking-wide px-1 py-px rounded flex-shrink-0 ${STATUS_CHIP.pending}`}
      title={`${testa}\n${chi}`}
    >
      <Link2 size={9} />
      {tr('processes.awaited.chip')}
    </span>
  );
}

/**
 * A command an agent started with `run_command`. Drawn like a shell while it
 * runs (the log opens on click, Stop stops it), and unlike a shell it stays
 * once it ends, with its outcome: that is what it was launched for.
 */
function CommandRow({ sp, stopping, onOpen, onStop }: {
  sp: ScriptProcessInfo;
  stopping: boolean;
  onOpen?: (processId: string, scriptName: string) => void;
  onStop: (processId: string) => void;
}) {
  const tr = useT();
  const copy = useCopyWithToast();
  const outcome = commandOutcome(sp);
  const running = outcome.kind === 'running' || outcome.kind === 'closing' || outcome.kind === 'not-stopped';
  const isRetiring = outcome.kind === 'closing';
  const failed = (outcome.kind === 'exit' && outcome.code !== 0) || outcome.kind === 'not-stopped';
  const label = outcome.kind === 'exit' ? tr('processes.outcome.exit', { code: outcome.code })
    : outcome.kind === 'stopped' ? tr('processes.outcome.stopped')
    : outcome.kind === 'unknown' ? tr('processes.outcome.unknown')
    : outcome.kind === 'closing' ? tr('processes.outcome.closing')
    : outcome.kind === 'not-stopped' ? tr('processes.outcome.notStopped') : '';
  const canStop = running && !stopping && !isRetiring;
  const rowMenu = useObjectMenu({
    label: sp.scriptName,
    testId: 'command-process-menu',
    items: processMenuItems(tr, copy, sp, {
      canOpen: !stopping && !isRetiring,
      onOpen: onOpen && (() => onOpen(sp.processId, sp.scriptName)),
      onStop: canStop ? () => onStop(sp.processId) : undefined,
    }),
  });
  return (
    <div
      {...rowMenu.target}
      data-testid="command-process-row"
      data-process-id={sp.processId}
      data-outcome={outcome.kind === 'exit' ? `exit:${outcome.code}` : outcome.kind}
      className={`flex items-center gap-1.5 ${TREE_ROW_CARD} px-2 py-1 group cursor-pointer ${stopping ? 'opacity-60' : ''}`}
      onClick={() => { if (!stopping && !isRetiring) onOpen?.(sp.processId, sp.scriptName); }}
      title={sp.command}
    >
      {stopping || isRetiring ? (
        <Spinner size="xs" tone="current" className="text-red-500 flex-shrink-0" />
      ) : running ? (
        failed
          ? <div className="w-2.5 h-2.5 flex-shrink-0 rounded-full bg-red-500" />
          : <SparkLoader size={10} activity="tool" className="flex-shrink-0" />
      ) : (
        <div className={`w-2.5 h-2.5 flex-shrink-0 rounded-full ${failed || outcome.kind === 'unknown' ? 'bg-red-500' : 'bg-app-text-faint'}`} />
      )}
      <span className={`truncate ${running ? (failed ? 'text-red-500 font-medium' : 'text-green-500 font-medium') : 'text-app-text-body'}`}>{sp.scriptName}</span>
      <span
        className="text-mini uppercase tracking-wide px-1 py-px rounded bg-primary/15 text-primary flex-shrink-0"
        title={tr('scripts.commandFromAgent')}
      >
        cmd
      </span>
      <AwaitedChip watchers={sp.watchers} />
      <span className="flex-1" />
      {(!running || isRetiring || outcome.kind === 'not-stopped') && (
        <span
          data-testid="command-outcome"
          className={`text-mini font-medium px-1 py-0.25 rounded-full flex-shrink-0 ${failed || outcome.kind === 'unknown' ? 'text-red-600 dark:text-red-400 bg-red-500/10' : 'text-app-text-muted bg-app-text-faint/15'}`}
        >
          {label}
        </span>
      )}
      {canStop && (
        <button
          onClick={(e) => { e.stopPropagation(); onStop(sp.processId); }}
          className="p-0.5 rounded hover:bg-red-500/20 text-app-text-faint hover:text-red-500 transition-colors opacity-40 group-hover:opacity-100"
          title={tr('processes.stop')}
        >
          <Square size={10} />
        </button>
      )}
      {rowMenu.menu}
    </div>
  );
}

export function ScriptRunner({ projectPath, onRunScript, onOpenProcessLog }: ScriptRunnerProps) {
  const tr = useT();
  /**
   * Script e manifest vivono in uno STORE per `projectPath`, non qui: stando
   * qui morivano alla chiusura della sezione — che e' cio' che `ProjectSidebar`
   * fa, montando questo componente dentro `{expandedSections.processes && …}` —
   * e riaprendo il pannello si vedeva di nuovo lo spinner. Stesso difetto del
   * FileExplorer, stesso gesto. Vedi `hooks/useDetectedScripts.ts`.
   */
  const { scripts, found, looked, ready } = useDetectedScripts(projectPath);
  const { scripts: runningScripts, refresh: refreshScripts } = useScripts({ projectPath, ports: true });
  const runningScriptsRef = useRef(runningScripts);
  runningScriptsRef.current = runningScripts;
  // PER-KEY pending sets, not shared scalars: two concurrent actions (e.g. a
  // slow "Run build" overlapping a fast "Run lint") used to clobber each
  // other's spinner — the fast one's `finally` nulled the scalar and the slow
  // one looked never-started, inviting a duplicate click. Starting is keyed
  // by script name; stopping by processId (the only stable key that also
  // covers auto-detected processes — whose rows compare processId, which the
  // old scalar, set to scriptName, never matched: their Stop spinner never
  // showed at all).
  const [startingScripts, setStartingScripts] = useState<Set<string>>(new Set());
  const [stoppingScripts, setStoppingScripts] = useState<Set<string>>(new Set());
  const addKey = (setter: React.Dispatch<React.SetStateAction<Set<string>>>, key: string) =>
    setter(prev => new Set(prev).add(key));
  const removeKey = (setter: React.Dispatch<React.SetStateAction<Set<string>>>, key: string) =>
    setter(prev => { const next = new Set(prev); next.delete(key); return next; });
  const mountedRef = useRef(true);
  // Il ripiego legge gli script SENZA farli entrare fra le dipendenze del
  // callback: rifarlo a ogni cambio di lista rimonterebbe le righe.
  const scriptsRef = useRef<DetectedScript[]>([]);
  useEffect(() => () => { mountedRef.current = false; }, []);

  // Lo specchio per le callback stabili: leggere `scripts` direttamente le
  // rifarebbe a ogni cambio di lista, rimontando le righe.
  scriptsRef.current = scripts;

  /**
   * `id` e cio che si lancia, `name` cio che si mostra: sono diversi perche lo
   * stesso nome puo stare in due manifest. Lo stato «sto partendo» resta sul
   * nome, che e la chiave con cui la riga si ritrova nella lista.
   */
  const handleRunScript = useCallback(async (id: string, name: string) => {
    addKey(setStartingScripts, name);
    try {
      await scriptsApi.run(projectPath, id);
      refreshScripts();
    } catch {
      if (onRunScript) {
        // Il ripiego passa dalla chat: si scrive il comando VERO dello script,
        // non `npm run` — che su un target di Makefile non vuol dire niente.
        const comando = scriptsRef.current.find(x => x.id === id)?.argv.join(' ') ?? name;
        onRunScript(`cd ${JSON.stringify(projectPath)} && ${comando}`);
      }
    } finally {
      removeKey(setStartingScripts, name);
    }
  }, [projectPath, onRunScript, refreshScripts]);

  // Takes no event: the row's menu stops a process too, and has none to stop.
  const stopProcess = useCallback(async (processId: string) => {
    addKey(setStoppingScripts, processId);
    try {
      await scriptsApi.stop(processId);
      // Poll until the process is actually gone. Match on processId, not name:
      // two shells can share a command line, and a restarted script gets a new
      // processId — the name would answer about the wrong process.
      const poll = async (attempts: number) => {
        if (!mountedRef.current) return;
        await refreshScripts();
        if (!mountedRef.current) return;
        const stillRunning = runningScriptsRef.current.some(s => s.processId === processId && s.status === 'running');
        if (stillRunning && attempts > 0) {
          setTimeout(() => poll(attempts - 1), 500);
        } else {
          removeKey(setStoppingScripts, processId);
        }
      };
      setTimeout(() => poll(10), 500);
    } catch {
      if (mountedRef.current) removeKey(setStoppingScripts, processId);
    }
  }, [refreshScripts]);

  const handleStopScript = useCallback((processId: string, e: React.MouseEvent) => {
    // The row underneath opens the log on click.
    e.stopPropagation();
    void stopProcess(processId);
  }, [stopProcess]);

  const copy = useCopyWithToast();

  const scriptEntries = scripts;
  // Il manifest si mostra accanto al nome solo se ce n'e piu d'uno: con un
  // package.json e basta sarebbe la stessa etichetta su ogni riga.
  const piuManifest = new Set(scripts.map(s => s.from)).size > 1;

  // Map script name → running process
  const runningMap = new Map<string, ScriptProcessInfo>();
  for (const sp of runningScripts) {
    // A command's label is its command line: it has rows of its own below.
    if (sp.status === 'running' && sp.source !== 'command') runningMap.set(sp.scriptName, sp);
  }

  // L'ULTIMO FALLIMENTO per script. Senza, un processo che muore male torna con
  // l'icona Play come se non fosse mai partito: l'exit code non si vede da
  // nessuna parte e il log — che il server ha ancora — non è più raggiungibile
  // da un click. Clicchi "build", fallisce mentre guardi la chat, e non lo sai.
  const failedMap = lastFailureByScript(runningScripts);
  const latestEndedByScript = new Map<string, ScriptProcessInfo>();
  for (const sp of runningScripts) {
    if (sp.source === 'command' || sp.status === 'running') continue;
    const previous = latestEndedByScript.get(sp.scriptName);
    if (!previous || (sp.completedAt ?? '') > (previous.completedAt ?? '')) latestEndedByScript.set(sp.scriptName, sp);
  }

  const detectedRows = runningScripts.filter(
    sp => sp.status === 'running' && sp.source === 'detected' && !scripts.some(x => x.name === sp.scriptName));
  const shellRows = runningScripts.filter(sp => sp.status === 'running' && sp.source === 'shell');
  const cmdRows = commandRows(runningScripts);

  if (!ready) {
    return (
      <div className="flex items-center gap-2 px-3 py-2 text-app-text-tertiary text-mini">
        <Spinner size="sm" />
      </div>
    );
  }

  // Niente script dichiarati non vuol dire niente processi: una shell in
  // background o un server auto-rilevato vivono anche in una cartella senza
  // manifest, e nasconderli qui li renderebbe di nuovo invisibili.
  //
  // Ma quando non c'e DAVVERO niente, la sezione lo DICE. Prima faceva
  // `return null` e si apriva sul vuoto, senza distinguere «qui non c'e niente»
  // da «non ho guardato» — che e la differenza che conta quando ti chiedi
  // perche il pannello e muto.
  if (scriptEntries.length === 0 && detectedRows.length === 0 && shellRows.length === 0 && cmdRows.length === 0) {
    return (
      <div data-testid="script-runner-empty" className="px-3 py-2 text-mini text-app-text-tertiary leading-relaxed">
        {found.length === 0
          ? <>{tr('scripts.noManifest')}</>
          : <>{tr('scripts.noneDeclared', { files: found.join(', ') })}</>}
        {looked.length > 0 && (
          <div className="mt-1 text-app-text-faint" title={looked.join('\n')}>
            {tr('scripts.lookedIn', { files: looked.join(', ') })}
          </div>
        )}
      </div>
    );
  }

  return (
    <div data-testid="script-runner" className="text-compact pb-1">
      {scriptEntries.map((script) => {
        const { id, name, detail: cmd, from } = script;
        const running = runningMap.get(name);
        const ended = latestEndedByScript.get(name);
        const isRetiring = (running ?? ended)?.closing === true;
        const stopFailed = (running ?? ended)?.stopFailed === true;
        const stopped = !running && ended?.stopped === true;
        // Un fallimento conta solo se lo script non è ripartito nel frattempo.
        const failed = running ? undefined : failedMap.get(name);
        const isStarting = startingScripts.has(name);
        const isStopping = running ? stoppingScripts.has(running.processId) || isRetiring : isRetiring;
        const ports = running?.ports ?? [];

        // The row's verbs: those of its click (run / open the output), its
        // Stop button and its failed-run chip, plus copying what it runs.
        const scriptItems: Array<ObjectMenuEntry | false | undefined> = [
          running
            ? !!onOpenProcessLog && { id: 'open', label: tr('objectMenu.open'), icon: FileText, run: () => onOpenProcessLog(running.processId, name), disabled: isStopping }
            : { id: 'run', label: tr('objectMenu.run'), icon: Play, run: () => handleRunScript(id, name), disabled: isStopping || isStarting },
          running && !isStopping && { id: 'stop', label: tr('objectMenu.stop'), icon: Square, danger: true, run: () => stopProcess(running.processId) },
          failed && !isStopping && !!onOpenProcessLog && { id: 'open-failed-log', label: tr('processes.openFailedLog'), icon: ExternalLink, run: () => onOpenProcessLog(failed.processId, name) },
          { id: 'copy-command', label: tr('objectMenu.copyCommand'), icon: Terminal, run: () => copy(script.argv.join(' ') || cmd), separated: true },
          { id: 'copy-name', label: tr('objectMenu.copyName'), icon: Copy, run: () => copy(name) },
        ];

        return (
          <div key={id}>
            <WithObjectMenu label={name} testId="script-row-menu" items={scriptItems}>
            {(menuTarget) => (
            <div
              {...menuTarget}
              // L'aggancio e l'ID, non il testo: la riga mostra il nome PIU il
              // manifest, e `getByText` legge il testo concatenato — cercare
              // «test» esatto non trova «testCargo.toml».
              data-script-id={id}
              data-script-from={from}
              className={`flex items-center gap-1.5 ${TREE_ROW_CARD} px-2 py-1 group cursor-pointer ${isStopping ? 'opacity-60' : ''}`}
              onClick={() => {
                if (isStopping) return;
                if (running) {
                  onOpenProcessLog?.(running.processId, name);
                } else if (!isStarting) {
                  // L'ID, non il nome: `test` puo essere sia uno script di
                  // package.json sia un target del Makefile.
                  handleRunScript(id, name);
                }
              }}
              title={cmd}
            >
              {isStopping ? (
                <Spinner size="xs" tone="current" className="text-red-500 flex-shrink-0" />
              ) : running ? (
                stopFailed
                  ? <div className="w-2.5 h-2.5 flex-shrink-0 rounded-full bg-red-500" />
                  : <SparkLoader size={10} activity="tool" className="flex-shrink-0" />
              ) : stopped ? (
                <div className="w-2.5 h-2.5 flex-shrink-0 rounded-full bg-app-text-faint" />
              ) : isStarting ? (
                <Spinner size="xs" tone="current" className="text-primary flex-shrink-0" />
              ) : failed ? (
                <div className="w-2.5 h-2.5 flex-shrink-0 rounded-full bg-red-500" />
              ) : (
                <Play size={10} className={`flex-shrink-0 ${getScriptColor(name)}`} />
              )}
              <span className={`flex-1 truncate ${isStopping ? 'text-red-500/70' : stopFailed ? 'text-red-500 font-medium' : running ? 'text-green-500 font-medium' : failed ? 'text-red-500' : 'text-app-text-body'}`}>
                {name}
                {piuManifest && (
                  <span className="ml-1.5 text-mini text-app-text-faint">{from}</span>
                )}
              </span>
              {isRetiring && <span className="text-mini font-medium text-red-500 flex-shrink-0">{tr('processes.outcome.closing')}</span>}
              {stopFailed && <span className="text-mini font-medium text-red-600 dark:text-red-400 flex-shrink-0">{tr('processes.outcome.notStopped')}</span>}
              {stopped && <span className="text-mini font-medium text-app-text-muted flex-shrink-0">{tr('processes.outcome.stopped')}</span>}
              {failed && !isStopping && (
                <button
                  onClick={(e) => { e.stopPropagation(); onOpenProcessLog?.(failed.processId, name); }}
                  className="text-mini font-medium text-red-600 dark:text-red-400 bg-red-500/10 px-1 py-0.25 rounded-full flex-shrink-0 hover:bg-red-500/20 transition-colors"
                  title={tr('processes.openFailedLog')}
                >
                  {tr('scripts.exit', { code: failed.exitCode ?? '?' })}
                </button>
              )}
              <AwaitedChip watchers={running?.watchers} />
              {/* Inline ports for running scripts */}
              {!isStopping && ports.map(port => (
                <a
                  key={port}
                  href={`http://${window.location.hostname}:${port}`}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="text-mini text-primary hover:underline flex-shrink-0"
                  onClick={e => {
                    // The dev server opens as a pane of this topic, not as a system tab.
                    // stopPropagation stays: the row underneath opens the process log.
                    e.stopPropagation();
                    e.preventDefault();
                    openLink(`http://${window.location.hostname}:${port}`, { external: isExternalLinkGesture(e), origin: e.target });
                  }}
                >
                  :{port}
                </a>
              ))}
              {running && !isStopping && (
                <button
                  onClick={(e) => handleStopScript(running.processId, e)}
                  className="p-0.5 rounded hover:bg-red-500/20 text-app-text-faint hover:text-red-500 transition-colors opacity-40 group-hover:opacity-100"
                  title={tr('names.stop')}
                >
                  <Square size={10} />
                </button>
              )}
              {!running && !isStopping && (
                <span className="text-mini text-app-text-faint truncate max-w-25 hidden group-hover:block">{cmd}</span>
              )}
            </div>
            )}
            </WithObjectMenu>
          </div>
        );
      })}

      {/* Auto-detected running servers — started inside a Claude session via a
          bare shell command (not a package.json script), surfaced here so they're
          visible and stoppable like any tracked process. */}
      {detectedRows
        .map(sp => {
          const isStopping = stoppingScripts.has(sp.processId);
          const ports = sp.ports ?? [];
          return (
            <div key={sp.processId}>
              <WithObjectMenu
                label={sp.scriptName}
                testId="detected-process-menu"
                items={processMenuItems(tr, copy, sp, {
                  canOpen: !isStopping,
                  onOpen: onOpenProcessLog && (() => onOpenProcessLog(sp.processId, sp.scriptName)),
                  onStop: isStopping ? undefined : () => stopProcess(sp.processId),
                })}
              >
              {(menuTarget) => (
              <div
                {...menuTarget}
                className={`flex items-center gap-1.5 ${TREE_ROW_CARD} px-2 py-1 group cursor-pointer ${isStopping ? 'opacity-60' : ''}`}
                onClick={() => { if (!isStopping) onOpenProcessLog?.(sp.processId, sp.scriptName); }}
                title={sp.command}
              >
                {isStopping ? (
                  <Spinner size="xs" tone="current" className="text-red-500 flex-shrink-0" />
                ) : (
                  <SparkLoader size={10} activity="tool" className="flex-shrink-0" />
                )}
                <span className={`truncate ${isStopping ? 'text-red-500/70' : 'text-green-500 font-medium'}`}>{sp.scriptName}</span>
                <span
                  className="text-mini uppercase tracking-wide px-1 py-px rounded bg-app-text-faint/15 text-app-text-faint flex-shrink-0"
                  title={tr('names.detectedScript')}
                >
                  auto
                </span>
                <AwaitedChip watchers={sp.watchers} />
                <span className="flex-1" />
                {!isStopping && ports.map(port => (
                  <a
                    key={port}
                    href={`http://${window.location.hostname}:${port}`}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="text-mini text-primary hover:underline flex-shrink-0"
                    onClick={e => {
                      // The dev server opens as a pane of this topic, not as a system tab.
                      // stopPropagation stays: the row underneath opens the process log.
                      e.stopPropagation();
                      e.preventDefault();
                      openLink(`http://${window.location.hostname}:${port}`, { external: isExternalLinkGesture(e), origin: e.target });
                    }}
                  >
                    :{port}
                  </a>
                ))}
                {!isStopping && (
                  <button
                    onClick={(e) => handleStopScript(sp.processId, e)}
                    className="p-0.5 rounded hover:bg-red-500/20 text-app-text-faint hover:text-red-500 transition-colors opacity-40 group-hover:opacity-100"
                    title={tr('names.stop')}
                  >
                    <Square size={10} />
                  </button>
                )}
              </div>
              )}
              </WithObjectMenu>
            </div>
          );
        })}

      {/* Shell che l'agente ha lasciato in background (`Bash(run_in_background)`).
          Prima esistevano solo come card nel transcript: un ricordo che scorreva
          via. Qui sono uno stato — si contano, si leggono e si fermano come
          qualunque altro processo. */}
      {cmdRows.map(sp => (
        <CommandRow
          key={sp.processId}
          sp={sp}
          stopping={stoppingScripts.has(sp.processId)}
          onOpen={onOpenProcessLog}
          onStop={stopProcess}
        />
      ))}

      {shellRows.map(sp => {
        const isStopping = stoppingScripts.has(sp.processId);
        const ports = sp.ports ?? [];
        return (
          <div key={sp.processId}>
            <WithObjectMenu
              label={sp.scriptName}
              testId="shell-process-menu"
              items={processMenuItems(tr, copy, sp, {
                canOpen: !isStopping,
                onOpen: onOpenProcessLog && (() => onOpenProcessLog(sp.processId, sp.scriptName)),
                // Without a pid there is nothing to stop: same as the button.
                onStop: isStopping ? undefined : () => { if (sp.pid) void stopProcess(sp.processId); },
                stopDisabledTitle: sp.pid ? undefined : tr('scripts.noPid'),
              })}
            >
            {(menuTarget) => (
            <div
              {...menuTarget}
              data-testid="shell-process-row"
              data-shell-id={sp.shellId}
              className={`flex items-center gap-1.5 ${TREE_ROW_CARD} px-2 py-1 group cursor-pointer ${isStopping ? 'opacity-60' : ''}`}
              onClick={() => { if (!isStopping) onOpenProcessLog?.(sp.processId, sp.scriptName); }}
              title={sp.command}
            >
              {isStopping ? (
                <Spinner size="xs" tone="current" className="text-red-500 flex-shrink-0" />
              ) : (
                <SparkLoader size={10} activity="tool" className="flex-shrink-0" />
              )}
              <span className={`truncate ${isStopping ? 'text-red-500/70' : 'text-green-500 font-medium'}`}>{sp.scriptName}</span>
              <span
                className="text-mini uppercase tracking-wide px-1 py-px rounded bg-primary/15 text-primary flex-shrink-0"
                title={tr('scripts.shellFromAgent')}
              >
                shell
              </span>
              <AwaitedChip watchers={sp.watchers} />
              <span className="flex-1" />
              {!isStopping && ports.map(port => (
                <a
                  key={port}
                  href={`http://${window.location.hostname}:${port}`}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="text-mini text-primary hover:underline flex-shrink-0"
                  onClick={e => {
                    // The dev server opens as a pane of this topic, not as a system tab.
                    // stopPropagation stays: the row underneath opens the process log.
                    e.stopPropagation();
                    e.preventDefault();
                    openLink(`http://${window.location.hostname}:${port}`, { external: isExternalLinkGesture(e), origin: e.target });
                  }}
                >
                  :{port}
                </a>
              ))}
              {/* Senza pid non c'è niente da fermare: il bottone lo dice invece
                  di fingere. Il pid arriva appena il processo si fa trovare
                  nell'albero del CLI (pochi secondi). */}
              {!isStopping && (
                <button
                  onClick={(e) => { if (sp.pid) handleStopScript(sp.processId, e); else e.stopPropagation(); }}
                  disabled={!sp.pid}
                  className={`p-0.5 rounded transition-colors ${sp.pid
                    ? 'hover:bg-red-500/20 text-app-text-faint hover:text-red-500 opacity-40 group-hover:opacity-100'
                    : 'text-app-text-faint opacity-20 cursor-default'}`}
                  title={sp.pid ? tr('names.stop') : tr('scripts.noPid')}
                >
                  <Square size={10} />
                </button>
              )}
            </div>
            )}
            </WithObjectMenu>
          </div>
        );
      })}
    </div>
  );
}
