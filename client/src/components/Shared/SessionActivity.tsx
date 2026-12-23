/**
 * SessionActivity — the "what is this Claude session doing right now" label.
 *
 * Reads the compact SessionActivitySignal the signals store derives from the
 * live session state (see deriveSessionActivity) and renders a single-line
 * status: the running tool as a friendly verb + a live elapsed counter while
 * working, or the awaiting reason when parked for the user. Renders NOTHING when
 * the session is idle, so it's safe to drop into any row/header — it only shows
 * up when there's something to say.
 *
 * Two consumers: the sidebar rows (desktop + the full-screen mobile sidebar) and
 * the mobile chat header, so "what it's doing" reads the same everywhere.
 */
// Import RELATIVI e non `@/`: `bun test` non risolve l'alias (lo dice anche
// l'intestazione di `Board/GlobalCapControl.test.tsx`), e questo modulo ha un
// test unitario che lo monta — `SessionActivity.test.ts`.
import { useEffect, useState } from 'react';
import { BellRing } from 'lucide-react';
import { useT } from '../../hooks/useT';
import { useSessionActivity, useSubjectLastActivity, useProjectWorkStart, useTopicWaitingOn, type SessionActivitySignal } from '../../state/signals';
import { useTopicAction } from '../../state/agentActionHooks';
import { loaderActivityForAction } from '../Layout/loaderState';
import { minutesText } from '../../lib/minutesText';
import type { MeterWork } from '../../lib/meterReading';
import { useSharedNow, useSharedNowSelect } from '../../state/useSharedNow';
import { useSubjectWork } from '../../state/subjectWork';
import { WorkMeter } from '../Board/WorkMeter';
import { deriveSubjectTime, formatElapsedShort, formatElapsedCompact, WORK_ELAPSED_AFTER_MS } from '../../state/workLongevity';
import { useTopicPreview, usePreviewsSettled } from '../../state/topicPreviews';
import type { WaitingOn } from '../../state/backgroundWork';
import { agentsAtWorkText, useAgentsAtWorkBreakdown } from '../../state/childWork';
import type { AgentsAtWork } from '../../../../shared/live-work';
import { timeToneClass, timeVoice } from './timeTone';
import { SparkLoader } from '../Layout/StreamingIndicator';
import { ON_FILL_TEXT, ON_FILL_TEXT_SOFT, TIER_DONE_BG, TIER_INPUT_BG } from '../../lib/selectionStyles';
import { startVisibleInterval } from '../../state/documentVisibility';

/** Map a Claude Code tool name to a short human verb. Unknown tools fall back to
 *  the raw name (MCP tools like `mcp__foo__bar` are trimmed to their last leg). */
function toolVerb(tool: string, tr: ReturnType<typeof useT>): string {
  switch (tool) {
    case 'Bash': return tr('surface.activity.runs');
    case 'Edit':
    case 'MultiEdit':
    case 'Write':
    case 'NotebookEdit': return tr('surface.activity.writes');
    case 'Read': return tr('surface.activity.reads');
    case 'Grep':
    case 'Glob': return tr('surface.activity.searches');
    case 'WebFetch':
    case 'WebSearch': return tr('surface.activity.web');
    case 'Task': return tr('surface.activity.agent');
    case 'TodoWrite': return tr('surface.activity.plan');
    default: {
      if (tool.startsWith('mcp__')) {
        const leg = tool.split('__').pop();
        return leg ? tr('surface.activity.named', { name: leg }) : tr('surface.activity.tool');
      }
      return tool;
    }
  }
}

interface SessionActivityProps {
  /** topicId (chat) or terminalSessionId (terminal) — the subject key. */
  subjectId: string | undefined;
  /** Sitting on an attention fill (amber/blue) → white text for legibility. */
  onFill?: boolean;
  className?: string;
}

/**
 * A wait is said in words, never by a line alone: a hollow dot has no reason on
 * it, and a hover does not exist on a phone. A line with nothing to say in its
 * place stays.
 */
const waitsInWords = (work: MeterWork, activity: SessionActivitySignal | undefined, waitingOn: WaitingOn | null = null) =>
  (work.state === 'still' && !!(activity || waitingOn)) || (!!activity && !activity.working && activity.tier === 'input');

/** A terminal's row of the column: its line against the estimate when it has one, else what it is doing. */
export function TerminalStatusLine({ subjectId, onFill }: { subjectId: string; onFill?: boolean }) {
  const work = useSubjectWork(subjectId);
  const activity = useSessionActivity(subjectId);
  if (work?.clock.plan && !waitsInWords(work, activity)) return <WorkMeter size="column" work={work} onFill={onFill} />;
  return <SessionActivity subjectId={subjectId} onFill={onFill} timeElsewhere={!!work} />;
}

