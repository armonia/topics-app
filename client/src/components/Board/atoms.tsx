import { useState } from 'react';
import { FACT_SIGNALS } from '../../lib/rowState';
import { useT } from '../../hooks/useT';
import { Check, Hash, MoreHorizontal, Pencil, Sigma } from 'lucide-react';
import type { TaskStatus, TaskLabel, QueueReason, QueueTone } from '../../lib/board';
import type { ProjectCounts } from '../../lib/projectTaskCounts';
import type { LabelSource } from '../../../../shared/task-labels';
import { STATUS_ICON_COLOR, DISPATCH_CHIP } from './constants';
import { SparkLoader } from '../Layout/StreamingIndicator';
import { chipKey } from './chipKey';
import { queueReasonText } from '../../../../shared/queue-reason-text';
import { memorableId } from '../../lib/memorableId';
import { copyText } from '../../lib/clipboard';

/**
 * Il riferimento al task nell'eyebrow della card: un SEGNO, non una parola.
 *
 * Prima qui c'era lo slug per esteso ("brave-otter") dentro un chip con fondo
 * proprio. `shrink-0` — quindi non si comprimeva MAI: misurati 71–86px di riga
 * presi a costo fisso, che è il nome del progetto a pagare (`truncate`), e per
 * questo «sta un pochino davanti» (Attilio, 12/08). Un'etichetta che si prende
 * un quinto della riga per dire una cosa che serve una volta ogni cento card.
 *
 * Ora è il glifo `#` a 14px — `ROW_GLYPH`, la misura di ogni icona di riga —
 * senza fondo. Lo slug non è perso: sta nel `title`, insieme all'UUID.
 *
 * Perché `#` e non l'icona del link: il click COPIA l'id pieno, non naviga. Il
 * simbolo del link prometterebbe un altrove che non c'è; il cancelletto dice
 * «identificatore», che è esattamente quello che questo bottone maneggia.
 *
 * `tap-expand` è il patto sul dito: il disegno resta 14px, l'area sensibile
 * diventa 44×44 su puntatore grossolano, e il layout della riga non se ne
 * accorge (pseudo-elemento assoluto). Un segno più piccolo non deve diventare
 * un bersaglio più piccolo.
 *
 * `stopPropagation` perché copiare non deve mai aprire la card.
 */
export function TaskIdChip({ id, className = '' }: { id: string; className?: string }) {
  const tr = useT();
  const [copied, setCopied] = useState(false);
  const Glyph = copied ? Check : Hash;
  return (
    <button
      type="button"
      data-testid="task-id-chip"
      data-copied={copied || undefined}
      aria-label={tr('task.id.copy.aria', { id: memorableId(id) })}
      onClick={(e) => {
        e.stopPropagation();
        void copyText(id).then((didCopy) => {
          if (!didCopy) return;
          setCopied(true);
          setTimeout(() => setCopied(false), 1200);
        });
      }}
      title={copied ? tr('task.id.copied') : tr('task.id.copyHint', { short: memorableId(id), full: id })}
      // `tap-expand` projects 24x24 with the mouse and 44x44 under a finger
      // around the 18px box (index.css): the box itself stays inside the title
      // line (IDCHIP-01).
      className={`tap-expand inline-flex shrink-0 items-center justify-center rounded p-0.5 transition-colors ${copied ? 'text-emerald-600 dark:text-emerald-400' : 'text-app-text-muted hover:text-app-text-heading'} ${className}`}
    ><Glyph className="h-3.5 w-3.5" aria-hidden /></button>
  );
}

