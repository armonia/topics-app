/**
 * IL PANNELLO DELLE IMPOSTAZIONI DELLA BOARD.
 *
 * Viveva in fondo a `TaskDetail.tsx` insieme al cassetto di una card, e le due
 * cose non c'entrano niente l'una con l'altra: una configura il PROGETTO, l'altro
 * mostra un TASK. Stavano insieme per come sono cresciute, non per una ragione.
 *
 * Il file da cui esce era a 3.241 righe, il piu' grosso del client. Il conto non
 * scende perche' spezzare fa bene in astratto: scende perche' questo pezzo ha un
 * confine vero — non condivide stato con il cassetto, e il suo unico chiamante
 * (`KanbanBoardPane`) lo importava gia' per nome.
 *
 * Le RIGHE del pannello stanno un gradino piu' sotto, in `BoardSettingsSections.tsx`:
 * questo file tiene la struttura e le sezioni, non i singoli interruttori.
 */
import '../../lib/i18n-board-words';
import { useId, useMemo, useRef, useState } from 'react';
import { CalendarClock, ChevronDown, ChevronRight, Laptop, PauseCircle, Sparkles } from 'lucide-react';
import { useT } from '../../hooks/useT';
import { Select } from '../Shared/Select';
import { Switch } from '../Shared/Switch';
import { FIELD_FILL, TextArea, TextField } from '../../ui/primitives/Field';
import { useTextDraft } from '../../hooks/useTextDraft';
import { DraftConflict } from '../Shared/DraftConflict';
import { SettingRow } from './SettingRow';
import { useFieldHelp } from './useFieldHelp';
import { MAX_CHECKS, boardApi, personPathsFromText, personPathsToText, type BoardSettings, type BoardSettingsPatch, type BoardTask, type BoardWorkflowView, type ReviewCheck } from '../../lib/board';
import { useTriage } from './useTriage';
import { BoardStepOwners } from './StepOwners';
import { CardAutonomyLine } from './CardAutonomyLine';
import { DelegatedSightOkList } from './DelegatedSightOkList';
import { NightModeCard } from './NightModeCard';
import { ProjectFamilySettings } from './ProjectFamilySettings';
import { ProjectChannelView } from './ProjectChannelView';
import { useProjectFamily } from '../../hooks/useProjectFamily';
import { CiPhaseControl } from './CiPhaseControl';
import { EFFORTS, FANOUT_CHOICES } from './constants';
import { useTaskModelTrigger } from '../../hooks/useTaskModelTrigger';
import { TaskModelSelector } from '../Shared/ModelSelector/TaskModelSelector';
import { boardTopicsRoutingEnabled, boardTopicsRoutingSwitch } from '../../lib/topicsRoutingGate';
import {
  GlobalSettingsSection,
  SettingsPanelHead,
  SETTINGS_PANEL_SHELL,
} from './BoardSettingsSections';

