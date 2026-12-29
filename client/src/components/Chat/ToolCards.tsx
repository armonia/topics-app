/**
 * Per-tool detail cards.
 *
 * One component per `ToolCallDetail.type`. The parent <ToolCallRow> already
 * handles the collapsible header (chevron + icon + name + status); these
 * components render the EXPANDED body. Stay compact: 30–80 lines each, no
 * external dependencies beyond the existing markdown/code utilities.
 *
 * All cards follow the same visual language: small monospace 11px text,
 * subtle bg `bg-app-hover/40`, rounded corners. Long content is scrollable
 * (max-h-* with overflow-auto). Code payloads (Read/Write/Edit content, the
 * shell command) run through the SAME lazy hljs facade as markdown code
 * fences (CHAT-TOOL-04) — language derived from the file extension, plain
 * text fallback when unknown/oversize/not-yet-loaded.
 */
import { openLink, isExternalLinkGesture } from '../../lib/openLink';
import { startVisibleInterval } from '../../state/documentVisibility';
import { useEffect, useMemo, useState } from 'react';
import { CircleCheck, CircleDot, Circle, Check, X } from 'lucide-react';
import { useLocale, useT } from '../../hooks/useT';
import { TaskToolCard } from './TaskToolCard';
import type { Components } from 'react-markdown';
import { AgentControlCard, ArtifactCard, AskUserCard } from './ToolCardsFleet';
import { ViewBlock } from '../Views/ViewBlock';
import type { ToolCallDetail } from '../../types';
import { ChatMarkdown } from '../ChatMarkdown';
import { detectResultSyntax, langFromPath } from '../../lib/syntaxHighlight';
import { HighlightedPre } from './HighlightedPre';
import { ArgChips, ReadableResult } from './ReadableResult';
import { clampBody, formatBytes } from './clampBody';
import { useFindExpandsClamp } from '../../state/chatFindFocus';
import { useDisclosureToggle } from './transcriptDisclosure';
import { unwrapStoredToolResult } from '../../../../shared/tool-result-text';
import { skillInstructions } from './toolCardBody';
import { useBackgroundShell, useLaunchedProcess, parseShellIdFromStartResult } from '../../hooks/useBackgroundShell';
import { useWaitedProcess } from '../../hooks/useWaitedProcess';
import { useFollowEnd } from './useFollowEnd';
import { LaunchedProcessTail, LiveShellTail } from './LiveShellTail';
import { SparkLoader } from '../Layout/StreamingIndicator';
import { RunningTail } from './RunningTail';
import { FileBeingWritten } from './FileBeingWritten';
import { useShowsAsTail } from './useShowsAsTail';
import '../../lib/i18n-live-words';
import { durationText } from '../../../../shared/duration';
import { subAgentBodyDescription } from './toolDetail';
import { friendlyModelLabel } from '../../lib/modelLabel';
import '../../lib/i18n-surface-words';

// ── Shell ───────────────────────────────────────────────────────────────────

export function ShellCard({ command, cwd, output, exitCode, isError, background, sessionKey, liveResult, preview, isWriting }: {
  /** The model is still writing the call: with no command yet, the box says so instead of standing empty. */
  isWriting?: boolean;
  command: string; cwd?: string; output?: string; exitCode?: number | null; isError?: boolean;
  /** `run_in_background`: il risultato è l'id della shell, non il suo output. */
  background?: boolean; sessionKey?: string;
  /** The partial output of the command still running (`runningShellOutput`): its tail stands in for `output` until the final one. */
  liveResult?: string;
  /** Opened by itself: the end of the command keeps the tail it was showing, instead of the whole output for the second and a half before the body closes. */
  preview?: boolean;
}) {
  const tr = useT();
  // L'id sta solo dentro il testo del risultato («Command running in background
  // with ID: bash_1»): il `detail` porta il comando, non l'id.
  const liveShellId = background && !isError ? parseShellIdFromStartResult(output) : undefined;
  const live = useBackgroundShell(liveShellId, sessionKey);
  const tail = liveResult || (preview && !background ? output : '');
  return (
    <div className="space-y-1">
      <HighlightedPre
        testId="tool-call-args"
        // Same cap as the Monitor command: a long heredoc no longer pushes the output (what the row is opened for) off screen.
        className="text-mini font-mono text-app-text whitespace-pre-wrap overflow-auto max-h-40 bg-app-hover/40 rounded px-2 py-1.5"
        prefix={isWriting && !command ? `$ ${tr('tool.writingInput')}` : '$ '}
        code={command}
        lang="bash"
      />
      {cwd && <div className="text-mini font-mono text-app-text-muted truncate">cwd: {cwd}</div>}
      {/* CHAT-TOOL-08: the last lines only, one row each, so the body keeps its
          height while the output flows and the chat does not jump. */}
      {tail ? <RunningTail text={tail} /> : output && (
        <div>
          {typeof exitCode === 'number' && exitCode !== 0 && (
            <div className="text-mini font-mono text-red-500 mb-0.5">{tr('chat.tool.exit', { code: exitCode })}</div>
          )}
          <HighlightedPre
            testId="tool-call-result"
            className={`text-mini font-mono whitespace-pre-wrap overflow-auto max-h-72 rounded px-2 py-1.5 ${isError ? 'text-red-500 bg-red-500/5' : 'text-app-text-secondary bg-app-hover/40'}`}
            code={output}
            lang={isError ? '' : detectResultSyntax(output)}
          />
        </div>
      )}
      <LiveShellTail live={live} />
      {/* A `run_command` card (the native runtime's): the log of the process it started. */}
      {!background && <LaunchedProcessTail answer={output} />}
    </div>
  );
}