/** Il centro del glifo e i due raggi che lo compongono. Numeri INTERI: reso 1:1
 *  (viewBox 14 ⇒ 14px, vedi {@link StatusIcon}) una unità vale un pixel, quindi
 *  ogni bordo cade sul confine di un pixel invece che a metà.
 *
 *  L'anello ha tratto 2 centrato su r=6 ⇒ bordi esatti a 5 e a 7, cioè il bordo
 *  del riquadro. Il settore si ferma a 5, cioè ESATTAMENTE sul bordo interno
 *  dell'anello — ed è QUESTA la correzione, non la misura. Prima il settore si
 *  fermava a 4 e fra torta e anello restava un pixel di fessura: il terzo
 *  dettaglio in sei pixel di raggio, e il primo a diventare poltiglia a 1x.
 *  Senza fessura restano DUE forme, e il «tre quarti» smette di essere un
 *  pac-man dentro un cerchio e diventa un disco pieno con un morso netto («è
 *  tre quarti, ma non preciso», Attilio 08/08). Il disco di `done` arriva a 7,
 *  dove finiva il bordo esterno dell'anello — il pieno occupa esattamente il
 *  posto del vuoto. */
const GLYPH_C = 7;
const GLYPH_R_RING = 6;
const GLYPH_R_SECTOR = 5;

/**
 * Un SETTORE vero — non un cerchio tratteggiato spesso.
 *
 * Il taglio precedente disegnava la torta come un anello da r=2.4 con tratto
 * 4.8 e `strokeDasharray` sulla percentuale, e portava tre difetti insieme:
 * il tratto si auto-sovrappone sull'apice (r=0) e il rasterizzatore ci lascia
 * una tacca; il bordo esterno restava a 4.8 contro i 5.2 dell'anello, cioè una
 * fessura da 0,4 che a 1x diventa un alone; e il dash è misurato sulla Bezier
 * che APPROSSIMA il cerchio, quindi il 75% cade a una frazione di grado dal
 * 270° esatto.
 *
 * Un arco esplicito è esatto per costruzione a qualunque percentuale: niente
 * `pathLength`, niente dasharray, niente apice sovrapposto, bordo pieno netto.
 * Parte da mezzogiorno e cresce in senso orario, come il glifo Linear che
 * questa famiglia cita.
 */
function sectorPath(pct: number): string {
  const a = (2 * Math.PI * pct) / 100;
  const x = GLYPH_C + GLYPH_R_SECTOR * Math.sin(a);
  const y = GLYPH_C - GLYPH_R_SECTOR * Math.cos(a);
  // `1` sul flag large-arc appena si supera il mezzo giro: sotto, l'arco corto
  // è quello giusto; sopra, il lungo.
  const large = pct > 50 ? 1 : 0;
  return `M${GLYPH_C},${GLYPH_C} L${GLYPH_C},${GLYPH_C - GLYPH_R_SECTOR} ` +
    `A${GLYPH_R_SECTOR},${GLYPH_R_SECTOR} 0 ${large} 1 ${x.toFixed(3)},${y.toFixed(3)} Z`;
}

/**
 * Linear-style status glyph — the segmented progress circle that became the
 * de-facto standard for issue states (dashed ring → empty ring → half pie →
 * ¾ pie → checked disc). One shape family, color + fill carry the state, so
 * the eye reads progress at a glance: il colore da solo direbbe «rosso», non
 * direbbe «review» né in che ordine vengono le colonne.
 *
 * ── LA MISURA È QUELLA STANDARD DI OGNI GLIFO DI RIGA ───────────────────────
 * 14px, cioè `ROW_GLYPH`: la stessa di ogni icona della sidebar, delle righe
 * utility, dei terminali. «Tutte le icone dovrebbero avere formato standard»
 * (Attilio, 08/08) — un glifo di stato più grosso dei suoi vicini si legge come
 * una cosa di un'altra famiglia. `STATUS_GLYPH_PX` (in `lib/board`) è quella
 * misura per chi deve riservargli spazio.
 *
 * ── COSA È CAMBIATO, VISTO CHE LA MISURA È LA STESSA DI PRIMA ───────────────
 * Il taglio precedente era ANCHE lui a 14 ed era poltiglia a 1x. Non era la
 * misura: erano tre forme in sei pixel di raggio. Misurato:
 *   · il tratteggio del backlog erano DIECI trattini da 1,9px — specchi grigi,
 *     non un anello;
 *   · fra la torta (r=4) e l'anello (interno a 5) restava un pixel di fessura,
 *     che l'antialiasing riempiva di alone;
 *   · il «tre quarti» aveva raggi lunghi 4px, cioè un morso da 4×4:
 *     illeggibile come frazione.
 * Togliendo la fessura — torta a FILO dell'anello — restano due forme, i raggi
 * del morso passano a 5px e il tratteggio a CINQUE trattini da 3,8px. Un
 * passaggio intermedio a 16px risolveva le stesse tre cose facendo crescere il
 * disegno; a 14 le risolve stando nella griglia di tutti gli altri, che è la
 * versione giusta.
 *
 * L'UNICA riduzione ammessa era `h-3 w-3` nelle righe dense, e non serve più:
 * a 14 il glifo sta nelle righe da 11px come ci sta ogni altro glifo dell'app.
 *
 * `shape-rendering="geometricPrecision"` perché il default (`auto`) lascia al
 * motore la libertà di aggrapparsi alla griglia: su archi e tratteggi quel
 * ritocco sposta gli estremi di mezzo pixel ciascuno, che è proprio ciò che
 * qui sopra si è appena finito di allineare a mano.
 */