export function BoardSettingsPanel({ projectId, settings: s, dispatchOn, models, onToggleDispatch, onChanged, onClose, onError, tasks, onOpenTask, workflow, onWorkflowChanged }: {
  onOpenTask?: (id: string) => void;
  projectId: string;
  /** Owned by the board (per-project config) — this panel only renders and patches it. */
  settings: BoardSettings | null;
  /** The GLOBAL start switch — owned by the board header (same value as the pill). */
  dispatchOn: boolean | null;
  /** Model ids from the provider snapshot (for the board-default picker). */
  models: string[];
  onToggleDispatch: () => void;
  onChanged: (s: BoardSettings) => void;
  onClose: () => void;
  onError: (e: string) => void;
  /** The board's cards: the dashboard derives the queue from them. */
  tasks?: readonly BoardTask[];
  /** The board's workflow (its columns); absent = the picker is not shown. */
  workflow?: BoardWorkflowView | null;
  onWorkflowChanged?: (w: BoardWorkflowView) => void;
}) {
  const tr = useT();
  const [modelOpen, setModelOpen] = useState(false);
  const modelButtonRef = useRef<HTMLButtonElement>(null);
  void models;
  const patch = async (p: BoardSettingsPatch): Promise<boolean> => {
    try { onChanged(await boardApi.updateSettings(projectId, p)); return true; }
    catch (e) { onError(e instanceof Error ? e.message : 'settings save failed'); return false; }
  };
  // Accorpa / separa: the project's place among the others. Before the early return too.
  const family = useProjectFamily({ boardId: projectId });
  const ids = useId();
  // Before the early return: a hook is called on every render.
  const boardTrigger = useTaskModelTrigger(s?.dispatchModel ?? null, s ? boardTopicsRoutingEnabled(s.dispatchTopicsRouting, s.dispatchModel) : false, 'board');
  if (!s) return null;
  const topicsRoutingSwitch = boardTopicsRoutingSwitch(s, (p) => { void patch(p); });
  return (
    <div className={SETTINGS_PANEL_SHELL} data-testid="board-settings-panel">
      <SettingsPanelHead onClose={onClose} dispatchOn={tasks ? dispatchOn : undefined} onToggleDispatch={tasks ? onToggleDispatch : undefined} />

      {/* PRIMA sezione, e la sola che NON è di questa board: l'interruttore e il
          tetto sono quelli globali, gli stessi del ▾ in testata. Senza il titolo
          sopra, la prima riga di una lista piatta si leggeva come «auto-dispatch
          di questo progetto» — cioè come un'impostazione che qui non esiste.
          Le righe stanno in `BoardSettingsSections.tsx` perché il pannello della
          board generale monta le STESSE: un blocco, due pannelli. */}
      <div className="space-y-2" data-testid="settings-global">
        <GlobalSettingsSection dispatchOn={dispatchOn} onToggleDispatch={onToggleDispatch} tasks={tasks} onOpenTask={onOpenTask} overflow={{ checked: s.dispatchOverflow !== false, onChange: (v) => { void patch({ dispatchOverflow: v }); } }} />
        {dispatchOn && (
          <p className="text-mini text-amber-800/80 dark:text-amber-300/80">{tr('board.settings.dispatchOnActive')}</p>
        )}
      </div>

      {/* The per-board rows sit under their own divider, closed by default. */}
      <details className="group border-t border-app-border-subtle pt-2" data-testid="settings-this-board">
      <summary className="mb-2 flex min-h-6 cursor-pointer list-none items-center gap-1 text-mini font-semibold uppercase tracking-wide text-app-text-muted coarse:min-h-11">
        <ChevronRight size={10} className="shrink-0 transition-transform group-open:rotate-90" aria-hidden="true" />
        {tr('board.settings.sec.thisBoard')}
      </summary>
      <div className="space-y-2">
      <CardAutonomyLine key={projectId} projectId={projectId} />
      <SettingsSection label={tr('board.settings.sec.agent')} first>
      {/* IL FRENO DI QUESTA BOARD, e sta nella sezione «di questa board» e non
          in quella globale di proposito: sono due leve diverse, e metterle
          vicine senza dirlo sarebbe il «due nomi per la stessa cosa» che questo
          pannello evita altrove.
          Puo' solo FERMARE: col globale spento, toglierla dalla pausa non fa
          partire niente — e il `title` lo dice, perche' una leva che a volte
          non fa niente deve spiegare quando. */}
      <SettingRow
        name={tr('board.settings.paused')}
        label={<><PauseCircle className="h-3.5 w-3.5 text-app-text-secondary" aria-hidden="true" /> {tr('board.settings.paused')}</>}
        help={tr('board.settings.pausedTitle')}
        controlId={`${ids}-paused`}
      >
        <input
          id={`${ids}-paused`}
          type="checkbox"
          data-testid="board-dispatch-paused"
          checked={!!s.dispatchPaused}
          onChange={(e) => patch({ dispatchPaused: e.target.checked })}
          className="h-3.5 w-3.5 shrink-0 accent-amber-500"
        />
      </SettingRow>
      {s.dispatchPaused && (
        <p className="text-mini text-amber-800/80 dark:text-amber-300/80">{tr('board.settings.pausedActive')}</p>
      )}
      <SettingRow
        name={tr('board.settings.stayLocal')}
        label={<><Laptop className="h-3.5 w-3.5 text-app-text-secondary" aria-hidden="true" /> {tr('board.settings.stayLocal')}</>}
        help={tr('board.settings.stayLocalTitle')}
        controlId={`${ids}-stayLocal`}
      >
        <input
          id={`${ids}-stayLocal`}
          type="checkbox"
          data-testid="board-dispatch-stay-local"
          checked={!!s.dispatchStayLocal}
          onChange={(e) => patch({ dispatchStayLocal: e.target.checked })}
          className="h-3.5 w-3.5 shrink-0 accent-emerald-500"
        />
      </SettingRow>
      <SettingRow
        name={tr('board.settings.backlogTriage')}
        label={<><CalendarClock className="h-3.5 w-3.5 text-app-text-secondary" aria-hidden="true" /> {tr('board.settings.backlogTriage')}</>}
        help={tr('board.settings.backlogTriageTitle')}
        controlId={`${ids}-backlogTriage`}
      >
        <input
          id={`${ids}-backlogTriage`}
          type="checkbox"
          data-testid="board-backlog-triage"
          checked={!!s.backlogTriage}
          onChange={(e) => patch({ backlogTriage: e.target.checked })}
          className="h-3.5 w-3.5 shrink-0 accent-emerald-500"
        />
      </SettingRow>
      <div className="flex items-center justify-between gap-2">
        <span>{tr('board.settings.effort')}</span>
        <div className="flex gap-0.5">
          {EFFORTS.map((ef) => (
            <button
              key={ef} onClick={() => patch({ dispatchEffort: ef })}
              className={`rounded px-1.5 py-0.5 ${s.dispatchEffort === ef ? 'bg-emerald-500/80 text-white' : 'bg-black/5 dark:bg-white/5 text-app-text-secondary hover:bg-black/5 dark:hover:bg-white/10'}`}
            >{ef}</button>
          ))}
        </div>
      </div>

      <SettingRow name={tr('board.settings.model')} help={tr('board.settings.modelTitle')}>
        <button
          ref={modelButtonRef}
          type="button"
          aria-haspopup="listbox"
          aria-expanded={modelOpen}
          data-testid="board-model-selector"
          onClick={() => setModelOpen((open) => !open)}
          className={`flex h-8 min-w-0 max-w-[62%] items-center gap-1 px-2 text-mini coarse:min-h-11 ${FIELD_FILL}`}
        >
          <Sparkles className="h-3 w-3 shrink-0" />
          <span className="truncate">{boardTrigger.line}</span>
          <ChevronDown className="h-3 w-3 shrink-0" />
        </button>
        {/* AICTRL-05: stesso selettore del composer e del cassetto, ma un asse
            SEPARATO: `dispatchTopicsRouting` e' il default di QUESTA board,
            non tocca mai `dispatchModel`. Vince solo quando il task non ha
            impostato il proprio (vedi shared/board.ts). */}
        <TaskModelSelector
          open={modelOpen}
          anchorRef={modelButtonRef}
          onClose={() => setModelOpen(false)}
          align="right"
          testId="board-model-popover"
          ariaLabel={tr('board.settings.model')}
          variant="full"
          value={!s.dispatchModel || s.dispatchModel === 'auto' ? null : s.dispatchModel}
          onSelect={(model) => { void patch({ dispatchModel: model ?? 'auto' }); }}
          automatic={boardTrigger.automatic}
          topicsRouting={topicsRoutingSwitch}
        />
      </SettingRow>

      {/* Gemella della tendina in Impostazioni → Aspetto, e per «gemella» si
          intende lo stesso VALORE EFFETTIVO: «Come l’app» non copia
          la scelta globale, la EREDITA (il ripiego lo fa il server, in un punto
          solo). Copiare il valore vorrebbe dire che cambiare la preferenza
          globale non muove le board che l'avevano già letta. */}
      <SettingRow name={tr('board.settings.responseLanguage')} help={tr('board.settings.responseLanguageTitle')}>
        <Select
          value={s.language || 'inherit'}
          onChange={(v) => patch({ language: v })}
          ariaLabel={tr('board.settings.responseLanguage')}
          align="right"
          className="max-w-[55%]"
          testId="board-language"
          options={[
            { value: 'inherit', label: tr('board.settings.langInherit') },
            { value: 'it', label: 'Italiano' },
            { value: 'en', label: 'English' },
          ]}
        />
      </SettingRow>

      <SettingRow name={tr('board.settings.fullMcp')} help={tr('board.settings.fullMcpTitle')} controlId={`${ids}-fullMcp`}>
        <input id={`${ids}-fullMcp`} type="checkbox" checked={s.dispatchMcp === 'inherit'} onChange={(e) => patch({ dispatchMcp: e.target.checked ? 'inherit' : 'bridge-only' })} className="h-3.5 w-3.5 accent-emerald-500" />
      </SettingRow>
      </SettingsSection>

      <SettingsSection label={tr('board.settings.sec.where')}>
      <label className="flex min-h-6 cursor-pointer items-center justify-between coarse:min-h-11">
        <span>{tr('board.settings.isolateWorktree')}</span>
        <input type="checkbox" checked={s.dispatchUseWorktree} onChange={(e) => patch({ dispatchUseWorktree: e.target.checked })} className="h-3.5 w-3.5 accent-emerald-500" />
      </label>

      <SettingRow
        name={tr('board.settings.fanout')}
        label={<>{tr('board.settings.fanout')} <span className="text-app-text-muted">(fan-out)</span></>}
        help={tr('board.settings.fanoutTitle')}
      >
        <div className="flex gap-0.5">
          {FANOUT_CHOICES.map((n: number) => (
            <button
              key={n}
              disabled={!s.dispatchUseWorktree}
              onClick={() => patch({ dispatchFanOut: n })}
              className={`rounded px-1.5 py-0.5 disabled:opacity-40 ${
                (s.dispatchFanOut || 1) === n ? 'bg-emerald-500/80 text-white' : 'bg-black/5 dark:bg-white/5 text-app-text-secondary enabled:hover:bg-white/10'
              }`}
            >{n}</button>
          ))}
        </div>
      </SettingRow>
      {/* Fan-out here and auto-merge in «Consegna» are greyed out without the
          worktree. The reason used to live only in their hover `title`, which
          a finger never sees: it is a visible line now. */}
      {!s.dispatchUseWorktree && (
        <p className="text-mini leading-snug text-app-text-muted" data-testid="board-settings-needs-worktree">
          {tr('board.settings.needsWorktree')}
        </p>
      )}
      {s.dispatchUseWorktree && (s.dispatchFanOut || 1) > 1 && (
        <p className="text-mini text-amber-800/80 dark:text-amber-300/80">
          {tr('board.settings.fanoutWarn', { n: s.dispatchFanOut ?? 1 })}
        </p>
      )}

      {/* La condizione del BOARD, detta dove si accende l'impostazione invece
          che scoperta a ogni task. Prima ogni dispatch moriva con «worktree
          richiesto ma il progetto non è un repo git registrato»: il messaggio
          era corretto e arrivava alla persona sbagliata. */}
      {s.dispatchUseWorktree && (s as { worktreeReady?: true | 'no-git' | 'nested-worktree' }).worktreeReady === 'no-git' && (
        <p className="text-mini leading-snug text-amber-800/90 dark:text-amber-300/90">
          {tr('board.settings.notRepoWarn')}
        </p>
      )}
      {s.dispatchUseWorktree && (s as { worktreeReady?: true | 'no-git' | 'nested-worktree' }).worktreeReady === 'nested-worktree' && (
        <p className="text-mini leading-snug text-amber-800/90 dark:text-amber-300/90">
          {tr('board.settings.nestedWorktreeWarn')}
        </p>
      )}
      </SettingsSection>

      {/* ACCORPA / SEPARA: whether this project shares a parent's board. Drawn once the
          project row is known (a folder that is not a registered project has no family). */}
      {family.loaded && (family.parent || family.hasChildren || family.choices.suggested.length + family.choices.others.length > 0) && (
        <SettingsSection label={tr('family.section')}>
          <ProjectFamilySettings family={family} />
        </SettingsSection>
      )}

      {/* The chat channel of the project: picker + read-only latest messages. */}
      {family.own && (
        <SettingsSection label={tr('projectChannel.section')}>
          <ProjectChannelView project={family.own} onChanged={family.replaceRow} />
        </SettingsSection>
      )}

      {/* THE WORKFLOW RULES OF THIS BOARD (`shared/workflow.ts`): the CI phase
          and the paths a person must look at. The columns are not a choice. */}
      {workflow && onWorkflowChanged && (
        <SettingsSection label={tr('board.settings.sec.workflow')}>
          <WorkflowSettings projectId={projectId} workflow={workflow} onChanged={onWorkflowChanged} onError={onError} />
        </SettingsSection>
      )}

      {/* La modalità notturna ha una CARD sua, non una casella in mezzo alle
          altre: l'interruttore è la parte piccola, la parte utile è lo stato —
          sta dispacciando o è in attesa, e per quale motivo. Vedi
          `NightModeCard.tsx`. */}
      <SettingsSection label={tr('board.settings.sec.when')}>
        <NightModeCard
          projectId={projectId}
          enabled={!!s.nightMode}
          until={s.nightModeUntil || '10:00'}
          onChange={patch}
        />
      </SettingsSection>

      {/* Auto-merge e checks stanno insieme perché parlano dello stesso momento:
          l'agent ha consegnato. Uno decide se quel lavoro entra in main da solo,
          l'altro cosa deve passare prima che entri in review. Erano separati da
          una riga sulla MCP, che è di un altro discorso. */}
      <SettingsSection label={tr('board.settings.sec.delivery')}>
        <SettingRow name={tr('board.settings.autoMerge')} help={tr('board.settings.autoMergeTitle')} controlId={`${ids}-autoMerge`}>
          <input id={`${ids}-autoMerge`} type="checkbox" checked={s.dispatchAutoMerge} disabled={!s.dispatchUseWorktree} onChange={(e) => patch({ dispatchAutoMerge: e.target.checked })} className="h-3.5 w-3.5 accent-emerald-500 disabled:opacity-40" />
        </SettingRow>
        <SettingRow name={tr('board.settings.delegateSightOk')} help={tr('board.settings.delegateSightOkTitle')}>
          <Switch checked={!!s.delegateSightOk} onChange={(v) => { void patch({ delegateSightOk: v }); }} label={tr('board.settings.delegateSightOk')} />
        </SettingRow>
        <DelegatedSightOkList projectId={projectId} />
        <BoardStepOwners projectId={projectId} key={String(s.dispatchAutoMerge)} />
        <ReviewChecksField checks={s.reviewChecks} onSave={(reviewChecks) => patch({ reviewChecks })} />
        <KickoffRulesField projectId={projectId} value={s.kickoffRules ?? ''} onSave={(kickoffRules) => patch({ kickoffRules })} />
        <DeployCommandField
          value={s.deployCommand}
          suggestion={(s as { deployCommandSuggestion?: string | null }).deployCommandSuggestion ?? null}
          onSave={(deployCommand) => patch({ deployCommand })}
        />
      </SettingsSection>
      </div>
      </details>
    </div>
  );
}

