/**
 * Text seen on the app's own surfaces (empty panes, the chat, git, the editor), in English: the mirror of `i18n-surfaces-it.ts`.
 */
import type { Dict } from './i18n-types';

const SURFACES_EN: Dict = {
  'surface.chatNotFound': 'Chat not found',
  'surface.plan.reject': 'Decline',
  'surface.plan.proposed': 'Proposed plan',
  'surface.activity.since': '{what} for ',
  'surface.activity.working': 'Working',
  'surface.activity.yourTurnDone': 'Your turn · finished ',
  'surface.activity.yourTurn': 'Your turn',
  'surface.activity.ago': ' ago',
  'surface.git.branchName': 'branch-name',
  'surface.git.remoteName': 'name',
  'surface.git.init': 'Create',
  'surface.git.binary': 'Binary file: git has no text diff for it.',
  'surface.git.tooLarge': 'File too large for the side-by-side view (over 100 KB).',
  'surface.git.branches': 'Branches',
  'surface.git.historyFailed': 'Could not read the history',
  'surface.media.noVideo': 'This browser cannot play video.',
  'surface.share.device': 'device',
  'surface.share.person': 'person',
  'surface.share.team': 'team',
};

export default SURFACES_EN;
