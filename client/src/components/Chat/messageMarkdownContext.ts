/**
 * The chat's own markdown components (code with its buttons, diagrams, images)
 * for whoever draws a message inside a chat. A context and not an import: they
 * live in `MessageContent`, which itself draws messages between sessions.
 * Empty outside a chat (a card's comments): plain markdown, as there.
 */
import { createContext, type Context } from 'react';
import type { Components } from 'react-markdown';

export const MessageMarkdownContext: Context<Components> = createContext<Components>({});
