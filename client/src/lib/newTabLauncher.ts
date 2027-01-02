/**
 * Turns the new tab into what was asked, where it stands (NEWTAB-ARC-05).
 *
 * In a project window the seat replaces the pane itself. In the app's own row
 * the pane is RENAMED (`PANE_ID_REMAP`, as a draft becoming a topic): same
 * place, same `stableKey`, so the tab does not blink, move or double.
 *
 * What belongs to ANOTHER project than the one the tab is in opens there, and
 * the tab goes: a tab lives in one window.
 */
import { provisionalName, UNNAMED_CHAT } from '../../../shared/chat-name';
import type { SendMessageOptions } from '../hooks/chatShared';
import type { Pane } from '../types';
import { createDraftPaneId, createPaneId, createProjectSingletonPaneId, getPaneConfig, isProjectSingletonPaneType } from '../state/pane/adapters';
import { usePaneStore } from '../state/pane/store';
import { cancelDescent, noteBornSending, notePromotion } from '../state/composerHandoff';
import { holdArrivals } from '../state/tabArrivals';
import { draftTextKey, registerProjectNewChat, setDraftDirty } from '../state/draftPane';
import { DEFAULT_TOPIC_ICON } from './topicIcons';
import { markTabPermanent } from './previewTabs';
import { bornWith, safeStore, writeDraftPicks } from './composerMemory';
import { basename } from './path-utils';
import { writeTypedText } from './typedTextStorage';
import { buildTerminalSessionBody, TERMINAL_AGENT_LABELS } from './terminalAgents';
import { createTerminalSession, renameTerminalSession } from './terminalActions';
import { setPendingTerminalPaste } from './pendingTerminalPaste';
import { sizesByPath } from '../components/Chat/attachmentSizes';
import { uploadImages, withAttachedFiles, withContextFiles } from './messageAttachments';
import { releaseBlankBrowser } from './blankBrowser';
import { leaveFileForProject, newTabDeps, registerNewTabLauncher, type NewTabLauncher, type NewTabSeat, type NewTabTarget } from './newTabLaunch';

const NAME_WAIT_MS = 1500;

/** What the app hands over, read when it is needed: this chunk loads after it. */
const at = newTabDeps;

/** The tab leaves; nothing to reopen, it never held anything. */
const vacate = (seat: NewTabSeat) => {
  if (seat.elsewhere) { seat.elsewhere(); return; }
  releaseBlankBrowser(seat.paneId);
  if (seat.replace) { seat.replace(null); return; }
  usePaneStore.getState().dispatch({ type: 'PURGE_ORPHAN_PANE', payload: { id: seat.paneId } });
  at().setOpenPanels((prev) => prev.filter((id) => id !== seat.paneId));
};

/** Can the tab itself become something of this project? */
const fits = (seat: NewTabSeat, projectPath: string | undefined) => !seat.elsewhere && projectPath === seat.projectPath;

/** The tab becomes `pane`, in its place. */
const settle = (seat: NewTabSeat, pane: Pane) => {
  if (seat.replace) {
    seat.replace(pane);
    releaseBlankBrowser(seat.paneId);
    return;
  }
  // Before the rename, as `promoteDraft` does: the first render that sees
  // the new id must already know which tab it was.
  notePromotion(seat.paneId, pane.id);
  markTabPermanent(pane.id);
  usePaneStore.getState().dispatch({
    type: 'PANE_ID_REMAP',
    payload: { from: seat.paneId, to: pane.id, updates: { url: undefined, titleSource: undefined, ...pane } },
  });
  at().setOpenPanels((prev) => prev.map((id) => (id === seat.paneId ? pane.id : id)));
  window.dispatchEvent(new CustomEvent('topics:pane-id-remap', { detail: { from: seat.paneId, to: pane.id } }));
  // The rename reads as a draft that has just sent, whose composer slides down:
  // here there was no composer, and the new one is painted at its place.
  cancelDescent(pane.id);
  if (at().focusedPanelIdRef.current === seat.paneId) at().setFocusedPanelId(pane.id);
  releaseBlankBrowser(seat.paneId);
};

const seedComposer = (id: string, text: string) => {
  try { writeTypedText(text.length, () => localStorage.setItem(draftTextKey(id), text)); } catch { /* storage denied: the field opens empty */ }
  setDraftDirty(id, true);
};