// ── Read ────────────────────────────────────────────────────────────────────

export function ReadCard({ filePath, content, offset, limit }: {
  filePath: string; content?: string; offset?: number; limit?: number;
}) {
  const meta = offset != null || limit != null
    ? ` · lines ${offset ?? 0}${limit ? `-${(offset ?? 0) + limit}` : '+'}`
    : '';
  return (
    <div className="space-y-1">
      <div data-testid="tool-call-args" className="text-mini font-mono text-app-text-secondary truncate">{filePath}{meta}</div>
      {content && (
        <HighlightedPre
          testId="tool-call-result"
          className="text-mini font-mono text-app-text-secondary whitespace-pre-wrap overflow-auto max-h-72 bg-app-hover/40 rounded px-2 py-1.5"
          code={content}
          lang={langFromPath(filePath)}
        />
      )}
    </div>
  );
}

// ── Edit ────────────────────────────────────────────────────────────────────

export function EditCard({ filePath, oldString, newString, unifiedDiff, linesAbove, isWriting, preview }: {
  filePath: string; oldString?: string; newString?: string; unifiedDiff?: string;
  linesAbove?: number; isWriting?: boolean; preview?: boolean;
}) {
  const tr = useT();
  if (useShowsAsTail(linesAbove != null || !!isWriting, preview)) {
    return <FileBeingWritten text={newString ?? oldString} linesAbove={linesAbove} side={newString ? 'after' : 'before'} />;
  }
  return (
    <div className="space-y-1">
      <div data-testid="tool-call-args" className="text-mini font-mono text-app-text-secondary truncate">{filePath}</div>
      {unifiedDiff ? (
        <pre data-testid="tool-call-result" className="tool-card-code text-mini font-mono whitespace-pre overflow-auto max-h-72 bg-app-hover/40 rounded px-2 py-1.5">
          {unifiedDiff.split('\n').map((line, i) => (
            <span key={i} className={
              line.startsWith('+') && !line.startsWith('+++') ? 'block text-green-500' :
              line.startsWith('-') && !line.startsWith('---') ? 'block text-red-500' :
              line.startsWith('@@') ? 'block text-blue-400' :
              'block text-app-text-secondary'
            }>{line || ' '}</span>
          ))}
        </pre>
      ) : (
        // Due colonne solo quando ci sono davvero due lati: con uno solo, metà
        // card restava bianca. `min-w-0` sulle celle o il codice lungo le allarga invece di scorrere dentro il proprio riquadro.
        <div className={`grid gap-1.5 [&>*]:min-w-0 ${oldString && newString ? 'grid-cols-2' : 'grid-cols-1'}`}>
          {oldString && (
            <div>
              <div className="text-mini uppercase tracking-wide text-red-500/70 mb-0.5">- {tr('chat.tool.before')}</div>
              <HighlightedPre
                className="text-mini font-mono whitespace-pre-wrap overflow-auto max-h-72 bg-red-500/5 rounded px-2 py-1.5 text-app-text-secondary border-l-2 border-red-500/40"
                code={oldString}
                lang={langFromPath(filePath)}
              />
            </div>
          )}
          {newString && (
            <div>
              <div className="text-mini uppercase tracking-wide text-green-500/70 mb-0.5">+ {tr('chat.tool.after')}</div>
              <HighlightedPre
                testId="tool-call-result"
                className="text-mini font-mono whitespace-pre-wrap overflow-auto max-h-72 bg-green-500/5 rounded px-2 py-1.5 text-app-text-secondary border-l-2 border-green-500/40"
                code={newString}
                lang={langFromPath(filePath)}
              />
            </div>
          )}
        </div>
      )}
    </div>
  );
}

export function WriteCard({ filePath, content, linesAbove, isWriting, preview }: {
  filePath: string; content?: string; linesAbove?: number; isWriting?: boolean; preview?: boolean;
}) {
  const tr = useT();
  if (useShowsAsTail(linesAbove != null || !!isWriting, preview)) {
    return <FileBeingWritten text={content} linesAbove={linesAbove} />;
  }
  return (
    <div className="space-y-1">
      <div data-testid="tool-call-args" className="text-mini font-mono text-app-text-secondary truncate">
        {filePath}{content ? ` · ${tr('chat.tool.chars', { n: content.length.toLocaleString() })}` : ''}
      </div>
      {content && (
        <HighlightedPre
          testId="tool-call-result"
          className="text-mini font-mono text-app-text-secondary whitespace-pre-wrap overflow-auto max-h-72 bg-green-500/5 rounded px-2 py-1.5 border-l-2 border-green-500/40"
          code={content}
          lang={langFromPath(filePath)}
        />
      )}
    </div>
  );
}