export type StatusGlyph = TaskStatus | 'failed';

/** `failed` joins the card family as a red ring with a cross, so a stopped
 *  run is the same shape language as the five column states. */
const FAILED_COLOR = 'text-red-700 dark:text-red-400';

/** A category glyph, always still. A card whose agent is at work draws the
 *  square loader (`SparkLoader`) instead, not a spinning half pie. */
export function StatusIcon({ status, className = 'h-3.5 w-3.5' }: { status: StatusGlyph; className?: string }) {
  const color = status === 'failed' ? FAILED_COLOR : STATUS_ICON_COLOR[status];
  return (
    <svg
      viewBox="0 0 14 14"
      aria-hidden
      shapeRendering="geometricPrecision"
      data-testid="status-glyph"
      data-status={status}
      className={`${className} shrink-0 ${color}`}
    >
      {status === 'done' ? (
        <>
          <circle cx={GLYPH_C} cy={GLYPH_C} r={GLYPH_C} fill="currentColor" />
          <path d="M4.3 7.2l1.8 1.8 3.6-3.9" fill="none" stroke="#171717" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" />
        </>
      ) : (
        <>
          <circle
            cx={GLYPH_C} cy={GLYPH_C} r={GLYPH_R_RING} fill="none" stroke="currentColor" strokeWidth="2"
            // `pathLength={20}` with dashes "2 2": FIVE exact dashes closing the
            // ring, 3.8px each (measured: 8 or 10 dashes fall under 2.4px and
            // turn into a row of mirrors at 1x, 4 reads as four ticks).
            {...(status === 'backlog' ? { pathLength: 20, strokeDasharray: '2 2' } : {})}
          />
          {status === 'failed' && <path d="M5 5l4 4M9 5l-4 4" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />}
          {status === 'in_progress' && (
            <path d={sectorPath(50)} fill="currentColor" />
          )}
          {status === 'review' && <path d={sectorPath(75)} fill="currentColor" />}
        </>
      )}
    </svg>
  );
}

/** Dispatch-state chip: state label + (optional) icon. DRYs the card + drawer
 *  render sites so both stay in lockstep. 'delivered' carries a PackageCheck
 *  glyph so "consegnato" reads at a glance, not just as colored text. */
