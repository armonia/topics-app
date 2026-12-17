/**
 * client/src/lib/i18n-chat-move-en.ts - the MOVE gesture's strings, in English (card 43ff321b).
 *
 * The mirror of `i18n-chat-move-it.ts`, which says what is in here.
 */
import type { Dict } from './i18n-types';

const CHAT_MOVE_EN: Dict = {
  'chatMove.menu.move': 'Move',
  'chatMove.menu.detach': 'Detach',
  'chatMove.grant.label': 'Can move other chats',
  'chatMove.grant.readFailed': 'Cannot read the move permission: {error}',
  'chatMove.grant.writeFailed': 'Cannot save the move permission: {error}',
  'chatMove.picker.title': 'Move “{name}”',
  'chatMove.picker.search': 'Search a chat or a project',
  'chatMove.picker.detach': 'Detach: stand on its own',
  'chatMove.picker.underChat': 'Under a chat',
  'chatMove.picker.noChats': 'No chats',
  'chatMove.picker.more': '{n} more: type to search them',
  'chatMove.picker.inProject': 'In a project',
  'chatMove.picker.outOfProjects': 'Out of projects',
  'chatMove.notice.alreadyThere': '“{name}” is already there',
  'chatMove.notice.alone': '“{name}” now stands on its own',
  'chatMove.notice.under': '“{name}” is now under “{parent}”',
  'chatMove.notice.theChat': 'the chat',
  'chatMove.notice.inProject': '“{name}” is now in the project {project}',
  'chatMove.notice.outOfProjects': '“{name}” is now out of projects',
  'chatMove.notice.back': '“{name}” is back where it was',
  'chatMove.notice.undo': 'Undo',
  'chatMove.notice.undoFailed': 'Could not undo: {error}',
  'chatMove.notice.moveFailed': 'Could not move “{name}”: {error}',
};

export default CHAT_MOVE_EN;
