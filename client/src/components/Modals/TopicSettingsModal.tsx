import { useState, useEffect, useRef } from 'react';
import { ChevronDown, Route } from 'lucide-react';

import { createPortal } from 'react-dom';
import { X, FolderOpen, GitBranch, BellOff, ShieldCheck } from 'lucide-react';
import type { Topic, UpdateTopicRequest, Worktree, AutonomyLevel } from '../../types';
/** Le tre voci, descritte per quello che FANNO. Il nome da solo non basta:
 *  «yolo» non dice a nessuno che quella chat può cancellarti un file. */
const AUTONOMY_CHOICES: { value: AutonomyLevel; label: string; blurb: string }[] = [
  { value: 'ask', label: 'Asks first', blurb: 'Proposes a plan and waits for your go-ahead: touches no file, runs no command.' },
  { value: 'auto-apply', label: 'Applies edits', blurb: 'Writes to files on its own; everything else it proposes.' },
  { value: 'yolo', label: 'Does everything', blurb: 'No questions asked. This is the long-standing behaviour.' },
];
import { ShareControl } from '../Share/ShareControl';
import { buildTabLinkForTarget } from '../../lib/tabLink';
import { ModelSelector } from '../Shared/ModelSelector/ModelSelector';
import { useProvidersSnapshot } from '../../hooks/useProvidersSnapshot';
import { modelTriggerText, triggerLine } from '../../lib/modelLabel';
import { chatRouteTarget, chatTopicsRoute } from '../../lib/topicsRoutingGate';
import { effectiveTopicsRouting } from '../../../../shared/task-coding-models';
import { MODAL_BACKDROP, MODAL_PANEL } from '../../lib/modalStyles';
import { useExitGhost } from '../../lib/exitGhost';
import { useModalDialog } from '../../hooks/useModalDialog';
import { topicsApi, worktreesApi } from '../../lib/api';
import { useToast } from '../Shared/Toast';
import { useT } from '../../hooks/useT';
import { SwitchTrack } from '../Shared/Switch';
import { useConfirm } from '../../hooks/useConfirm';
import { storableTopicColor, topicColorInks } from '../../lib/topicColor';
import { fromHex, toHex } from '../../lib/iconTint';
import { useDraft } from '../../hooks/useDraft';

/** What the native picker holds while there is no colour: a neutral grey,
 *  hidden under the dashed swatch, so the panel does not open on black. */
const NO_COLOR_PLACEHOLDER = '#808080';

/** `#abc` → `#aabbcc`: a native colour input accepts only the long form. */
function fullHex(hex: string): string {
  const rgb = fromHex(hex);
  return rgb ? toHex(rgb) : NO_COLOR_PLACEHOLDER;
}

interface TopicSettingsModalProps {
  topic: Topic;
  isOpen: boolean;
  onClose: () => void;
  onUpdate: (id: string, data: UpdateTopicRequest) => Promise<Topic | null>;
}

/**
 * Il gesto «condividi questa chat», e l'unico posto dove si decide se questa
 * chat si possa condividere affatto.
 *
 * Sta in un componente suo, e non in una riga di JSX dentro il modale, perché
 * la condizione È il comportamento: una `draft:` non ha ancora una riga sul
 * server, quindi la concessione atterrerebbe su un id che sta per essere
 * buttato — e non la ferma nessuno più a valle. `POST /api/auth/shares`
 * (server/routes/auth.ts) valida il tipo di risorsa, il tipo di soggetto e il
 * confinamento del soggetto: non controlla MAI che la riga della risorsa
 * esista. Una concessione verso `draft:xyz` viene scritta da `putGrant` e
 * sopravvive all'id buttato — un permesso verso il nulla che resta poi
 * nell'elenco.
 *
 * Isolato così, quel «non sulle bozze» è una funzione pura di props: si prova
 * senza montare niente (`TopicSettingsModal.test.tsx`), e togliere la guardia
 * fa diventare rosso quel test invece di non far fallire nulla.
 *
 * Il controllo vive QUI e non nella riga di chrome della pane perché quella
 * riga è la barra delle TAB — appartiene al gruppo, non alla singola chat —
 * mentre questo modale è la superficie che parla di UNA topic, ed è
 * raggiungibile allo stesso modo da ogni layout (gruppo standalone, cella
 * sola, finestra di progetto).
 */
