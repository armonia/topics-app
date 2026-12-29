import { useProjectNames } from '../../lib/projectLabel';
import { chatLabel } from '../../lib/chatLabel';
import type { Topic } from '../../types';
import { useT } from '../../hooks/useT';
import { contextBits } from './emptyStateContext';
import { useProvidersSnapshot } from '../../hooks/useProvidersSnapshot';
import { resolveEffectiveProvider } from '../../lib/effortTiers';
import { catalogModelLabel } from '../../lib/modelLabel';
import { providerLabel } from '../../../../shared/provider-labels';
import { shortcut } from '../../lib/shortcutLabel';
import { useMobile } from '../../hooks/useMobile';
import { ClipboardList, RefreshCw, Bug, Lightbulb, PenLine, Search, Sparkles } from 'lucide-react';

/**
 * Il vuoto di una chat: il nome, l'invito, quattro spunte da cui partire.
 *
 * Stava dentro `MessageList`, in cima al contenitore che scorre, e il composer
 * stava incollato in fondo alla pane: due blocchi lontani che parlavano della
 * stessa cosa — «questa chat non è ancora cominciata» — separati da mezzo
 * schermo di niente. Adesso vive nel blocco del composer (`ChatPane`), sopra la
 * riga di testo, e i due si centrano INSIEME: un gruppo solo, che al primo
 * messaggio scivola in fondo.
 *
 * Perché qui e non lì: il blocco di fondo è già misurato da un ResizeObserver
 * (`inputAreaHeight`), quindi mettendoci dentro anche questo la centratura è la
 * stessa aritmetica di prima — nessuna seconda misura, nessuna altezza da
 * indovinare.
 */

/**
 * The starter chips hold KEYS, not words: the label is chrome and the message is
 * what lands in the composer, and both have to follow the language selector. The
 * arrays stay at module scope because the icons are the only thing in them that
 * is not a lookup.
 */
const PROJECT_STARTERS = [
  { icon: ClipboardList, labelKey: 'chat.empty.starter.describe', msgKey: 'chat.empty.starter.describeMsg' },
  { icon: RefreshCw, labelKey: 'chat.empty.starter.changes', msgKey: 'chat.empty.starter.changesMsg' },
  { icon: Bug, labelKey: 'chat.empty.starter.issues', msgKey: 'chat.empty.starter.issuesMsg' },
];

const PLAIN_STARTERS = [
  { icon: Lightbulb, labelKey: 'chat.empty.starter.brainstorm', msgKey: 'chat.empty.starter.brainstormMsg' },
  { icon: PenLine, labelKey: 'chat.empty.starter.write', msgKey: 'chat.empty.starter.writeMsg' },
  { icon: Search, labelKey: 'chat.empty.starter.research', msgKey: 'chat.empty.starter.researchMsg' },
];

/**
 * Soglie in pixel dell'ALTEZZA della pane. Il blocco non sta più in un
 * contenitore che scorre: se non ci sta, viene tagliato in cima invece di
 * scorrere. Quindi in una pane bassa si accorcia da sé, dal basso verso
 * l'alto — prima spariscono i promemoria dei tasti, poi le spunte. Il nome e
 * l'invito restano sempre: sono il minimo che dice di che chat si tratta.
 */
const H_WITH_STARTERS = 340;
const H_WITH_HINTS = 470;

