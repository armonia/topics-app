import { FoldArrow } from '../../ui/primitives/FoldArrow';
import { useState, useEffect, useCallback, useRef } from 'react';
import { useT } from '../../hooks/useT';
import { X, Upload, Trash2, ChevronsDownUp, SquareArrowOutUpRight } from 'lucide-react';
import { CONTEXT_LAYERS, type ContextLayer } from '../../../../shared/context-layers';
import type { Topic, UpdateTopicRequest, WSMessage } from '../../types';
import { useContextInspector } from '../../hooks/useContextInspector';
import { useTokenText } from '../../hooks/useTokenText';
import { memoryApi, topicsApi, uploadApi, type ContextSource } from '../../lib/api';
import { openChatHarness } from '../System/systemNav';
import { ContextBudgetBar } from './ContextBudgetBar';
import { CostProbePanel } from './CostProbePanel';
import { useCostProbe } from '../../hooks/useCostProbe';
import { useRealContext } from '../../hooks/useRealContext';
import { ContextWarnings } from './ContextWarnings';
import { ContextSourceRow } from './ContextSourceRow';
import { canSwitch, PROMPT_SOURCE } from './contextSourceView';
import { ContextEnvelopeView } from './ContextEnvelopeView';
import { SessionEnvironmentPanel } from './SessionEnvironmentPanel';
import { Button } from '../../ui/primitives/Button';
import { useToast } from '../Shared/Toast';
import { Spinner } from '../Shared/Spinner';
import { ConsumptionTree } from '../Processes/ConsumptionTree';
import { errMessage } from '../../lib/errMessage';
import '../../lib/i18n-surface-words';

/**
 * L'intestazione di una sezione: sempre la stessa, in un posto solo.
 * Era ripetuta parola per parola cinque volte, con una sesta variante che
 * aggiungeva `flex items-center` perché ci stava dentro un bottone — cioè cinque
 * copie e una che divergeva già.
 */
const SECTION_HEADER =
  'flex items-center px-4 py-1 text-mini font-semibold text-app-text-tertiary uppercase tracking-wider bg-black/2 dark:bg-white/2';

interface ContextInspectorProps {
  topic: Topic;
  isOpen: boolean;
  onClose: () => void;
  onUpdateTopic: (id: string, data: UpdateTopicRequest) => Promise<Topic | null>;
  onMessage?: (handler: (msg: WSMessage) => void) => () => void;
  /** Chiede la compattazione del contesto. Assente = l'azione non si mostra
   *  (es. su una topic bozza, che non ha ancora una sessione a cui chiederla). */
  onCompact?: () => void;
}