export function TopicShareAction({ topicId }: { topicId: string }) {
  if (topicId.startsWith('draft:')) return null;
  // Il link di casa sta nel pannello di condivisione anche qui, per la stessa
  // ragione per cui ci sta sulla scheda di un task: «dammi il link» è una
  // domanda sola, e deve avere un posto solo dove si risponde.
  return <ShareControl resourceType="topic" resourceId={topicId} deepLink={() => buildTabLinkForTarget({ kind: 'chat', key: topicId })} />;
}

/**
 * Build the only PATCH shape this settings surface may send for a Topic.
 *
 * The global coordinator is still a real, persistent Topic, but its
 * operational identity belongs to the server-owned registry.  Keeping this
 * pure makes it impossible for an unchanged hidden field (provider, prompt,
 * project binding, context files, autonomy) to leak back into a generic save.
 */
// eslint-disable-next-line react-refresh/only-export-components -- pure serializer is exported for no-DOM contract coverage.
export function buildTopicSettingsUpdate(
  topic: Topic,
  values: {
    name: string;
    color: string;
    projectPath: string;
    systemPrompt: string;
    /**
     * Whether the single-topic read that carries the prompt has landed. The
     * list shape omits `systemPrompt`, so until then the textarea holds a
     * value nobody typed: the field is left out of the PATCH rather than
     * erasing the prompt of every topic whose settings were merely opened.
     */
    promptLoaded: boolean;
    contextFiles: string[];
    provider: string | null;
    /** MSEL-10: the model chosen with the provider; sent only when it changed. */
    model?: string | null;
    /** «Esegui in Topics» for this chat; sent only when it changed. */
    topicsRouting?: boolean | null;
    muted: boolean;
    autonomy: AutonomyLevel | null;
  },
): UpdateTopicRequest {
  const presentation: UpdateTopicRequest = {
    name: values.name,
    color: values.color,
    muted: values.muted,
  };
  if (topic.isGlobalOrchestrator) return presentation;
  return {
    ...presentation,
    projectPath: values.projectPath.trim() || undefined,
    ...(values.autonomy ? { autonomyLevel: values.autonomy } : {}),
    ...(values.promptLoaded ? { systemPrompt: values.systemPrompt } : {}),
    contextFiles: values.contextFiles,
    provider: values.provider,
    ...(values.model !== undefined && values.model !== (topic.model ?? null) ? { model: values.model } : {}),
    ...(values.topicsRouting !== undefined && values.topicsRouting !== (topic.topicsRouting ?? null) ? { topicsRouting: values.topicsRouting } : {}),
  };
}

