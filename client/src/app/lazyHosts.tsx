import { lazy } from 'react';
import { lazyWarm } from '../lib/lazyWarm';
import { retryingChunk } from '../lib/chunkReloadGuard';
import { loadTopicTree } from '../state/pane/panePreload';

// Lazy-load components that are only shown on demand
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
export const Inbox = lazy(retryingChunk('Inbox', async () => {
  const { Inbox: Component } = await import('../components/Sidebar/Inbox');
  return { default: Component };
}));
export const PairingApproval = lazy(retryingChunk('PairingApproval', async () => {
  const { PairingApproval: Component } = await import('../components/Auth/PairingApproval');
  return { default: Component };
}));
export const InAppBanners = lazy(retryingChunk('InAppBanners', async () => {
  const { InAppBanners: Component } = await import('../components/Notifications/InAppBanners');
  return { default: Component };
}));
// The boot wait of this server as primary: shown only while writes are held.
export const PrimaryHoldBanner = lazy(retryingChunk('PrimaryHoldBanner', async () => {
  const { PrimaryHoldBanner: Component } = await import('../components/Layout/PrimaryHoldBanner');
  return { default: Component };
}));
export const PushEnrollPrompt = lazy(retryingChunk('PushEnrollPrompt', async () => {
  const { PushEnrollPrompt: Component } = await import('../components/Notifications/PushEnrollPrompt');
  return { default: Component };
}));
export const TopicContextMenu = lazy(retryingChunk('ContextMenu', async () => {
  const { ContextMenu: Component } = await import('../components/Modals/ContextMenu');
  return { default: Component };
}));
