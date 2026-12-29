import { lazy } from 'react';
import { lazyWarm } from '../lib/lazyWarm';
import { retryingNamed } from '../lib/chunkReloadGuard';
import { loadTopicTree } from '../state/pane/panePreload';

// Lazy-load components that are only shown on demand
export const DeleteChatHost = lazy(() => import('../components/Modals/DeleteChatHost'));
export const NewTopicModal = lazy(() => import('../components/Modals/NewTopicModal').then(m => ({ default: m.NewTopicModal })));
// Shown once, to whoever opens Topics for the first time: its forms (the API key one comes from
// Settings) stay out of the entry every start downloads.
export const FirstRunHost = lazy(async () => {
  const { FirstRunHost: F } = await import('../components/FirstRun/FirstRunHost');
  return { default: F };
});
export const ChangelogModal = lazy(async () => {
  const { ChangelogModal: C } = await import('../components/ChangelogModal');
  return { default: C };
});
export const KeyboardShortcuts = lazy(() => import('../components/Shared/KeyboardShortcuts').then(m => ({ default: m.KeyboardShortcuts })));
export const FileSearch = lazy(() => import('../components/Project/FileSearch').then(m => ({ default: m.FileSearch })));
export const TopicTree = lazyWarm(loadTopicTree, (m) => m.TopicTree);
export const Inbox = lazy(retryingNamed('Inbox', async () => {
  const { Inbox } = await import('../components/Sidebar/Inbox');
  return { Inbox };
}, 'Inbox'));
export const PairingApproval = lazy(retryingNamed('PairingApproval', async () => {
  const { PairingApproval } = await import('../components/Auth/PairingApproval');
  return { PairingApproval };
}, 'PairingApproval'));
export const InAppBanners = lazy(retryingNamed('InAppBanners', async () => {
  const { InAppBanners } = await import('../components/Notifications/InAppBanners');
  return { InAppBanners };
}, 'InAppBanners'));
export const PushEnrollPrompt = lazy(retryingNamed('PushEnrollPrompt', async () => {
  const { PushEnrollPrompt } = await import('../components/Notifications/PushEnrollPrompt');
  return { PushEnrollPrompt };
}, 'PushEnrollPrompt'));
export const TopicContextMenu = lazy(retryingNamed('ContextMenu', async () => {
  const { ContextMenu } = await import('../components/Modals/ContextMenu');
  return { ContextMenu };
}, 'ContextMenu'));

/** Only the installed app has a shell to update. */
export const UpdaterToast = lazy(retryingNamed('UpdaterToast', async () => {
  const { UpdaterToast } = await import('../components/UpdaterToast');
  return { UpdaterToast };
}, 'UpdaterToast'));

/** The computer's notice and its words arrive with the first heat. */
export const HeatNotice = lazy(retryingNamed('HeatNotice', async () => {
  const { HeatNotice } = await import('../components/System/HeatNotice');
  return { HeatNotice };
}, 'HeatNotice'));

/** The boot wait of this server as primary: shown only while writes are held. */
export const PrimaryHoldNotice = lazy(retryingNamed('PrimaryHoldNotice', async () => {
  const { PrimaryHoldNotice } = await import('../components/System/PrimaryHoldNotice');
  return { PrimaryHoldNotice };
}, 'PrimaryHoldNotice'));

export const PlanNotice = lazy(retryingNamed('PlanNotice', async () => {
  const { PlanNotice } = await import('../components/System/PlanNotice');
  return { PlanNotice };
}, 'PlanNotice'));