export function SessionActivity({ subjectId, onFill, className = '', timeElsewhere }: SessionActivityProps & { timeElsewhere?: boolean }) {
  // Gate PRIMA di qualunque orologio. `deriveSessionActivity` scarta le sessioni
  // idle, quindi la maggior parte delle righe di sidebar arriva qui e rende
  // `null` — e se l'orologio si sottoscrivesse comunque, quelle righe si
  // ri-renderizzerebbero ogni 10 secondi per non mostrare niente. È la
  // regressione che `useSharedNow` avverte di evitare, in tutte lettere.
  const activity = useSessionActivity(subjectId);
  if (!activity) return null;
  return <SessionActivityText subjectId={subjectId} onFill={onFill} className={className} timeElsewhere={timeElsewhere} />;
}

/** `timeElsewhere`: the row already says how long the work has lasted, and the turn's own time next to it was a second number. */
function SessionActivityText({ subjectId, onFill, className = '', timeElsewhere = false }: SessionActivityProps & { timeElsewhere?: boolean }) {
  const activity = useSessionActivity(subjectId);
  const lastActivityAt = useSubjectLastActivity(subjectId);
  // Due orologi, per due granularità. Mentre LAVORA il tempo va al secondo, e
  // serve un tick da 1s: sta qui, locale, e parte solo se questa riga sta
  // davvero lavorando. Da FERMA la voce è «finito Xm fa», al minuto: lì basta il
  // tick condiviso da 10s di tutta l'app (UN timer per N righe), che è anche il
  // motivo per cui questa riga non ne apre uno suo.
  const [tick, setTick] = useState(() => Date.now());
  const sharedNow = useSharedNow();
  const tr = useT();
  // LA DIPENDENZA È IL BOOLEANO, non l'oggetto. `useSessionActivity` passa da
  // `useShallow`: il descrittore è ri-identificato a ogni cambio di campo, e il
  // campo che cambia più spesso è `tool`. Con `[activity]` l'effetto si
  // smontava e rimontava a ogni cambio di strumento, quindi l'intervallo da 1s
  // veniva azzerato PRIMA di scattare: un agente che cambia tool più di una
  // volta al secondo — cioè il caso normale — lasciava il contatore inchiodato
  // sul valore iniziale. La soluzione e' il tick condiviso.
  const working = activity?.working ?? false;
  useEffect(() => {
    if (!working) return;
    return startVisibleInterval(() => setTick(Date.now()), 1000);
  }, [working]);

  // Il PIÙ RECENTE dei due campioni, non il locale e basta. Sono due letture
  // dello stesso orologio, quindi il massimo è sempre quello buono — e serve
  // perché `tick` nasce col `Date.now()` del MOUNT: una riga rimasta ferma
  // mezz'ora prima di mettersi a lavorare lo avrebbe vecchio di mezz'ora, e per
  // un secondo (fino al primo scatto dell'intervallo) mostrerebbe il numero
  // sbagliato. `sharedNow` si ri-basa a ogni nuovo iscritto e batte ogni 10s,
  // quindi lo scarto scende da «illimitato» a «al più un tick condiviso». Non
  // si può ri-basare `tick` all'armo dell'effetto: `Date.now()` nel corpo di un
  // render è impuro e un `setState` sincrono in un effetto innesca render a
  // cascata — entrambi sono errori del linter, ed entrambe le regole hanno
  // ragione.
  const now = activity?.working ? Math.max(tick, sharedNow) : sharedNow;
  const time = deriveSubjectTime(activity, lastActivityAt, now);

  if (!activity) return null;

  // UNA sola voce di tempo, e sempre accanto alla descrizione dello stato: è la
  // regola che questa riga fa rispettare. Prima il tempo compariva anche in coda
  // alla riga (lo spinner "labeled" con «agg. Xm fa») e i due numeri dicevano
  // cose diverse — vedi deriveSubjectTime.
  const elapsed = time && !(timeElsewhere && activity.working) ? formatElapsedShort(time.ms) : '';
  // The sentence is split around the NUMBER, because the number is the only
  // part with a tone of its own (see timeTone): a duration that is still
  // growing wears the loader's colour and the loader's motion, a duration that
  // has stopped does not. `text` stays whole for the tooltip.
  let lead: string;
  let trail = '';
  if (activity.working) {
    const verb = activity.tool ? toolVerb(activity.tool, tr) : tr('surface.activity.working');
    lead = elapsed ? tr('surface.activity.since', { what: verb }) : verb;
  } else if (activity.tier === 'input') {
    // `other` is the kind of a question (AskUserQuestion, the Topics question
    // tool): it names nothing, and the row read «Attende: other».
    const waiting = tr('sidebar.state.needsYou');
    const base = activity.approvalKind && activity.approvalKind !== 'other' ? `${waiting}: ${activity.approvalKind}` : waiting;
    lead = elapsed ? tr('surface.activity.since', { what: base }) : base;
  } else {
    // done-unseen — the turn finished and you haven't looked yet.
    lead = elapsed ? tr('surface.activity.yourTurnDone') : tr('surface.activity.yourTurn');
    trail = elapsed ? tr('surface.activity.ago') : '';
  }
  const text = `${lead}${elapsed}${trail}`;
  const timeClass = timeToneClass(timeVoice(activity.working, activity.tier === 'input'), onFill);
  const title = activity.working && time?.approx
    ? `${text}\n${tr('names.approxDuration')}`
    : text;

  // Full-strength inherited colour on a fill (NOT the dimmed soft tone): this is
  // the PRIMARY status line, and 70% white on the blue 'done' fill drops to
  // ~2.5:1. Inheriting at full strength keeps it legible (black on amber / white
  // on blue). Secondary glyphs (timestamp, cloud) keep the soft tone elsewhere.
  const tone = onFill ? ON_FILL_TEXT : 'text-app-text-tertiary';
  return (
    <span
      className={`truncate-tight text-mini tabular-nums ${tone} ${className}`}
      title={title}
    >
      {!activity.working && activity.tier === 'input' ? <BellRing size={10} className="mr-1 inline-block align-[-1px]" aria-hidden="true" data-testid="activity-waiting-glyph" /> : null}
      {lead}
      {elapsed ? <span className={timeClass ?? ''} data-testid="activity-elapsed">{elapsed}</span> : null}
      {trail}
    </span>
  );
}