// ── Search (Grep / Glob / WebSearch) ────────────────────────────────────────

export function SearchCard({ query, content, mode, numFiles, numMatches }: {
  query: string; toolName?: 'search' | 'grep' | 'glob' | 'web_search' | 'tool_search';
  content?: string; mode?: 'content' | 'files_with_matches' | 'count';
  numFiles?: number; numMatches?: number;
}) {
  return (
    <div className="space-y-1">
      <pre data-testid="tool-call-args" className="tool-card-code text-mini font-mono text-app-text bg-app-hover/40 rounded px-2 py-1.5 whitespace-pre-wrap">
        {query}
      </pre>
      {(mode != null || numFiles != null || numMatches != null) && (
        <div className="text-mini text-app-text-muted">
          {[
            mode,
            numFiles != null ? `${numFiles} file${numFiles === 1 ? '' : 's'}` : null,
            numMatches != null ? `${numMatches} match${numMatches === 1 ? '' : 'es'}` : null,
          ].filter(Boolean).join(' · ')}
        </div>
      )}
      {content && (
        <pre data-testid="tool-call-result" className="tool-card-code text-mini font-mono text-app-text-secondary whitespace-pre-wrap overflow-auto max-h-72 bg-app-hover/40 rounded px-2 py-1.5">
          {content}
        </pre>
      )}
    </div>
  );
}

// ── Fetch (WebFetch) ────────────────────────────────────────────────────────

// The fetched page opens as a pane of this topic, not as a system tab.
export function FetchCard({ url, prompt, result, statusCode, bytes }: {
  url: string; prompt?: string; result?: string; statusCode?: number; bytes?: number;
}) {
  const locale = useLocale();
  return (
    <div className="space-y-1">
      <div className="flex items-baseline gap-2 min-w-0">
        <a
          data-testid="tool-call-args"
          href={url}
          target="_blank"
          rel="noopener noreferrer"
          onClick={(e) => { e.preventDefault(); openLink(url, { external: isExternalLinkGesture(e), origin: e.target }); }}
          className="text-mini font-mono text-blue-500 hover:underline break-all"
        >
          {url}
        </a>
        {typeof statusCode === 'number' && (
          <span className={`text-mini font-mono flex-shrink-0 ${statusCode >= 400 ? 'text-red-500' : 'text-green-500'}`}>{statusCode}</span>
        )}
        {typeof bytes === 'number' && (
          <span className="text-mini text-app-text-muted flex-shrink-0">{formatBytes(bytes, locale)}</span>
        )}
      </div>
      {prompt && (
        <pre className="tool-card-code text-mini text-app-text-secondary whitespace-pre-wrap bg-app-hover/40 rounded px-2 py-1.5">
          {prompt}
        </pre>
      )}
      {result && <ClampedPre text={result} />}
    </div>
  );
}

// ── Todo (TodoWrite) ────────────────────────────────────────────────────────

export function TodoCard({ items }: { items: Array<{ content: string; status: 'pending' | 'in_progress' | 'completed'; activeForm?: string }> }) {
  return (
    <ul className="space-y-1">
      {items.map((t, i) => (
        <li key={i} className="flex items-start gap-2 text-compact">
          <span className="mt-0.5 text-compact flex-shrink-0">
            {t.status === 'completed' ? <CircleCheck size={13} aria-hidden="true" /> : t.status === 'in_progress' ? <CircleDot size={13} aria-hidden="true" /> : <Circle size={13} aria-hidden="true" />}
          </span>
          <span className={
            t.status === 'completed' ? 'text-app-text-muted line-through' :
            t.status === 'in_progress' ? 'text-app-text font-medium' :
            'text-app-text-secondary'
          }>
            {t.status === 'in_progress' && t.activeForm ? t.activeForm : t.content}
          </span>
        </li>
      ))}
    </ul>
  );
}

// ── Sub-agent (Task) ────────────────────────────────────────────────────────