async function openChat(target: Extract<NewTabTarget, { kind: 'chat' }>, seat: NewTabSeat): Promise<boolean> {
  const { projectPath, draft, images = [], filePath, picks } = target;
  let text = target.text?.trim() ?? '';
  const options: SendMessageOptions = {};
  if (images.length > 0) {
    const { sized, failed } = await uploadImages(images);
    // Sending the words without the picture they are about is worse than
    // not sending: the field still holds both.
    if (failed > 0) { at().toast.error(at().tr('newTab.imageFailed')); return false; }
    text = withAttachedFiles(sized.map(([path]) => path), text);
    options.mediaSizes = await sizesByPath(sized);
  }
  if (filePath) text = await withContextFiles([filePath], text);

  if (!projectPath) {
    let draftId: string;
    if (!fits(seat, undefined)) {
      const opened = await at().openNewChat(picks && ((id) => {
        writeDraftPicks(safeStore(), id, picks);
        // An empty chat already open read its memory at birth: this one tells it.
        window.dispatchEvent(new CustomEvent('topics:draft-picks', { detail: { topicId: id } }));
      }));
      if (typeof opened !== 'string') return false;
      draftId = opened;
      vacate(seat);
    } else {
      draftId = createDraftPaneId();
      at().settleOtherEmptyChats(draftId);
      at().setDraftMeta((prev) => ({ ...prev, [draftId]: { createdAt: new Date().toISOString() } }));
      if (draft) seedComposer(draftId, draft);
      if (picks) writeDraftPicks(safeStore(), draftId, picks);
      settle(seat, { id: draftId, type: 'chat', title: '' });
    }
    if (draft && !fits(seat, undefined)) {
      window.dispatchEvent(new CustomEvent('topics:seed-composer', { detail: { topicId: draftId, text: draft } }));
    }
    if (text) await at().promoteDraft(draftId, text, options);
    return true;
  }

  const release = holdArrivals();
  try {
    const topic = await at().createTopic({ name: provisionalName(target.text ?? '') || UNNAMED_CHAT, nameSource: 'auto', icon: DEFAULT_TOPIC_ICON, color: '#0066ff', projectPath, ...(picks && bornWith(picks)) });
    if (!topic) { at().toast.error(at().tr('newTab.chatFailed')); return false; }
    if (!text) {
      registerProjectNewChat(topic.id, projectPath);
      if (draft) seedComposer(topic.id, draft);
      at().settleOtherEmptyChats(topic.id);
    }
    // Sent before the pane exists, so its first frame already has the
    // message; and a turn in flight is not covered by the pane's first read
    // of a history that does not hold it yet.
    if (text) {
      noteBornSending(topic.id);
      void at().sendMessage(topic.sessionKey, text, options);
    }
    if (fits(seat, projectPath)) {
      settle(seat, { id: createPaneId('chat', topic.id), type: 'chat', topicId: topic.id, title: topic.name });
    } else {
      at().openProject(projectPath);
      at().focusChatInProject(projectPath, topic.id);
      vacate(seat);
    }
    return true;
  } finally { release(); }
}

async function openTerminal(target: Extract<NewTabTarget, { kind: 'terminal' }>, seat: NewTabSeat): Promise<boolean> {
  const { projectPath, agent, command, title, cwd } = target;
  const body = buildTerminalSessionBody(agent, { cwd: cwd ?? projectPath, skipPermissions: at().skipPermissions });
  const release = holdArrivals();
  try {
    const data = await createTerminalSession(body, at().toast, at().tr);
    if (!data) return false;
    if (command) setPendingTerminalPaste(data.id, command, { run: true });
    at().terminalOps.markRecentlyCreated(data.id);
    const name = title ?? (data.name || TERMINAL_AGENT_LABELS[agent]);
    // As a rename, not in the create: a shell left to itself is named after
    // its folder, and three scripts of one project would read the same.
    // Named before the tab is it, or it wears the folder's name until the
    // roster catches up; a slow server only gives up the wait, not the name.
    if (title) await Promise.race([renameTerminalSession(data.id, title, at().toast, at().tr), new Promise((done) => setTimeout(done, NAME_WAIT_MS))]);
    at().terminalOps.addOptimisticSession({
      id: data.id, name, createdAt: data.createdAt, cwd: data.cwd, command: data.command, clients: 0, topicId: data.topicId, type: data.type,
    });
    if (fits(seat, projectPath)) {
      settle(seat, { id: createPaneId('terminal', data.id), type: 'terminal', title: name, terminalType: agent, preview: false });
    } else if (projectPath) {
      at().openProject(projectPath);
      at().showTerminalInProject(projectPath, data.id);
      vacate(seat);
    } else {
      at().showTerminal(data.id);
      vacate(seat);
    }
    return true;
  } finally { release(); }
}

const launch: NewTabLauncher = async (target, seat) => {
  switch (target.kind) {
    case 'chat': return openChat(target, seat);
    case 'terminal': return openTerminal(target, seat);
    case 'file':
      if (fits(seat, target.projectPath)) {
        settle(seat, { id: createPaneId('file'), type: 'file', filePath: target.path, title: basename(target.path), preview: false });
      } else {
        leaveFileForProject(target.projectPath, target.path);
        at().openProject(target.projectPath);
        window.dispatchEvent(new Event('topics:project-file-waiting'));
        vacate(seat);
      }
      return true;
    case 'view':
      if (fits(seat, target.projectPath) && isProjectSingletonPaneType(target.type)) {
        settle(seat, { id: createProjectSingletonPaneId(target.projectPath, target.type), type: target.type, title: getPaneConfig(target.type).label });
      } else {
        at().openView(target.projectPath, target.type);
        vacate(seat);
      }
      return true;
    case 'reopen': {
      // Asked before this tab goes, in one tick: never both on screen.
      const reopened = at().reopenClosedTab(target.record);
      vacate(seat);
      await reopened;
      return true;
    }
    case 'close':
      vacate(seat);
      return true;
  }
};

registerNewTabLauncher(launch);
