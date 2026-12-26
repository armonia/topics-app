/** «Elimina per sempre»: la voce di menu e la conferma. A fragment of its own: the catalogues sit near their size ceiling. */
import type { Dict } from './i18n-types';

const DELETE_CHAT_IT: Dict = {
  'deleteChat.menu': 'Elimina per sempre',
  'deleteChat.title': 'Eliminare per sempre questa chat?',
  'deleteChat.loading': 'Controllo cosa tocca…',
  'deleteChat.goes': 'Di «{name}» spariscono messaggi, ragionamenti e chiamate agli strumenti, allegati e vocali, schermate, memoria della chat, trascrizione della sessione e voci nella ricerca. Non si torna indietro.',
  'deleteChat.counts': 'Messaggi: {messages}. File: {files}.',
  'deleteChat.shared': 'File usati anche da un’altra chat o da una card, che restano: {n}.',
  'deleteChat.children': 'Chat figlie: {n}. Restano, staccate da questa.',
  'deleteChat.running': 'C’è un turno in corso: verrà fermato prima di cancellare.',
  'deleteChat.cards': 'Schede di memoria nate da questa chat. Si tolgono solo quelle che spunti:',
  'deleteChat.noOrigin': 'Schede di questa memoria senza provenienza registrata: {n}. Restano, non si indovina da quale chat vengano.',
  'deleteChat.unreachable': 'La sessione di questi motori la tiene il loro programma e Topics non la può cancellare: {engines}.',
  'deleteChat.backup': 'Le copie di backup già fatte spariscono alla loro scadenza.',
  'deleteChat.confirm': 'Elimina per sempre',
  'deleteChat.deleting': 'Elimino…',
  'deleteChat.failed': 'La chat non è stata eliminata. Non si è cancellato:',
  'deleteChat.error': 'La chat non è stata eliminata: {error}',
  'deleteChat.part.turn': 'il turno in corso',
  'deleteChat.part.transcript': 'la trascrizione della sessione',
  'deleteChat.part.files': 'gli allegati',
  'deleteChat.part.memory': 'la memoria della chat',
  'deleteChat.part.memoryCards': 'le schede di memoria scelte',
  'deleteChat.part.search': 'le voci di ricerca',
  'deleteChat.part.database': 'i messaggi nel database',
};

export default DELETE_CHAT_IT;