export function SubAgentCard({ actions, result, isRunning, isError, description, model }: {
  /** The model the sub-agent runs on, as a readable label (CHAT-USAB-07). */
  model?: string;
  actions: Array<{ index: number; toolName: string; summary?: string; status?: 'running' | 'success' | 'error' }>;
  result?: string;
  /** Full task description: the row shows it cut to one line. */
  description?: string;
  /**
   * From the parent ToolCall's own status, not derived from actions[].
   * Background/async agent runs finalize (success/error) without ever
   * streaming parent_tool_use_id-tagged events through SidechainTracker,
   * so actions[] can stay empty forever even after the row settles — fall
   * back to "no activity captured" instead of "starting…" once isRunning
   * is false, so the card doesn't look stuck.
   */
  isRunning?: boolean;
  /** A failed call says so with its error: «no activity» under it would be a second, emptier line. */
  isError?: boolean;
}) {
  const tr = useT();
  // The newest step in sight while it works: past a screenful they landed under the fold.
  const { ref: timelineRef, onScroll: onTimelineScroll } = useFollowEnd<HTMLUListElement>(actions.length, !!isRunning);
  return (
    <div className="space-y-1.5">
      {/* No type/description header here: the row above already shows them,
          and repeating them in the body printed the same label twice. */}
      {description && (
        <div data-testid="sub-agent-description" className="text-compact text-app-text whitespace-pre-wrap break-words">{description}</div>
      )}
      {model && <div data-testid="sub-agent-model" className="text-mini text-app-text-muted">{model}</div>}
      {actions.length === 0 ? (
        // Nothing to say, no line: an empty div would still take its gap.
        (isRunning || !(result || isError)) && (
          <div className="text-mini italic text-app-text-muted">
            {isRunning ? tr('chat.tool.subAgentStarting') : tr('chat.tool.noActivity')}
          </div>
        )
      ) : (
        <div>
          <div className="text-mini uppercase tracking-wide text-app-text-muted mb-0.5">
            {tr(actions.length === 1 ? 'chat.tool.activityOne' : 'chat.tool.activityMany', { n: actions.length })}
          </div>
          {/* No box and no tint: the sub-agent body flows in the transcript
              like chat text, under the row. */}
          <ul ref={timelineRef} onScroll={onTimelineScroll} data-testid="sub-agent-timeline" className="space-y-0.5 max-h-72 overflow-auto border-l border-app-border/60 pl-2">
            {actions.map((a) => (
              <li key={a.index} className="flex items-start gap-2 text-mini font-mono leading-snug">
                {/* `w-6`: al decimo passo «10.» non ci stava più in `w-4` e
                    spingeva la colonna del tool. */}
                <span className="flex-shrink-0 w-6 text-right tabular-nums text-app-text-muted">{a.index + 1}.</span>
                {/* Il nome di un tool MCP è lungo quanto vuole: se non si
                    restringe, a essere tagliato è il riassunto accanto. */}
                <span className="min-w-0 shrink max-w-[45%] truncate text-purple-500/80">[{a.toolName}]</span>
                <span className="flex-1 min-w-0 text-app-text-secondary truncate">{a.summary ?? ''}</span>
                <span className="flex-shrink-0">
                  {a.status === 'running' && <span className="text-app-text-muted">·</span>}
                  {a.status === 'success' && <Check className="w-3.5 h-3.5 text-green-500" aria-hidden="true" />}
                  {a.status === 'error' && <X className="w-3.5 h-3.5 text-red-500" aria-hidden="true" />}
                </span>
              </li>
            ))}
          </ul>
        </div>
      )}
      {/* The final answer sits in a soft band, same tint and corners as the
          other tool results, full column width. Rows and description stay bare. */}
      {result && (
        <div data-testid="sub-agent-result" className="text-compact text-app-text whitespace-pre-wrap break-words bg-app-hover/40 rounded-lg px-3 py-2">{result}</div>
      )}
    </div>
  );
}

// ── Plan (ExitPlanMode, o il piano scritto in ~/.claude/plans) ──────────────

/**
 * Mappa di renderer VUOTA, ma module-const: `ChatMarkdown` memoizza il parse
 * sul riferimento, quindi una `{}` scritta inline rifarebbe l'AST a ogni
 * render. I renderer ricchi di `MessageContent` (menzioni, media, mermaid) qui
 * non servono e non si possono importare: ToolCards è a valle di
 * MessageContent nel grafo, e prenderli formerebbe un ciclo.
 */
const PLAN_MARKDOWN_COMPONENTS: Components = {};

/**
 * Il piano su cui stai per dire sì o no.
 *
 * Era un `<pre>`: un piano è markdown — titolo, passi numerati, grassetti — e
 * in monospazio a 11px si leggeva come un file di log, cioè come la cosa che
 * si scorre senza leggere. È l'unico testo di questa chat su cui si prende una
 * DECISIONE, quindi qui si rende per come è scritto. Il pannello con le due
 * scelte lo aggiunge `<ToolCallRow>` sotto, quando il turno resta in attesa.
 */
export function PlanCard({ text }: { text: string }) {
  const tr = useT();
  return (
    <div className="space-y-1.5">
      <div className="text-mini uppercase tracking-wide text-app-text-muted">{tr('surface.plan.proposed')}</div>
      <div
        data-testid="plan-card-body"
        className="prose prose-sm max-w-none text-compact text-app-text bg-app-hover/40 rounded px-2 py-1.5 max-h-72 overflow-auto prose-p:my-0.5 prose-headings:my-1 prose-headings:text-prose prose-ul:my-0.5 prose-ol:my-0.5 prose-li:my-0 prose-pre:my-1 prose-code:text-mini"
      >
        <ChatMarkdown components={PLAN_MARKDOWN_COMPONENTS}>{text}</ChatMarkdown>
      </div>
    </div>
  );
}

// ── MCP namespaced tool ─────────────────────────────────────────────────────

/**
 * Args block shared by McpCard/UnknownCard: short payloads render as a single
 * compact line, only genuinely structured ones get the pretty-printed block.
 */
function ArgsPre({ args }: { args: Record<string, unknown> }) {
  const oneLine = JSON.stringify(args);
  const text = oneLine.length <= 100 ? oneLine : JSON.stringify(args, null, 2);
  return (
    <pre data-testid="tool-call-args" className="tool-card-code text-mini font-mono text-app-text-secondary whitespace-pre-wrap overflow-auto max-h-40 bg-app-hover/40 rounded px-2 py-1.5">
      {text}
    </pre>
  );
}