export function ContextInspector({ topic, isOpen, onClose, onUpdateTopic, onMessage, onCompact }: ContextInspectorProps) {
  const tr = useT();
  const tokens = useTokenText();
  // Keep the latest topic in a ref so stable callbacks (handleToggleSource) read
  // current values without listing `topic` in their deps. Synced in an effect to
  // avoid mutating a ref during render.
  const topicRef = useRef(topic);
  useEffect(() => {
    topicRef.current = topic;
  }, [topic]);

  const { sources, layers, totalTokens, budgetLimit, budgetPercent, warnings, loading, reload } = useContextInspector(topic.id, onMessage);
  // La sonda del costo. `isOpen` è la chiave di rilettura: il pannello si apre
  // per guardare i numeri, ed è l'unico momento in cui vale la pena andarli a
  // riprendere. Il contesto continua ad aggiornarsi dal filo anche a pannello
  // aperto, senza altre richieste.
  const costProbe = useCostProbe(topic.sessionKey ?? null, onMessage, isOpen);
  // La MISURA VIVA — la stessa che disegna l'anello nel composer, dalla stessa
  // sorgente. Il pannello si apre cliccando quell'anello: trovarci dentro solo
  // il preventivo dell'envelope era rispondere a una domanda che nessuno aveva
  // fatto. L'hook è condiviso, quindi i due numeri non possono divergere.
  const live = useRealContext(topic.sessionKey ?? null, onMessage);
  const toast = useToast();

  /** La diagnostica dell'envelope è aperta? Vedi il `<details>` in fondo: da
   *  chiusa il suo contenuto non si monta, quindi non fa le sue due fetch. */
  const [envelopeAperto, setEnvelopeAperto] = useState(false);
  /** Is the inherited environment open? Same reason as the flag above. */
  const [ambienteAperto, setAmbienteAperto] = useState(false);

  // Re-analyze when topic changes
  useEffect(() => {
    if (isOpen) reload();
  }, [topic.id, isOpen, reload]);

  const handleToggleSource = useCallback(async (sourceId: string, enabled: boolean) => {
    const current = topicRef.current.disabledContextSources || [];
    let newDisabled: string[];
    if (enabled) {
      newDisabled = current.filter(id => id !== sourceId);
    } else {
      newDisabled = [...current, sourceId];
    }
    await onUpdateTopic(topicRef.current.id, { disabledContextSources: newDisabled });
    // Reload analysis after toggle
    setTimeout(reload, 300);
  }, [onUpdateTopic, reload]);

  /**
   * Who can be rewritten from here, and how. Both read the text from its own
   * route at the moment of editing: the source's `preview` is cut, and the topic
   * the app holds comes from the list, which carries no prompt.
   */
  const editorOf = (source: ContextSource) => {
    const id = topic.id;
    const editors: Record<string, { read: () => Promise<string>; write: (content: string) => Promise<boolean> }> = {
      [PROMPT_SOURCE]: {
        read: async () => (await topicsApi.get(id)).systemPrompt ?? '',
        write: async (content) => (await onUpdateTopic(id, { systemPrompt: content })) !== null,
      },
      'memory:topic': {
        read: async () => (await memoryApi.getForTopic(id)).topicContent,
        write: async (content) => { await memoryApi.updateTopic(id, content); return true; },
      },
    };
    const editor = source.editable ? editors[source.id] : undefined;
    if (!editor) return undefined;
    return {
      read: editor.read,
      save: async (content: string) => {
        const saved = await editor.write(content);
        if (saved) void reload();
        return saved;
      },
    };
  };

  const handleUploadContextFile = useCallback(async (e: React.ChangeEvent<HTMLInputElement>) => {
    const input = e.target;
    const files = Array.from(input.files || []);
    if (files.length === 0) return;
    try {
      for (const file of files) {
        await uploadApi.uploadContextFile(file, topic.id);
      }
      reload();
    } catch (err) {
      toast.error(errMessage(err) || tr('context.file.uploadFailed'));
    } finally {
      input.value = '';
    }
  }, [topic.id, reload, toast, tr]);

  const handleRemoveContextFile = useCallback(async (filePath: string) => {
    try {
      await uploadApi.deleteContextFile(topic.id, filePath);
      reload();
    } catch (err) {
      toast.error(errMessage(err) || tr('context.file.removeFailed'));
    }
  }, [topic.id, reload, toast, tr]);

  if (!isOpen) return null;

  /** The prompt of a chat that has none yet: the row is there, so there is a place to write it. */
  const emptyPrompt: ContextSource = {
    id: PROMPT_SOURCE, label: '', category: 'prompt', layer: 'agent', tokens: 0, enabled: true, editable: true, countInBudget: true,
  };
  const rowsOf = (layer: ContextLayer): ContextSource[] => {
    const own = sources.filter((s) => s.layer === layer);
    return layer === 'agent' && !own.some((s) => s.id === PROMPT_SOURCE) ? [emptyPrompt, ...own] : own;
  };

  const renderSource = (source: ContextSource) => source.category === 'file' ? (
    <div key={source.id} data-testid="context-file-row" className="flex items-center gap-2 px-4 py-1.5 hover:bg-app-hover/50 border-b border-app-border last:border-b-0">
      <span className="text-compact text-app-text truncate flex-1">{source.label}</span>
      <span className="text-mini text-app-text-muted tabular-nums">{tokens(source.tokens)}</span>
      <button aria-label={tr('ctxInspector.removeSource')}
        onClick={() => handleRemoveContextFile(source.id.replace('file:', ''))}
        className="w-5 h-5 flex items-center justify-center rounded hover:bg-red-500/10 text-app-text-muted hover:text-red-500 transition-colors"
      >
        <Trash2 size={10} />
      </button>
    </div>
  ) : (
    <ContextSourceRow
      // Keyed by chat too: the panel is not remounted when the chat changes, and
      // an editor left open would save one chat's text into the other.
      key={`${topic.id}:${source.id}`}
      source={source}
      onToggle={source !== emptyPrompt && canSwitch(source) ? handleToggleSource : undefined}
      edit={editorOf(source)}
      draftKey={`context:${topic.id}:${source.id}`}
      emptyText={source === emptyPrompt ? tr('system.harness.noPrompt') : undefined}
    />
  );

  return (
    <div data-testid="context-inspector" className="flex flex-col h-full bg-surface border-l border-app-border">
      {/* Header — il titolo, l'azione, la chiusura. Il bottone «ricarica» era
          un terzo bersaglio per una cosa che si aggiorna da sola dal filo a
          ogni turno: è andato via con la riga di sezioni vuote qui sotto. */}
      <div className="flex items-center gap-1.5 px-3 py-2 border-b border-app-border flex-shrink-0">
        <span className="text-compact font-medium text-app-text">{tr('ctxInspector.title')}</span>
        {loading && <Spinner size="sm" />}
        <div className="flex-1" />
        {/* «Compatta ora» sta in testa e non sepolta a metà. Prima l'unico modo di chiederla era il
            bottone dentro l'avviso di soglia, che compariva solo sopra soglia:
            proprio quando serve pianificare non c'era. */}
        <Button
          variant="outline" size="compact" icon={SquareArrowOutUpRight} testId="context-open-harness"
          // One frame later, on purpose: closing gives the focus back to the ring,
          // and a focus inside the chat's pane brings that pane to the front.
          // Opened in the same click, System was covered again by the chat.
          onClick={() => { onClose(); requestAnimationFrame(() => openChatHarness(topic.id)); }}
        >
          {tr('system.harness.openHere')}
        </Button>
        {onCompact && (
          <Button
            variant="outline" size="compact" icon={ChevronsDownUp} title={tr('ctxInspector.compact')}
            onClick={() => { onCompact(); onClose(); }}
          >
            {tr('ctxInspector.compactAction')}
          </Button>
        )}
        <button
          onClick={onClose}
          aria-label={tr('ctxInspector.close')}
          className="w-6 h-6 flex items-center justify-center rounded hover:bg-app-hover text-app-text-tertiary"
        >
          <X size={14} />
        </button>
      </div>

      {/* IL GRAFICO IN CIMA, com'è ovunque: quanto è pieno, e di cosa.
          Prima la prima cosa sotto l'intestazione era il pannello del costo,
          cioè una moltiplicazione in prosa — un conto, non una misura. Il
          conto resta, ma dopo: si guarda quanto è pieno, poi quanto costa. */}
      <ContextBudgetBar
        layers={layers}
        totalTokens={totalTokens}
        budgetLimit={budgetLimit}
        budgetPercent={budgetPercent}
        live={live ?? null}
      />

      {/* Il costo, subito sotto la misura: contesto × chiamate. */}
      <CostProbePanel probe={costProbe} />

      {/* Warnings */}
      <ContextWarnings warnings={warnings} analysis={{ sources, totalTokens, budgetLimit, budgetPercent }} />

      {/* Sources list */}
      <div className="flex-1 overflow-y-auto">
        {/* What this chat weighs on the machine now: its branch of the Processes view's tree. */}
        {topic.sessionKey && <div className="p-3 empty:hidden"><ConsumptionTree key={topic.sessionKey} session={topic.sessionKey} /></div>}
        {loading && sources.length === 0 ? (
          <div className="flex items-center justify-center py-8">
            <Spinner size="md" />
          </div>
        ) : (
          <div>
            {/* THE SIX LAYERS OF HARNESS, ALL OF THEM AND IN ITS ORDER. The total
                on the header is the server's, the one Harness prints for this
                chat. A layer that weighs nothing stays: it says where it would be,
                and two of them carry an action (write the prompt, add a file). */}
            {CONTEXT_LAYERS.map((id) => (
              <section key={id} data-testid={`context-section-${id}`} aria-label={tr(`system.harness.${id}`)}>
                <div className={SECTION_HEADER}>
                  <span className="flex-1">{tr(`system.harness.${id}`)}</span>
                  {id === 'turn' && (
                    <label className="mr-2 flex items-center gap-1 px-1.5 py-0.5 rounded text-mini text-primary hover:bg-primary/10 cursor-pointer transition-colors normal-case tracking-normal">
                      <Upload size={10} />
                      <span>{tr('ctxInspector.addFile')}</span>
                      <input
                        type="file"
                        multiple
                        className="hidden"
                        onChange={handleUploadContextFile}
                      />
                    </label>
                  )}
                  {layers && (
                    <span data-testid={`context-layer-${id}`} data-tokens={layers[id]} className="tabular-nums font-normal normal-case tracking-normal">
                      {id === 'turn' && layers.turn === 0 ? tr('system.harness.grows') : tokens(layers[id])}
                    </span>
                  )}
                </div>
                {rowsOf(id).map(renderSource)}
              </section>
            ))}

            {/*
              L'envelope canonico — ciò che il modello riceve davvero: strategia
              del provider, blocchi di sistema composti, storia con i marker
              tolti, e l'anello degli ultimi invii.

              È una vista da DEBUG e adesso lo dichiara: sta chiusa in fondo.
              Aperta di default aggiungeva tre tab, un JSON grezzo e un pannello
              di snapshot a un pannello che deve rispondere a «quanto è pieno e
              di cosa»: informazione vera, ma per chi sviluppa Topics.

              E si monta SOLO QUANDO SI APRE. Un `<details>` chiuso nasconde i
              figli, non li smonta: il componente dentro girava comunque, e con
              lui le sue DUE fetch (`context-preview` + `context-snapshots`) —
              pagate a ogni apertura del pannello da chiunque non guarderà mai
              quella sezione. Il difetto era invisibile a occhio e l'ha trovato
              un'asserzione sul `<details>`, non un umano.
            */}
            {/*
              THE INHERITED ENVIRONMENT. The session spawns the real CLI with
              the user's setting sources, so hooks, skills, commands and MCP
              servers written under `.claude` are already in force: what was
              missing was the place to SEE them. It belongs here because it
              answers the same question as this panel, "what does this session
              actually have", and it is closed by default because it is an
              answer people go looking for, not one they need on every open.

              Same rule as the envelope below: a closed `<details>` HIDES its
              children, it does not unmount them, so without the flag the fetch
              would run for everyone who never opens the section.
            */}
            <details
              className="group border-t border-app-border"
              onToggle={(e) => setAmbienteAperto((e.currentTarget as HTMLDetailsElement).open)}
            >
              <summary className="px-4 py-2 text-mini text-app-text-tertiary flex cursor-pointer list-none items-center gap-1 hover:text-app-text-secondary select-none"><FoldArrow />
                {tr('sessionEnv.title')}
              </summary>
              {ambienteAperto && <SessionEnvironmentPanel topicId={topic.id} />}
            </details>

            <details
              data-testid="envelope-details"
              className="group border-t border-app-border"
              onToggle={(e) => setEnvelopeAperto((e.currentTarget as HTMLDetailsElement).open)}
            >
              <summary className="px-4 py-2 text-mini text-app-text-tertiary flex cursor-pointer list-none items-center gap-1 hover:text-app-text-secondary select-none"><FoldArrow />
                {tr('ctxInspector.envelope')}
              </summary>
              {envelopeAperto && (
                <ContextEnvelopeView
                  topicId={topic.id}
                  providerName={topic.provider ?? undefined}
                  onMessage={onMessage}
                />
              )}
            </details>
          </div>
        )}
      </div>
    </div>
  );
}