/**
 * The working rules of this board, carried into the kickoff of every agent it
 * starts. Free text, one rule per line; saved on blur like the checks above.
 */
function KickoffRulesField({ projectId, value, onSave }: { projectId: string; value: string; onSave: (v: string) => Promise<boolean> }) {
  const tr = useT();
  const help = useFieldHelp(tr('board.settings.kickoffRules'), tr('board.settings.kickoffRulesTitle'));
  const [text, setText, clearText, rulesConflict] = useTextDraft(`board:${projectId}:kickoff-rules`, value);
  const dirty = text !== value;
  const commit = () => {
    if (!dirty || rulesConflict) return;
    if (text.trim() === value.trim()) { clearText(); return; }
    void onSave(text.trim()).then((ok) => { if (ok) clearText(text); });
  };
  return (
    <div className="space-y-1">
      <DraftConflict conflict={rulesConflict} />
      <TextArea
        testId="board-kickoff-rules"
        label={<>{tr('board.settings.kickoffRules')} <span className="text-app-text-muted">{tr('board.settings.kickoffRulesHint')}</span></>}
        labelAction={help.button}
        labelNote={help.note}
        filled
        value={text}
        maxLength={8000}
        onChange={setText}
        onBlur={commit}
        rows={Math.min(8, Math.max(2, text.split('\n').length))}
      />
      {dirty && <p className="text-mini text-app-text-muted">{tr('board.settings.saveOnBlur')}</p>}
    </div>
  );
}