export function McpCard({ server, tool, args, result }: {
  server: string; tool: string; args?: Record<string, unknown>; result?: string;
}) {
  // Server + tool name already live in the row header — repeating them here
  // as a pill row was pure noise. The body is just args → result.
  return (
    <div className="space-y-1">
      {args && Object.keys(args).length > 0 && <ArgChips args={args} />}
      {result && <ReadableResult toolName={`${server}__${tool}`} text={result} original={<ClampedPre text={result} />} />}
      <LaunchedProcessTail answer={result} />
    </div>
  );
}

// ── Clamped result block (CHAT-PERF-01) ─────────────────────────────────────

/**
 * Result <pre> that collapses multi-MB bodies behind a "show all" toggle so a
 * pathological tool output never lays out megabytes of text inline. Shared by
 * every result-bearing card; preserves the `tool-call-result` test hook. The
 * toggle holds the view like every fold (CHAT-FOLD-01); the box keeps its cap,
 * so nothing unrolls and there is no `DisclosureBody`, as for a code block.
 */
export function ClampedPre({ text: raw, testId = 'tool-call-result', maxH = 'max-h-72' }: {
  text: string; testId?: string; maxH?: string;
}) {
  const tr = useT();
  const locale = useLocale();
  const disclose = useDisclosureToggle();
  const [expanded, setExpanded] = useState(false);
  // I messaggi VECCHI portano il risultato ancora nella forma grezza del filo —
  // l'array di blocchi serializzato — perché l'adapter non sapeva leggerlo
  // (server/providers/claude-code.ts, ora corretto). Erano 4.735 risultati su
  // 32.492: quasi tutti i tool MCP e ToolSearch, che mostravano `[{"type":
  // "text","text":"…"}]` al posto del testo. Qui si rileggono per come sono,
  // senza riscrivere il DB per un difetto di sola resa.
  const text = useMemo(() => unwrapStoredToolResult(raw), [raw]);
  const { shown, oversized, length } = clampBody(text);
  // Find landed past the cut: expand, and stay so (CHAT-FIND-02).
  const findExpands = useFindExpandsClamp(text, shown);
  if (findExpands && oversized && !expanded) setExpanded(true);
  return (
    <div className="space-y-1">
      {oversized && !expanded ? (
        <pre data-testid={testId} className={`tool-card-code text-mini font-mono text-app-text-secondary whitespace-pre-wrap overflow-auto ${maxH} bg-app-hover/40 rounded px-2 py-1.5`}>
          {shown}
          <span className="text-app-text-muted">…</span>
        </pre>
      ) : (
        <HighlightedPre
          testId={testId}
          className={`text-mini font-mono text-app-text-secondary whitespace-pre-wrap overflow-auto ${maxH} bg-app-hover/40 rounded px-2 py-1.5`}
          code={text}
          lang={detectResultSyntax(text)}
        />
      )}
      {oversized && (
        <button type="button" aria-expanded={expanded} data-testid={`${testId}-toggle`} className="text-mini text-blue-500 hover:underline"
          onClick={(e) => { disclose(e.currentTarget); setExpanded((v) => !v); }}>
          {expanded ? tr('tool.result.showLess') : tr('tool.result.showAll', { size: formatBytes(length, locale) })}
        </button>
      )}
    </div>
  );
}

/** Back-compat alias used by the background/harness cards. */
export function ResultPre({ text }: { text: string }) {
  return <ClampedPre text={text} />;
}

// ── Monitor (long-lived event watcher) ──────────────────────────────────────
//
// UN MONITOR ARMATO NON E' UNA COSA FINITA, ed e' l'unica card in cui questo si
// deve vedere. Il tool torna SUBITO («Monitor started, task <id>») e il turno
// chiude un istante dopo: la riga diventa una tool call verde, uguale a un
// `Read` andato bene. Ma li' non e' finito niente — c'e' qualcosa che sorveglia
// un build, e la risposta arrivera' fra minuti come messaggio nuovo (il
// risveglio: vedi `claude/woken-turn.ts` lato server). Senza dirlo, l'attesa e'
// indistinguibile da una chat che ha smesso di parlare.
//
// Resta STATICA nei numeri, e non per dimenticanza: un Monitor non passa dal
// registro delle shell — il CLI ne annuncia descrizione e sorgente, non un id
// con cui ritrovarlo vivo. Niente cronometro, quindi, come ha `WaitCard`: qui
// si puo' dire CHE si sta aspettando e COSA, non DA QUANTO.

