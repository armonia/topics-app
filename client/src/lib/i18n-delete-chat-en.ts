/** «Delete forever»: the menu row and its confirmation. */
import type { Dict } from './i18n-types';

const DELETE_CHAT_EN: Dict = {
  'deleteChat.menu': 'Delete forever',
  'deleteChat.title': 'Delete this chat forever?',
  'deleteChat.loading': 'Checking what it touches…',
  'deleteChat.goes': 'Everything of “{name}” goes: messages, reasoning and tool calls, attachments and voice notes, screenshots, chat memory, the session transcript and its search entries. This cannot be undone.',
  'deleteChat.counts': 'Messages: {messages}. Files: {files}.',
  'deleteChat.shared': 'Files another chat or a card also uses, which stay: {n}.',
  'deleteChat.children': 'Child chats: {n}. They stay, detached from this one.',
  'deleteChat.running': 'A turn is running: it is stopped before anything is deleted.',
  'deleteChat.cards': 'Memory cards born from this chat. Only the ones you tick are removed:',
  'deleteChat.noOrigin': 'Cards of this memory with no recorded origin: {n}. They stay: which chat they came from is not guessed.',
  'deleteChat.unreachable': 'These engines keep the session in their own program, and Topics cannot delete it: {engines}.',
  'deleteChat.backup': 'Backup copies already made go when they expire.',
  'deleteChat.confirm': 'Delete forever',
  'deleteChat.deleting': 'Deleting…',
  'deleteChat.failed': 'The chat was not deleted. This would not go:',
  'deleteChat.error': 'The chat was not deleted: {error}',
  'deleteChat.part.turn': 'the running turn',
  'deleteChat.part.transcript': 'the session transcript',
  'deleteChat.part.files': 'the attachments',
  'deleteChat.part.memory': 'the chat memory',
  'deleteChat.part.memoryCards': 'the ticked memory cards',
  'deleteChat.part.search': 'the search entries',
  'deleteChat.part.database': 'the messages in the database',
};

export default DELETE_CHAT_EN;
