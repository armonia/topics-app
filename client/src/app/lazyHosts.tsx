import { lazy, type ComponentProps, type ComponentType } from 'react';
// Type-only: the menu stays in its own chunk.
import type { ContextMenu as ContextMenuBody } from '../components/Modals/ContextMenu';
import { lazyWarm } from '../lib/lazyWarm';
import { retryingNamed } from '../lib/chunkReloadGuard';
import { loadTopicTree } from '../state/pane/panePreload';

// Lazy-load components that are only shown on demand
export const DeleteChatHost = lazy(() => import('../components/Modals/DeleteChatHost'));
export const NewTopicModal = lazy(() => import('../components/Modals/NewTopicModal').then(m => ({ default: m.NewTopicModal })));
// Shown once, to whoever opens Topics for the first time: its forms (the API key one comes from
// Settings) stay out of the entry every start downloads.
export const FirstRunHost = lazyWarm(retryingNamed('FirstRunHost', async () => {
  const { FirstRunHost } = await import('../components/FirstRun/FirstRunHost');
  return { FirstRunHost };
}, 'FirstRunHost'), (m) => m.default);
export const ChangelogModal = lazy(async () => {
  const { ChangelogModal: C } = await import('../components/ChangelogModal');
  return { default: C };
});
export const KeyboardShortcuts = lazy(() => import('../components/Shared/KeyboardShortcuts').then(m => ({ default: m.KeyboardShortcuts })));
export const FileSearch = lazy(() => import('../components/Project/FileSearch').then(m => ({ default: m.FileSearch })));
export const TopicTree = lazyWarm(loadTopicTree, (m) => m.TopicTree);
export const Inbox = lazyWarm(retryingNamed('Inbox', async () => {
  const { Inbox } = await import('../components/Sidebar/Inbox');
  return { Inbox };
}, 'Inbox'), (m) => m.default);
export const PairingApproval = lazyWarm(retryingNamed('PairingApproval', async () => {
  const { PairingApproval } = await import('../components/Auth/PairingApproval');
  return { PairingApproval };
}, 'PairingApproval'), (m) => m.default);
export const InAppBanners = lazyWarm(retryingNamed('InAppBanners', async () => {
  const { InAppBanners } = await import('../components/Notifications/InAppBanners');
  return { InAppBanners };
}, 'InAppBanners'), (m) => m.default);
export const PushEnrollPrompt = lazyWarm(retryingNamed('PushEnrollPrompt', async () => {
  const { PushEnrollPrompt } = await import('../components/Notifications/PushEnrollPrompt');
  return { PushEnrollPrompt };
}, 'PushEnrollPrompt'), (m) => m.default);
export const TopicContextMenu: ComponentType<ComponentProps<typeof ContextMenuBody>> = lazyWarm(retryingNamed('ContextMenu', async () => {
  const { ContextMenu } = await import('../components/Modals/ContextMenu');
  return { ContextMenu };
}, 'ContextMenu'), (m) => m.default);

/** Only the installed app has a shell to update. */
export const UpdaterToast = lazyWarm(retryingNamed('UpdaterToast', async () => {
  const { UpdaterToast } = await import('../components/UpdaterToast');
  return { UpdaterToast };
}, 'UpdaterToast'), (m) => m.default);

/** The computer's notice and its words arrive with the first heat. */
export const HeatNotice = lazyWarm(retryingNamed('HeatNotice', async () => {
  const { HeatNotice } = await import('../components/System/HeatNotice');
  return { HeatNotice };
}, 'HeatNotice'), (m) => m.default);

/** The boot wait of this server as primary: shown only while writes are held. */
export const PrimaryHoldNotice = lazyWarm(retryingNamed('PrimaryHoldNotice', async () => {
  const { PrimaryHoldNotice } = await import('../components/System/PrimaryHoldNotice');
  return { PrimaryHoldNotice };
}, 'PrimaryHoldNotice'), (m) => m.default);

export const PlanNotice = lazyWarm(retryingNamed('PlanNotice', async () => {
  const { PlanNotice } = await import('../components/System/PlanNotice');
  return { PlanNotice };
}, 'PlanNotice'), (m) => m.default);

/** The person's signing key: the alarm, the offer, the approval. Asked for with the first drawing, never on demand. */
export const PersonKeyNotice = lazyWarm(retryingNamed('PersonKeyNotice', async () => {
  const { PersonKeyNotice } = await import('../components/PersonKeyNotice');
  return { PersonKeyNotice };
}, 'PersonKeyNotice'), (m) => m.default);

export const VoiceLoop = lazyWarm(retryingNamed('VoiceLoop', async () => {
  const { VoiceLoop } = await import('./VoiceLoop');
  return { VoiceLoop };
}, 'VoiceLoop'), (m) => m.default);