export function MonitorCard({ description, command, wsUrl, persistent, result, isRunning }: {
  description: string; command?: string; wsUrl?: string; persistent?: boolean; result?: string;
  /** Il turno e' ancora in volo. Assente = la riga si sta rileggendo da ferma. */
  isRunning?: boolean;
}) {
  const tr = useT();
  // «Armato» e basta: la risposta del tool e' la ricevuta dell'armamento
  // (`Monitor started (task …)`), non l'esito dell'attesa. L'esito arriva come
  // messaggio a se' stante, quindi finche' non c'e' altro la card dice quello che sa — sta sorvegliando.
  const armato = !result;
  return (
    <div className="space-y-1">
      {description && <div className="text-compact text-app-text">{description}</div>}
      <div className="flex flex-wrap items-center gap-2 text-mini text-app-text-muted">
        {armato && (
          <span className="inline-flex items-center gap-1.5 text-amber-600 dark:text-amber-400">
            {isRunning
              ? <SparkLoader state="waiting" className="flex-shrink-0" />
              : <span className="inline-block w-1.5 h-1.5 rounded-full bg-amber-500" />}
            {tr('monitor.armed')}
          </span>
        )}
        {persistent && <span className="px-1.5 py-0.5 rounded bg-app-hover/60 font-mono">{tr('chat.tool.persistent')}</span>}
        {wsUrl && <span className="font-mono text-blue-500 break-all">{wsUrl}</span>}
      </div>
      {command && (
        <HighlightedPre code={command} lang="bash" className="text-mini font-mono text-app-text whitespace-pre-wrap overflow-auto max-h-40 bg-app-hover/40 rounded px-2 py-1.5" prefix={<span className="text-app-text-muted select-none">$ </span>} />
      )}
      {armato && <div className="text-mini text-app-text-muted">{tr('monitor.armed.blurb')}</div>}
      {result && <ResultPre text={result} />}
    </div>
  );
}

// ── Wait (attesa di un processo) ────────────────────────────────────────────
//
// Questa card e' la risposta alla riga scritta sopra su `MonitorCard`: qui l'id
// c'e', quindi la card puo' essere VIVA. Mentre il processo gira il cronometro
// va e il pallino pulsa; quando esce, il pallino si spegne e compare il codice
// di uscita — anche se la risposta del tool, letta mezz'ora fa, diceva soltanto
// «ancora in esecuzione». E' esattamente la domanda che uno si fa riaprendo la chat: «poi com'e' finita?».

function elapsedLabel(fromIso: string | undefined, nowMs: number): string | undefined {
  if (!fromIso) return undefined;
  const started = Date.parse(fromIso);
  if (!Number.isFinite(started)) return undefined;
  return durationText(nowMs - started, { seconds: true, round: true });
}

export function WaitCard({ processId, until, timeoutMs, result, sessionKey }: {
  processId: string; until?: string; timeoutMs?: number; result?: string; sessionKey?: string;
}) {
  const tr = useT();
  const live = useWaitedProcess(processId, sessionKey);
  const running = live.status === 'running';
  const log = useLaunchedProcess(running || !result ? processId : undefined, sessionKey);
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!running) return;
    return startVisibleInterval(() => setNow(Date.now()), 1000);
  }, [running]);
  // Il cronometro si ferma su `completedAt`, non su «adesso»: riaprendo la
  // chat domani, «adesso» direbbe che quel build e' durato quindici ore.
  const fine = live.completedAt ? Date.parse(live.completedAt) : now;
  const elapsed = elapsedLabel(live.startedAt, fine);

  return (
    <div className="space-y-1">
      <div className="flex flex-wrap items-center gap-2 text-mini text-app-text-muted">
        {running
          ? <SparkLoader activity="tool" className="flex-shrink-0" />
          : <span className={`inline-block w-1.5 h-1.5 rounded-full ${live.status === 'error' ? 'bg-red-500' : 'bg-app-text-muted/50'}`} />}
        <span className="font-mono text-app-text-secondary">{live.scriptName || processId}</span>
        {live.known
          ? <span>{running ? tr('chat.tool.running') : live.status === 'error' ? tr('chat.tool.failed') : tr('chat.tool.finished')}{live.exitCode != null ? ` · ${tr('chat.tool.exit', { code: live.exitCode })}` : ''}</span>
          : <span>{tr('chat.tool.waiting')}</span>}
        {elapsed && <span className="font-mono">{elapsed}</span>}
      </div>
      <div className="flex flex-wrap items-center gap-2 text-mini text-app-text-muted">
        {until && <span className="px-1.5 py-0.5 rounded bg-app-hover/60 font-mono">{tr('chat.tool.until', { pattern: until })}</span>}
        {timeoutMs != null && <span className="px-1.5 py-0.5 rounded bg-app-hover/60 font-mono">{tr('chat.tool.max', { n: Math.round(timeoutMs / 1000) })}</span>}
      </div>
      {/* While it waits, what the process prints: the answer brings it only at the end (CHAT-TOOL-18). */}
      {(running || !result) && <LiveShellTail live={log} variant="body" />}
      {result && !(running && log.output) && <ResultPre text={result} />}
    </div>
  );
}

// ── BashOutput / KillShell (background-shell lifecycle) ──────────────────────