/**
 * The generic analogue of the auto-merge switch above, for a board whose
 * "done" runs an external deploy command instead of merging to main. Free
 * text and NOT a toggle: it never runs by itself, it only turns the post-
 * approve PROPOSAL (comment + "Deploya ora" button) on or off — see
 * `Task.deployState` and `server/routes/tasks.ts`.
 */
function DeployCommandField({ value, suggestion, onSave }: {
  value: string;
  suggestion: string | null;
  onSave: (v: string) => void;
}) {
  const tr = useT();
  const help = useFieldHelp(tr('board.settings.deployCommand'), tr('board.settings.deployCommandTitle'));
  const [draft, setDraft] = useState<string | null>(null);
  const text = draft ?? value;
  const commit = () => {
    if (draft === null) return;
    setDraft(null);
    if (draft.trim() === value.trim()) return;
    onSave(draft.trim());
  };
  return (
    <div className="space-y-1">
      <TextField
        testId="board-deploy-command"
        label={tr('board.settings.deployCommand')}
        labelAction={help.button}
        labelNote={help.note}
        filled
        mono
        verbatim
        value={text}
        onChange={setDraft}
        onBlur={commit}
        onKeyDown={(e) => { if (e.key === 'Enter') e.currentTarget.blur(); }}
        placeholder={tr('board.settings.deployCommandPlaceholder')}
      />
      {!value && suggestion && (
        <p className="text-mini text-app-text-muted">
          {tr('board.settings.deployCommandSuggestion', { cmd: suggestion })}{' '}
          <button
            type="button"
            data-testid="board-deploy-command-use-suggestion"
            onClick={() => onSave(suggestion)}
            className="text-emerald-400 hover:underline"
          >{tr('board.settings.deployCommandUseSuggestion')}</button>
        </p>
      )}
    </div>
  );
}

