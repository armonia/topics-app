import { useState, useEffect, useLayoutEffect, useRef, useCallback, useId, useMemo, lazy, Suspense } from 'react';
import { ChatErrorLine } from './ChatErrorLine';
import { useServerUnreachable } from '../../lib/connectionProgress';
import { chatLabel } from '../../lib/chatLabel';
import { isComposingKey } from '../../lib/isComposingKey';
import { answerFromComposer } from '../../hooks/useAnswerKeys';
import { useT } from '../../hooks/useT';
import { createPortal } from 'react-dom';
import { X, Paperclip, MicOff, Volume2, VolumeX, Send, Square, MessageSquare, Phone, PhoneOff, Plus, Download, RotateCw, SquareSlash, Maximize2, Minimize2, Check, Cpu, ShieldCheck, Zap } from 'lucide-react';
import { RowButton } from '../../ui/primitives/Button';
import { policyLabelKey, topicOverridesPolicy } from '../../lib/permissionPolicy';
import { readableAnswers } from '../../../../shared/open-questions';
import { decideComposerAction, offersVoice } from './composerAction';
import type { ComposerFieldHeight } from './useComposerFieldHeight';
import { COMPOSER_CARD, COMPOSER_FIELD_STACKS, COMPOSER_ICON_BUTTON, COMPOSER_ROW_STACKS, COMPOSER_TEXTAREA, ONE_LINE_PLACEHOLDER } from './composerStyles';
import { useCaretInCard } from './useCaretInCard';
import { useVoiceGesture } from './useVoiceGesture';
import { RecordingBar } from './RecordingBar';
import { VoiceButton } from './VoiceButton';
import { offeredSlashCommands } from './slashCommands';
import { engineRow } from './commandMap';
import { ResumePicker } from './ResumePicker';
import { SuggestionMenu } from '../Shared/SuggestionMenu';
import { rememberSlashNames } from '../../state/knownSlashNames';
import { canAnswerWithText, findPendingAsk } from '../../state/pendingAsk';
import { useServerTurnAsked, useTopicBackgroundTasks, useTopicLoading } from '../../state/signals';
import { composerStopsTasks } from '../../state/backgroundWork';
import { turnLooksUnanswered, interruptedTurnOf, turnCauseKey } from './turnError';
import { useServerResume } from '../../hooks/useServerResume';
import type { Topic, ChatMessage, UpdateTopicRequest, WSMessage } from '../../types';
import { ImageThumbnail } from '../MediaBlocks';
import { ZoomableImage } from '../Shared/ImageLightbox';
import { useTextToSpeech, useVoiceCall } from '../../hooks/useSpeech';
import { useDictation } from '../../hooks/useDictation';
import { DictationStrip } from './DictationStrip';
import { useToast } from '../Shared/Toast';
import { MentionMenu, type MentionMenuHandle } from './MentionMenu';
import { MentionChip } from '../Shared/MentionChip';
import { addMention, findMentionQuery, mentionsPresent } from '../../lib/mentionSearch';
import { decodeMentions, MENTION_MAX, mentionKey, mentionToken, plainMentions, mentionsIn, type MentionRef } from '../../../../shared/mention';
import { ContextPills } from './ContextPills';
import { useContextFileTokens } from './useContextFileTokens';
import { basename } from '../../lib/path-utils';
import { errMessage } from '../../lib/errMessage';
import { fixedFrame } from '../../lib/fixedFrame';
import { visibleBottom } from '../../lib/onScreenKeyboard';
import { topicsApi, uploadApi, slashCommandsApi, type CustomSlashCommand } from '../../lib/api';
import { SessionProfilePill, type ProfileSection } from './SessionProfilePill';
import { useProjectIdForPath } from '../../hooks/useProjectIdForPath';
import { modelCommandSuggestions } from '../Shared/ModelSelector/modelCommand';
import { ContextRing } from '../Shared/ContextRing';
import { useContextInspector } from '../../hooks/useContextInspector';
import { useRealContext, formatTokens } from '../../hooks/useRealContext';
import { menuWidthCss, menuWidthPx, POPOVER_PANEL, POPOVER_SHEET, Z_POPOVER, Z_POPOVER_SCRIM } from '@/lib/popoverStyles';
import { useDismissable } from '@/hooks/useDismissable';
import { useExitGhost } from '@/lib/exitGhost';
import { useSheetDrag } from '@/hooks/useSheetDrag';
import { SheetGrabber } from '@/components/Shared/SheetGrabber';
import { chatFocus } from '../../state/chatFocus';
import { Menu } from '../Shared/Menu';
import { Spinner, SpinnerFallback } from '../Shared/Spinner';
import { CHAT_STRIP } from '../../lib/chatStripStyles';
import { ProjectPauseStrip } from '../Shared/ProjectPauseStrip';
import { TurnQueuedStrip } from './TurnQueuedStrip';
import { WeeklyBudgetStrip } from '../Shared/WeeklyBudgetStrip';
import { fastModeUi } from '../../lib/fastMode';
import { useProvidersSnapshot } from '../../hooks/useProvidersSnapshot';
import { shortcut } from '../../lib/shortcutLabel';
import { IDLE as HISTORY_IDLE, historyEntries, onArrow, type PromptHistoryState } from './promptHistory';
import { isMachineRow, lastConversationMessage, lastPersonText, messageToSpeak } from './machineRow';
import { AttachmentStrip } from './AttachmentStrip';
import { attachmentKey } from './attachmentKey';
// The tools row is drawn only while the «+» is open: its words and its read
// load then, not with the composer.
const ComposerToolsRow = lazy(async () => {
  const { ComposerToolsRow: Row } = await import('./ComposerToolsRow');
  return { default: Row };
});
import { HOME_ANCHOR_ATTR, HOME_ANCHOR_FOCUSED_ATTR, openHome } from '../../lib/openHome';
import { SparkLoader } from '../Layout/StreamingIndicator';
import '../../lib/i18n-surface-words';

// Lazily loaded — the inspector pulls in the memory and context hooks; keep it out of
// the composer's initial bundle and only fetch it the first time the popover opens.
const ContextInspector = lazy(() => import('../Context/ContextInspector').then(m => ({ default: m.ContextInspector })));


/** A row of the «/» menu (CMDUI-01). */
interface SlashMenuItem {
  cmd: string;
  description: string;
  group: 'topics' | 'engine' | 'skills';
  /** It makes the model work: a paid turn, said on the row. */
  turn: boolean;
  /** For a control, what it opens. */
  opens?: string;
  /** Picking it inserts `/x ` instead of running it. */
  takesArgs: boolean;
}

// ---- Add Menu (allegati + voce + comandi) ----
//
// Era il menu «⋯» in fondo a destra, e conteneva SOLO i comandi e la voce.
// Adesso è il «+» in testa alla riga, ed è l'unico posto dove si aggiunge
// qualcosa alla conversazione: la graffetta e il microfono stavano fuori come
// due bottoni sciolti, in una riga che ne aveva sette e non diceva più quale
// fosse quello importante. Fuori restano i controlli che si LEGGONO a colpo
// d'occhio (fast mode, contesto, modello, effort, autonomia); qui dentro va
// quello che si fa una volta ogni tanto.
//
// Le AZIONI stanno in cima e i comandi sotto: il «+» lo apri per allegare un
// file, non per leggere l'elenco degli slash.

function AddMenu({
  isCallActive, isListening, isSpeaking, autoTTS,
  voiceCallSupported, sttSupported, uploading,
  dictationBusy, dictationModel,
  toggleCall, toggleListening, stopSpeaking, setAutoTTS,
  onOpenCommands,
  onAttach,
  onExport,
  allowAttachments,
  allowSlashCommands,
  openToolsRef,
  paneFocused,
  profile, fast, policy,
}: {
  isCallActive: boolean; isListening: boolean; isSpeaking: boolean; autoTTS: boolean;
  voiceCallSupported: boolean; sttSupported: boolean; uploading: boolean;
  /** Trascrizione in volo: la dettatura non si riapre finché non è rientrata. */
  dictationBusy: boolean;
  /** «elevenlabs scribe_v2» — chi sta ascoltando, nel tooltip. */
  dictationModel: string | null;
  toggleCall: () => void;
  toggleListening: () => void; stopSpeaking: () => void; setAutoTTS: React.Dispatch<React.SetStateAction<boolean>>;
  /** Opens the «/» menu: the one row that stands for every command (CMDUI-07). */
  onOpenCommands: () => void;
  /** Apre il selettore di file (la vecchia graffetta). */
  onAttach: () => void;
  /** Export the conversation as a Markdown download (absent → row hidden). */
  onExport?: () => void;
  /** The global Kanban coordinator has no per-topic file/context surface. */
  allowAttachments: boolean;
  /** Its tool profile is server-owned, so generic slash shortcuts stay hidden. */
  allowSlashCommands: boolean;
  /** Filled with the door a typed `/mcp` uses: the tools panel, hung from this
   *  «+», handing the focus back on close to `returnFocus` (the composer's field). */
  openToolsRef?: React.MutableRefObject<((returnFocus?: HTMLElement | null) => void) | null>;
  /** This composer's pane is the focused one: a door with no anchor (the palette) opens here. */
  paneFocused: boolean;
  /** The model and effort in use, and the panel that changes them. */
  profile?: { said: string; open: () => void };
  fast?: { on: boolean; toggle: () => void };
  /** Set only when this chat departs from the usual permissions: a click takes it back. */
  policy?: { said: string; reset: () => void };
}) {
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const tr = useT();

  // `/mcp` typed in the composer opens the same panel the «Strumenti» row
  // opens, hung from the same «+» (only where that row exists).
  useEffect(() => {
    if (!openToolsRef) return;
    openToolsRef.current = allowSlashCommands ? (returnFocus) => openHome('tools', triggerRef.current, returnFocus) : null;
    return () => { openToolsRef.current = null; };
  }, [openToolsRef, allowSlashCommands]);

  // The permissions decide whether the agent may touch the files: departing from the usual shows on the «+» itself.
  const anyActive = isCallActive || isListening || isSpeaking || autoTTS || !!policy;
  // `coarse:min-h-11`: a menu row is 44 tall under a finger (it was 30, usability audit 04/10).
  const rowClass = 'w-full px-3 py-1.5 text-left flex items-center gap-2.5 text-compact transition-colors hover:bg-app-hover disabled:opacity-40 disabled:pointer-events-none coarse:min-h-11';

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        onClick={() => setOpen(!open)}
        data-testid="composer-add-menu"
        data-composer-more=""
        data-departs={policy ? '' : undefined}
        {...{
          [HOME_ANCHOR_ATTR]: allowSlashCommands ? 'tools' : undefined,
          [HOME_ANCHOR_FOCUSED_ATTR]: allowSlashCommands && paneFocused ? '' : undefined,
        }}
        className={`${COMPOSER_ICON_BUTTON} flex-shrink-0 flex items-center justify-center rounded-lg transition-all ${
          open || anyActive
            ? 'text-primary bg-primary/10'
            : 'text-app-text-muted hover:text-app-text hover:bg-app-hover'
        }`}
        title={tr('chat.composer.addMenu')}
        // Il nome accessibile NON cambia col glifo: è il nome di questo menu da
        // quando esiste, ed è come lo trovano sia i lettori di schermo sia le
        // spec che ci passano per l'export.
        aria-label={tr('chat.composer.addMenuAria')}
        aria-haspopup="menu"
        aria-expanded={open}
      >
        <Plus size={18} />
      </button>
      {/* Menu primitive: flip-above + clamp + reposition + dismiss inherited.
          `align="left"` perché il trigger adesso è il primo elemento della riga.
          restoreFocus=false preserva il comportamento storico di non riprendersi
          il fuoco alla chiusura. */}
      <Menu open={open} anchorRef={triggerRef} onClose={() => setOpen(false)} align="left" restoreFocus={false}>
        {profile && (
          <RowButton data-testid="composer-model-row" onClick={() => { setOpen(false); requestAnimationFrame(profile.open); }} className={`${rowClass} text-app-text`}>
            <Cpu size={14} />
            <span className="shrink-0">{tr('chat.composer.model')}</span>
            <span data-testid="composer-model-said" className="ml-auto min-w-0 truncate pl-3 text-mini text-app-text-secondary">{profile.said}</span>
          </RowButton>
        )}
        {fast && (
          <RowButton role="menuitemcheckbox" aria-checked={fast.on} data-testid="composer-fast-row" onClick={() => { fast.toggle(); setOpen(false); }} className={`${rowClass} ${fast.on ? 'text-amber-600 dark:text-amber-400' : 'text-app-text'}`}>
            <Zap size={14} fill={fast.on ? 'currentColor' : 'none'} />
            {tr('chat.profile.fast')}
            {fast.on && <Check size={14} className="ml-auto" aria-hidden="true" />}
          </RowButton>
        )}
        {policy && (
          <RowButton data-testid="composer-permission-policy" title={tr('permissionPolicy.composerReset')} onClick={() => { policy.reset(); setOpen(false); }} className={`${rowClass} text-primary`}>
            <ShieldCheck size={14} />
            <span className="min-w-0 truncate">{policy.said}</span>
            <span className="ml-auto shrink-0 pl-3 text-mini text-app-text-secondary">{tr('chat.composer.policyReset')}</span>
          </RowButton>
        )}
        {(profile || fast || policy) && <div className="my-1 h-px bg-app-border" />}
        {/* Allegare è la ragione per cui questo menu si apre: prima delle azioni. */}
        {allowAttachments && <button
          type="button"
          onClick={() => { onAttach(); setOpen(false); }}
          className={`${rowClass} text-app-text`}
          // NOT disabled during a turn: ⌘U does the same thing then, and a
          // message written while the agent answers is queued WITH its
          // attachments (`ChatPane` composes before `sendMessage` decides).
          data-testid="composer-attach-file"
        >
          <Paperclip size={14} />
          {tr('chat.composer.attachFile')}
          <span className="ml-auto text-mini text-app-text-muted coarse:hidden">{shortcut('U')}</span>
        </button>}
        {/* «Registra voce» NON sta qui: è il tasto col microfono in fondo alla
            riga, al posto dell'invio finché il campo è vuoto. Due porte per lo stesso
            gesto sono due posti dove cercarlo e uno di troppo da tenere in
            piedi. */}

        {/* Voice tools */}
        {voiceCallSupported && (
          <button
            type="button"
            onClick={() => { toggleCall(); setOpen(false); }}
            className={`${rowClass} ${
              isCallActive ? 'text-red-500' : 'text-app-text'
            }`}
            disabled={uploading}
          >
            {isCallActive ? <PhoneOff size={14} /> : <Phone size={14} />}
            {isCallActive ? tr('chat.call.end') : tr('chat.call.start')}
            <span className="ml-auto text-mini text-app-text-muted coarse:hidden">{shortcut('C', { shift: true })}</span>
          </button>
        )}
        {sttSupported && !isCallActive && (
          <button
            type="button"
            onClick={() => { toggleListening(); setOpen(false); }}
            className={`${rowClass} ${
              isListening ? 'text-green-500' : 'text-app-text'
            }`}
            // La dettatura scrive nel composer, non parla con l'agente: uno
            // streaming in corso non è una ragione per impedirla — anzi, è
            // esattamente quando si prepara il messaggio dopo. Resta bloccata
            // solo mentre la trascrizione precedente è ancora in volo.
            disabled={dictationBusy}
            data-testid="composer-dictation"
            title={dictationModel ? `${tr('chat.dictation.listening')} · ${dictationModel}` : tr('chat.dictation.listening')}
          >
            {isListening ? <MicOff size={14} /> : <MessageSquare size={14} />}
            {isListening ? tr('chat.dictation.menuStop') : tr('chat.dictation.menuStart')}
            <span className="ml-auto text-mini text-app-text-muted coarse:hidden">{shortcut('D', { shift: true })}</span>
          </button>
        )}
        <button
          type="button"
          onClick={() => {
            if (isSpeaking) stopSpeaking(); else setAutoTTS(prev => !prev);
            setOpen(false);
          }}
          className={`${rowClass} ${
            isSpeaking || autoTTS ? 'text-blue-500' : 'text-app-text'
          }`}
        >
          {isSpeaking || autoTTS ? <Volume2 size={14} /> : <VolumeX size={14} />}
          {isSpeaking ? tr('chat.tts.stop') : <span>{tr('chat.tts.auto')} <span data-testid="chat-auto-voice-state" className="text-app-text-muted">{tr(autoTTS ? 'chat.tts.on' : 'chat.tts.off')}</span></span>}
          <span className="ml-auto text-mini text-app-text-muted coarse:hidden">{shortcut('S', { shift: true })}</span>
        </button>
        {onExport && (
          <button
            type="button"
            onClick={() => { onExport(); setOpen(false); }}
            className={`${rowClass} text-app-text`}
            data-testid="chat-export-conversation"
          >
            <Download size={14} />
            {tr('chat.composer.export')}
            <span className="ml-auto text-mini text-app-text-muted">.md</span>
          </button>
        )}

        {/* The MCP tools the agent works with live here, beside what is added to
            the turn (SETHOME-01). Not on the board's coordinator: its tool
            profile is the server's. */}
        {allowSlashCommands && (
          // The row's own room from the first frame: arriving late it made the
          // open menu taller, and in an empty chat that moved it from under its
          // button to above it.
          <Suspense fallback={<div className={rowClass} aria-hidden="true">&nbsp;</div>}>
            <ComposerToolsRow triggerRef={triggerRef} rowClass={rowClass} onPicked={() => setOpen(false)} />
          </Suspense>
        )}

        {/* The commands used to be repeated here, one row each, as the door
            «always reachable». The «/» menu is that door now, built for this
            chat (CMDUI-07): one row opens it, so the two lists cannot drift. */}
        {allowSlashCommands && <>
        <div className="h-px bg-app-border my-1" />
        <button
          type="button"
          onClick={() => { setOpen(false); onOpenCommands(); }}
          className={`${rowClass} text-app-text`}
          data-testid="composer-open-commands"
        >
          <SquareSlash size={14} />
          {tr('chat.composer.commands')}
          <span className="ml-auto font-mono text-mini text-app-text-muted">/</span>
        </button>
        </>}
      </Menu>
    </>
  );
}