export function BashOutputCard({ shellId, filter, output, sessionKey }: {
  shellId: string; filter?: string; output?: string; sessionKey?: string;
}) {
  const tr = useT();
  const live = useBackgroundShell(shellId, sessionKey);
  return (
    <div className="space-y-1">
      <div className="flex flex-wrap items-center gap-2 text-mini text-app-text-muted">
        <span className="font-mono">shell <span className="text-app-text-secondary">{shellId}</span></span>
        {filter && <span className="font-mono">{tr('chat.tool.filter')} <span className="text-app-text-secondary">/{filter}/</span></span>}
      </div>
      {/* Con il registro la lettura di allora è un doppione della coda viva, che
          contiene già quel pezzo e tutto quello venuto dopo: si mostra l'una O
          l'altra, mai le due insieme. Il `filter` fa eccezione — lì il testo
          nel transcript è un SOTTOINSIEME scelto dall'agente, e la coda intera
          non lo sostituisce. */}
      {(!live.known || filter) && output && <ResultPre text={output} />}
      <LiveShellTail live={live} />
    </div>
  );
}

export function KillShellCard({ shellId, result }: { shellId: string; result?: string }) {
  return (
    <div className="space-y-1">
      <div className="text-mini text-app-text-muted font-mono">shell <span className="text-app-text-secondary">{shellId}</span></div>
      {result && <ResultPre text={result} />}
    </div>
  );
}

// ── NotebookEdit ────────────────────────────────────────────────────────────

export function NotebookEditCard({ notebookPath, cellId, editMode, cellType }: {
  notebookPath: string; cellId?: string; editMode?: string; cellType?: string;
}) {
  const tr = useT();
  return (
    <div className="space-y-1">
      <div className="text-mini font-mono text-app-text-secondary break-all">{notebookPath}</div>
      <div className="flex flex-wrap items-center gap-2 text-mini text-app-text-muted">
        {editMode && <span className="px-1.5 py-0.5 rounded bg-app-hover/60 font-mono">{editMode}</span>}
        {cellType && <span className="font-mono">{cellType}</span>}
        {cellId && <span className="font-mono">{tr('chat.tool.cell')} <span className="text-app-text-secondary">{cellId}</span></span>}
      </div>
    </div>
  );
}

// ── Skill ───────────────────────────────────────────────────────────────────

/**
 * Il corpo di una `Skill`: le ISTRUZIONI che la skill ha caricato.
 *
 * Non c'è più la riga con `/nome`: quel nome sta già nell'intestazione della
 * riga, e riscriverlo qui sotto era la stessa cosa detta due volte (McpCard
 * l'aveva già tolto per la stessa ragione). E non c'è più «Launching skill: X»,
 * che era l'unica cosa che la CLI restituisce e non dice niente che
 * l'intestazione non dica già: al suo posto ora arriva il corpo vero, che il
 * provider stacca dall'evento iniettato invece di lasciarlo colare nella
 * risposta. I messaggi vecchi, che quel corpo non ce l'hanno, restano con la
 * card vuota — e vuota resta, senza il segnaposto.
 */
export function SkillCard({ result }: { result?: string }) {
  const tr = useT();
  const body = skillInstructions(result);
  if (!body) return null;
  return (
    <div className="space-y-1">
      <div className="text-mini uppercase tracking-wide text-app-text-muted">{tr('chat.tool.skillInstructions')}</div>
      <ClampedPre text={body} />
    </div>
  );
}

// ── SlashCommand ─────────────────────────────────────────────────────────────

/** Come la SkillCard: il comando è già nell'intestazione della riga, qui sotto
 *  ci va solo quello che ha prodotto. */
export function SlashCommandCard({ result }: { command?: string; result?: string }) {
  if (!result) return null;
  return <ClampedPre text={result} />;
}

// ── LSP (code intelligence) ─────────────────────────────────────────────────

export function LspCard({ operation, filePath, symbol, result }: {
  operation: string; filePath?: string; symbol?: string; result?: string;
}) {
  return (
    <div className="space-y-1">
      <div className="flex flex-wrap items-center gap-2 text-mini">
        <span className="font-mono text-app-text">{operation}</span>
        {symbol && <span className="font-mono text-app-text-secondary">{symbol}</span>}
        {filePath && <span className="font-mono text-app-text-muted break-all">{filePath}</span>}
      </div>
      {result && <ResultPre text={result} />}
    </div>
  );
}

// ── Unknown / generic fallback ──────────────────────────────────────────────

export function UnknownCard({ args, result }: { args?: Record<string, unknown>; result?: string }) {
  return (
    <div className="space-y-1">
      {args && Object.keys(args).length > 0 && <ArgsPre args={args} />}
      {result && <ClampedPre text={result} />}
    </div>
  );
}

// ── Dispatcher ──────────────────────────────────────────────────────────────

/** Card bodies set their own leading: they would otherwise inherit the body's 1.5
 *  (11 px text at 16.5 px lines). 1.25 is the leading of chat code blocks. */
/** Does the card's own detail already print this text? A row with no typed detail takes the partial as its result. */
function cardCarries(detail: ToolCallDetail, text: string): boolean {
  return ('result' in detail && detail.result === text) || ('output' in detail && detail.output === text)
    || ('content' in detail && detail.content === text) || (detail.type === 'unknown' && detail.raw.result === text);
}

