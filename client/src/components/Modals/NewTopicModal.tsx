import '../../lib/i18n-modals-words';
import { useState, useEffect, useRef } from 'react';
import { AlertCircle } from 'lucide-react';
import type { CreateTopicRequest, TopicTemplate, Topic, Project, Worktree, WSMessage } from '../../types';
import { TopicIcon, DEFAULT_TOPIC_ICON } from '@/lib/topicIcons';
import { useT } from '../../hooks/useT';
import { projectsApi, worktreesApi } from '../../lib/api';
import { useWorktrees } from '../../hooks/useWorktrees';
import { Dialog, DialogButton } from '../Shared/Dialog';
import { Select } from '../Shared/Select';
import { Spinner } from '../Shared/Spinner';
import { useTextDraft } from '../../hooks/useTextDraft';

/** `name` and `descriptionKey` are catalogue keys; the prompt is what the model reads. */
const TEMPLATES: TopicTemplate[] = [
  {
    name: 'dialogs.newChat.template.review',
    icon: 'Search',
    color: '#7c3aed',
    systemPrompt: 'You are an expert code reviewer. Focus on code quality, best practices, potential bugs, performance issues, and security concerns. Provide specific, actionable feedback.',
    descriptionKey: 'dialogs.newChat.template.reviewHint',
  },
  {
    name: 'dialogs.newChat.template.brainstorm',
    icon: 'Lightbulb',
    color: '#eab308',
    systemPrompt: 'You are a creative brainstorming partner. Help generate ideas, explore possibilities, and think outside the box. Build on ideas and suggest creative combinations.',
    descriptionKey: 'dialogs.newChat.template.brainstormHint',
  },
  {
    name: 'dialogs.newChat.template.debug',
    icon: 'Bug',
    color: '#dc2626',
    systemPrompt: 'You are a debugging expert. Help identify root causes, suggest debugging strategies, and provide solutions. Ask clarifying questions when needed to narrow down the issue.',
    descriptionKey: 'dialogs.newChat.template.debugHint',
  },
  {
    name: 'dialogs.newChat.template.writing',
    icon: 'PenLine',
    color: '#059669',
    systemPrompt: 'You are a writing assistant. Help with drafting, editing, and improving text. Focus on clarity, tone, and structure. Suggest improvements while maintaining the author\'s voice.',
    descriptionKey: 'dialogs.newChat.template.writingHint',
  },
];

/**
 * Phase A · TOPIC-WT-01 — Worktree picker mode.
 *
 *   default       — "Use project path directly" (legacy / backward-compat)
 *   pick-existing — choose a ready worktree from the list
 *   create-new    — request a new worktree, wait for materialise, then bind
 */
type WorktreeMode = 'default' | 'pick-existing' | 'create-new';

interface NewTopicModalProps {
  isOpen: boolean;
  onClose: () => void;
  onCreate: (data: CreateTopicRequest) => Promise<Topic | null>;
  projectPath?: string;
  /**
   * A worktree of `projectPath` to preselect: the dialog opens in
   * `pick-existing` mode with this one chosen. Set by "New topic in this
   * worktree" on a sidebar worktree section; the picker stays the one and
   * only place where the choice can be changed.
   */
  worktreeId?: string;
  /**
   * Pass `useWebSocket().onMessage` for live worktree status updates.
   * Optional — without it the picker still works, but the
   * `pending → ready` flip during create-new requires a manual refresh
   * (currently handled by the hook's polling fallback once added).
   */
  onMessage?: (handler: (msg: WSMessage) => void) => () => void;
}

