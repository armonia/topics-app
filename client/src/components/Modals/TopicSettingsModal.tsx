import '../../lib/i18n-modals-words';
import { useState, useEffect, useRef, type KeyboardEvent } from 'react';
import { ChevronDown, Route } from 'lucide-react';

import { X, FolderOpen, GitBranch, BellOff, ShieldCheck } from 'lucide-react';
import type { Topic, UpdateTopicRequest, Worktree, AutonomyLevel } from '../../types';
import { ShareControl } from '../Share/ShareControl';
import { buildTabLinkForTarget } from '../../lib/tabLink';
import { ModelSelector } from '../Shared/ModelSelector/ModelSelector';
import { useProvidersSnapshot } from '../../hooks/useProvidersSnapshot';
import { modelTriggerText, triggerLine } from '../../lib/modelLabel';
import { chatRouteTarget, chatTopicsRoute } from '../../lib/topicsRoutingGate';
import { effectiveTopicsRouting } from '../../../../shared/task-coding-models';
import { Dialog, DialogButton } from '../Shared/Dialog';
import { topicsApi, worktreesApi } from '../../lib/api';
import { useToast } from '../Shared/Toast';
import { useT } from '../../hooks/useT';
import { PERMISSION_POLICY_CHOICES, policyBlurbKey, policyLabelKey } from '../../lib/permissionPolicy';
import type { PermissionPolicy } from '../../../../shared/types';
import { SwitchTrack } from '../Shared/Switch';
import { noteGivenName } from '../../state/inlineRename';
import { storableTopicColor, topicColorInks } from '../../lib/topicColor';
import { fromHex, toHex } from '../../lib/iconTint';
import { useTextDraft } from '../../hooks/useTextDraft';
import { DraftConflict } from '../Shared/DraftConflict';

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
    /** The topic's own permission policy; `null` = follows the default. Sent only when it changed. */
    permissionPolicy?: PermissionPolicy | null;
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
    // Only when it changed: the server mirrors the level into the policy, so an
    // unchanged level echoed back would pin a topic that follows the default.
    ...(values.autonomy && values.autonomy !== (topic.autonomyLevel ?? null) ? { autonomyLevel: values.autonomy } : {}),
    ...(values.permissionPolicy !== undefined && values.permissionPolicy !== (topic.permissionPolicy ?? null) ? { permissionPolicy: values.permissionPolicy } : {}),
    ...(values.promptLoaded ? { systemPrompt: values.systemPrompt } : {}),
    contextFiles: values.contextFiles,
    provider: values.provider,
    ...(values.model !== undefined && values.model !== (topic.model ?? null) ? { model: values.model } : {}),
    ...(values.topicsRouting !== undefined && values.topicsRouting !== (topic.topicsRouting ?? null) ? { topicsRouting: values.topicsRouting } : {}),
  };
}

/** The arrows walk a group of choices and choose, as on a native radio. */
function arrowsInGroup(e: KeyboardEvent<HTMLDivElement>) {
  const step = e.key === 'ArrowDown' || e.key === 'ArrowRight' ? 1 : e.key === 'ArrowUp' || e.key === 'ArrowLeft' ? -1 : 0;
  if (!step) return;
  const radios = [...e.currentTarget.querySelectorAll<HTMLElement>('[role="radio"]')];
  const next = radios[(radios.indexOf(e.target as HTMLElement) + step + radios.length) % radios.length];
  e.preventDefault();
  next?.focus();
  next?.click();
}

