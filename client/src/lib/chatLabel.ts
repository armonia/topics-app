import { UNNAMED_CHAT } from '../../../shared/chat-name';

/**
 * The name of a chat as a person reads it. A chat nobody has named yet is stored
 * as `UNNAMED_CHAT`, and the servers compare that value to know they may name it:
 * it is translated here, when it is drawn, and never saved translated.
 */
export function chatLabel(name: string | null | undefined, tr: (key: string) => string): string {
  return !name || name === UNNAMED_CHAT ? tr('pane.chat.newTitle') : name;
}