export function NewTopicModal({ isOpen, onClose, onCreate, projectPath, worktreeId, onMessage }: NewTopicModalProps) {
  const tr = useT();
  const [name, setName] = useState('');
  const [selectedTemplate, setSelectedTemplate] = useState<TopicTemplate | null>(null);
  const [showTemplates, setShowTemplates] = useState(true);
  const inputRef = useRef<HTMLInputElement>(null);
  // False once the modal unmounts — lets the waitForReady poll chain bail
  // instead of firing setTimeout for up to 15s against a dead component.
  const aliveRef = useRef(true);
  useEffect(() => () => { aliveRef.current = false; }, []);

  // ── Phase A: Worktree picker state ──────────────────────────────────────
  const [project, setProject] = useState<Project | null>(null);
  const [wtMode, setWtMode] = useState<WorktreeMode>('default');
  const [pickedWorktreeId, setPickedWorktreeId] = useState<string>('');
  const [newWtMode, setNewWtMode] = useState<'branch' | 'reuse' | 'detached'>('branch');
  const [newWtBaseRef, setNewWtBaseRef] = useState<string>('main');
  const [newWtName, setNewWtName] = useState<string>('');
  const [submitting, setSubmitting] = useState<boolean>(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  // Phase C · TOPIC-IM-01: optional one-shot initial message persisted
  // at create time. The renderer auto-dispatches on first session open.
  const [initialMessage, setInitialMessage, clearInitialMessage] = useTextDraft(`new-topic:${projectPath ?? ''}:message`);

  // The hook keeps the worktree list live via WS; project-scoped when we
  // know the project, no-op when we don't.
  const { ready: readyWorktrees, byId: worktreeById } = useWorktrees({
    projectId: project?.id,
    onMessage,
  });

  useEffect(() => {
    if (isOpen) {
      setName('');
      setSelectedTemplate(null);
      setShowTemplates(true);
      setSubmitError(null);
      setSubmitting(false);
      // Opened from a worktree section: that worktree is already the choice.
      setWtMode(worktreeId ? 'pick-existing' : 'default');
      setPickedWorktreeId(worktreeId ?? '');
      setNewWtMode('branch');
      setNewWtBaseRef('main');
      setNewWtName('');
    }
  }, [isOpen, worktreeId]);

  // Resolve the Project record for the projectPath (if any). When a row
  // exists we surface the worktree picker; otherwise the modal behaves
  // exactly like the pre-Phase-A version.
  useEffect(() => {
    let cancelled = false;
    setProject(null);
    if (!isOpen || !projectPath) return;
    projectsApi
      .byPath(projectPath)
      .then((p) => { if (!cancelled) setProject(p); })
      .catch(() => { /* swallow — picker just stays hidden */ });
    return () => { cancelled = true; };
  }, [isOpen, projectPath]);

  /**
   * Wait for a freshly-created worktree to flip out of `pending`. The
   * hook already folds in the `worktree:updated` envelope; we just poll
   * its derived state up to `timeoutMs`.
   */
  function waitForReady(id: string, timeoutMs = 15_000): Promise<Worktree> {
    return new Promise((resolve, reject) => {
      const start = Date.now();
      const tick = () => {
        if (!aliveRef.current) { reject(new Error('Modal closed')); return; }
        const wt = worktreeById(id);
        if (wt && wt.status === 'ready') { resolve(wt); return; }
        if (wt && wt.status === 'error') { reject(new Error(wt.errorMessage || tr('dialogs.newChat.worktree.failed'))); return; }
        if (Date.now() - start >= timeoutMs) {
          reject(new Error(tr('dialogs.newChat.worktree.timeout')));
          return;
        }
        setTimeout(tick, 200);
      };
      tick();
    });
  }

  const handleCreate = async () => {
    if (submitting) return;
    setSubmitError(null);
    const finalName = name.trim() || (selectedTemplate ? tr(selectedTemplate.name) : 'New Chat');

    let worktreeId: string | undefined;
    try {
      if (project && wtMode === 'pick-existing') {
        if (!pickedWorktreeId) {
          setSubmitError(tr('dialogs.newChat.worktree.pickFirst'));
          return;
        }
        worktreeId = pickedWorktreeId;
      } else if (project && wtMode === 'create-new') {
        setSubmitting(true);
        const baseRef = newWtBaseRef.trim() || 'main';
        const created = await worktreesApi.create({
          project_id: project.id,
          mode: newWtMode,
          base_ref: baseRef,
          name: newWtName.trim() || undefined,
        });
        const ready = await waitForReady(created.id);
        worktreeId = ready.id;
      }
      // wtMode === 'default' → worktreeId stays undefined → legacy behaviour.

      const trimmedInitial = initialMessage.trim();
      const data: CreateTopicRequest = {
        name: finalName,
        icon: selectedTemplate?.icon || DEFAULT_TOPIC_ICON,
        color: selectedTemplate?.color || '#0066ff',
        systemPrompt: selectedTemplate?.systemPrompt,
        projectPath,
        worktreeId,
        initialMessage: trimmedInitial.length > 0 ? trimmedInitial : undefined,
      };
      const topic = await onCreate(data);
      if (topic) { clearInitialMessage(); onClose(); }
    } catch (err) {
      const message = err instanceof Error ? err.message : tr('dialogs.newChat.failed');
      setSubmitError(message);
    } finally {
      setSubmitting(false);
    }
  };

  const handleSelectTemplate = (template: TopicTemplate) => {
    setSelectedTemplate(template);
    if (!name.trim()) setName(tr(template.name));
    setShowTemplates(false);
  };

  if (!isOpen) return null;

  // Written by hand: a name taken from a template is not, and is one press away.
  const written = [name === (selectedTemplate && tr(selectedTemplate.name)) ? '' : name, initialMessage, newWtName, newWtBaseRef === 'main' ? '' : newWtBaseRef]
    .some((text) => text.trim() !== '');
  const showPicker = !!project;
  const hasReadyWorktrees = readyWorktrees.length > 0;

  return (
    <Dialog
      width="ask"
      title={tr('dialogs.newChat.title')}
      onClose={onClose}
      unsaved={written}
      initialFocusRef={inputRef}
      testId="new-chat-dialog"
      footer={(close) => (
        <>
          <DialogButton onClick={close} disabled={submitting}>{tr('common.cancel')}</DialogButton>
          <DialogButton tone="primary" onClick={() => { void handleCreate(); }} disabled={(!name.trim() && !selectedTemplate) || submitting}>
            {submitting && <Spinner size={11} box={13} tone="current" />}
            {tr(submitting && wtMode === 'create-new' ? 'dialogs.newChat.settingUp' : 'dialogs.newChat.create')}
          </DialogButton>
        </>
      )}
    >
        <div className="space-y-4">
          {/* Topic name */}
          <div>
            <label className="block text-prose font-medium text-app-text mb-1.5">
              {tr('dialogs.newChat.name')}
            </label>
            <input
              ref={inputRef}
              type="text"
              value={name}
              onChange={e => setName(e.target.value)}
              onKeyDown={e => {
                if (e.key === 'Enter' && !submitting) handleCreate();
              }}
              placeholder={tr('dialogs.newChat.namePlaceholder')}
              disabled={submitting}
              className="w-full px-3 py-2 border border-app-border-light rounded-lg text-prose bg-surface dark:bg-elevated text-app-text placeholder-app-placeholder focus:outline-none focus:ring-2 focus:ring-primary transition-colors disabled:opacity-60"
            />
          </div>

          {/* Templates */}
          {showTemplates && (
            <div>
              <label className="block text-prose font-medium text-app-text mb-2">
                {tr('dialogs.newChat.orTemplate')}
              </label>
              <div className="grid grid-cols-2 gap-2">
                {TEMPLATES.map(template => (
                  <button
                    key={template.name}
                    onClick={() => handleSelectTemplate(template)}
                    className={`text-left p-3 rounded-lg border transition-colors ${
                      selectedTemplate?.name === template.name
                        ? 'border-primary/50 bg-primary/10'
                        : 'border-app-border-light hover:bg-app-hover'
                    }`}
                  >
                    <div className="flex items-center gap-2 mb-1">
                      <TopicIcon name={template.icon} size={16} color={template.color} />
                      <span className="text-prose font-medium text-app-text">{tr(template.name)}</span>
                    </div>
                    <p className="text-mini text-app-text-muted">{tr(template.descriptionKey)}</p>
                  </button>
                ))}
              </div>
            </div>
          )}

          {/* Selected template info */}
          {selectedTemplate && !showTemplates && (
            <div className="bg-app-hover rounded-lg p-3 border border-app-border-light">
              <div className="flex items-center justify-between mb-1">
                <div className="flex items-center gap-2">
                  <TopicIcon name={selectedTemplate.icon} size={16} color={selectedTemplate.color} />
                  <span className="text-prose font-medium text-app-text">
                    {tr('dialogs.newChat.usingTemplate', { name: tr(selectedTemplate.name) })}
                  </span>
                </div>
                <button
                  onClick={() => { setSelectedTemplate(null); setShowTemplates(true); }}
                  className="text-compact text-primary hover:text-primary-hover"
                >
                  {tr('dialogs.newChat.changeTemplate')}
                </button>
              </div>
              <p className="text-mini text-app-text-muted">{tr(selectedTemplate.descriptionKey)}</p>
            </div>
          )}

          {/* Phase A · Worktree picker (conditional on a known Project) */}
          {showPicker && (
            <div className="border-t border-app-border-light pt-4">
              <label className="block text-prose font-medium text-app-text mb-2">
                {tr('dialogs.newChat.worktree.title')}
              </label>
              <p className="text-mini text-app-text-muted mb-2">
                {tr('dialogs.newChat.worktree.hint')}
              </p>
              <div className="space-y-2">
                <label className="flex items-start gap-2 cursor-pointer">
                  <input
                    type="radio"
                    name="wtMode"
                    value="default"
                    checked={wtMode === 'default'}
                    onChange={() => setWtMode('default')}
                    disabled={submitting}
                    className="mt-0.5"
                  />
                  <span className="text-compact text-app-text">{tr('dialogs.newChat.worktree.direct')}</span>
                </label>
                <label className={`flex items-start gap-2 ${hasReadyWorktrees ? 'cursor-pointer' : 'opacity-50 cursor-not-allowed'}`}>
                  <input
                    type="radio"
                    name="wtMode"
                    value="pick-existing"
                    checked={wtMode === 'pick-existing'}
                    onChange={() => setWtMode('pick-existing')}
                    disabled={submitting || !hasReadyWorktrees}
                    className="mt-0.5"
                  />
                  <span className="text-compact text-app-text">
                    {tr('dialogs.newChat.worktree.existing')}
                    {!hasReadyWorktrees && (
                      <span className="ml-2 text-app-text-muted">{tr('dialogs.newChat.worktree.noneReady')}</span>
                    )}
                  </span>
                </label>
                {wtMode === 'pick-existing' && hasReadyWorktrees && (
                  <Select
                    value={pickedWorktreeId}
                    onChange={setPickedWorktreeId}
                    disabled={submitting}
                    ariaLabel="Worktree"
                    className="w-[calc(100%-1.25rem)] ml-5"
                    options={[
                      { value: '', label: tr('dialogs.newChat.worktree.choose') },
                      ...readyWorktrees.map(wt => ({
                        value: wt.id,
                        label: wt.name,
                        hint: wt.branchName ?? undefined,
                      })),
                    ]}
                  />
                )}
                <label className="flex items-start gap-2 cursor-pointer">
                  <input
                    type="radio"
                    name="wtMode"
                    value="create-new"
                    checked={wtMode === 'create-new'}
                    onChange={() => setWtMode('create-new')}
                    disabled={submitting}
                    className="mt-0.5"
                  />
                  <span className="text-compact text-app-text">{tr('dialogs.newChat.worktree.new')}</span>
                </label>
                {wtMode === 'create-new' && (
                  <div className="ml-5 space-y-2 p-2 rounded-md border border-app-border-light bg-app-hover/40">
                    <div className="flex gap-2">
                      <label className="flex items-center gap-1.5 text-mini text-app-text">
                        <input
                          type="radio"
                          name="newWtMode"
                          checked={newWtMode === 'branch'}
                          onChange={() => setNewWtMode('branch')}
                          disabled={submitting}
                        />
                        {tr('dialogs.newChat.worktree.modeBranch')}
                      </label>
                      <label className="flex items-center gap-1.5 text-mini text-app-text">
                        <input
                          type="radio"
                          name="newWtMode"
                          checked={newWtMode === 'reuse'}
                          onChange={() => setNewWtMode('reuse')}
                          disabled={submitting}
                        />
                        {tr('dialogs.newChat.worktree.modeReuse')}
                      </label>
                      <label className="flex items-center gap-1.5 text-mini text-app-text">
                        <input
                          type="radio"
                          name="newWtMode"
                          checked={newWtMode === 'detached'}
                          onChange={() => setNewWtMode('detached')}
                          disabled={submitting}
                        />
                        {tr('dialogs.newChat.worktree.modeDetached')}
                      </label>
                    </div>
                    <div>
                      <label className="block text-mini text-app-text-muted mb-0.5">
                        {tr(newWtMode === 'branch' ? 'dialogs.newChat.worktree.baseRef' : newWtMode === 'reuse' ? 'dialogs.newChat.worktree.existingBranch' : 'dialogs.newChat.worktree.ref')}
                      </label>
                      <input
                        type="text"
                        value={newWtBaseRef}
                        onChange={e => setNewWtBaseRef(e.target.value)}
                        placeholder="main"
                        disabled={submitting}
                        className="w-full px-2 py-1 text-compact border border-app-border-light rounded-md bg-surface dark:bg-elevated text-app-text focus:outline-none focus:ring-2 focus:ring-primary"
                      />
                    </div>
                    <div>
                      <label className="block text-mini text-app-text-muted mb-0.5">
                        {tr('dialogs.newChat.worktree.name')} <span className="text-app-text-muted">{tr('dialogs.newChat.worktree.nameHint')}</span>
                      </label>
                      <input
                        type="text"
                        value={newWtName}
                        onChange={e => setNewWtName(e.target.value)}
                        placeholder="lyrical-cobra"
                        disabled={submitting}
                        pattern="[a-z][a-z0-9-]*"
                        className="w-full px-2 py-1 text-compact border border-app-border-light rounded-md bg-surface dark:bg-elevated text-app-text focus:outline-none focus:ring-2 focus:ring-primary"
                      />
                    </div>
                  </div>
                )}
              </div>
            </div>
          )}

          {/* Phase C · TOPIC-IM-01: optional one-shot initial message */}
          <div>
            <label className="block text-prose font-medium text-app-text mb-1.5">
              {tr('dialogs.newChat.firstMessage')} <span className="text-app-text-muted font-normal">{tr('dialogs.newChat.optional')}</span>
            </label>
            <p className="text-mini text-app-text-muted mb-2">
              {tr('dialogs.newChat.firstMessageHint')}
            </p>
            <textarea
              value={initialMessage}
              onChange={(e) => setInitialMessage(e.target.value)}
              placeholder={tr('dialogs.newChat.firstMessagePlaceholder')}
              rows={3}
              maxLength={8000}
              disabled={submitting}
              className="w-full px-3 py-2 border border-app-border-light rounded-lg text-prose bg-surface dark:bg-elevated text-app-text placeholder-app-placeholder focus:outline-none focus:ring-2 focus:ring-primary transition-colors resize-y disabled:opacity-60"
            />
          </div>

          {submitError && (
            <div className="flex items-start gap-2 px-3 py-2 rounded-md border border-red-500/40 bg-red-500/10 text-compact text-red-600 dark:text-red-400">
              <AlertCircle size={14} className="mt-0.5 flex-shrink-0" />
              <span>{submitError}</span>
            </div>
          )}
        </div>

    </Dialog>
  );
}