/**
 * UNA SEZIONE DEL PANNELLO — un titolo e le sue righe.
 *
 * Il pannello era dieci righe di seguito, tutte con lo stesso peso: effort,
 * modello, lingua, worktree, fan-out, notturna, auto-merge, MCP, checks. Senza
 * gerarchia non si legge, si scandisce — e soprattutto la prima riga era
 * l'interruttore GLOBALE, che in cima a una lista piatta si legge come
 * un'impostazione di questa board («le impostazioni della board non mi sembrano
 * ben fatte», chi usa la app, 13/08).
 *
 * Il titolo non è decorazione: è la risposta alla domanda che ogni riga
 * poneva da sola — «questo vale per chi?». Il filetto sopra separa i gruppi
 * SENZA aggiungere una seconda scatola: il pannello è già dentro un bordo, e un
 * riquadro dentro un riquadro renderebbe ogni gruppo un oggetto a sé.
 */
/**
 * The board's workflow rules. There is one set of columns (the standard five
 * plus CI), so there is nothing to pick: only the rules beside them.
 */
function WorkflowSettings({ projectId, workflow, onChanged, onError }: {
  projectId: string;
  workflow: BoardWorkflowView;
  onChanged: (w: BoardWorkflowView) => void;
  onError: (e: string) => void;
}) {
  const chip = (on: boolean) => `rounded px-1.5 py-0.5 ${on ? 'bg-emerald-500/80 text-white' : 'bg-black/5 dark:bg-white/5 text-app-text-secondary hover:bg-black/5 dark:hover:bg-white/10'}`;
  if (!workflow.rules) return null;
  return (
    <div className="space-y-2" data-testid="board-workflow-rules">
      <WorkflowRulesEditor projectId={projectId} workflow={workflow} onChanged={onChanged} onError={onError} chip={chip} />
      <TriageModesEditor projectId={projectId} onError={onError} chip={chip} />
    </div>
  );
}