export function ChatEmptyState({
  topic,
  paneHeight,
  onPick,
  fading,
}: {
  topic: Topic;
  /** Altezza della pane, per decidere quanto blocco ci sta. */
  paneHeight: number;
  /** Riempie il composer con la spunta scelta e ci mette il fuoco. */
  onPick: (msg: string) => void;
  /**
   * La chat ha appena smesso di essere vuota. Il blocco esce dal flusso e
   * sfuma: fuori dal flusso perché altrimenti la sua altezza resterebbe nel
   * conto del ResizeObserver per tutta la dissolvenza, e la lista dei messaggi
   * si vedrebbe spingere in su di 200px per poi tornare giù.
   */
  fading: boolean;
}) {
  useProjectNames();
  const t = useT();
  const starters = topic.projectPath ? PROJECT_STARTERS : PLAIN_STARTERS;
  const showStarters = paneHeight >= H_WITH_STARTERS;
  // Keyboard hints only where a keyboard-and-pointer setup is likely: on a
  // phone «⌘K commands» names a key nobody has.
  const { hasHover } = useMobile();
  const showHints = hasHover && paneHeight >= H_WITH_HINTS;
  // L'ABBONAMENTO ALLO SNAPSHOT STA QUI, e non in `ChatPane`, di proposito.
  //
  // ChatPane evita di abbonarsi apposta: si ridisegnerebbe a ogni push, e la
  // fast mode ne manda uno a ogni inizio e fine turno. Questo componente pero'
  // esiste SOLO quando la chat e' vuota, cioe' quando di turni non ce n'e'
  // nessuno: lo stesso abbonamento, qui, non paga quel prezzo.
  //
  // Serve perche' `topic.model` e' l'override e resta vuoto se non lo tocchi,
  // mentre la barra sotto al composer mostrava gia' `claude-opus-5`: due
  // superfici a un centimetro l'una dall'altra che dicevano due cose diverse
  // sulla stessa chat, e quella muta era quella che si legge PRIMA di scrivere.
  const { snapshot } = useProvidersSnapshot();
  const effettivo = resolveEffectiveProvider(
    snapshot?.providers ?? [],
    topic.provider && topic.model ? { provider: topic.provider, model: topic.model } : null,
    topic.provider ?? undefined,
  );
  // The same names as the model chip a centimetre below, not the raw ids.
  const bits = contextBits(topic, t, effettivo?.model ?? null, {
    model: (id) => catalogModelLabel(snapshot, topic.provider ?? effettivo?.provider, id),
    provider: (name) => snapshot?.providers.find((entry) => entry.name === name)?.label ?? providerLabel(name),
  });

  return (
    <div
      data-testid="chat-empty-state"
      aria-hidden={fading || undefined}
      // The greeting leaves on the exit pair of the motion tokens, the fade
      // the first-send contract models (chat-first-send-smooth.spec.ts).
      className={`text-center px-3 pb-3 transition-opacity duration-fast ${
        fading ? 'ease-(--ease-exit) absolute bottom-full left-0 right-0 opacity-0 pointer-events-none' : 'ease-(--ease-standard) opacity-100'
      }`}
    >
      <p className="text-body-lg font-medium text-app-text-secondary">{chatLabel(topic.name, t)}</p>
      {/* `hasSystemPrompt` because the topics list no longer carries the prompt
          itself (see shared/types.ts): the badge only ever asked whether there
          is one. The direct field stays as the answer for a single topic. */}
      {(topic.hasSystemPrompt || topic.systemPrompt) && (
        <p className="text-mini text-purple-400 mt-1 flex items-center justify-center gap-1">
          <Sparkles className="w-4 h-4" aria-hidden="true" /> {t('chat.empty.systemPrompt')}
        </p>
      )}
      {!topic.projectPath && (
        <p className="text-compact text-app-text-muted mt-2">{t('chat.empty.start')}</p>
      )}
      {/* Sopra le spunte e sotto il nome: e' il posto in cui si guarda per
          capire DOVE si sta scrivendo, prima di decidere cosa scrivere. Sparisce
          per prima quando la pane e' bassa? No: sta sotto la stessa soglia delle
          spunte, perche' sapere che una chat agisce senza chiedere vale piu' di
          un suggerimento su cosa domandare. */}
      {bits.length > 0 && showStarters && (
        <p
          data-testid="chat-empty-context"
          title={t('chat.empty.contextTitle')}
          className="mt-2 text-mini text-app-text-faint break-words"
        >
          {bits.join(' · ')}
        </p>
      )}
      {showStarters && (
        <div className="flex flex-wrap gap-2 justify-center mt-4">
          {starters.map(q => (
            <button
              key={q.labelKey}
              type="button"
              onClick={() => onPick(t(q.msgKey))}
              className="px-3 py-1.5 coarse:min-h-11 text-compact rounded-full border border-app-border-light text-app-text-secondary hover:bg-app-hover hover:border-primary hover:text-primary transition-all hover-lift flex items-center gap-1.5"
            >
              <q.icon className="w-4 h-4 shrink-0" aria-hidden="true" />
              {t(q.labelKey)}
            </button>
          ))}
        </div>
      )}
      {showHints && (
        <div className="mt-6 flex flex-wrap gap-x-5 gap-y-2 justify-center text-mini text-app-text-faint">
          <span className="flex items-center gap-1.5"><kbd className="kbd">{shortcut('K')}</kbd> {t('chat.empty.hint.commands')}</span>
          <span className="flex items-center gap-1.5"><kbd className="kbd">/</kbd> {t('chat.empty.hint.slash')}</span>
          {topic.projectPath && <span className="flex items-center gap-1.5"><kbd className="kbd">@</kbd> {t('chat.empty.hint.mention')}</span>}
          {/* ⌘/ e non ⌘?: la scorciatoia ne accetta due (`useKeyboardShortcuts`
              ascolta sia `/` sia `?`) e questa è l'unica delle due che si
              scrive uguale su tastiere diverse. Su una tastiera italiana il `?`
              è Shift+', cioè un tasto che il promemoria non nominava: «vedo
              command punto interrogativo, ma io non ce l'ho da tastiera». */}
          <span className="flex items-center gap-1.5"><kbd className="kbd">{shortcut('/')}</kbd> {t('chat.empty.hint.shortcuts')}</span>
        </div>
      )}
    </div>
  );
}
