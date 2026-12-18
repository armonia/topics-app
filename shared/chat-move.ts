/**
 * Where a move puts a chat (card 43ff321b): one shape for the server's
 * decision (`server/lib/chat-move.ts`), the move route, the window's menu and
 * drag (`client/src/lib/chatMove.ts`) and the undo every answer carries.
 *
 * `parent`: the session key (or topic id) of the chat to nest under, `null` to
 * stand alone, absent to keep the parent it has. `projectPath`: the project
 * folder, `null` for no project, absent to keep it. A move into a project also
 * takes the chat out from under its parent unless `parent` says otherwise.
 */
export interface ChatDestination {
  parent?: string | null;
  projectPath?: string | null;
}