const TRIAGE_KINDS = ['version', 'branch', 'dependency', 'duplicate', 'newVersion', 'closeVersion', 'moveDate'] as const;
const TRIAGE_MODES = ['apply', 'propose', 'off'] as const;

/** For each thing the triage decides: apply it, propose it, or leave it alone. */
function TriageModesEditor({ projectId, onError, chip }: { projectId: string; onError: (e: string) => void; chip: (on: boolean) => string }) {
  const tr = useT();
  const boards = useMemo(() => [projectId], [projectId]);
  const { modes, setMode } = useTriage(boards);
  if (!modes) return null;
  return (
    <div className="space-y-1.5" data-testid="board-triage-modes">
      <p className="text-compact font-medium text-app-text">{tr('board.settings.triage')}</p>
      {TRIAGE_KINDS.map((kind) => (
        <div key={kind} role="radiogroup" aria-label={tr(`board.settings.triage.${kind}`)} className="flex flex-wrap items-center gap-1 text-mini">
          <span className="min-w-0 flex-1 text-app-text-secondary">{tr(`board.settings.triage.${kind}`)}</span>
          {TRIAGE_MODES.map((mode) => (
            <button
              key={mode} type="button" role="radio" aria-checked={modes[kind] === mode} data-testid={`triage-mode-${kind}-${mode}`}
              className={`${chip(modes[kind] === mode)} coarse:min-h-11 coarse:min-w-11`}
              onClick={() => void setMode(kind, mode).catch((e) => onError(e instanceof Error ? e.message : String(e)))}
            >{tr(`board.settings.triage.mode.${mode}`)}</button>
          ))}
        </div>
      ))}
    </div>
  );
}