export function ToolCardBody(props: Parameters<typeof ToolCardBodyDetail>[0]) {
  return (
    <div className="leading-[1.25]">
      <ToolCardBodyDetail {...props} />
      {/* What a call that is not a shell says while it runs (a card's checks,
          a Muse tool), until its own answer takes the place (CHAT-TOOL-18). */}
      {props.isRunning && props.liveResult && props.detail.type !== 'shell' && !cardCarries(props.detail, props.liveResult) && (
        <div className="mt-1"><ClampedPre text={props.liveResult} testId="tool-call-partial" /></div>
      )}
    </div>
  );
}

function ToolCardBodyDetail({ detail, isError, error, isRunning, sessionKey, liveResult, preview, isWriting, summaryCut }: {
  detail: ToolCallDetail; isError?: boolean; error?: string; isRunning?: boolean;
  /** Serve alle sole card delle shell in background: è la metà della chiave
   *  con cui la shell sta nel registro dei processi. */
  sessionKey?: string;
  /** A running shell's partial output (CHAT-TOOL-08); every other card ignores it. */
  liveResult?: string;
  /** The body opened by itself and will close by itself (CHAT-TOOL-03): a shell keeps showing its tail. */
  preview?: boolean;
  /** The model is still writing the call: a shell (CHAT-TOOL-17) and a file (CHAT-TOOL-19) say it in their body. */
  isWriting?: boolean;
  /** The row's one-line summary is really clipped on screen (measured in ToolCallRow). */
  summaryCut?: boolean;
}) {
  switch (detail.type) {
    case 'shell':
      return <ShellCard command={detail.command} cwd={detail.cwd} output={detail.output} exitCode={detail.exitCode} isError={isError} background={detail.background} sessionKey={sessionKey} liveResult={liveResult} preview={preview} isWriting={isWriting} />;
    case 'read':
      return <ReadCard filePath={detail.filePath} content={detail.content} offset={detail.offset} limit={detail.limit} />;
    case 'edit':
      return <EditCard filePath={detail.filePath} oldString={detail.oldString} newString={detail.newString} unifiedDiff={detail.unifiedDiff} linesAbove={detail.linesAbove} isWriting={isWriting} preview={preview} />;
    case 'write':
      return <WriteCard filePath={detail.filePath} content={detail.content} linesAbove={detail.linesAbove} isWriting={isWriting} preview={preview} />;
    case 'search':
      return <SearchCard query={detail.query} toolName={detail.toolName} content={detail.content} mode={detail.mode} numFiles={detail.numFiles} numMatches={detail.numMatches} />;
    case 'fetch':
      return <FetchCard url={detail.url} prompt={detail.prompt} result={detail.result} statusCode={detail.statusCode} bytes={detail.bytes} />;
    case 'todo':
      return <TodoCard items={detail.items} />;
    case 'sub_agent':
      return <SubAgentCard actions={detail.actions} result={detail.result} isRunning={isRunning} isError={isError} description={subAgentBodyDescription(detail, !!summaryCut)} model={detail.model ? friendlyModelLabel(detail.model) : undefined} />;
    case 'task_card':
      return <TaskToolCard detail={detail} isRunning={isRunning} isError={isError} error={error} />;
    case 'plan':
      return <PlanCard text={detail.text} />;
    case 'mcp':
      return <McpCard server={detail.server} tool={detail.tool} args={detail.args} result={detail.result} />;
    case 'monitor':
      return <MonitorCard description={detail.description} command={detail.command} wsUrl={detail.wsUrl} persistent={detail.persistent} result={detail.result} isRunning={isRunning} />;
    case 'wait':
      return <WaitCard processId={detail.processId} until={detail.until} timeoutMs={detail.timeoutMs} result={detail.result} sessionKey={sessionKey} />;
    case 'bash_output':
      return <BashOutputCard shellId={detail.shellId} filter={detail.filter} output={detail.output} sessionKey={sessionKey} />;
    case 'kill_shell':
      return <KillShellCard shellId={detail.shellId} result={detail.result} />;
    case 'notebook_edit':
      return <NotebookEditCard notebookPath={detail.notebookPath} cellId={detail.cellId} editMode={detail.editMode} cellType={detail.cellType} />;
    case 'skill':
      return <SkillCard result={detail.result} />;
    case 'slash_command':
      return <SlashCommandCard result={detail.result} />;
    case 'lsp':
      return <LspCard operation={detail.operation} filePath={detail.filePath} symbol={detail.symbol} result={detail.result} />;
    case 'agent_message':
      // Only while a person must allow it: sent, it is a message (`SentMessages.tsx`).
      return detail.message ? <ClampedPre text={detail.message} /> : null;
    case 'agent_control':
      return <AgentControlCard op={detail.op} target={detail.target} result={detail.result} sessionKey={sessionKey} />;
    case 'artifact':
      return <ArtifactCard action={detail.action} title={detail.title} url={detail.url} filePath={detail.filePath} result={detail.result} />;
    case 'ask_user':
      return <AskUserCard questions={detail.questions} result={detail.result} />;
    case 'browser':
      // The same body as a fetch: the whole URL, clickable, and what came back.
      return <FetchCard url={detail.url} result={detail.result} />;
    case 'view':
      return <ViewBlock spec={detail.view} viewId={detail.viewId} />;
    case 'unknown':
      return <UnknownCard args={detail.raw.args} result={detail.raw.result} />;
  }
}