/**
 * TopicSubline — la riga sotto il nome di una chat, che deve dire SEMPRE
 * qualcosa.
 *
 * Sotto al nome c'è UNA riga da 11px, e finora la riempiva solo
 * `SessionActivity` — che rende `null` appena la sessione è ferma
 * (`starting/completed/error/dormant`, o nessuno `ClaudeSessionState` affatto),
 * cioè quasi sempre. Una chat a riposo non diceva niente: per sapere di cosa
 * parlasse bisognava aprirla. Le due voci non convivono, si ALTERNANO — c'è
 * spazio per una riga sola:
 *   · sessione viva  → lo stato live, com'era.
 *   · sessione ferma → l'ultimo messaggio, potato (vedi state/topicPreviews).
 *
 * Il gate resta a costo zero per le righe mute, com'era: `useSessionActivity` è
 * una lettura dello store dei segnali, non un orologio, e l'anteprima si
 * sottoscrive PER TOPIC — una riga si sveglia solo per il proprio messaggio, mai
 * per quello di un'altra chat. È la regressione contro cui avverte il commento
 * in cima a `SessionActivity`, e vale per entrambi i rami.
 */
export function TopicSubline({ topicId, onFill, className = '' }: {
  topicId: string | undefined;
  onFill?: boolean;
  className?: string;
}) {
  const activity = useSessionActivity(topicId);
  // A closed turn that waits on work says WHAT, in words, where the last message would sit (BGVIS-10).
  // A board agent's chat has no attention wait (rule 2): its agents at work say it.
  const agents = useAgentsAtWorkBreakdown(topicId);
  const waitingOn = useTopicWaitingOn(topicId) ?? (agents.atWork > 0 ? 'subagent' : null);
  const work = useSubjectWork(topicId);
  // The clock is stopped and says what for. When it asks the person, the session's own words below say it first.
  if (work?.held && !(activity && !activity.working)) return <HeldLine held={work.held} onFill={onFill} className={className} />;
  // Work with an estimate: where it stands says more than what it does this second, and the row's loader plays that.
  if (work?.clock.plan && !waitsInWords(work, activity, waitingOn)) return <WorkMeter size="column" work={work} onFill={onFill} className={className} />;
  if (activity) return <SessionActivityText subjectId={topicId} onFill={onFill} className={className} timeElsewhere={!!work} />;
  if (waitingOn) return <WaitingLine on={waitingOn} agents={agents} onFill={onFill} className={className} />;
  return <TopicPreviewLine topicId={topicId} onFill={onFill} className={className} />;
}