/**
 * The rules beside the columns: whether accepted work is measured with main in
 * the CI column before it lands, and which paths of THIS repository a person
 * must look at (the generic ones, dependencies, CI, interface files, security,
 * are already in the code). One path per line, `pattern # why`; saved on blur.
 */
function WorkflowRulesEditor({ projectId, workflow, onChanged, onError, chip }: {
  projectId: string;
  workflow: BoardWorkflowView;
  onChanged: (w: BoardWorkflowView) => void;
  onError: (e: string) => void;
  chip: (on: boolean) => string;
}) {
  const tr = useT();
  const help = useFieldHelp(tr('board.settings.workflow.paths'), tr('board.settings.workflow.pathsTitle'));
  const own = workflow.ownRules?.personPaths ?? [];
  const saved = personPathsToText(own);
  const [text, setText, clearText, pathsConflict] = useTextDraft(`board:${projectId}:person-paths`, saved);
  const ciMode = workflow.rules?.ciPhase ?? 'after';
  const write = async (patch: Parameters<typeof boardApi.setWorkflowRules>[1]) => {
    try { onChanged(await boardApi.setWorkflowRules(projectId, patch)); return true; }
    catch (e) { onError(e instanceof Error ? e.message : 'workflow save failed'); return false; }
  };
  const commit = () => {
    if (text === saved || pathsConflict) return;
    void write({ personPaths: personPathsFromText(text) }).then((ok) => { if (ok) clearText(text); });
  };
  return (
    <>
      <CiPhaseControl mode={ciMode} onPick={(ciPhase) => write({ ciPhase })} chip={chip} />
      <DraftConflict conflict={pathsConflict} />
      <TextArea
        testId="board-workflow-paths"
        label={<>{tr('board.settings.workflow.paths')} <span className="text-app-text-muted">{tr('board.settings.workflow.pathsHint')}</span></>}
        labelAction={help.button}
        labelNote={help.note}
        filled
        mono
        verbatim
        value={text}
        onChange={setText}
        onBlur={commit}
        rows={Math.min(8, Math.max(2, text.split('\n').length))}
        placeholder={'client/src/** # interface\nscripts/** # the judge'}
      />
      {text !== saved && <p className="text-mini text-app-text-muted">{tr('board.settings.saveOnBlur')}</p>}
    </>
  );
}