export function TopicSettingsModal({ topic, isOpen, onClose, onUpdate }: TopicSettingsModalProps) {
  const confirm = useConfirm();
  const isGlobalOrchestrator = topic.isGlobalOrchestrator === true;
  const [projectPath, setProjectPath] = useState(topic.projectPath || '');
  const [topicName, setTopicName] = useState(topic.name);
  const [topicColor, setTopicColor] = useState(topic.color);
  // What the colour field shows: a choice, or the explicit «no colour» state
  // (an empty value or one of the code's defaults, see `topicColorInks`).
  const chosenColor = topicColorInks(topicColor);
  // THE PROMPT IS NOT IN THE LIST any more (see shared/types.ts): the topic
  // prop that reaches this modal carries `hasSystemPrompt`, not the text. Until
  // the single-topic read lands, the textarea holds a value nobody typed - so
  // it is read-only and, above all, the save leaves the field ALONE: sending
  // the empty string would erase the prompt of every topic whose settings you
  // merely opened.
  const [promptLoaded, setPromptLoaded] = useState(topic.systemPrompt !== undefined);
  const [loadedPrompt, setLoadedPrompt] = useState(topic.systemPrompt || '');
  // What the person typed wins over what the server answers: the draft holds it
  // until the save is confirmed or the changes are discarded.
  const [systemPrompt, setSystemPrompt, dropPrompt] = useDraft(`topic:${topic.id}:prompt`, loadedPrompt);
  const [contextFilesList, setContextFilesList] = useState<string[]>(topic.contextFiles || []);
  const [newContextFile, setNewContextFile] = useState('');
  const [provider, setProvider] = useState<string | null>(topic.provider ?? null);
  const [model, setModel] = useState<string | null>(topic.model ?? null);
  const [topicsRouting, setTopicsRouting] = useState<boolean | null>(topic.topicsRouting ?? null);
  const [modelOpen, setModelOpen] = useState(false);
  const modelButtonRef = useRef<HTMLButtonElement>(null);
  const { snapshot } = useProvidersSnapshot();
  const [muted, setMuted] = useState(!!topic.muted);
  const [autonomy, setAutonomy] = useState<AutonomyLevel | null>(topic.autonomyLevel ?? null);
  const [saved, setSaved] = useState(false);
  const toast = useToast();
  const tr = useT();
  // The model trigger, in the one closed format (revision 2026-10-04 §3.8).
  const viaTopics = chatTopicsRoute(topicsRouting, provider && model ? { provider, model } : null, provider ?? undefined, snapshot, provider ? null : model).via === 'topics';
  // Automatico saves no engine, so it is named with the app's default, not
  // with the engine this chat is on (revision §3.7).
  const defaultName = snapshot?.defaultProvider ?? null;
  const defaultLabel = defaultName ? snapshot?.providers.find((entry) => entry.name === defaultName)?.label ?? defaultName : '';
  // Phase A · TOPIC-WT-03: read-only worktree info when topic is bound.
  const [worktree, setWorktree] = useState<Worktree | null>(null);

  // Fetch the bound worktree once per (re)open. The section is hidden
  // entirely when topic.worktreeId is null/unset, so legacy topics see
  // exactly the same UI as before this change.
  useEffect(() => {
    let cancelled = false;
    // external-data sync: clear stale worktree before the async re-fetch on (re)open
    setWorktree(null);
    if (!isOpen || isGlobalOrchestrator || !topic.worktreeId) return;
    worktreesApi.get(topic.worktreeId)
      .then((wt) => { if (!cancelled) setWorktree(wt); })
      .catch(() => { /* swallow — leave the section hidden if it 404s */ });
    return () => { cancelled = true; };
  }, [isOpen, isGlobalOrchestrator, topic.worktreeId]);

  useEffect(() => {
    // one-shot sync of controlled form fields from the topic prop on open / topic change
    setProjectPath(topic.projectPath || '');
    setTopicName(topic.name);
    setTopicColor(topic.color);
    setLoadedPrompt(topic.systemPrompt || '');
    setContextFilesList(topic.contextFiles || []);
    setNewContextFile('');
    setProvider(topic.provider ?? null);
    setModel(topic.model ?? null);
    setTopicsRouting(topic.topicsRouting ?? null);
    setMuted(!!topic.muted);
    setAutonomy(topic.autonomyLevel ?? null);
    setSaved(false);
    // Keyed on topic.id, NOT the topic object: every `topic:updated` WS
    // broadcast mints a fresh object reference (applyTopicFromWS), and with
    // `[topic, isOpen]` an unrelated background update — e.g. the auto-namer
    // renaming a New Chat a few seconds in — silently wiped whatever the user
    // was typing in these fields and dropped isDirty. Re-seeding is only
    // correct when the modal (re)opens or targets a different topic.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [topic.id, isOpen]);

  // The prompt of THIS topic, on open. One topic, one read - the same reason
  // the list stopped carrying 255 KB of prompts nobody was drawing.
  useEffect(() => {
    let cancelled = false;
    if (!isOpen) return;
    // The coordinator's prompt is server-owned and its prompt surface is
    // denied: nothing to fetch, nothing to edit.
    if (isGlobalOrchestrator) return;
    if (topic.systemPrompt !== undefined) {
      setPromptLoaded(true);
      setLoadedPrompt(topic.systemPrompt);
      return;
    }
    setPromptLoaded(false);
    topicsApi.get(topic.id)
      .then((full) => {
        if (cancelled) return;
        const text = full.systemPrompt || '';
        setLoadedPrompt(text);
        setPromptLoaded(true);
      })
      .catch(() => { /* leave it read-only: better empty than a prompt overwritten by a failed read */ });
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- keyed on topic.id like the seeding effect above: a WS-minted topic object must not re-fetch and wipe the prompt being edited
  }, [topic.id, isOpen]);


  // Dirty state is pure derived data (current form vs. the topic prop), so we
  // compute it during render instead of mirroring it into state via an effect.
  const presentationDirty =
    topicName !== topic.name ||
    topicColor !== topic.color ||
    muted !== !!topic.muted;
  const isDirty = presentationDirty || (!isGlobalOrchestrator && (
    projectPath !== (topic.projectPath || '') ||
    (promptLoaded && systemPrompt !== loadedPrompt) ||
    JSON.stringify(contextFilesList) !== JSON.stringify(topic.contextFiles || []) ||
    provider !== (topic.provider ?? null) ||
    model !== (topic.model ?? null) ||
    topicsRouting !== (topic.topicsRouting ?? null) ||
    autonomy !== (topic.autonomyLevel ?? null)
  ));

  const handleClose = async () => {
    if (isDirty && !await confirm({ title: tr('topic.unsaved.title'), body: tr('topic.unsaved.body'), confirmLabel: tr('topic.unsaved.confirm') })) {
      return;
    }
    dropPrompt();
    onClose();
  };

  const handleSave = async () => {
    // updateTopic swallows request errors and resolves null rather than
    // throwing, so an unguarded await always looked like a successful save.
    const result = await onUpdate(topic.id, buildTopicSettingsUpdate(topic, {
      name: topicName,
      color: topicColor,
      projectPath,
      systemPrompt,
      promptLoaded,
      contextFiles: contextFilesList,
      provider,
      model,
      topicsRouting,
      muted,
      autonomy,
    }));
    if (!result) {
      toast.error('Failed to save settings');
      return;
    }
    // The prompt's baseline is `loadedPrompt`, not the topic prop: the list
    // shape the prop comes from never carries the text, so nothing upstream
    // refreshes it after a save. Without this line the form stayed dirty -
    // Save enabled, "unsaved changes" on close - right after saving.
    if (promptLoaded) { setLoadedPrompt(systemPrompt); dropPrompt(systemPrompt); }
    setSaved(true);
    setTimeout(() => setSaved(false), 2000);
  };

  const handleUnlinkProject = async () => {
    if (isGlobalOrchestrator) return;
    const previousProjectPath = projectPath;
    setProjectPath('');
    const result = await onUpdate(topic.id, { projectPath: '' });
    if (!result) {
      // Roll back the optimistic clear — the server still has the old
      // projectPath, so leaving the field blank would be a phantom unlink.
      setProjectPath(previousProjectPath);
      toast.error('Failed to unlink project');
      return;
    }
    setSaved(true);
    setTimeout(() => setSaved(false), 2000);
  };

  // Common project paths suggestions
  const commonPaths = [
    '~/Projects/',
    '~/Sites/',
    '~/Developer/',
    '~/Code/',
  ];

  const dialogRef = useRef<HTMLDivElement>(null);

  // Escape chiude (passando da handleClose, così la guardia sulle modifiche non
  // salvate scatta lo stesso), il Tab resta dentro, il focus torna da dove è
  // partito: hooks/useModalDialog. L'Escape scritto a mano stava su `document`
  // e in bolla — con un dialogo annidato rispondevano tutti e due.
  useModalDialog({ open: isOpen, onClose: handleClose, panelRef: dialogRef });
  // Closing unmounts the dialog at once; the veil and the card fade out as an
  // inert copy (lib/exitGhost, MOTION-04), like settings and the palette.
  const overlayRef = useRef<HTMLDivElement>(null);
  useExitGhost(overlayRef, isOpen, 'modal');

  if (!isOpen) return null;

  // Portale su <body>. Questo modale è montato DENTRO una pane (ChatPanel,
  // ProjectWindow, StandaloneChatGroup) e un `position: fixed` si àncora al
  // viewport solo finché nessun antenato è un containing block. Da quando il
  // guscio delle pane ha `contain: layout` — che serve a impedire che una riga
  // sporca di terminale faccia rilayoutare l'intero albero — quell'antenato
  // esiste, e senza portale il modale resterebbe imprigionato nella pane invece
  // di coprire la finestra. Vedi PaneKeepAlive.
  return createPortal(
    <div ref={overlayRef} className="fixed inset-0 z-50 flex items-center justify-center" onClick={handleClose} role="dialog" aria-modal="true" aria-label={`${topic.name} Settings`}>
      <div className={`absolute ${MODAL_BACKDROP}`} />
      <div
        ref={dialogRef}
        tabIndex={-1}
        className={`relative w-full max-w-xl mx-4 max-h-[90vh] sm:max-h-[80vh] flex flex-col focus:outline-none ${MODAL_PANEL}`}
        onClick={e => e.stopPropagation()}
      >
        {/* Header */}
        <div className="flex items-center justify-between px-5 py-4 border-b border-app-border">
          <div className="flex items-center gap-2">
            <h2 className="text-title font-semibold text-app-text">{topic.name} Settings</h2>
            {isGlobalOrchestrator && (
              <span className="rounded bg-primary/10 px-1.5 py-0.5 text-mini font-medium text-primary">
                {tr('topic.orchestrator.badge')}
              </span>
            )}
          </div>
          <div className="flex items-center gap-1">
            {/* Condividere una CHAT, con lo stesso controllo con cui si condivide
                una scheda (`TaskDetail`) — non una seconda interfaccia che dice
                la stessa cosa in un altro modo. Il modello sotto è una tabella
                `grants` sola, generica sul tipo di risorsa: due pannelli diversi
                sarebbero esattamente la divergenza che quel modello esiste per
                evitare. La regola «non sulle bozze» sta dentro
                `TopicShareAction`, sopra. */}
            <TopicShareAction topicId={topic.id} />
            <button onClick={handleClose} className="w-7 h-7 flex items-center justify-center rounded hover:bg-black/5 dark:hover:bg-white/5 text-app-text-tertiary hover:text-app-text transition-colors" aria-label="Close settings">
              <X size={14} />
            </button>
          </div>
        </div>

        {/* Body */}
        <div className="flex-1 overflow-y-auto p-5 space-y-6">
          {/* Name */}
          <div>
            <label className="block text-prose font-medium text-app-text mb-2">
              Name
            </label>
            <input /* draft-exempt: a short name, retyped in seconds */
              type="text"
              value={topicName}
              onChange={e => setTopicName(e.target.value)}
              className="w-full px-3 py-2 border border-app-border-light rounded-lg text-prose bg-surface dark:bg-elevated text-app-text focus:outline-none focus:ring-2 focus:ring-primary transition-colors"
            />
          </div>

          {/* Color */}
          <div>
            <label className="block text-prose font-medium text-app-text mb-2">
              {tr('topic.settings.color')}
            </label>
            {/* «NO COLOUR» IS A STATE OF ITS OWN, not a value of the picker.
                A native colour input cannot be empty: given '' it shows
                #000000, and confirming the panel untouched then saved black.
                With no choice the input holds a neutral placeholder under a
                dashed swatch and saves nothing until a colour is picked. A
                pick that equals one of the code's defaults is stored so that
                it still reads as chosen (`storableTopicColor`). */}
            <div className="flex items-center gap-2">
              <span className="relative w-8 h-8 shrink-0">
                <input
                  type="color"
                  data-testid="topic-color-input"
                  aria-label={tr('ctx.pickColour')}
                  value={chosenColor ? fullHex(chosenColor.value) : NO_COLOR_PLACEHOLDER}
                  onChange={e => setTopicColor(storableTopicColor(e.target.value))}
                  className={`block w-8 h-8 rounded border border-app-border-light cursor-pointer ${chosenColor ? '' : 'opacity-0'}`}
                />
                {!chosenColor && (
                  <span
                    aria-hidden="true"
                    data-testid="topic-color-none"
                    className="pointer-events-none absolute inset-0 rounded border border-dashed border-app-text-tertiary"
                  />
                )}
              </span>
              <span data-testid="topic-color-value" className="text-compact text-app-text-muted">
                {chosenColor ? chosenColor.value : tr('ctx.clearColour')}
              </span>
              {chosenColor && (
                <button
                  type="button"
                  onClick={() => setTopicColor('')}
                  className="ml-auto text-compact px-2 py-1 rounded text-app-text-secondary hover:bg-app-hover transition-colors"
                >
                  {tr('ctx.clearColour')}
                </button>
              )}
            </div>
          </div>

          {isGlobalOrchestrator && (
            <div
              data-testid="global-orchestrator-settings-lock"
              className="rounded-lg border border-primary/20 bg-primary/5 px-4 py-3"
            >
              <div className="flex items-center gap-1.5 text-compact font-medium text-app-text">
                <ShieldCheck size={14} className="text-primary" />
                {tr('topic.orchestrator.lockTitle')}
              </div>
              <p className="mt-1 text-compact leading-relaxed text-app-text-secondary">
                {tr('topic.orchestrator.lockBody')}
              </p>
              <p className="mt-1 text-mini text-app-text-muted">
                {tr('topic.orchestrator.voiceExternal')}
              </p>
            </div>
          )}

          {/* Mute notifications (per-topic — migration 073) */}
          <div>
            <label className="block text-prose font-medium text-app-text mb-2">
              <span className="flex items-center gap-1.5">
                <BellOff size={14} />
                Notifications
              </span>
            </label>
            <button
              type="button"
              role="switch"
              aria-checked={muted}
              onClick={() => setMuted(v => !v)}
              className="w-full flex items-center justify-between gap-3 px-3 py-2 border border-app-border-light rounded-lg bg-surface dark:bg-elevated text-left hover:bg-black/5 dark:hover:bg-white/5 transition-colors"
            >
              <span className="text-compact text-app-text-muted">
                {muted
                  ? 'Muted: no banner and no sound at the end of a turn (it still counts in the badge).'
                  : 'On: banner and sound when an agent finishes in this topic.'}
              </span>
              <SwitchTrack checked={muted} />
            </button>
          </div>

          {!isGlobalOrchestrator && <>
          {/* Link Project */}
          <div>
            <label className="block text-prose font-medium text-app-text mb-2">
              <span className="flex items-center gap-1.5">
                <FolderOpen size={14} />
                Link Project
              </span>
            </label>
            <p className="text-mini text-app-text-muted mb-2">
              Link a local project directory to enable file explorer and git integration.
            </p>
            <div className="flex gap-2">
              <input /* draft-exempt: a path or address, not a sentence */
                type="text"
                value={projectPath}
                onChange={e => setProjectPath(e.target.value)}
                placeholder="/Users/you/projects/my-project"
                className="flex-1 px-3 py-2 border border-app-border-light rounded-lg text-prose bg-surface dark:bg-elevated text-app-text placeholder-app-placeholder focus:outline-none focus:ring-2 focus:ring-primary transition-colors"
              />
              {projectPath && (
                <button
                  onClick={handleUnlinkProject}
                  className="px-3 py-2 text-prose text-red-600 hover:bg-red-600/10 rounded-lg border border-red-600/30 transition-colors"
                >
                  Unlink
                </button>
              )}
            </div>
            {/* Quick path suggestions */}
            <div className="flex flex-wrap gap-1 mt-2">
              {commonPaths.map(p => (
                <button
                  key={p}
                  onClick={() => setProjectPath(p)}
                  className="text-mini px-2 py-0.5 rounded-full bg-app-hover text-app-text-muted hover:bg-primary/10 hover:text-primary transition-colors"
                >
                  {p}
                </button>
              ))}
            </div>
          </div>

          {/* Livello di autonomia — esisteva nel modello dati e non era collegato
              a niente: OGNI chat partiva comunque senza chiedere nulla. Ora
              decide la modalità di permessi della CLI, e ogni voce dice cosa FA
              invece del suo nome. Responsive: in colonna sotto i 640px, dove tre
              bottoni affiancati diventerebbero illeggibili. */}
          <div>
            <label className="block text-prose font-medium text-app-text mb-2">
              <span className="flex items-center gap-1.5">
                <ShieldCheck size={14} />
                Autonomy
              </span>
            </label>
            <p className="text-mini text-app-text-muted mb-2">
              How much this chat may do on its own before stopping to ask you something.
              {!autonomy && ' You have not chosen yet: for now it does everything without asking.'}
            </p>
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-1.5" role="radiogroup" aria-label="Autonomy level">
              {AUTONOMY_CHOICES.map((c) => {
                // Nessun livello scelto ⇒ nessuno evidenziato. Illuminare «Fa
                // tutto» sarebbe mentire due volte: dice che qualcuno ha scelto,
                // e sceglie il più potente al posto suo. (Il comportamento a
                // runtime resta quello, ed è scritto nella riga sotto.)
                const active = autonomy === c.value;
                return (
                  <button
                    key={c.value}
                    type="button"
                    role="radio"
                    aria-checked={active}
                    data-testid={`autonomy-${c.value}`}
                    onClick={() => setAutonomy(c.value)}
                    className={`text-left px-3 py-2 rounded-lg border transition-colors ${
                      active
                        ? 'border-primary/50 bg-primary/10 text-app-text'
                        : 'border-app-border-light bg-app-hover/40 text-app-text-muted hover:text-app-text'
                    }`}
                  >
                    <span className="block text-compact font-medium">{c.label}</span>
                    <span className="block text-mini leading-snug mt-0.5">{c.blurb}</span>
                  </button>
                );
              })}
            </div>
          </div>

          {/* Phase A · TOPIC-WT-03: Worktree (read-only) */}
          {worktree && (
            <div>
              <label className="block text-prose font-medium text-app-text mb-2">
                <span className="flex items-center gap-1.5">
                  <GitBranch size={14} />
                  Worktree
                </span>
              </label>
              <p className="text-mini text-app-text-muted mb-2">
                Topic operations run inside this worktree's isolated branch. To unbind the topic, delete the worktree from the workspace view (the topic falls back to the project path automatically).
              </p>
              <dl className="text-compact grid grid-cols-[7rem_1fr] gap-y-1 px-3 py-2 rounded-lg border border-app-border-light bg-app-hover/40">
                <dt className="text-app-text-muted">Name</dt>
                <dd className="text-app-text font-medium">{worktree.name}</dd>
                {worktree.branchName && (
                  <>
                    <dt className="text-app-text-muted">Branch</dt>
                    <dd className="text-app-text font-mono text-mini">{worktree.branchName}</dd>
                  </>
                )}
                {worktree.baseRef && (
                  <>
                    <dt className="text-app-text-muted">Base ref</dt>
                    <dd className="text-app-text font-mono text-mini">{worktree.baseRef}</dd>
                  </>
                )}
                <dt className="text-app-text-muted">Path</dt>
                <dd className="text-app-text font-mono text-mini break-all">{worktree.absPath}</dd>
                <dt className="text-app-text-muted">Status</dt>
                <dd>
                  <span className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-mini font-medium ${
                    worktree.status === 'ready' ? 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-400' :
                    worktree.status === 'pending' ? 'bg-amber-500/15 text-amber-700 dark:text-amber-400' :
                    'bg-red-500/15 text-red-700 dark:text-red-400'
                  }`}>
                    {worktree.status}
                  </span>
                </dd>
              </dl>
            </div>
          )}

          {/* System Prompt */}
          <div>
            <label className="block text-prose font-medium text-app-text mb-2">
              System Prompt
            </label>
            <p className="text-mini text-app-text-muted mb-2">
              Custom instructions sent at the start of every conversation in this topic.
            </p>
            <textarea
              value={systemPrompt}
              onChange={e => setSystemPrompt(e.target.value)}
              placeholder="Enter a system prompt for this topic..."
              rows={4}
              readOnly={!promptLoaded}
              className="w-full px-3 py-2 border border-app-border-light rounded-lg text-prose bg-surface dark:bg-elevated text-app-text placeholder-app-placeholder focus:outline-none focus:ring-2 focus:ring-primary transition-colors resize-y"
              aria-label="System prompt"
            />
          </div>

          {/* Context Files */}
          <div>
            <label className="block text-prose font-medium text-app-text mb-2">
              Context Files
            </label>
            <p className="text-mini text-app-text-muted mb-2">
              File paths included as context in every conversation.
            </p>
            {contextFilesList.length > 0 && (
              <ul className="space-y-1 mb-2" aria-label="Context files list">
                {contextFilesList.map((file, i) => (
                  <li key={i} className="flex items-center gap-2 text-compact text-app-text-secondary bg-app-hover rounded px-2 py-1">
                    <span className="flex-1 truncate">{file}</span>
                    <button
                      onClick={() => setContextFilesList(prev => prev.filter((_, idx) => idx !== i))}
                      className="text-app-text-tertiary hover:text-red-500 transition-colors"
                      aria-label={`Remove ${file}`}
                    >
                      <X size={12} />
                    </button>
                  </li>
                ))}
              </ul>
            )}
            <div className="flex gap-2">
              <input /* draft-exempt: a path or address, not a sentence */
                type="text"
                value={newContextFile}
                onChange={e => setNewContextFile(e.target.value)}
                onKeyDown={e => {
                  if (e.key === 'Enter' && newContextFile.trim()) {
                    setContextFilesList(prev => [...prev, newContextFile.trim()]);
                    setNewContextFile('');
                  }
                }}
                placeholder="/path/to/file.md"
                className="flex-1 px-3 py-2 border border-app-border-light rounded-lg text-prose bg-surface dark:bg-elevated text-app-text placeholder-app-placeholder focus:outline-none focus:ring-2 focus:ring-primary transition-colors"
                aria-label="Add context file"
              />
              <button
                onClick={() => {
                  if (newContextFile.trim()) {
                    setContextFilesList(prev => [...prev, newContextFile.trim()]);
                    setNewContextFile('');
                  }
                }}
                disabled={!newContextFile.trim()}
                className="px-3 py-2 text-prose bg-primary text-white rounded-lg hover:bg-primary-hover transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
              >
                Add
              </button>
            </div>
          </div>

          {/* Il selettore "Autonomy Level" stava qui, e MENTIVA.
              Mostrava "Ask — Approve each action" selezionato su ogni topic (è
              il default di schema: tutti i 461 nel DB reale) mentre lo spawn
              usava `bypassPermissions`, cioè nessuna approvazione. Un controllo
              che appare impostato e non fa niente è peggio di un controllo
              assente: chi lo legge crede che l'agente chieda.

              NON è un cablaggio dimenticato, è un pezzo che manca. I livelli
              dovrebbero mappare sui `--permission-mode` della CLI, ma tutti
              quelli che CHIEDONO (`manual`, e `acceptEdits` per tutto ciò che
              non è una modifica di file) inoltrano la richiesta su un canale di
              controllo che Topics non gestisce: `can_use_tool` non compare da
              nessuna parte nel server. Collegarli oggi significherebbe far
              bloccare il turno finché non scatta il watchdog — una trappola, non
              una funzione.

              La colonna `topics.autonomy_level`, la `PATCH` che la scrive e il
              tipo restano intatti: i dati non si buttano per una UI. Cosa serve
              per riaccenderlo sta in
              openspec/changes/autonomy-level-needs-permission-channel/. */}

          {/* Provider e modello (MSEL-01, MSEL-10): lo stesso selettore del
              composer, nella variante `full`, al posto della tendina col solo
              provider. */}
          <div>
            <label className="block text-prose font-medium text-app-text mb-2">
              {tr('topic.settings.model')}
            </label>
            <p className="text-mini text-app-text-muted mb-2">
              {tr('topic.settings.modelHint')}
            </p>
            <button
              ref={modelButtonRef}
              type="button"
              aria-haspopup="dialog"
              aria-expanded={modelOpen}
              data-testid="topic-settings-model"
              onClick={() => setModelOpen((open) => !open)}
              className="flex w-full items-center gap-2 rounded-lg border border-app-border bg-app-inset px-3 py-2 coarse:min-h-11 text-left text-prose text-app-text hover:bg-app-hover"
            >
              {viaTopics && (
                <Route className="h-3.5 w-3.5 shrink-0 text-primary" aria-label={tr('ai.selector.route.topics')} />
              )}
              <span className="min-w-0 flex-1 truncate">
                {triggerLine(modelTriggerText({ provider, model }, { snapshot, tr, surface: 'chat', viaTopics, automaticWho: defaultLabel }))}
              </span>
              <ChevronDown className="h-3.5 w-3.5 shrink-0 text-app-text-muted" />
            </button>
            <ModelSelector
              open={modelOpen}
              anchorRef={modelButtonRef}
              onClose={() => setModelOpen(false)}
              testId="topic-settings-model-popover"
              ariaLabel={tr('topic.settings.model')}
              scope="chat"
              variant="full"
              value={{ provider, model }}
              routingTarget={chatRouteTarget(topicsRouting, provider && model ? { provider, model } : null, provider ?? undefined, snapshot, provider ? null : model)}
              onSelect={(next) => { setProvider(next.provider); setModel(next.model); }}
              automatic={{ who: defaultLabel, hint: tr('ai.selector.auto.usesDefault', { name: defaultLabel }) }}
              topicsRouting={{ enabled: effectiveTopicsRouting(topicsRouting, null, 'chat'), onToggle: setTopicsRouting }}
            />
          </div>

          {/* Note about Context Inspector */}
          <div className="rounded-lg bg-primary/5 border border-primary/10 px-4 py-3">
            <p className="text-compact text-app-text-secondary">
              Memory and advanced context settings are also available in the <strong className="text-app-text">Context Inspector</strong> panel. Click the <span className="inline-flex items-center gap-0.5 px-1 py-0.5 bg-primary/10 rounded text-primary text-mini font-medium">Layers</span> button in the header to open it.
            </p>
          </div>
          </>}
        </div>

        {/* Footer */}
        <div className="flex items-center justify-end gap-3 px-5 py-3 border-t border-app-border">
          {saved && (
            <span className="text-emerald-500 text-prose mr-auto">Saved</span>
          )}
          <button
            onClick={handleClose}
            className="px-4 py-2 text-prose text-app-text-secondary hover:bg-app-hover rounded-lg transition-colors"
          >
            Cancel
          </button>
          <button
            onClick={handleSave}
            disabled={!isDirty}
            className="px-4 py-2 text-prose bg-primary text-white rounded-lg hover:bg-primary-hover transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
          >
            Save
          </button>
        </div>
      </div>
    </div>,
    document.body,
  );
}