// ---- ChatInput ----

interface ChatInputProps {
  isMobile: boolean;
  /**
   * True only for the pane that owns the keyboard. The voice chords below are
   * `window`-level, and every open chat pane mounts a ChatInput — ungated, one
   * ⌘⇧R started a recording in EVERY pane at once (N mic streams, N voice
   * notes). Same gate as ChatPane's ⌘U handler.
   */
  isFocused: boolean;
  /** Whether the text outgrows the field, and the switch between its two sizes (`useComposerFieldHeight`). */
  fieldHeight: ComposerFieldHeight;
  topic: Topic;
  currentMessages: ChatMessage[];
  currentStreaming: boolean;
  /** Il turno l'ha fermato l'umano (e non ne è ripartito un altro). */
  stoppedByUser?: boolean;
  message: string;
  setMessage: (v: string) => void;
  pendingFiles: File[];
  pendingImages: { dataUrl: string; mimeType: string }[];
  setPendingImages: React.Dispatch<React.SetStateAction<{ dataUrl: string; mimeType: string }[]>>;
  uploading: boolean;
  replyingTo: ChatMessage | null;
  setReplyingTo: (v: ChatMessage | null) => void;
  isRecording: boolean;
  recordingTime: number;
  fileInputRef: React.RefObject<HTMLInputElement | null>;
  textareaRef: React.RefObject<HTMLTextAreaElement | null>;
  onSubmit: (e?: React.SubmitEvent) => void;
  /**
   * Abort the in-flight assistant turn. Wired to `useChat.stopSession` via
   * `ChatPane`. The unified composer button calls this when the agent owns
   * the turn AND the composer is empty (see `composerAction.ts`).
   */
  onStop: () => void;
  onKeyDown: (e: React.KeyboardEvent<HTMLTextAreaElement>) => void;
  onFileSelect: (e: React.ChangeEvent<HTMLInputElement>) => void;
  removePendingFile: (index: number) => void;
  onPaste: (e: React.ClipboardEvent) => void;
  startRecording: () => Promise<boolean>;
  stopRecording: () => void;
  cancelRecording: () => void;
  formatRecordingTime: (s: number) => string;
  isImageFile: (f: File) => boolean;
  chatError: string | null;
  sendMessageDirect: (content: string, options?: { retry: true }) => Promise<boolean>;
  othersTyping: boolean;
  othersTypingText: string;
  /** What the text cites with `@` (`useMentionDraft`). */
  mentions: MentionRef[];
  setMentions: (change: (prev: MentionRef[]) => MentionRef[]) => void;
  /** Export the conversation as Markdown (composer ⋯ menu row). */
  onExportConversation?: () => void;
  /**
   * Fast Mode toggle (openspec change `chat-fast-mode`). When ON, the chat
   * route uses the provider's native fast model (haiku / gpt-4o-mini / …).
   * Persisted per-topic on the server; primo bottone del gruppo a sinistra
   * dopo la graffetta.
   */
  fastMode?: boolean;
  onToggleFastMode?: () => void;
  editingMessage?: ChatMessage | null;
  onCancelEdit?: () => void;
  providerOverride?: { provider: string; model: string } | null;
  onProviderOverrideChange?: (override: { provider: string; model: string } | null) => void;
  /** «Automatico» within one engine: the chat's provider with no model. */
  onProviderOnlyChange?: (provider: string) => void;
  /** AICTRL-01 switch: null = never set explicitly (legacy topics: fallback). */
  topicsRouting?: boolean | null;
  onTopicsRoutingChange?: (next: boolean) => void;
  /** Quanto può fare da sé la chat. Sempre in vista nel composer: decide
   *  `--permission-mode` della sessione, cioè se l'agente può toccare i file. */
  onPermissionPolicyChange?: (policy: import('../../../../shared/types').PermissionPolicy | null) => void;
  /** Per-topic effort-tier override (migration 033). null = provider default. */
  effort?: string | null;
  onEffortChange?: (effort: string | null) => void;
  defaultProviderLabel?: string;
  /** The topic's model when no runtime is pinned, for the route the chip shows. */
  pinnedModel?: string | null;
  /**
   * Context Inspector plumbing. The inspector now renders as a popover anchored
   * to the composer's context ring (was a docked side panel owned by the parent
   * layout). Both come straight from `ChatPane` (`onUpdateTopic` + `onWSMessage`).
   */
  onUpdateTopic?: (id: string, data: UpdateTopicRequest) => Promise<Topic | null>;
  onMessage?: (handler: (msg: WSMessage) => void) => () => void;
  /**
   * Filled by the composer with the doors to its own controls, for the typed
   * commands that ask for them: `/model` opens the model picker, `/effort` the
   * effort panel, `/context` the context inspector.
   */
  controlsRef?: React.RefObject<ComposerControls | null>;
  /** Runs a command picked from the «/» menu, as if it had been typed and sent (CMDUI-07). */
  onRunCommand?: (text: string) => void;
}

/** See `ChatInputProps.controlsRef`. */
export interface ComposerControls {
  openModel: () => void;
  openEffort: () => void;
  openContext: () => void;
  /** The fast-mode switch, focused (`/fast`). */
  openFast: () => void;
  /** The «/» menu, whole (`/help`). */
  openCommands: () => void;
  /** The list of `/resume`, filtered by `filter`. */
  openResume: (filter?: string) => void;
  /** The MCP tools panel of the «+» (`/mcp`). */
  openTools: () => void;
  /** The AI providers panel of the model chip, with the Claude plan (`/usage`, `/cost`). */
  openProviders: () => void;
}