/** What a stopped clock waits for, and since when. */
function HeldLine({ held, onFill, className = '' }: { held: NonNullable<MeterWork['held']>; onFill?: boolean; className?: string }) {
  const tr = useT();
  const since = Date.parse(held.since);
  const minutes = useSharedNowSelect((now) => Math.max(0, Math.floor((now - since) / 60_000)), true);
  const text = tr(`topic.heldLine.${held.reason}`, { time: minutesText(tr, minutes) });
  return (
    <span className={`truncate-tight text-mini tabular-nums ${onFill ? ON_FILL_TEXT_SOFT : 'text-app-text-secondary'} ${className}`} title={text} data-testid="topic-held" data-reason={held.reason}>
      {text}
    </span>
  );
}

/** What the closed turn waits on: the agents at work by number, when there are any, never «waiting» for work that runs. */
function WaitingLine({ on, agents, onFill, className = '' }: { on: WaitingOn; agents: AgentsAtWork; onFill?: boolean; className?: string }) {
  const tr = useT();
  const text = on === 'subagent' && agents.atWork > 0 ? agentsAtWorkText(tr, agents) : tr(`topic.waitLine.${on}`);
  return (
    <span className={`truncate-tight text-mini ${onFill ? ON_FILL_TEXT_SOFT : 'text-app-text-secondary'} ${className}`} data-testid="topic-waiting-on" data-waiting-on={on} data-agents={agents.atWork || undefined} data-via-children={agents.viaChildren || undefined}>
      {text}
    </span>
  );
}

function TopicPreviewLine({ topicId, onFill, className = '' }: {
  topicId: string | undefined;
  onFill?: boolean;
  className?: string;
}) {
  const tr = useT();
  const preview = useTopicPreview(topicId);
  const settled = usePreviewsSettled();
  // NIENTE DA DIRE ≠ NIENTE SPAZIO. Rendendo `null` il blocco nome+subline si
  // accorciava da 31px a 17, e il nome si ri-centrava: al boot ogni riga della
  // sidebar muoveva il proprio nome di 7px nell'istante in cui l'anteprima
  // atterrava — un layout che dipendeva dall'arrivo di un dato. La riga da 11px
  // ora c'è sempre, piena o vuota: l'altezza è la stessa prima e dopo.
  // (Con la copia locale delle anteprime questo caso resta solo al PRIMO avvio
  // vero, quando non c'è ancora niente in cache — vedi state/topicPreviews.)
  // The empty line is as tall as a full one: `truncate-tight` rounds its line
  // box up to an even number of pixels (12 at 11px, see `index.css`), and its
  // negative margin gives back the padding, so a subline that SAYS something
  // occupies exactly 12px of margin box. A placeholder of any other height
  // would move the name above it by the difference, which is the very jump the
  // paragraph above exists to prevent.
  // While the boot load runs the line stays reserved (no jump when the preview lands, the paragraph above); once it
  // has finished and the row has nothing to preview, the name takes the middle of the row, on the time's line (card 76c69af7).
  if (!preview) return settled ? null : <span aria-hidden="true" className="block h-3" />;
  // Il marcatore dei messaggi TUOI. Senza, un «ok, procedi» sotto al nome si
  // legge come una risposta dell'agente, ed è il contrario: è la convenzione
  // delle app di messaggistica («Tu: …»), due lettere e i due punti. Non
  // un'icona — su una riga da 11px un glifo in più è rumore — e non un colore,
  // perché il colore da solo non dice chi ha parlato.
  const tone = onFill ? ON_FILL_TEXT_SOFT : 'text-app-text-tertiary';
  // The receipt sits OUTSIDE the truncating span: inside it a long last message
  // would ellipsize the time away. The text shrinks, the time never does.
  return (
    <span className={`flex min-w-0 items-baseline text-mini ${tone} ${className}`}>
      <span
        className="truncate-tight min-w-0"
        title={preview.text}
        // E2E anchor: the preview text is the last message, so it cannot be found by string.
        data-testid="topic-preview"
      >
        {preview.from
          ? <span className="opacity-70" data-testid="topic-preview-from">{preview.from.kind === 'unknown' ? `${tr('sessionMessage.unknown')}: ` : tr('sessionMessage.fromName', { name: preview.from.name ?? tr(`sessionMessage.untitled.${preview.from.kind}`) })}</span>
          : preview.role === 'user' && <span className="opacity-70">Tu: </span>}
        {preview.text}
      </span>
      <FinishedAgo topicId={topicId} />
    </span>
  );
}

/**
 * The receipt of a finished chat ("· 34m ago") at the tail of its preview line.
 * Split into its own component so the shared 10s clock is subscribed only by
 * rows that actually have a last-activity time to age.
 */