export function DispatchChip({ state, error, deliveredBy, hasWork = true }: { state: string; error?: string | null; deliveredBy?: string | null; hasWork?: boolean }) {
  const tr = useT();
  // The state alone is not the whole truth for `delivered`: see `chipKey`.
  state = chipKey(state, deliveredBy, hasWork);
  const chip = DISPATCH_CHIP[state];
  if (!chip) return null;
  const Icon = chip.Icon;
  return (
    <span
      // Lo stato anche come ATTRIBUTO: il testo della chip è una parola sola e
      // generica ('fermato', 'fallito'), quindi un test che lo cerca nel testo
      // della card può pescarlo dal titolo o da un commento. Qui è indirizzabile.
      data-testid="dispatch-chip"
      data-state={state}
      data-loader-state={chip.pending ? 'pending' : undefined}
      className={`inline-flex shrink-0 items-center gap-1 rounded px-1.5 py-0.5 text-compact leading-4 md:text-mini ${chip.cls}`}
      // Il buco si dichiara: uno stato di park senza `dispatch_error` è una card
      // ferma di cui NESSUNO ha scritto il motivo, e un tooltip assente si legge
      // come «non c'è niente da sapere». C'è, e non lo sappiamo.
      title={chip.titleKey ? tr(chip.titleKey) : error ?? tr(state === 'needs_input' ? 'board.card.needsInputWhy' : 'task.dispatch.noReason')}
    >
      {chip.pending ? <SparkLoader size={12} state="pending" className="shrink-0" /> : Icon && <Icon className="h-3 w-3" aria-hidden />}
      {tr(chip.textKey)}
    </span>
  );
}

/**
 * Il TONO decide il colore, e il colore è la risposta alla sola domanda che
 * conta guardando una colonna ferma: devo aspettare o devo fare qualcosa?
 *
 * `queued` neutro come la coda che scorre (non è un problema, è una fila);
 * `waiting` neutro con la clessidra, come ogni attesa (`lib/rowState`) — riparte da
 * sola; `stalled` ambra con anello, il solo che chiede te. Prima erano tutti la
 * stessa parola grigia, «in coda», e i due estremi — «aspetta uno slot» e «non
 * partirà mai» — si leggevano identici.
 */
const QUEUE_TONE_CLS: Record<QueueTone, string> = {
  queued: 'bg-black/5 dark:bg-white/10 text-app-text-secondary',
  waiting: FACT_SIGNALS.waiting.chip,
  stalled: `${FACT_SIGNALS['needs-you'].chip} ring-1 ${FACT_SIGNALS['needs-you'].ring}`,
};

/**
 * WHY this card is stopped: the sentence, assembled from the key that arrived.
 *
 * There is no logic here and there must not be: the REASON is picked by the
 * server together with the decision not to dispatch
 * (`shared/board.deriveQueueReason`, called by `rowToTask`), and what arrives
 * is a key with its parameters. If this component ever started deducing the
 * reason from the task fields, it would state yesterday's rule with a
 * confident face the day the dispatcher changes, which is exactly the defect
 * the chip closes.
 *
 * What DID change is the language. The sentence used to travel already
 * composed, in Italian, from a `shared/` module the language selector cannot
 * reach: sixteen branches, sixteen sentences, none of them translatable. Now
 * the server sends `key` and `params`, the client writes them in the chosen
 * language, and whoever decided still decides.
 */
/** `stateSaid`: the card's meter already says it is stopped, so a stall says here only why. */
export function QueueReasonChip({ reason, stateSaid = false }: { reason: QueueReason; stateSaid?: boolean }) {
  const tr = useT();
  const { head, detail, title } = queueReasonText(reason, tr);
  return (
    <span
      data-testid="queue-reason-chip"
      data-kind={reason.kind}
      data-tone={reason.tone}
      className={`inline-flex min-w-0 shrink items-center rounded px-1.5 py-0.5 text-compact leading-4 md:text-mini ${QUEUE_TONE_CLS[reason.tone]}`}
      title={title}
    >
      <span className="truncate">{stateSaid && reason.kind === 'no_agent' && reason.tone === 'stalled' ? detail : <>{head} · {detail}</>}</span>
    </span>
  );
}

/**
 * Il chip di un'etichetta. Due famiglie, e si vedono diverse perché fanno cose
 * diverse: `visibile`/`invisibile` DECIDONO chi chiude la card (e portano il
 * loro perché nel title), le altre servono solo a leggere e filtrare la board.
 *
 * `source` non è decorazione: un'etichetta `derived` è una misura che la
 * consegna successiva può riscrivere, una `human` è una decisione che resta —
 * e chi guarda la card deve poter distinguere le due prima di fidarsi.
 */