export function TopicSettingsModal({ topic, isOpen, onClose, onUpdate }: TopicSettingsModalProps) {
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
  const [systemPrompt, setSystemPrompt, clearSystemPrompt, promptConflict] = useTextDraft(`topic:${topic.id}:system-prompt`, loadedPrompt);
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
  const [permissionPolicy, setPermissionPolicy] = useState<PermissionPolicy | null>(topic.permissionPolicy ?? null);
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
    setPermissionPolicy(topic.permissionPolicy ?? null);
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
    autonomy !== (topic.autonomyLevel ?? null) ||
    permissionPolicy !== (topic.permissionPolicy ?? null)
  ));

  const handleSave = async () => {
    // updateTopic swallows request errors and resolves null rather than
    // throwing, so an unguarded await always looked like a successful save.
    if (topicName !== topic.name) noteGivenName(topicName);
    const result = await onUpdate(topic.id, buildTopicSettingsUpdate(topic, {
      name: topicName,
      color: topicColor,
      projectPath,
      systemPrompt,
      promptLoaded: promptLoaded && !promptConflict,
      contextFiles: contextFilesList,
      provider,
      model,
      topicsRouting,
      muted,
      autonomy,
      permissionPolicy,
    }));
    if (!result) {
      toast.error(tr('dialogs.chat.saveFailed'));
      return;
    }
    // The prompt's baseline is `loadedPrompt`, not the topic prop: the list
    // shape the prop comes from never carries the text, so nothing upstream
    // refreshes it after a save. Without this line the form stayed dirty -
    // Save enabled, "unsaved changes" on close - right after saving.
    if (promptLoaded && !promptConflict) { clearSystemPrompt(systemPrompt); setLoadedPrompt(systemPrompt); }
    // The server derives the legacy level from the policy (and the policy from the
    // level): take both back, or the form stays dirty against the saved topic.
    setAutonomy(result.autonomyLevel ?? null);
    setPermissionPolicy(result.permissionPolicy ?? null);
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
      toast.error(tr('dialogs.chat.unlinkFailed'));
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

  if (!isOpen) return null;

  return (
    <Dialog
      title={tr('dialogs.chat.title', { name: topic.name })}
      titleExtra={isGlobalOrchestrator && (
        <span className="shrink-0 rounded bg-primary/10 px-1.5 py-0.5 text-mini font-medium text-primary">
          {tr('topic.orchestrator.badge')}
        </span>
      )}
      // The same control a task is shared with; the «not on drafts» rule is in
      // `TopicShareAction`, above.
      headerActions={<TopicShareAction topicId={topic.id} />}
      onClose={onClose}
      unsaved={isDirty}
      testId="chat-settings-dialog"
      footer={(close) => (
        <>
          {saved && <span className="mr-auto text-prose text-emerald-500">{tr('dialogs.chat.saved')}</span>}
          <DialogButton onClick={close}>{tr('common.cancel')}</DialogButton>
          <DialogButton tone="primary" onClick={() => { void handleSave(); }} disabled={!isDirty}>{tr('common.save')}</DialogButton>
        </>
      )}
    >
        <div className="space-y-6">
          {/* Name */}
          <div>
            <label className="block text-prose font-medium text-app-text mb-2">
              {tr('dialogs.chat.name')}
            </label>
            <input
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
                {tr('dialogs.chat.notifications')}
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
                  ? tr('dialogs.chat.muted')
                  : tr('dialogs.chat.unmuted')}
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
                {tr('dialogs.chat.project')}
              </span>
            </label>
            <p className="text-mini text-app-text-muted mb-2">
              {tr('dialogs.chat.projectHint')}
            </p>
            <div className="flex gap-2">
              <input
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
                  {tr('dialogs.chat.unlink')}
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

          {/* Permission policy of this chat: null follows the project, then the global default. */}
          <div>
            <label className="block text-prose font-medium text-app-text mb-2">
              <span className="flex items-center gap-1.5">
                <ShieldCheck size={14} />
                {tr('permissionPolicy.topic.title')}
              </span>
            </label>
            <p className="text-mini text-app-text-muted mb-2">{tr('permissionPolicy.topic.blurb')}</p>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-1.5" role="radiogroup" aria-label={tr('permissionPolicy.topic.title')} onKeyDown={arrowsInGroup}>
              {([null, ...PERMISSION_POLICY_CHOICES] as (PermissionPolicy | null)[]).map((c) => {
                const active = permissionPolicy === c;
                return (
                  <button
                    key={c ?? 'follow'}
                    type="button"
                    role="radio"
                    aria-checked={active}
                    tabIndex={active ? 0 : -1}
                    data-testid={`permission-policy-${c ?? 'follow'}`}
                    onClick={() => setPermissionPolicy(c)}
                    className={`text-left px-3 py-2 rounded-lg border transition-colors ${
                      active
                        ? 'border-primary/50 bg-primary/10 text-app-text'
                        : 'border-app-border-light bg-app-hover/40 text-app-text-muted hover:text-app-text'
                    }`}
                  >
                    <span className="block text-compact font-medium">{c ? tr(policyLabelKey(c)) : tr('permissionPolicy.follow')}</span>
                    <span className="block text-mini leading-snug mt-0.5">{c ? tr(policyBlurbKey(c)) : tr('permissionPolicy.followBlurb')}</span>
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
                {tr('dialogs.chat.worktreeHint')}
              </p>
              <dl className="text-compact grid grid-cols-[7rem_1fr] gap-y-1 px-3 py-2 rounded-lg border border-app-border-light bg-app-hover/40">
                <dt className="text-app-text-muted">{tr('dialogs.chat.name')}</dt>
                <dd className="text-app-text font-medium">{worktree.name}</dd>
                {worktree.branchName && (
                  <>
                    <dt className="text-app-text-muted">{tr('dialogs.chat.worktreeBranch')}</dt>
                    <dd className="text-app-text font-mono text-mini">{worktree.branchName}</dd>
                  </>
                )}
                {worktree.baseRef && (
                  <>
                    <dt className="text-app-text-muted">{tr('dialogs.chat.worktreeBase')}</dt>
                    <dd className="text-app-text font-mono text-mini">{worktree.baseRef}</dd>
                  </>
                )}
                <dt className="text-app-text-muted">{tr('dialogs.chat.worktreePath')}</dt>
                <dd className="text-app-text font-mono text-mini break-all">{worktree.absPath}</dd>
                <dt className="text-app-text-muted">{tr('dialogs.chat.worktreeStatus')}</dt>
                <dd>
                  <span className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-mini font-medium ${
                    worktree.status === 'ready' ? 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-400' :
                    worktree.status === 'pending' ? 'bg-amber-500/15 text-amber-700 dark:text-amber-400' :
                    'bg-red-500/15 text-red-700 dark:text-red-400'
                  }`}>
                    {tr(`dialogs.chat.worktreeStatus.${worktree.status}`)}
                  </span>
                </dd>
              </dl>
            </div>
          )}

          {/* System Prompt */}
          <div>
            <label className="block text-prose font-medium text-app-text mb-2">
              {tr('dialogs.chat.prompt')}
            </label>
            <p className="text-mini text-app-text-muted mb-2">
              {tr('dialogs.chat.promptHint')}
            </p>
            {promptLoaded && <DraftConflict conflict={promptConflict} />}
            <textarea
              value={systemPrompt}
              onChange={e => setSystemPrompt(e.target.value)}
              placeholder={tr('dialogs.chat.promptPlaceholder')}
              rows={4}
              readOnly={!promptLoaded}
              className="w-full px-3 py-2 border border-app-border-light rounded-lg text-prose bg-surface dark:bg-elevated text-app-text placeholder-app-placeholder focus:outline-none focus:ring-2 focus:ring-primary transition-colors resize-y"
              aria-label={tr('dialogs.chat.prompt')}
            />
          </div>

          {/* Context Files */}
          <div>
            <label className="block text-prose font-medium text-app-text mb-2">
              {tr('dialogs.chat.files')}
            </label>
            <p className="text-mini text-app-text-muted mb-2">
              {tr('dialogs.chat.filesHint')}
            </p>
            {contextFilesList.length > 0 && (
              <ul className="space-y-1 mb-2" aria-label={tr('dialogs.chat.files')}>
                {contextFilesList.map((file, i) => (
                  <li key={i} className="flex items-center gap-2 text-compact text-app-text-secondary bg-app-hover rounded px-2 py-1">
                    <span className="flex-1 truncate">{file}</span>
                    <button
                      onClick={() => setContextFilesList(prev => prev.filter((_, idx) => idx !== i))}
                      className="text-app-text-tertiary hover:text-red-500 transition-colors"
                      aria-label={tr('dialogs.chat.filesRemove', { file })}
                    >
                      <X size={12} />
                    </button>
                  </li>
                ))}
              </ul>
            )}
            <div className="flex gap-2">
              <input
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
                aria-label={tr('dialogs.chat.filesAdd')}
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
                {tr('dialogs.chat.add')}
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
              {tr('dialogs.chat.inspectorNote')}
            </p>
          </div>
          </>}
        </div>

    </Dialog>
  );
}