function FinishedAgo({ topicId }: { topicId: string | undefined }) {
  const lastActivityAt = useSubjectLastActivity(topicId);
  if (!lastActivityAt || !Number.isFinite(lastActivityAt) || lastActivityAt <= 0) return null;
  return <FinishedAgoText at={lastActivityAt} />;
}

function FinishedAgoText({ at }: { at: number }) {
  const now = useSharedNow();
  const tr = useT();
  const label = formatElapsedShort(Math.max(0, now - at));
  if (!label) return null;
  // `leading-3`, the preview's own line box: the inherited 20px made the line
  // taller than the row holds, and the name above lost the top of its letters.
  return <span className="shrink-0 whitespace-pre leading-3" data-testid="finished-ago">{` · ${tr('topic.finishedAgo', { time: label })}`}</span>;
}

/**
 * ProjectElapsed — the same time voice, for a FOLDER.
 *
 * A project has no session of its own: its number is the roll-up, "the oldest
 * turn still running in here" (useProjectWorkStart). It exists for exactly the
 * case the child numbers cannot cover — the folder is CLOSED, so none of the
 * children that own a clock is on screen — which is why both call sites gate it
 * on the folder being collapsed, exactly like the project loader next to it.
 *
 * Only the LIVE branch: when nothing is running there is no aggregate worth a
 * digit (the sidebar row already carries its "agg. X fa" receipt), and a folder
 * that has been quiet for three days would just add noise to every tab.
 */
export function ProjectElapsed({ projectPath, onFill, className = '' }: {
  projectPath: string | undefined;
  onFill?: boolean;
  className?: string;
}) {
  // Gate BEFORE the clock: a quiet project must not
  // subscribe to the shared tick just to render nothing every 10s.
  const startedAt = useProjectWorkStart(projectPath);
  if (!startedAt) return null;
  return <ProjectElapsedTicking startedAt={startedAt} onFill={onFill} className={className} />;
}

function ProjectElapsedTicking({ startedAt, onFill, className = '' }: {
  startedAt: number;
  onFill?: boolean;
  className?: string;
}) {
  const tr = useT();
  const now = useSharedNow();
  const ms = Math.max(0, now - startedAt);
  // Same threshold as a tab: a turn that just started does not deserve a digit
  // dancing on a narrow surface.
  if (ms < WORK_ELAPSED_AFTER_MS) return null;
  const label = formatElapsedCompact(ms);
  if (!label) return null;
  const tone = timeToneClass('live', onFill);
  return (
    <span
      className={`ml-0.5 flex-shrink-0 text-mini leading-none tabular-nums ${
        tone ?? (onFill ? ON_FILL_TEXT_SOFT : 'text-app-text-faint/70')
      } ${className}`}
      data-time-voice="live"
      data-testid="project-elapsed"
      title={tr('activity.runningFor', { label, approx: '' })}
    >
      {label}
    </span>
  );
}

/**
 * SessionActivityBar — a full-width status strip: a colour-coded state dot
 * (green working / amber awaiting-input / blue done) + the SessionActivity text.
 * Used at the top of the mobile chat view so "what is this session doing" is
 * front-and-centre on the small screen, not only in the sidebar list. Renders
 * nothing when the session is idle.
 */
export function SessionActivityBar({ subjectId, className = '' }: { subjectId: string | undefined; className?: string }) {
  const activity = useSessionActivity(subjectId);
  // The bar sits in a chat (subjectId is its topic): the loader plays what its agent is doing.
  const action = useTopicAction(subjectId);
  if (!activity) return null;
  // Il blu qui era `bg-sky-500`, cioè una tinta DIVERSA da quella dei fill di
  // tab e riga: due superfici che dicono la stessa cosa con due blu. Ora vengono
  // entrambe dai token in selectionStyles.
  const dot = activity.working
    ? 'bg-emerald-500'
    : activity.tier === 'input'
      ? TIER_INPUT_BG
      : TIER_DONE_BG;
  return (
    <div className={`flex items-center gap-2 px-3 py-1.5 border-b border-app-border bg-surface flex-shrink-0 ${className}`}>
      {activity.working || activity.tier === 'input'
        // A turn at work on a wait tool waits on something that is not you: pending.
        ? <SparkLoader className="flex-shrink-0" state={activity.working ? (action === 'wait' ? 'pending' : 'working') : 'waiting'} activity={activity.working ? loaderActivityForAction(action) : undefined} />
        : <span className={`w-2 h-2 rounded-full flex-shrink-0 ${dot}`} />}
      <SessionActivity subjectId={subjectId} className="!text-compact" />
    </div>
  );
}