export function ChatInput({
  isMobile,
  isFocused,
  fieldHeight,
  topic,
  currentMessages,
  currentStreaming,
  stoppedByUser = false,
  message,
  setMessage,
  pendingFiles,
  pendingImages,
  setPendingImages,
  uploading,
  replyingTo,
  setReplyingTo,
  isRecording,
  recordingTime,
  fileInputRef,
  textareaRef,
  onSubmit,
  onStop,
  onKeyDown: parentOnKeyDown,
  onFileSelect,
  removePendingFile,
  onPaste,
  startRecording,
  stopRecording,
  cancelRecording,
  formatRecordingTime,
  isImageFile,
  chatError,
  sendMessageDirect,
  othersTyping,
  othersTypingText,
  mentions,
  setMentions,
  onExportConversation,
  fastMode,
  onToggleFastMode,
  editingMessage,
  onCancelEdit,
  providerOverride,
  onProviderOverrideChange,
  onProviderOnlyChange,
  topicsRouting,
  onTopicsRoutingChange,
  onPermissionPolicyChange,
  effort,
  onEffortChange,
  defaultProviderLabel,
  pinnedModel,
  onUpdateTopic,
  onMessage,
  controlsRef,
  onRunCommand,
}: ChatInputProps) {
  const tr = useT();
  const toast = useToast();
  // Registry-derived server marker: this client-side branch only removes
  // controls that cannot apply to the global coordinator. The server remains
  // authoritative for every route and provider decision.
  const isGlobalOrchestrator = topic.isGlobalOrchestrator === true;
  /**
   * IL SECONDO TESTIMONE sul fatto che il turno sia vivo, e l'unico che
   * sopravvive a un ricarico: il registro del server, servito da
   * `GET /api/topics/streaming` (`useSignalsSync` lo interroga ogni 15 s) e
   * letto da qui attraverso `useTopicLoading`, che unisce lo stream live e
   * quello «idratato». `currentStreaming` da solo non basta — è memoria di
   * processo — ed è precisamente il buco da cui usciva «Nessuna risposta» su un
   * agente al lavoro. Vedi `turnLooksUnanswered`.
   */
  const serverTurnOpen = useTopicLoading(topic?.id);
  // With no server to ask, the connection notice is the one that speaks.
  const serverUnreachable = useServerUnreachable();
  // The work a closed turn left running, from the attention state: the Stop
  // is offered while there is any the CLI can stop, whatever the tier (even a
  // `finished(error)` with a Bash still in flight, ATTN-12).
  const backgroundWork = composerStopsTasks(useTopicBackgroundTasks(topic?.id));
  const serverTurnAsked = useServerTurnAsked();
  // Context pills state. Excluded pills derive from the topic's SERVER-side
  // disabledContextSources (id format `file:<path>` — the same channel the
  // Context inspector and the envelope assembler use, and the only one the
  // send path respects). This used to be a LOCAL Set nothing ever read at
  // send time: the pill greyed out but the file was injected into the model
  // context anyway, and the ✕ button only greyed it too instead of removing.
  const contextFilePaths = isGlobalOrchestrator ? [] : (topic.contextFiles || []);
  const excludedContextPaths = useMemo(
    () => new Set(
      (topic.disabledContextSources || [])
        .filter(id => id.startsWith('file:'))
        .map(id => id.slice('file:'.length)),
    ),
    [topic.disabledContextSources],
  );

  // Context budget ring — sits left of the model selector. Drafts have no
  // server-side topic yet, so skip the analysis call until promotion.
  const isDraftTopic = topic.id.startsWith('draft:');

  // Fast Mode: si mostra quello che la CLI DICHIARA, non quello che vorremmo.
  // Lo snapshot dei provider è già in memoria (store condiviso), quindi qui non
  // parte nessuna richiesta in più.
  const { snapshot: providersSnapshot } = useProvidersSnapshot();
  // The provider the topic DECLARES (CMD-08), or the server's default when it
  // names none: it decides which commands the two menus offer.
  const declaredProvider = topic.provider || providersSnapshot?.providers.find((p) => p.isDefault)?.name || null;
  const offeredCommands = useMemo(() => offeredSlashCommands(declaredProvider), [declaredProvider]);
  // The project whose default session profile the pill measures against.
  const profileProjectId = useProjectIdForPath(topic.projectPath);
  const fastUi = useMemo(
    () => fastModeUi({
      snapshot: providersSnapshot,
      providerOverride: providerOverride ?? null,
      requested: !!fastMode,
    }),
    [providersSnapshot, providerOverride, fastMode],
  );
  const { budgetPercent, sources: contextSources } = useContextInspector(
    isDraftTopic || isGlobalOrchestrator ? null : topic.id,
  );
  // Proiezione delle sources che l'inspector ha GIA' scaricato: nessuna seconda
  // richiesta, e i token per file sono quelli veri invece di una stringa in
  // prosa raschiata con una regex.
  const contextTokenMap = useContextFileTokens(contextSources);

  // Il ring mostra due numeri diversi, e finora ne mostrava solo il secondo:
  //   • `realContext` = quanto ha in pancia il modello ADESSO, misurato sulla
  //     sua ultima chiamata. È la domanda che l'umano si fa a ogni turno;
  //   • `budgetPercent` = il preventivo dell'envelope che iniettiamo NOI
  //     (memory, prompt, file, pinned). Utile, ma è un'altra domanda — e
  //     mostrarla da sola sotto l'etichetta "Context" faceva credere che
  //     fosse la prima.
  // Quando la misura reale esiste vince lei; il preventivo resta dentro il
  // Context Inspector, dove è etichettato per quello che è.
  const realContext = useRealContext(
    isDraftTopic || isGlobalOrchestrator ? null : topic.sessionKey,
    onMessage,
  );
  /**
   * The boot is resending the message by itself, right now.
   *
   * Kept apart from `interruptedTurn`, which goes null the moment the stream
   * starts: during a resume there IS a stream, so a banner hanging off that
   * memo would vanish exactly in the window this card is about.
   */
  const serverResume = useServerResume(isDraftTopic ? null : topic.sessionKey, onMessage);
  const ringPercent = realContext ? realContext.percent : budgetPercent;
  // Il tooltip dell'anello è dove vive la SPIEGAZIONE, adesso che l'avviso è
  // una pastiglia da tre caratteri: un numero ambra accanto all'anello dice a
  // che punto siamo, il tooltip dice perché quel colore e cosa farci.
  //
  // La riga di base c'è SEMPRE, non solo sopra soglia, ed è un cambio voluto:
  // «ogni chiamata rilegge questi token» non è un allarme, è come funziona il
  // conto. Dirlo solo in ambra insegnava la regola nel momento peggiore per
  // impararla — e la conclusione (per il prodotto, il turno, la sessione) sta
  // nell'ispettore, a un click da qui.
  const ringCostHint = realContext
    ? realContext.level !== 'ok' && (realContext.reason ?? 'window') === 'cost'
      // No button is quoted by name: a sentence that promises an exact label ages with it.
      ? `\n${tr('names.contextCostHint')}`
      : realContext.level !== 'ok'
        ? `\n${tr('names.contextFillingHint')}`
        : `\n${tr('names.contextCallHint')}`
    : '';
  const ringTitle = realContext
    ? `${tr('names.contextUsed', {
        used: formatTokens(realContext.used),
        size: `${realContext.estimated ? '≈' : ''}${formatTokens(realContext.size)}`,
        pct: realContext.percent,
      })}${realContext.model ? ` · ${realContext.model}` : ''}${ringCostHint}`
    : tr('names.contextInjected', { pct: budgetPercent });

  // L'AVVISO DI CONTESTO, RIDOTTO A UN FATTO DERIVATO.
  //
  // Era uno stato: un riquadro che si apriva sopra il composer e un latch di
  // chiusura per motivo e per livello, perché un'interruzione larga quanto la
  // chat DEVE potersi zittire. La pastiglia accanto all'anello non interrompe
  // niente — sta dentro il bottone che già mostra la stessa misura — quindi non
  // c'è più niente da zittire, e con l'interruttore se ne vanno le due cose che
  // costava: uno stato per sessione da tenere allineato e la regola «il costo a
  // livello warn non merita il riquadro», che esisteva solo per non stare
  // addosso sempre. Adesso ogni livello non-`ok` si vede, perché vedersi costa
  // tre caratteri.
  //
  // Rosso vuol dire «stai per perdere pezzi di conversazione», e a farlo è solo
  // la finestra che finisce. Un prompt caro resta ambra anche a livello
  // critico: costa di più, non rompe niente.
  const contextNotice = (() => {
    if (!realContext || realContext.level === 'ok') return null;
    // `reason` assente = payload di un server più vecchio: si degrada a "window",
    // che è il comportamento storico.
    const reason = realContext.reason ?? 'window';
    const level = realContext.level as 'warn' | 'critical';
    return { ...realContext, reason, level, severe: level === 'critical' && reason === 'window' };
  })();

  // Context Inspector popover. Anchored to the ring button below; dismisses on
  // outside-pointer / Escape via the shared useDismissable contract (the ring
  // ref is in `refs` so clicking it to close doesn't immediately re-open).
  const [showContextPopover, setShowContextPopover] = useState(false);
  const contextBtnRef = useRef<HTMLButtonElement>(null);
  const contextPopoverRef = useRef<HTMLDivElement>(null);
  const contextScrimRef = useRef<HTMLDivElement>(null);
  useDismissable({
    open: showContextPopover && !isGlobalOrchestrator,
    onClose: () => setShowContextPopover(false),
    refs: [contextBtnRef, contextPopoverRef],
  });
  // Sul telefono l'ispettore è un foglio dal basso, e un foglio si spinge giù
  // col dito (hooks/useSheetDrag).
  useSheetDrag({
    enabled: showContextPopover && isMobile && !isGlobalOrchestrator,
    sheetRef: contextPopoverRef,
    scrimRef: contextScrimRef,
    onClose: () => setShowContextPopover(false),
  });
  const handleContextRingClick = useCallback(() => {
    if (isDraftTopic || isGlobalOrchestrator) return;
    setShowContextPopover(v => !v);
  }, [isDraftTopic, isGlobalOrchestrator]);

  // A typed `/model`, `/effort` or `/context` opens the control that already
  // answers it, instead of a second answer in a banner (the CLI's English
  // `/model` text, a red «Uso: /effort», an envelope estimate that disagreed
  // with the ring). The picker and the popover own their open state, so they
  // hand their door up; the inspector's state lives here.
  const [profileSaid, setProfileSaid] = useState('');
  const openModelRef = useRef<((mode?: 'open' | 'toggle', section?: ProfileSection) => void) | null>(null);
  // `/context` puts the focus inside the inspector it opens (CMDUI-02).
  const focusContextOnOpenRef = useRef(false);
  // `/help`, `/resume` and the «Comandi /» row of the «+» open the «/» menu
  // from outside the field: the field is given the text and the focus.
  const openSlashMenuRef = useRef<((text: string) => void) | null>(null);
  const openToolsRef = useRef<((returnFocus?: HTMLElement | null) => void) | null>(null);
  const openProvidersRef = useRef<((returnFocus?: HTMLElement | null) => void) | null>(null);
  useEffect(() => {
    if (!controlsRef) return;
    controlsRef.current = {
      openModel: () => openModelRef.current?.(),
      openEffort: () => openModelRef.current?.('open', 'effort'),
      openFast: () => openModelRef.current?.('open', 'fast'),
      openCommands: () => openSlashMenuRef.current?.('/'),
      openResume: (filter) => openSlashMenuRef.current?.(`/resume ${filter ?? ''}`),
      openContext: () => { if (!isDraftTopic && !isGlobalOrchestrator) { focusContextOnOpenRef.current = true; setShowContextPopover(true); } },
      // Opened by a TYPED command: on close the focus goes back to the field
      // it was typed in, so the next words land in the composer.
      openTools: () => openToolsRef.current?.(textareaRef.current),
      // No chip in this composer (no provider override here): the host still
      // opens Claude Code's detail, in a chip on screen or as a sheet.
      openProviders: () => {
        const field = textareaRef.current;
        if (openProvidersRef.current) openProvidersRef.current(field);
        else openHome('providers', null, field, 'claude-code');
      },
    };
    return () => { controlsRef.current = null; };
  }, [controlsRef, isDraftTopic, isGlobalOrchestrator, textareaRef]);

  // External triggers (the per-pane header "Context Inspector" button in the
  // various layouts) still reach the inspector through this window event — they
  // just toggle THIS composer's popover now instead of a docked side panel.
  useEffect(() => {
    const handler = (e: Event) => {
      if (isDraftTopic || isGlobalOrchestrator) return;
      const detail = (e as CustomEvent).detail as { topicId?: string } | undefined;
      if (detail?.topicId && detail.topicId !== topic.id) return;
      setShowContextPopover(v => !v);
    };
    window.addEventListener('chat-input:toggle-context', handler);
    return () => window.removeEventListener('chat-input:toggle-context', handler);
  }, [topic.id, isDraftTopic, isGlobalOrchestrator]);

  // Position the desktop popover above the ring button, right-clamped to the
  // viewport (the same placement math as the other composer popovers).
  //
  // La misura NON si fa nel corpo del render. Leggere `contextBtnRef.current`
  // durante il render è leggere un valore che a quel giro può ancora non
  // esistere: il primo render dopo l'apertura vedeva `null`, il popover non
  // veniva montato affatto, e ricompariva solo se qualcos'altro ri-renderizzava.
  // Qui il pannello si monta sempre e la POSIZIONE viene scritta sul nodo in un
  // layout effect — cioè a DOM pronto e prima che il browser dipinga. È anche il
  // motivo per cui non passa da uno stato: la posizione non decide cosa
  // renderizzare, quindi non deve costare un secondo render.
  const contextPopoverPanelRef = useRef<HTMLDivElement>(null);
  const contextPopoverOpen = showContextPopover && !!onUpdateTopic && !isMobile && !isGlobalOrchestrator;
  useLayoutEffect(() => {
    if (!contextPopoverOpen) return;
    const place = () => {
      const anchor = contextBtnRef.current;
      const panel = contextPopoverPanelRef.current;
      if (!anchor || !panel) return;
      const rect = anchor.getBoundingClientRect();
      const frame = fixedFrame();
      // The wanted height, cut to the side it opens on. In an empty chat the
      // composer sits mid-page: with a fixed height the panel ran past the top
      // of the window and took its header, close button included, with it.
      // Both sides are measured inside the fixed frame, never against the
      // window: with an iPad keyboard up the anchor's rect carries the page's
      // scroll, and the side would flip just because the keyboard came up.
      // What is seen of that frame: the keyboard's edge and the screen's top cut it.
      const seenTop = Math.max(frame.top, 0);
      const seenBottom = Math.min(frame.bottom, visibleBottom());
      const wanted = Math.min((frame.bottom - frame.top) * 0.6, 560);
      const above = rect.top - seenTop - 6 - 8;
      const below = seenBottom - rect.bottom - 6 - 8;
      const opensAbove = above >= wanted || above >= below;
      panel.style.height = `${Math.min(wanted, opensAbove ? above : below)}px`;
      panel.style.bottom = opensAbove ? `${frame.bottom - rect.top + 6}px` : 'auto';
      panel.style.top = opensAbove ? 'auto' : `${rect.bottom + 6 - frame.top}px`;
      panel.style.left = `${Math.max(8, Math.min(rect.left, window.innerWidth - menuWidthPx('panel') - 8)) - frame.left}px`;
      panel.style.visibility = 'visible';
    };
    place();
    // Il pannello si ridimensiona sotto al popover aperto (split trascinato,
    // finestra ridotta): senza questo il popover resta dov'era, staccato dal
    // suo bottone.
    window.addEventListener('resize', place);
    return () => window.removeEventListener('resize', place);
  }, [contextPopoverOpen]);
  // Opened by `/context`: the focus goes to the inspector's first control, or
  // to the panel itself while its lazy content is still loading.
  useEffect(() => {
    if (!showContextPopover || !focusContextOnOpenRef.current) return;
    focusContextOnOpenRef.current = false;
    const panel = contextPopoverRef.current;
    if (!panel) return;
    const first = panel.querySelector<HTMLElement>('button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])');
    (first ?? panel).focus();
  }, [showContextPopover]);
  // The context inspector leaves like every floating surface: the anchored
  // card fades, the phone sheet slides back down with its scrim (lib/exitGhost).
  const contextSheetOpen = showContextPopover && !!onUpdateTopic && isMobile && !isGlobalOrchestrator;
  useExitGhost(contextPopoverRef, contextPopoverOpen || contextSheetOpen, isMobile ? 'sheet' : 'popover');
  useExitGhost(contextScrimRef, contextSheetOpen, 'modal');

  const handleToggleContext = useCallback((path: string, currentlyExcluded: boolean) => {
    const sourceId = `file:${path}`;
    const current = topic.disabledContextSources || [];
    const next = currentlyExcluded
      ? current.filter(id => id !== sourceId)
      : [...current, sourceId];
    // Persist through the topic PATCH — the topic:updated broadcast flows the
    // new state back into this prop (and every other window/inspector).
    //
    // A refusal used to end in a `console.warn`: the pill went back to its old
    // look on the next broadcast and the file KEPT being injected, which is the
    // one thing the click was about. `ContextInspector` already says it out
    // loud on the same call; this surface now does too.
    topicsApi.update(topic.id, { disabledContextSources: next }).catch(err => {
      toast.error(errMessage(err) || tr('context.toggleFailed'));
    });
  }, [topic.id, topic.disabledContextSources, toast, tr]);

  const handleRemoveContext = useCallback((path: string) => {
    uploadApi.deleteContextFile(topic.id, path).catch(err => {
      toast.error(errMessage(err) || tr('context.removeFailed'));
    });
  }, [topic.id, toast, tr]);

  // Slash command menu state
  const [showSlashMenu, setShowSlashMenu] = useState(false);
  const [slashMenuIndex, setSlashMenuIndex] = useState(0);
  const [slashFilter, setSlashFilter] = useState('');
  // The list of `/resume` (CMDUI-03) takes the menu's place while the field
  // reads `/resume …`; the words after it filter the list.
  const [resumeOpen, setResumeOpen] = useState(false);
  // The engine's commands and the person's skills (/vai, /commit, /init, …),
  // for the engine this topic DECLARES (CMDUI-01). Asked again each time the
  // menu opens: the engine's group arrives with its CLI's first turn.
  const [customCmds, setCustomCmds] = useState<CustomSlashCommand[]>([]);
  const slashListTopicId = isDraftTopic ? undefined : topic.id;
  const loadSlashList = useCallback((fresh = false) => {
    if (isGlobalOrchestrator) return () => {};
    let alive = true;
    slashCommandsApi.list(slashListTopicId, declaredProvider, fresh).then((c) => { if (alive) { setCustomCmds(c); rememberSlashNames(c.map((x) => x.name)); } }).catch(() => { /* best-effort */ });
    return () => { alive = false; };
  }, [isGlobalOrchestrator, slashListTopicId, declaredProvider]);
  useEffect(() => loadSlashList(), [loadSlashList]);
  useEffect(() => { if (showSlashMenu) return loadSlashList(true); return undefined; }, [showSlashMenu, loadSlashList]);

  // The `@…` being written at the caret; `null` while there is none. An Escape
  // remembers which `@` it closed, so typing on does not bring the menu back.
  const [mention, setMention] = useState<{ at: number; query: string } | null>(null);
  const dismissedMentionRef = useRef(-1);
  const mentionMenuRef = useRef<MentionMenuHandle>(null);
  const closeMention = useCallback(() => {
    setMention((open) => { if (open) dismissedMentionRef.current = open.at; return null; });
  }, []);
  // A text that arrives with its links (a recalled prompt, an edit, a message
  // given back by the queue) goes into the field as words plus labels.
  useEffect(() => {
    if (!message.includes('](/') || mentionsIn(message).length === 0) return;
    const decoded = decodeMentions(message);
    setMentions((prev) => decoded.refs.reduce((refs, ref) => addMention(refs, ref).refs, prev));
    setMessage(decoded.text);
  }, [message, setMessage, setMentions]);
  const picked = useMemo(() => mentionsPresent(message, mentions), [message, mentions]);

  // C'è una domanda a schermo a cui il testo scritto qui può rispondere?
  // `sendMessage` in quel caso instrada il testo alla domanda invece di
  // accodarlo (`state/pendingAsk.ts`): il composer lo deve DIRE, altrimenti
  // l'invio fa una cosa diversa da quella che il bottone promette.
  const awaitingAnswer = useMemo(
    () => canAnswerWithText(findPendingAsk(currentMessages)),
    [currentMessages],
  );

  /**
   * WAS THE LAST TURN INTERRUPTED, AND BY WHOM.
   *
   * The case "No answer" does not cover and cannot cover: that banner requires
   * the LAST message to be the user's, while a turn the watchdog killed leaves
   * its assistant bubble in place with everything it had written before dying.
   * Different shape, same question for whoever is watching: is it over, or am I
   * waiting for something that will never arrive?
   *
   * While the stream is alive nothing is said: the cause sits on a row the
   * server already closed, but a NEW turn on the same chat leaves it on the
   * page until the first new word lands.
   */
  const interruptedTurn = useMemo(() => {
    if (currentStreaming) return null;
    const last = lastConversationMessage(currentMessages);
    if (last?.role !== 'assistant') return null;
    return interruptedTurnOf(last);
  }, [currentMessages, currentStreaming]);

  /** What both Retry buttons resend: the last user message before the dead turn. */
  const lastUserText = useMemo(() => lastPersonText(currentMessages), [currentMessages]);

  // Dettatura. Il testo entra AL CURSORE, non in coda: chi detta a metà di una
  // frase già scritta si aspetta che la voce continui da lì, ed è anche l'unico
  // modo per dettare due volte di seguito senza rimescolare l'ordine.
  const messageRef = useRef(message);
  useEffect(() => { messageRef.current = message; }, [message]);

  const insertDictated = useCallback((text: string) => {
    const ta = textareaRef.current;
    const current = messageRef.current;
    const at = ta && ta.selectionStart != null && document.activeElement === ta ? ta.selectionStart : current.length;
    const before = current.slice(0, at);
    const after = current.slice(at);
    const sepBefore = before && !/\s$/.test(before) ? ' ' : '';
    const sepAfter = after && !/^\s/.test(after) ? ' ' : '';
    const head = before + sepBefore + text;
    setMessage(head + sepAfter + after);
    // Il cursore va dopo il testo appena dettato — altrimenti la dettatura
    // successiva lo inserirebbe PRIMA di quella di un istante fa.
    requestAnimationFrame(() => {
      const el = textareaRef.current;
      if (!el) return;
      el.focus();
      el.setSelectionRange(head.length, head.length);
    });
  }, [setMessage, textareaRef]);

  const onDictationError = useCallback((m: string) => toast.error(m), [toast]);
  // Not an error: the text is in the field. But «it took 20 seconds» has a
  // reason, and the reason is the thing to fix (a dead cloud key, 2026-09-03).
  const onDictationNotice = useCallback((m: string) => toast.warning(m, 9000), [toast]);
  const {
    isListening,
    isTranscribing: isDictationTranscribing,
    isSupported: sttSupported,
    modelLabel: dictationModel,
    since: dictationSince,
    level: dictationLevel,
    partial: dictationPartial,
    isLive: dictationLive,
    toggle: toggleListening,
    cancel: cancelDictation,
  } = useDictation({ onText: insertDictated, onError: onDictationError, onNotice: onDictationNotice });

  const { speak, stop: stopSpeaking, isSpeaking } = useTextToSpeech();
  const [autoTTS, setAutoTTS] = useState(false);
  // Last message id auto-spoken, so the effect below never re-speaks the same
  // message when `currentMessages`/`currentStreaming` re-fire for other reasons.
  const spokenIdRef = useRef<string | null>(null);
  
  // Voice Call Mode
  const { isCallActive, callStatus, isSupported: voiceCallSupported, toggleCall } = useVoiceCall(
    sendMessageDirect,
    currentMessages,
    currentStreaming
  );

  const voiceGesture = useVoiceGesture({
    isRecording,
    start: startRecording,
    send: stopRecording,
    cancel: cancelRecording,
    notify: (key) => toast.info(tr(key)),
  });
  const voiceActive = voiceGesture.mode !== 'idle';

  // Global keyboard shortcuts for voice features — focused pane only (see the
  // `isFocused` prop doc: these are window-level and every pane mounts one).
  useEffect(() => {
    if (!isFocused || isGlobalOrchestrator) return;
    const handleGlobalKeyDown = (e: KeyboardEvent) => {
      const isMod = e.metaKey || e.ctrlKey;
      
      // ⌘⇧M (MSEL-08): the model selector of the focused composer, and the
      // same chord closes it. In the shortcuts catalog (shared/shortcuts.ts).
      if (isMod && e.shiftKey && (e.key === 'M' || e.key === 'm')) {
        e.preventDefault();
        openModelRef.current?.('toggle');
        return;
      }
      if (isMod && e.shiftKey && e.key === 'R') {
        e.preventDefault();
        if (isRecording) stopRecording(); else startRecording();
        return;
      }
      if (isMod && e.shiftKey && e.key === 'C') {
        e.preventDefault();
        if (voiceCallSupported) toggleCall();
        return;
      }
      if (isMod && e.shiftKey && e.key === 'D') {
        e.preventDefault();
        if (sttSupported && !isCallActive) toggleListening();
        return;
      }
      // Shift+Cmd+S ("Speak"). Shift+Cmd+T is the app's "reopen closed tab"
      // chord (handled globally in useKeyboardShortcuts), so auto-TTS stays here.
      // Mirror the overflow-menu button: stop when currently speaking, else toggle.
      if (isMod && e.shiftKey && e.key === 'S') {
        e.preventDefault();
        if (isSpeaking) stopSpeaking(); else setAutoTTS(prev => !prev);
        return;
      }
    };

    window.addEventListener('keydown', handleGlobalKeyDown);
    return () => window.removeEventListener('keydown', handleGlobalKeyDown);
  }, [isFocused, isGlobalOrchestrator, toggleCall, toggleListening, voiceCallSupported, sttSupported, isCallActive, isRecording, startRecording, stopRecording, isSpeaking, stopSpeaking]);

  // Escape mentre si detta CHIUDE il microfono buttando via l'audio. Senza,
  // l'unico modo di annullare era premere stop e poi cancellare a mano il testo
  // — e nel frattempo la trascrizione era già stata pagata.
  useEffect(() => {
    if (!isListening) return;
    const onEsc = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.preventDefault();
      e.stopPropagation();
      cancelDictation();
    };
    window.addEventListener('keydown', onEsc, true);
    return () => window.removeEventListener('keydown', onEsc, true);
  }, [isListening, cancelDictation]);

  // Reset the auto-TTS guard when switching topics so the first assistant
  // message in the newly-focused topic is spoken even if it shares no id state.
  useEffect(() => {
    spokenIdRef.current = null;
  }, [topic.id]);

  // Auto-TTS for new assistant messages. Guarded by `spokenIdRef` so the same
  // message is never spoken twice when this effect re-runs for other reasons.
  useEffect(() => {
    if (!autoTTS) return;
    const lastMsg = messageToSpeak(currentMessages);
    if (lastMsg?.content && !currentStreaming && lastMsg.id !== spokenIdRef.current) {
      spokenIdRef.current = lastMsg.id;
      const textToSpeak = lastMsg.content.slice(0, 500);
      speak(textToSpeak);
    }
  }, [currentMessages, currentStreaming, autoTTS, speak]);

  // `chat:insert-text` / `chat:attach-image` sono BROADCAST su window: le sente
  // ogni ChatInput montato, e le pane nascoste restano montate. Il registro
  // dice quale composer è il destinatario (l'ultimo usato) — vedi chatFocus.
  const composerId = useId();
  useEffect(() => {
    chatFocus.register(composerId);
    return () => chatFocus.unregister(composerId);
  }, [composerId]);
  useEffect(() => {
    if (isFocused) chatFocus.focus(composerId);
  }, [isFocused, composerId]);

  // Phase 30 BROWSER-CHAT-04 — listen for chat:insert-text custom events
  // dispatched by SelectElementOverlay (Cmd+Shift+E pick) and other loosely
  // coupled producers. Inserts the provided text into the chat input prefixed
  // with a blank line if there's existing content, then focuses the textarea.
  useEffect(() => {
    const handler = (e: Event) => {
      const ce = e as CustomEvent<{ text?: string }>;
      const incoming = ce.detail?.text;
      if (!incoming || !chatFocus.isRecipient(composerId)) return;
      setMessage(message ? `${message}\n\n${incoming}` : incoming);
      textareaRef.current?.focus();
    };
    window.addEventListener('chat:insert-text', handler as EventListener);
    return () => window.removeEventListener('chat:insert-text', handler as EventListener);
  }, [message, setMessage, textareaRef, composerId]);

  // 4.2 — stessa strada per le IMMAGINI: il click-to-edit allega il ritaglio
  // dell'elemento selezionato. Entra in `pendingImages`, cioè nella stessa coda
  // di un incolla — così parte con l'invio e si toglie con la solita ×, senza
  // un secondo percorso di allegati da tenere in vita.
  useEffect(() => {
    const handler = (e: Event) => {
      const ce = e as CustomEvent<{ dataUrl?: string; mimeType?: string }>;
      const dataUrl = ce.detail?.dataUrl;
      if (!dataUrl || !chatFocus.isRecipient(composerId)) return;
      setPendingImages(prev => [...prev, { dataUrl, mimeType: ce.detail?.mimeType || 'image/png' }]);
    };
    window.addEventListener('chat:attach-image', handler as EventListener);
    return () => window.removeEventListener('chat:attach-image', handler as EventListener);
  }, [setPendingImages, composerId]);

  // THE «/» MENU, IN THREE GROUPS (CMDUI-01): what Topics runs or opens, the
  // engine's own commands as the engine listed them, the person's skills
  // where the engine expands them. Every name goes through the map
  // (`commandMap.ts`): an alias is its command, a refused or hidden name has
  // no row, a name that makes the model work says «turno».
  const engineLabel = useMemo(() => {
    if (!declaredProvider) return '';
    const p = providersSnapshot?.providers.find((x) => x.name === declaredProvider);
    return p?.label ?? (declaredProvider === 'claude-code' || declaredProvider === 'claude-code-team' ? 'Claude Code' : declaredProvider);
  }, [declaredProvider, providersSnapshot]);
  const allSlashCommands = useMemo((): SlashMenuItem[] => {
    if (isGlobalOrchestrator) return [];
    const rows: SlashMenuItem[] = offeredCommands.map((c) => ({
      cmd: c.cmd, description: tr(c.descriptionKey), group: 'topics', turn: false,
      opens: c.opensKey ? tr(c.opensKey) : undefined, takesArgs: !!c.takesArgs,
    }));
    const taken = new Set(rows.map((r) => r.cmd));
    for (const c of customCmds) {
      const cmd = '/' + c.name;
      if (taken.has(cmd)) continue;
      if ((c.group ?? 'skills') === 'engine') {
        const row = engineRow(c.name, declaredProvider);
        if (!row) continue;
        rows.push({ cmd, description: c.description, group: 'engine', turn: row.turn, takesArgs: !!c.argumentHint || row.turn });
      } else {
        // A skill (or a command of the person's) is a prompt: it makes the
        // model work, and it may want words after it, so it is inserted.
        rows.push({ cmd, description: c.description || tr(c.kind === 'skill' ? 'chat.slash.kind.skill' : 'chat.slash.kind.command'), group: 'skills', turn: true, takesArgs: true });
      }
      taken.add(cmd);
    }
    return rows;
    // `tr` changes identity when the catalogue of the chosen language lands:
    // without it here the menu would keep the fallback language until something
    // else redrew it.
  }, [customCmds, tr, isGlobalOrchestrator, offeredCommands, declaredProvider]);

  // MSEL-10: `/model <text>` completes with the models of the engine this chat
  // runs on now, with the selector's own labels. A completion is inserted, not
  // run: the person confirms it with Enter, as before the grouped menu.
  const modelQuery = /^\/model (\S*)$/.exec(slashFilter)?.[1];
  const modelEngine = providerOverride?.provider ?? declaredProvider;
  const filteredSlashCommands = useMemo((): SlashMenuItem[] => {
    if (modelQuery !== undefined) {
      return modelCommandSuggestions(providersSnapshot, modelEngine, modelQuery)
        .map((model) => ({ cmd: `/model ${model.id}`, description: model.label, group: 'topics', turn: false, takesArgs: true }));
    }
    return allSlashCommands.filter((c) => c.cmd.toLowerCase().startsWith(slashFilter.toLowerCase()));
  }, [allSlashCommands, slashFilter, modelQuery, providersSnapshot, modelEngine]);
  // `/resume`'s list is shown while the field still says `/resume`.
  const resumeVisible = resumeOpen && /^\/resume(\s|$)/i.test(message);
  const slashMenuOpen = showSlashMenu && !resumeVisible && filteredSlashCommands.length > 0;
  const closeSlashMenu = useCallback(() => { setShowSlashMenu(false); setSlashFilter(''); }, []);

  /**
   * A row picked (click, Enter, Tab). A command that wants no words RUNS
   * (CMDUI-07: it used to be inserted and wait for a second Enter); one that
   * wants them, or a prompt that makes the model work, is inserted with its
   * space. `/resume` opens its own list in the menu's place.
   */
  const pickSlash = useCallback((item: SlashMenuItem) => {
    closeSlashMenu();
    if (item.cmd === '/resume' && topic.projectPath && !isDraftTopic) {
      setMessage('/resume ');
      setResumeOpen(true);
      textareaRef.current?.focus();
      return;
    }
    if (item.takesArgs || !onRunCommand) {
      setMessage(item.cmd + ' ');
      textareaRef.current?.focus();
      return;
    }
    setMessage('');
    onRunCommand(item.cmd);
  }, [closeSlashMenu, topic.projectPath, isDraftTopic, setMessage, textareaRef, onRunCommand]);

  useEffect(() => {
    openSlashMenuRef.current = (text: string) => {
      setMessage(text);
      if (/^\/resume(\s|$)/i.test(text) && topic.projectPath && !isDraftTopic) {
        setResumeOpen(true);
      } else {
        setShowSlashMenu(true);
        setSlashFilter(text.split(/\s/, 1)[0] ?? '/');
        setSlashMenuIndex(0);
      }
      textareaRef.current?.focus();
    };
    return () => { openSlashMenuRef.current = null; };
  }, [setMessage, textareaRef, topic.projectPath, isDraftTopic]);


  // Where the caret goes once a recalled entry is in the field: the end, where
  // the shell leaves it, so the next ↑ goes further back only from the first
  // line and a long entry is read, not skipped. Written by the handler, applied
  // in the layout effect of the commit that shows the entry, which runs before
  // the next key event. It used to be a requestAnimationFrame, and a second ↑
  // arriving before that frame had its caret move undone: the third ↑ then went
  // nowhere (WebKit: 1 run in 4 on main, 3 in 3 on one CI round).
  const historyCaretRef = useRef<number | null>(null);
  useLayoutEffect(() => {
    const at = historyCaretRef.current;
    if (at === null) return;
    historyCaretRef.current = null;
    textareaRef.current?.setSelectionRange(at, at);
  }, [message, textareaRef]);

  const handleMentionSelect = useCallback((ref: MentionRef) => {
    if (!mention) return;
    if (picked.length >= MENTION_MAX && !picked.some((p) => mentionKey(p) === mentionKey(ref))) {
      toast.warning(tr('mention.tooMany').replace('{max}', String(MENTION_MAX)));
      closeMention();
      return;
    }
    const added = addMention(mentions, ref);
    const before = `${message.slice(0, mention.at)}@${added.ref.name} `;
    const after = message.slice(mention.at + 1 + mention.query.length).replace(/^ /, '');
    setMentions(() => added.refs);
    setMessage(before + after);
    setMention(null);
    historyCaretRef.current = before.length;
    textareaRef.current?.focus();
  }, [mention, mentions, picked, message, setMentions, setMessage, textareaRef, toast, tr, closeMention]);

  /** Takes a label off, and its `@name` out of the words. */
  const removeMention = useCallback((ref: MentionRef) => {
    setMessage(message.replace(mentionToken(ref.name), '$1').replace(/ {2,}/g, ' '));
    setMentions((prev) => prev.filter((p) => mentionKey(p) !== mentionKey(ref)));
  }, [message, setMessage, setMentions]);

  const handleMessageChange = (e: React.ChangeEvent<HTMLTextAreaElement>) => {
    const value = e.target.value;
    const cursorPos = e.target.selectionStart || 0;
    setMessage(value);
    
    if (value.startsWith('/') && (!value.includes(' ') || /^\/model \S*$/.test(value))) {
      setShowSlashMenu(true);
      setSlashFilter(value);
      setSlashMenuIndex(0);
    } else {
      setShowSlashMenu(false);
      setSlashFilter('');
    }
    // `/resume ` typed by hand opens its list, on a chat with a project; the
    // words after it filter (CMDUI-03). Without a project the command is sent
    // and its card says why.
    if (/^\/resume\s/i.test(value) && topic.projectPath && !isDraftTopic && !isGlobalOrchestrator) setResumeOpen(true);
    else if (!/^\/resume(\s|$)/i.test(value)) setResumeOpen(false);

    const at = isGlobalOrchestrator ? null : findMentionQuery(value, cursorPos, mentions);
    if (!at) dismissedMentionRef.current = -1;
    setMention(at && at.at !== dismissedMentionRef.current ? at : null);
  };

  // ↑/↓ through the person's own prompts, from an empty field (see
  // `promptHistory.ts`). The entries are read only when an arrow is pressed:
  // recomputing them on every streamed token of the answer would be waste.
  const historyRef = useRef<PromptHistoryState>(HISTORY_IDLE);
  const handleHistoryArrow = (e: React.KeyboardEvent<HTMLTextAreaElement>): boolean => {
    if ((e.key !== 'ArrowUp' && e.key !== 'ArrowDown') || e.shiftKey || e.altKey || e.metaKey || e.ctrlKey) return false;
    if (isComposingKey(e)) return false;
    const ta = e.currentTarget;
    const value = ta.value;
    const collapsed = ta.selectionStart === ta.selectionEnd;
    const entries = historyEntries(
      // Read straight from props: this handler is recreated on every render,
      // so it always sees the current thread (a ref written during render
      // is what react-hooks/refs forbids).
      currentMessages
        .filter((m) => m.role === 'user' && !isMachineRow(m.blocks))
        .map((m) => plainMentions(m.content ?? '')),
    );
    const result = onArrow(historyRef.current, {
      key: e.key,
      entries,
      value,
      caretOnFirstLine: collapsed && !value.slice(0, ta.selectionStart).includes('\n'),
      caretOnLastLine: collapsed && !value.slice(ta.selectionEnd).includes('\n'),
    });
    historyRef.current = result.state;
    if (!result.handled) return false;
    e.preventDefault();
    historyCaretRef.current = result.value.length;
    // A recalled prompt brings back what it cited.
    const cited = currentMessages.find((m) => m.role === 'user' && plainMentions(m.content ?? '') === result.value);
    for (const ref of mentionsIn(cited?.content ?? '')) setMentions((prev) => addMention(prev, ref).refs);
    setMessage(result.value);
    return true;
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    // The `@` menu takes its keys first; with nothing to pick, Enter sends.
    if (mention && mentionMenuRef.current?.onKey(e)) return;

    // Handle slash menu navigation: the arrows cross the groups, the headers
    // are not rows (CMDUI-07).
    if (slashMenuOpen) {
      if (e.key === 'ArrowDown') { e.preventDefault(); setSlashMenuIndex(i => (i + 1) % filteredSlashCommands.length); return; }
      if (e.key === 'ArrowUp') { e.preventDefault(); setSlashMenuIndex(i => (i - 1 + filteredSlashCommands.length) % filteredSlashCommands.length); return; }
      if (e.key === 'Tab' || e.key === 'Enter') {
        e.preventDefault();
        const selected = filteredSlashCommands[slashMenuIndex];
        if (selected) pickSlash(selected);
        return;
      }
      if (e.key === 'Escape') { e.preventDefault(); closeSlashMenu(); return; }
    }
    // `/resume` typed whole and sent: its list, instead of a message.
    if (e.key === 'Enter' && !e.shiftKey && !resumeVisible && /^\/resume\s*$/i.test(message) && topic.projectPath && !isDraftTopic && !isGlobalOrchestrator) {
      e.preventDefault();
      setMessage('/resume ');
      setResumeOpen(true);
      return;
    }
    
    // An empty field lends its keys to the question of this chat (ASK-16).
    const empty = !message && !hasAttachments && !replyingTo && !editingMessage;
    if (answerFromComposer(e.nativeEvent, e.currentTarget, empty)) return;
    if (handleHistoryArrow(e)) return;
    parentOnKeyDown(e);
  };

  const replySaid = plainMentions(readableAnswers(replyingTo?.content ?? ''));
  const expandLabel = tr(fieldHeight.expanded ? 'chat.composer.reduce' : 'chat.composer.enlarge');
  const hasContent = message !== '' || pendingFiles.length > 0 || pendingImages.length > 0;
  const caret = useCaretInCard();
  const hasAttachments = pendingImages.length > 0 || pendingFiles.length > 0;
  const hasContext = !isGlobalOrchestrator && (picked.length > 0 || contextFilePaths.length > 0);

  return (
    <>
      {/* Status banners (outside floating card) */}
      <ProjectPauseStrip projectPath={topic.projectPath} surface="chat" />
      <TurnQueuedStrip sessionKey={isDraftTopic ? null : topic.sessionKey} title={chatLabel(topic.name, tr)} />
      <WeeklyBudgetStrip projectPath={topic.projectPath} sessionKey={isDraftTopic ? null : topic.sessionKey} surface="chat" />
      {isCallActive && (
        <div className={`${CHAT_STRIP} bg-gradient-to-r from-green-500/20 to-blue-500/20 border border-green-500/30 px-3 py-2 flex items-center gap-3 flex-shrink-0`}>
          <div className={`w-3 h-3 rounded-full ${
            callStatus === 'listening' ? 'bg-green-500 animate-pulse' :
            callStatus === 'processing' ? 'bg-yellow-500 animate-pulse' :
            callStatus === 'speaking' ? 'bg-blue-500 animate-pulse' :
            'bg-gray-400'
          }`} />
          <div className="flex-1">
            <div className="text-compact font-medium text-green-700 dark:text-green-300">{tr('chat.call.active')}</div>
            <div className="text-mini text-app-text-secondary">
              {callStatus === 'listening' && tr('chat.call.listening')}
              {callStatus === 'processing' && tr('chat.call.processing')}
              {callStatus === 'speaking' && tr('chat.call.speaking')}
            </div>
          </div>
          <button onClick={toggleCall} className="px-3 py-1 text-mini bg-red-500 text-white rounded-md hover:bg-red-600 transition-colors">{tr('chat.call.endButton')}</button>
        </div>
      )}

      {/* Dettatura. La striscia esiste perché il microfono aperto è uno stato
          INVISIBILE: senza, l'unico segnale era il colore di una voce dentro un
          menu chiuso, e «perché non scrive niente?» non aveva risposta a schermo.
          Dice anche CHI sta ascoltando (provider + modello) e come si annulla. */}
      {(isListening || isDictationTranscribing) && !isCallActive && (
        <DictationStrip
          state={isDictationTranscribing ? 'transcribing' : 'listening'}
          since={dictationSince}
          level={dictationLevel}
          engine={dictationModel}
          hint={tr('chat.dictation.hint')}
          partial={dictationPartial}
          live={dictationLive}
          onStop={toggleListening}
        />
      )}

      {/* AN INTERRUPTED TURN IS AN EVENT, not a footnote.
          On 2026-09-03 the only sign of a turn closed by the watchdog was
          "[Response timed out]" appended at the bottom of a long message, and
          the chat looked "stuck with no feedback at all": the why was in the
          server log and there was no way out. Here the cause is the one the
          server wrote on the row (`cause`, the `stream:end` vocabulary), the
          sentence is ours and in the reader's language, and Retry resends the
          last message instead of leaving it to guesswork. It clears itself:
          the memo recomputes on the messages, and the first new row is not an
          interrupted turn any more. */}
      {(serverResume || interruptedTurn) && (
        <div
          data-testid="turn-interrupted-banner"
          data-state={serverResume ? 'resuming' : 'interrupted'}
          {...(interruptedTurn ? { 'data-cause': interruptedTurn.cause } : {})}
          className={`${CHAT_STRIP} px-3 py-2 flex items-center gap-2 flex-shrink-0 bg-amber-50 dark:bg-amber-900/20 border border-amber-200 dark:border-amber-800/40`}
        >
          {serverResume && (
            <Spinner size="sm" tone="current" className="text-amber-600 dark:text-amber-500 flex-shrink-0" />
          )}
          <div className="flex-1 min-w-0">
            <div className="text-mini text-amber-700 dark:text-amber-400 font-medium">
              {tr(serverResume ? 'chat.turnInterrupted.resuming' : 'chat.turnInterrupted')}
            </div>
            <div className="text-mini text-amber-600 dark:text-amber-500 truncate">
              {serverResume
                ? tr('chat.turnInterrupted.resuming.detail')
                : interruptedTurn && tr(turnCauseKey(interruptedTurn))}
            </div>
          </div>
          {/* NO RETRY WHILE A RESUME IS RUNNING. The button resends the same
              message, and the server is resending it already: the second turn
              would land on a chat that has one open (`stream_in_flight`) and
              be paid for twice. The button comes back by itself if the resume
              ends badly, because then this is an interrupted turn again. */}
          {!serverResume && interruptedTurn && lastUserText && (
            <button
              data-testid="turn-interrupted-retry"
              onClick={() => { void sendMessageDirect(lastUserText, { retry: true }); }}
              className="px-3 py-1.5 text-mini rounded-md transition-colors flex items-center gap-1 bg-amber-500 text-white hover:bg-amber-600"
            >
              <RotateCw className="w-3.5 h-3.5 shrink-0" aria-hidden="true" /> {tr('chat.turnInterrupted.retry')}
            </button>
          )}
        </div>
      )}

      {/* Nessuna risposta dopo un messaggio tuo. La CAUSA non si legge dalla
          pagina: uno stop precoce cancella la bolla vuota e lascia esattamente
          la stessa forma di un turno mai arrivato. Senza distinguerle, premere
          «ferma» faceva comparire «la connessione può essersi interrotta» —
          il composer accusava la rete di una cosa che avevi appena fatto tu.

          E IL TURNO ANCORA VIVO NON DEVE PASSARE DI QUI. Il commento che stava
          qui sosteneva che `currentStreaming` bastasse «anche dopo un reload»:
          non è vero, e il 19/08 è arrivato il referto — messaggio inviato,
          finestra ricaricata, scatola ambra «la connessione può essersi
          interrotta» su un agente che stava lavorando. `currentStreaming` legge
          la mappa `streaming` di `useChat`, che è memoria di PROCESSO e muore
          col reload; `reconcileServerStreams` fa il verso opposto a quello che
          serviva (spegne gli spinner rimasti accesi, non li riaccende).
          Il secondo testimone è il registro del server, che sopravvive:
          `GET /api/topics/streaming` → `hydratedStreamTopics` → `useTopicLoading`.
          La regola sta in `turnLooksUnanswered`, con i suoi test. */}
      {(stoppedByUser || !serverUnreachable) && turnLooksUnanswered({
        lastMessageIsUser: lastConversationMessage(currentMessages)?.role === 'user',
        locallyStreaming: currentStreaming,
        serverSaysOpen: serverTurnOpen,
        serverAsked: serverTurnAsked,
      }) && (
        <div
          data-testid="no-reply-banner"
          data-reason={stoppedByUser ? 'stopped' : 'interrupted'}
          className={`${CHAT_STRIP} px-3 py-2 flex items-center gap-2 flex-shrink-0 ${
            stoppedByUser
              ? 'bg-app-hover border border-app-border-light'
              : 'bg-amber-50 dark:bg-amber-900/20 border border-amber-200 dark:border-amber-800/40'
          }`}
        >
          <div className="flex-1 min-w-0">
            {stoppedByUser ? (
              <>
                <div className="text-mini text-app-text font-medium">{tr('chat.turnStopped')}</div>
                <div className="text-mini text-app-text-muted">{tr('chat.turnStopped.detail')}</div>
              </>
            ) : (
              <>
                <div className="text-mini text-amber-700 dark:text-amber-400 font-medium">{tr('chat.noAnswer')}</div>
                <div className="text-mini text-amber-600 dark:text-amber-500">{tr('chat.noAnswer.detail')}</div>
              </>
            )}
          </div>
          <button
            onClick={() => { if (lastUserText) void sendMessageDirect(lastUserText, { retry: true }); }}
            className={`px-3 py-1.5 text-mini rounded-md transition-colors flex items-center gap-1 ${
              stoppedByUser
                ? 'bg-app-border text-app-text hover:bg-app-border-light'
                : 'bg-amber-500 text-white hover:bg-amber-600'
            }`}
          >
            <RotateCw className="w-3.5 h-3.5 shrink-0" aria-hidden="true" /> {stoppedByUser ? tr('chat.composer.resume') : tr('chat.composer.retry')}
          </button>
        </div>
      )}

      {/* IL PREAVVISO DI CONTESTO NON È PIÙ UNA STRISCIA.
          Era un riquadro colorato largo quanto la chat, con due bottoni e una
          spiegazione su due righe, incollato sopra il composer finché non lo si
          chiudeva a mano: per dire «questa conversazione si sta riempiendo»
          occupava lo spazio di un messaggio e spostava la conversazione ogni
          volta che compariva. Un avviso che ruba più spazio del contenuto è un
          avviso che si impara a chiudere senza leggerlo.
          Adesso vive ACCANTO ALL'ANELLO, che è già l'indicatore del contesto:
          una pastiglia con la percentuale (vedi `contextNotice` nella action
          bar più sotto). Le due vie d'uscita non sono sparite — «Compatta
          adesso» sta nell'ispettore, a un click dall'anello, che è dove si sta
          già guardando quanto è pieno. */}
      {/* «Qualcuno sta scrivendo», SOPRA il composer e fuori dal flusso.
          Era un blocco in flusso che montava e smontava: ogni comparsa e ogni
          scomparsa spostava il composer e con lui la lista dei messaggi, e siccome
          l'indicatore si spegne 2 s dopo l'ultimo frame, digitare in due produceva
          un su-e-giù continuo — il «flasha» segnalato. Fuori dal flusso non può
          più muovere niente: appare sopra il bordo del composer e sparisce senza
          che nulla si sposti.
          Il contenitore esterno è `relative h-0`: nel flusso occupa ZERO, quindi
          non può spostare niente, e l'indicatore ci si ancora sopra. Serve un
          antenato posizionato e il root del composer è un Fragment, quindi il
          punto d'ancoraggio va creato qui invece di sperare in uno di sopra.
          `pointer-events-none`: è informazione, non un bersaglio — non deve mai
          rubare un click al composer che copre. */}
      <div className="relative h-0">
      {/* Il contenitore `h-0` resta sempre; il CONTENUTO no. Tenerlo montato e
          solo trasparente costava due cose reali: tre pallini `animate-bounce`
          che animavano per sempre in ogni chat aperta (lavoro del compositor a
          riposo), e tre elementi fantasma che l'audit geometrico misurava
          davvero — `chat-layout-audit` li ha beccati come near-miss di 0.6px,
          perche' li fotografava a meta' rimbalzo. Montare a condizione non
          rimette il layout shift: ad occupare spazio nel flusso e' il div `h-0`
          qui sopra, che non se ne va mai. */}
      {othersTyping && (
        <div
          data-testid="others-typing-indicator"
          className={`mx-2 absolute bottom-0 left-0 right-0 mb-1 px-3 flex items-center gap-2 pointer-events-none`}
        >
          <SparkLoader size={12} activity="write" className="flex-shrink-0" />
          <div className="text-mini text-app-text-secondary italic min-w-0 truncate">{othersTypingText || tr('chat.composer.typing')}</div>
        </div>
      )}
      </div>

      {/* La coda NON si disegna più qui.
          C'era un badge a scomparsa con dentro le stesse righe che il trascritto
          mostra già come bolle «da inviare»: la stessa coda scritta due volte a
          due centimetri di distanza, e le AZIONI (correggi, butta, svuota,
          invia subito) solo in quella nascosta delle due. Adesso vivono sulla
          bolla che riguardano — vedi `QueuedTurns`. */}

      {/* The composer: the card is the text field only, the session controls
          sit OUTSIDE it in a low bar underneath (card 067a1f5b). The form has
          no chrome of its own and an 8px margin, like the task drawer. */}
      <form
        onSubmit={onSubmit}
        // @container: the action-bar row below keys its shrink/scroll
        // behavior off THIS element's width (the pane/tab), not the
        // viewport — panes can be resized far narrower than any viewport
        // breakpoint would ever fire at.
        className={`relative @container m-2 flex-shrink-0 min-w-0 max-w-full`}
        // L'HOME INDICATOR LO SCAVALCA IL COMPOSER, non la pane.
        //
        // «Il bordo dell'input nelle chat tocca i bordi sull'iPhone»: il suo
        // margine sono 8px, e sotto una striscia di sistema da 34 non si vedono.
        // Il primo rimedio metteva la safe-area su `#main-content`, cioè alzava
        // TUTTO il contenuto — «non dovevi alzare tutta l'app ma solo l'input,
        // ora la chat è tagliata nella safe area sotto». Giusto: la
        // conversazione perdeva quei 34px di altezza utile per una striscia
        // sotto cui può benissimo scorrere.
        //
        // L'home indicator è un trattino su fondo TRASPARENTE: il contenuto ci
        // passa sotto senza danno, deve solo non finirci sotto qualcosa da
        // TOCCARE. Quindi la spinta la prende solo chi si tocca. `max(…)` e non
        // una somma: dove la safe-area è più stretta del margine (o è zero, cioè
        // ovunque tranne un iPhone) resta il margine di sempre, e la riga non
        // cambia niente per nessun altro.
        // UNDER THE PHONE'S BOTTOM BAR THE BAND IS ALREADY PAID (09/12): the bar
        // covers the home indicator and the pane reserves its height, so adding
        // the 34 again left that much dead space between the composer and the
        // bar. Only the part of the band the bar does not cover still counts.
        style={{ maxWidth: '100%', marginBottom: 'max(var(--composer-gap), calc(var(--sab) - var(--mobile-chrome-h, 0px)))' }}
      >
          <div className={`relative ${COMPOSER_CARD}`} data-testid="composer-card">
            {/* OVER the card and not in its place: the textarea keeps its caret
                (and the phone its keyboard), and the button under the finger
                is never unmounted. */}
            {voiceActive && (
              <RecordingBar
                holding={voiceGesture.mode === 'holding'}
                slidAway={voiceGesture.slidAway}
                time={formatRecordingTime(recordingTime)}
              />
            )}
            {/* Row 0: Attachments preview (inside card), opening and closing over a few frames */}
            <AttachmentStrip count={pendingImages.length + pendingFiles.length}>
            {hasAttachments && (
              <div className="px-3 pt-2.5 flex flex-wrap gap-1.5">
                {pendingImages.map((img, index) => (
                  <div key={`img-${attachmentKey(img)}`} data-testid="composer-attachment" className="relative inline-block reveal-in">
                    <ZoomableImage src={img.dataUrl} alt={tr('chat.attachment.pastedImage')} className="h-20 max-w-40 object-cover rounded-lg border border-app-border-light" />
                    {/* 20x20 with no accessible name, sitting on the corner of
                        an image that OPENS THE LIGHTBOX when tapped: missing it
                        did not do nothing, it did the other thing.
                        `tap-expand` claims the corner for the remove: that area
                        overlaps the image, and the button wins it by being
                        later in the DOM. It is the intended trade -- a finger
                        aiming at the corner badge means the badge. */}
                    <button
                      type="button"
                      aria-label={tr('chat.attachments.removeImage')}
                      data-testid="composer-image-remove"
                      onClick={() => setPendingImages(prev => prev.filter((_, i) => i !== index))}
                      className="tap-expand absolute -top-1.5 -right-1.5 bg-red-500 text-white rounded-full w-5 h-5 coarse:w-6 coarse:h-6 flex items-center justify-center text-compact leading-4 hover:bg-red-600"
                    ><X className="w-3 h-3" aria-hidden="true" /></button>
                  </div>
                ))}
                {pendingFiles.map((file, index) => (
                  <div key={`file-${attachmentKey(file)}`} data-testid="composer-attachment" className="reveal-in">
                    {isImageFile(file) ? (
                      <ImageThumbnail file={file} onRemove={() => removePendingFile(index)} />
                    ) : (
                      <div className="relative flex items-center gap-1.5 bg-app-hover rounded-lg px-2 py-1 text-mini">
                        <Paperclip size={14} className="text-app-text-tertiary" />
                        <span className="max-w-24 truncate text-app-text-secondary">{file.name}</span>
                        {/* ~8x16 and nameless. `tap-expand-y` and not the full
                            square: these chips wrap in a `gap-1.5` row, and a
                            44px square here would reach over the NEXT chip and
                            take its remove with it. Vertical only costs the
                            neighbour nothing (see index.css). */}
                        <button
                          type="button"
                          aria-label={tr('chat.attachments.removeFile', { name: file.name })}
                          data-testid="composer-file-remove"
                          onClick={() => removePendingFile(index)}
                          className="tap-expand-y ml-0.5 inline-flex items-center justify-center text-red-400 hover:text-red-500 font-bold text-compact leading-4 coarse:h-6 coarse:w-6"
                        ><X className="w-3 h-3" aria-hidden="true" /></button>
                      </div>
                    )}
                  </div>
                ))}
              </div>
            )}
            </AttachmentStrip>

            {/* Row 0a: Editing indicator (inside card) */}
            {editingMessage && (
              <div className="mx-2 mt-2 flex items-center gap-1.5">
                <div className="w-0.5 h-5 bg-amber-500 rounded-full flex-shrink-0" />
                <div className="flex-1 min-w-0">
                  <div className="text-mini text-amber-600 dark:text-amber-400 font-medium">
                    {tr('chat.edit.editing')}
                  </div>
                </div>
                <button type="button" onClick={onCancelEdit} className="text-app-text-tertiary hover:text-app-text p-0.5" title={tr('chat.edit.cancel')}>
                  <X size={14} />
                </button>
              </div>
            )}

            {/* Row 0b: Reply preview (inside card) */}
            {replyingTo && (
              <div data-testid="chat-reply-preview" className="mx-2 mt-2 flex items-center gap-1.5">
                <div className="w-0.5 h-5 bg-primary rounded-full flex-shrink-0" />
                <div className="flex-1 min-w-0">
                  <div className="text-mini text-app-text-tertiary font-medium">
                    {tr(replyingTo.role === 'user' ? 'chat.reply.toYourself' : 'chat.reply.toAssistant')}
                  </div>
                  <div className="text-mini text-app-text-secondary truncate">
                    {replySaid.slice(0, 80)}{replySaid.length > 80 ? '…' : ''}
                  </div>
                </div>
                <button type="button" aria-label={tr('chat.cancelReply')} onClick={() => setReplyingTo(null)} className="text-app-text-tertiary hover:text-app-text p-0.5">
                  <X size={14} />
                </button>
              </div>
            )}

            {/* Row 0c: Context pills (inside card) */}
            {hasContext && (
              <div className="px-3 mt-1.5 flex items-center gap-1.5 overflow-x-auto scrollbar-hide">
                <span className="text-mini text-app-text-muted font-medium flex-shrink-0">{tr('chat.composer.context')}</span>
                {contextFilePaths.length > 0 && (
                  <ContextPills
                    files={contextFilePaths.map(cf => ({
                      name: basename(cf) || cf,
                      path: cf,
                      tokens: contextTokenMap.get(cf),
                      type: cf.toLowerCase().includes('claude') ? 'claude' as const : 'context' as const,
                    }))}
                    excludedPaths={excludedContextPaths}
                    onToggle={handleToggleContext}
                    onRemove={handleRemoveContext}
                    compact
                  />
                )}
                {picked.map((ref) => (
                  <MentionChip key={mentionKey(ref)} mention={ref} onRemove={() => removeMention(ref)} />
                ))}
              </div>
            )}

            {/* LA CARD È UNA RIGA: «+», il testo, il microfono o l'invio. Erano
                due — il testo sopra e i tre gesti sotto — e a riposo la card
                costava il doppio dell'altezza per dire la stessa cosa.
                Qui accanto al testo ci stanno solo pochi quadratini da 32px, non
                il gruppo dei controlli di sessione (che è largo ~330px ed è per
                questo che è finito FUORI, sotto la card): il campo si tiene
                tutto il resto della larghezza.
                `items-end`: quando il testo va a capo la colonna cresce verso
                l'alto e i bottoni restano incollati al fondo, allineati alla
                riga che stai scrivendo. */}
            <div
              data-testid="composer-row"
              data-filled={hasContent ? '' : undefined}
              // A disabled field (uploading) does not always say it lost the caret.
              data-writing={caret.inside && !uploading ? '' : undefined}
              onFocus={caret.onFocus}
              onBlur={caret.onBlur}
              // A tap on «+», the model or the ring must not take the caret: the
              // card would fold to one row between the press and its click.
              onMouseDown={(e) => {
                const field = textareaRef.current;
                if (isMobile && e.target !== field && e.currentTarget.contains(e.target as Node) && document.activeElement === field) e.preventDefault();
              }}
              className={`relative flex items-end gap-1 px-1.5 py-1.5 coarse:gap-1.5 ${COMPOSER_ROW_STACKS}`}
            >
              {/* Over the column of the send buttons, which is empty that high
                  up: it covers no text and the row keeps its width. */}
              {fieldHeight.overflows && (
                <button
                  type="button"
                  data-testid="composer-expand"
                  aria-pressed={fieldHeight.expanded}
                  title={expandLabel}
                  aria-label={expandLabel}
                  // The caret stays in the text: the button must not take the focus.
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={fieldHeight.toggle}
                  className={`${COMPOSER_ICON_BUTTON} absolute top-1.5 right-1.5 z-10 flex items-center justify-center rounded-lg text-app-text-muted hover:text-app-text hover:bg-app-hover transition-colors`}
                >
                  {fieldHeight.expanded ? <Minimize2 size={14} /> : <Maximize2 size={14} />}
                </button>
              )}
              <AddMenu
                onAttach={() => fileInputRef.current?.click()}
                onExport={onExportConversation}
                isCallActive={isCallActive}
                isListening={isListening}
                isSpeaking={isSpeaking}
                autoTTS={autoTTS}
                voiceCallSupported={!isGlobalOrchestrator && voiceCallSupported}
                sttSupported={!isGlobalOrchestrator && sttSupported}
                uploading={uploading}
                dictationBusy={isDictationTranscribing}
                dictationModel={dictationModel}
                toggleCall={toggleCall}
                toggleListening={toggleListening}
                stopSpeaking={stopSpeaking}
                setAutoTTS={setAutoTTS}
                onOpenCommands={() => openSlashMenuRef.current?.('/')}
                allowAttachments={!isGlobalOrchestrator}
                allowSlashCommands={!isGlobalOrchestrator}
                openToolsRef={openToolsRef}
                paneFocused={isFocused}
                profile={onProviderOverrideChange && !isGlobalOrchestrator ? { said: profileSaid, open: () => openModelRef.current?.() } : undefined}
                fast={fastUi && onToggleFastMode ? { on: !!fastMode, toggle: onToggleFastMode } : undefined}
                policy={onPermissionPolicyChange && topicOverridesPolicy(topic.permissionPolicy) ? { said: tr(policyLabelKey(topic.permissionPolicy)), reset: () => onPermissionPolicyChange(null) } : undefined}
              />

              {/* `min-w-16` è il pavimento del campo: con `flex-1` la base è
                  0, quindi in una pane strettissima lo schiacciamento cadrebbe
                  tutto qui (campo largo zero) e i tre bottoni resterebbero
                  interi. Con un minimo, la riga sfonda prima di far sparire il
                  posto dove si scrive. */}
              <textarea
                ref={textareaRef}
                data-testid="chat-message-input"
                data-sole-field=""
                value={message}
                onChange={handleMessageChange}
                onKeyDown={handleKeyDown}
                onPaste={isGlobalOrchestrator ? undefined : onPaste}
                aria-label={tr('chat.composer.inputAria', { name: chatLabel(topic.name, tr) })}
                aria-describedby="chat-input-hint"
                placeholder={awaitingAnswer ? tr('chat.answerPlaceholder') : replyingTo ? tr('chat.composer.placeholderReply') : topic.projectPath && !isMobile ? tr('chat.composer.placeholderProject') : tr('chat.composer.placeholder')}
                // Stacked, the enlarge button sits over the words' own corner.
                className={`${COMPOSER_TEXTAREA} ${COMPOSER_FIELD_STACKS} ${ONE_LINE_PLACEHOLDER} ${isMobile ? 'text-title' : 'text-prose'} ${fieldHeight.overflows ? 'max-md:pr-12' : ''}`}
                style={{ minHeight: '32px' }}
                rows={1}
                disabled={uploading}
              />
              <span id="chat-input-hint" className="sr-only">{tr('chat.composer.hint')}</span>

              {/* In coda alla riga un posto solo: il microfono a campo vuoto,
                  l'invio appena c'è qualcosa da mandare. `flex-shrink-0`: non si
                  stringe MAI. */}
              <div className="flex items-center gap-0.5 flex-shrink-0 max-md:ml-auto">
                {/* What the message leaves with, inside the card: the model when it is not the usual one, and how full the context is. */}
                {!isGlobalOrchestrator && <>
                {onProviderOverrideChange && (
                  <SessionProfilePill
                    override={providerOverride ?? null}
                    defaultProviderLabel={defaultProviderLabel}
                    pinnedModel={pinnedModel}
                    autoModel={topic.autoModel}
                    onChange={onProviderOverrideChange}
                    onProviderOnly={onProviderOnlyChange}
                    topicsRouting={topicsRouting ?? null}
                    onTopicsRoutingChange={onTopicsRoutingChange}
                    effort={effort ?? null}
                    onEffortChange={onEffortChange}
                    fastMode={!!fastMode}
                    fast={fastUi}
                    onToggleFastMode={onToggleFastMode}
                    projectId={profileProjectId}
                    openRef={openModelRef}
                    openProvidersRef={openProvidersRef}
                    paneFocused={isFocused}
                    onSaid={setProfileSaid}
                  />
                )}
                {!isDraftTopic && (
                  <button
                    ref={contextBtnRef}
                    type="button"
                    onClick={handleContextRingClick}
                    className={`h-8 coarse:h-11 coarse:min-w-11 flex-shrink-0 flex items-center justify-center gap-1 rounded-lg transition-colors ${
                      // La pastiglia allarga il bottone da quadrato a pillola:
                      // senza padding orizzontale la percentuale toccherebbe i
                      // bordi. Senza avviso resta il quadrato di sempre.
                      contextNotice ? 'w-auto px-1.5' : 'w-8'
                    } ${
                      showContextPopover
                        ? 'bg-primary/10 text-primary'
                        : contextNotice
                          ? contextNotice.severe
                            ? 'text-red-600 dark:text-red-400 bg-red-500/10 hover:bg-red-500/20'
                            : 'text-amber-600 dark:text-amber-400 bg-amber-500/10 hover:bg-amber-500/20'
                          : 'text-app-text-muted hover:text-app-text hover:bg-app-hover'
                    }`}
                    title={ringTitle}
                    aria-label={tr('chat.contextInspector.toggle')}
                    aria-haspopup="dialog"
                    aria-expanded={showContextPopover}
                    data-testid="chat-input-context-ring"
                    data-context-percent={ringPercent}
                    data-context-source={realContext ? 'model' : 'envelope'}
                  >
                    <ContextRing percent={ringPercent} level={realContext?.level} size={14} />
                    {/* L'AVVISO, RIDOTTO A UN NUMERO ACCANTO ALLA SUA MISURA.
                        Il riquadro di prima aveva due bottoni e quattro righe di
                        prosa; qui c'è la sola cosa che cambia una decisione — a
                        che punto è — nel posto in cui la si sta già guardando.
                        Il perché (capienza o costo per chiamata) e il cosa fare
                        stanno nel tooltip e, un click più in là, nell'ispettore
                        col suo bottone per compattare.
                        `pointer-events-none`: il bersaglio da toccare resta uno
                        solo, il bottone che apre l'ispettore. */}
                    {contextNotice && (
                      <span
                        data-testid="context-notice"
                        data-context-level={contextNotice.level}
                        data-context-reason={contextNotice.reason}
                        className="pointer-events-none text-mini font-semibold leading-none tabular-nums"
                      >
                        {contextNotice.reason === 'cost'
                          ? formatTokens(contextNotice.used)
                          : `${contextNotice.percent}%`}
                      </span>
                    )}
                  </button>
                )}
                </>}
                {/*
                  Unified composer button. The four states resolve via the
                  pure `decideComposerAction` helper so this JSX no longer
                  buries the rules in nested ternaries (the previous version
                  hand-coded the send / queue / disabled split inline and
                  had no notion of "stop"). Rules:

                    busy & empty   → Stop (abort the turn)
                    busy & filled  → Queue (orange Send; text auto-flushes
                                     when the stream ends, no token loss)
                    idle & filled  → Send
                    idle & empty   → the microphone, in Send's place

                  `Enter` keeps its existing semantics in `ChatPane.handleKeyDown`
                  (which calls `onSubmit` → `handleSendMessage`, and that
                  function already routes to the queue when streaming). Stop
                  is only reachable via click, never via the keyboard, so a
                  stray Enter can't accidentally cancel a turn.
                */}
                {(() => {
                  const state = {
                    busy: currentStreaming,
                    hasContent: message.trim().length > 0 || pendingFiles.length > 0 || pendingImages.length > 0,
                    awaitingAnswer,
                    backgroundWork,
                  };
                  const action = decideComposerAction(state);
                  // While recording it stays whatever happens to the chat: it is
                  // under the finger, then it is Stop.
                  const voice = voiceActive || (!isGlobalOrchestrator && !uploading && offersVoice(state)) ? (
                    <VoiceButton gesture={voiceGesture} />
                  ) : null;
                  if (voiceActive) return voice;
                  if (voice && action.kind === 'disabled') return voice;
                  const stopTitle = !currentStreaming && backgroundWork ? tr('chat.send.stopBackground') : tr('chat.send.stopStreaming');

                  if (action.kind === 'stop') {
                    return (<>
                      {voice}
                      <button
                        type="button"
                        onClick={onStop}
                        className={`${COMPOSER_ICON_BUTTON} flex items-center justify-center rounded-lg bg-app-text/15 text-app-text hover:bg-app-text/25 transition-all`}
                        data-composer-action="stop"
                        title={stopTitle}
                        aria-label={stopTitle}
                      >
                        <Square size={12} fill="currentColor" />
                      </button>
                    </>);
                  }

                  const isQueue = action.kind === 'queue';
                  // Ambra come la domanda a schermo: stesso colore, stessa cosa.
                  const isAnswer = action.kind === 'answer';
                  const isDisabled = action.kind === 'disabled' || uploading;

                  return (
                    <button
                      type="submit"
                      data-composer-action={action.kind}
                      disabled={isDisabled && !uploading}
                      className={`${COMPOSER_ICON_BUTTON} flex items-center justify-center rounded-lg transition-all ${
                        uploading
                          ? 'bg-primary text-white'
                          : isAnswer
                            ? 'bg-amber-500 text-white hover:bg-amber-600'
                            : isQueue
                              ? 'bg-orange-500 text-white hover:bg-orange-600'
                              : action.kind === 'send'
                                ? 'bg-primary text-white hover:bg-primary-hover'
                                : 'bg-transparent text-app-placeholder'
                      }`}
                      title={isAnswer ? tr('chat.answerSend') : isQueue ? tr('chat.send.queueTitle') : tr('chat.send.sendTitle')}
                      aria-label={isAnswer ? tr('chat.answer') : isQueue ? tr('chat.send.queue') : tr('chat.send.send')}
                    >
                      {uploading ? (
                        /* `current`: il bottone porta già il suo colore
                           (`text-white` sul pieno, il testo tenue quando è
                           spento), e l'anello lo eredita invece di ricopiarsi
                           un bianco che sul bottone spento era invisibile. */
                        <Spinner size="sm" tone="current" />
                      ) : (
                        <Send size={14} />
                      )}
                    </button>
                  );
                })()}
              </div>
            </div>
          </div>


            {/* Popover menus (anchored to form) */}
            {/* The «/» menu (CMDUI-01, CMDUI-07): the shell every «type, see,
                pick» field uses, held to the composer on the phone too (a
                sheet would cover the field that drives it). */}
            <SuggestionMenu<SlashMenuItem>
              visible={slashMenuOpen}
              items={filteredSlashCommands}
              getKey={(i) => i.cmd}
              selectedIndex={slashMenuIndex}
              onClose={closeSlashMenu}
              inputRef={textareaRef}
              headerIcon={<SquareSlash size={12} className="text-app-text-secondary" />}
              headerLabel={tr('chat.slash.header')}
              filterBadge={slashFilter.length > 1 ? slashFilter : undefined}
              hint={isMobile ? '' : tr('chat.slash.hint')}
              listboxLabel={tr('chat.slash.header')}
              groupOf={(i) => i.group}
              groupLabel={(g) => (g === 'topics' ? 'Topics' : g === 'engine' ? engineLabel : tr('chat.slash.group.skills'))}
              footer={tr('chat.slash.footer')}
              maxHeightClass={isMobile ? 'max-h-[calc(var(--visible-h)*0.5)]' : 'max-h-80'}
              testId="slash-menu"
              renderItem={(item, idx, { selected }) => (
                <button
                  type="button"
                  role="option"
                  aria-selected={selected}
                  data-testid="slash-menu-row"
                  data-cmd={item.cmd}
                  data-group={item.group}
                  data-turn={item.turn ? 'true' : undefined}
                  // The field keeps the focus: the caret stays where it was.
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => pickSlash(item)}
                  onMouseEnter={() => setSlashMenuIndex(idx)}
                  className={`w-full px-3 ${isMobile ? 'min-h-11 py-2' : 'py-1.5'} text-left flex items-center gap-3 transition-colors ${
                    selected ? 'bg-primary/10' : 'hover:bg-app-hover'
                  }`}
                >
                  {/* On the phone the right-hand label goes and the colour of
                      the name stays: neutral for what makes the model work. */}
                  <span className={`text-compact font-mono whitespace-nowrap ${item.turn ? 'text-app-text' : 'text-primary'}`}>{item.cmd}</span>
                  <span className="text-mini text-app-text-muted truncate flex-1 min-w-0">{item.description}</span>
                  {!isMobile && (item.opens || item.turn) && (
                    <span data-testid="slash-menu-mark" className="text-mini text-app-text-tertiary whitespace-nowrap shrink-0">
                      {item.opens ? tr('chat.slash.opens', { what: item.opens }) : tr('chat.slash.turn')}
                    </span>
                  )}
                </button>
              )}
            />
            {resumeVisible && topic.projectPath && (
              <ResumePicker
                topicId={topic.id}
                filter={message.replace(/^\/resume\s*/i, '')}
                inputRef={textareaRef}
                isMobile={isMobile}
                onClose={() => setResumeOpen(false)}
                onAdopted={() => { setResumeOpen(false); setMessage(''); }}
              />
            )}

            {mention && (
              <MentionMenu
                ref={mentionMenuRef}
                query={mention.query}
                topicId={topic.id}
                projectPath={topic.projectPath}
                onSelect={handleMentionSelect}
                onClose={closeMention}
                inputRef={textareaRef}
              />
            )}

            <input ref={fileInputRef} type="file" multiple className="hidden" onChange={onFileSelect} />
        <ChatErrorLine error={chatError} sessionKey={topic.sessionKey} onResend={() => { void onSubmit(); }} />
      </form>

      {/* Context Inspector popover — anchored to the ring on desktop, a bottom
          sheet on mobile. Replaces the old docked side panel; both trigger
          points (this ring + the per-pane header button) drive it. */}
      {contextPopoverOpen && createPortal(
        <div
          ref={node => {
            contextPopoverRef.current = node;
            contextPopoverPanelRef.current = node;
          }}
          data-popover="context-inspector"
          tabIndex={-1}
          className={`fixed ${POPOVER_PANEL} flex flex-col overflow-hidden outline-none`}
          // `visibility: hidden` per un solo fotogramma: il pannello è nel DOM
          // (serve, per misurarlo e per il click-outside) ma non lampeggia in
          // alto a sinistra prima che il layout effect lo collochi.
          style={{
            zIndex: Z_POPOVER,
            visibility: 'hidden',
            width: menuWidthCss('panel'),
            height: 'min(60vh, 560px)',
          }}
        >
          <Suspense fallback={<SpinnerFallback fill />}>
            <ContextInspector
              topic={topic}
              isOpen={showContextPopover}
              onClose={() => setShowContextPopover(false)}
              onUpdateTopic={onUpdateTopic}
              onMessage={onMessage}
              onCompact={isDraftTopic ? undefined : () => { void sendMessageDirect('/compact'); }}
            />
          </Suspense>
        </div>,
        document.body,
      )}
      {!isGlobalOrchestrator && showContextPopover && onUpdateTopic && isMobile && createPortal(
        <>
          <div
            ref={contextScrimRef}
            className="fixed inset-0 bg-scrim modal-backdrop-enter"
            style={{ zIndex: Z_POPOVER_SCRIM }}
            onClick={() => setShowContextPopover(false)}
          />
          <div
            ref={contextPopoverRef}
            data-popover="context-inspector"
            tabIndex={-1}
            className={`fixed left-0 right-0 bottom-(--visible-bottom) ${POPOVER_SHEET} flex flex-col overflow-hidden outline-none`}
            style={{ zIndex: Z_POPOVER, height: 'calc(var(--visible-h) * 0.7)' }}
          >
            <SheetGrabber />
            <Suspense fallback={<SpinnerFallback fill />}>
              <ContextInspector
                topic={topic}
                isOpen={showContextPopover}
                onClose={() => setShowContextPopover(false)}
                onUpdateTopic={onUpdateTopic}
                onMessage={onMessage}
                onCompact={isDraftTopic ? undefined : () => { void sendMessageDirect('/compact'); }}
              />
            </Suspense>
          </div>
        </>,
        document.body,
      )}
    </>
  );
}