export function LabelChip({ label, source }: { label: TaskLabel; source: LabelSource }) {
  const tr = useT();
  // allow-italian: `visibile` / `decisione` / `invisibile` are the closed label
  // vocabulary (shared/task-labels.ts), compared by value on both sides of the
  // wire. Only the sentences around them are translated.
  const closer = label === 'visibile' || label === 'decisione' || label === 'invisibile'; // allow-italian: the closed label vocabulary, compared by value
  const cls = label === 'invisibile'
    ? 'bg-slate-500/20 text-slate-800 dark:text-slate-300'
    : label === 'visibile'
      ? 'bg-sky-500/15 text-sky-800 dark:text-sky-300'
      : label === 'decisione' // allow-italian: the closed label vocabulary, compared by value
        ? 'bg-violet-500/15 text-violet-800 dark:text-violet-300'
        : 'bg-black/5 dark:bg-white/10 text-app-text-heading';
  const why = label === 'invisibile'
    ? tr('board.label.invisibleWhy')
    : label === 'visibile'
      ? tr('board.label.visibleWhy')
      : label === 'decisione' // allow-italian: the closed label vocabulary, compared by value
        ? tr('board.label.decisionWhy')
        : null;
  const origin = source === 'derived'
    ? tr('board.label.originDerived')
    : source === 'agent' ? tr('board.label.originAgent') : tr('board.label.originHuman');
  return (
    <span
      data-testid={`card-label-${label}`}
      title={why ? `${why} (${origin})` : origin}
      className={`inline-flex shrink-0 items-center gap-1 rounded px-1.5 py-0.5 text-compact leading-4 md:text-mini ${cls}`}
    >
      {closer && (source === 'derived' ? <Sigma className="h-3 w-3" aria-hidden /> : <Pencil className="h-3 w-3" aria-hidden />)}
      {label}
    </span>
  );
}

/**
 * QUANTI TASK HA UN PROGETTO, detto come lo dice già la sidebar.
 *
 * Il filtro «Progetto» elencava dei nomi e basta: su una board generale con
 * dodici progetti, per sapere quale stesse aspettando qualcosa bisognava
 * accenderli uno alla volta. Qui accanto al nome ci sono i numeri, e sono gli
 * STESSI due glifi che la riga «Board» della sidebar e la tab della board
 * disegnano da sempre (`StatusIcon`): review, cioè aspetta te, e in corso, cioè
 * un agente ci sta lavorando. Nessun secondo codice da imparare.
 *
 * Il resto aperto (backlog + todo) è una coda, e una coda non cambia una
 * decisione: sta sotto i puntini, come nella sidebar quando lo spazio finisce.
 * Gli zeri non si disegnano — «review 0» occupa il posto del numero che conta.
 * Il dettaglio completo, chiusi inclusi, sta nel `title` di chi ci passa sopra.
 */
export function ProjectTaskCounts({ counts }: { counts: ProjectCounts }) {
  if (counts.open === 0) return null;
  return (
    <span data-testid="project-task-counts" className="flex shrink-0 items-center gap-1 tabular-nums text-mini leading-none text-app-text-secondary">
      {counts.review > 0 && (
        <span className="flex items-center gap-0.5"><StatusIcon status="review" className="h-3 w-3" />{counts.review}</span>
      )}
      {counts.inProgress > 0 && (
        <span className="flex items-center gap-0.5"><StatusIcon status="in_progress" className="h-3 w-3" />{counts.inProgress}</span>
      )}
      {counts.queued > 0 && (
        <span className="flex items-center gap-0.5 text-app-text-muted"><MoreHorizontal className="h-3 w-3 shrink-0" aria-hidden />{counts.queued}</span>
      )}
    </span>
  );
}