function SettingsSection({ label, first, children }: { label: string; first?: boolean; children: React.ReactNode }) {
  return (
    <div className={first ? 'space-y-2' : 'space-y-2 border-t border-app-border-subtle pt-2'}>
      <p className="text-mini font-semibold uppercase tracking-wide text-app-text-muted">{label}</p>
      {children}
    </div>
  );
}

/**
 * I comandi del gate pre-review, uno per riga. Testo libero e non una lista di
 * checkbox su script noti: i comandi buoni sono composti (`bun run typecheck &&
 * bun test`), cambiano da board a board, e un menu di scelte fisse costringerebbe
 * a scegliere quello sbagliato.
 *
 * Si salva su blur / ⌘↵ e non a ogni tasto: un PATCH per carattere farebbe partire
 * un salvataggio a metà comando.
 */
function ReviewChecksField({ checks, onSave }: { checks: ReviewCheck[]; onSave: (c: ReviewCheck[]) => Promise<boolean> }) {
  const tr = useT();
  const help = useFieldHelp(tr('board.settings.checks'), tr('board.settings.checksTitle'));
  const asText = (list: ReviewCheck[]) => list.map((c) => c.cmd).join('\n');
  const saved = asText(checks);
  // With no draft the text shown IS the saved one, so a change made from
  // another window (or the parser's normalisation) shows by itself.
  // Never in the browser storage: a command may carry a token.
  const [draft, setDraft] = useState<string | null>(null);
  const text = draft ?? saved;
  const dirty = text !== saved;

  const commit = () => {
    if (!dirty) return;
    const next = text.split('\n').map((l) => l.trim()).filter(Boolean).map((cmd) => ({ name: cmd, cmd }));
    if (asText(next) === saved) { setDraft(null); return; }
    void onSave(next).then((ok) => { if (ok) setDraft((now) => (now === text ? null : now)); });
  };

  return (
    <div className="space-y-1">
      <TextArea
        testId="board-review-checks"
        label={<>{tr('board.settings.checks')} <span className="text-app-text-muted">{tr('board.settings.oneCmdPerLine')}</span></>}
        labelAction={(
          <span className="flex shrink-0 items-center gap-2">
            {/* The cap comes from `shared/board.ts`: written here by hand it said 5
                while the server enforced 6, so a board with six checks showed 6/5. */}
            {checks.length > 0 && <span className="text-mini text-app-text-muted">{checks.length}/{MAX_CHECKS}</span>}
            {help.button}
          </span>
        )}
        labelNote={help.note}
        filled
        mono
        verbatim
        value={text}
        onChange={setDraft}
        onBlur={commit}
        rows={Math.min(5, Math.max(2, text.split('\n').length))}
        placeholder={'bun run typecheck\nbun test'}
      />
      {dirty && <p className="text-mini text-app-text-muted">{tr('board.settings.saveOnBlur')}</p>}
    </div>
  );
}
