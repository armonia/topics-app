import { createContext } from 'react';

/** The chat a finished reply belongs to: where the corrections of its text blocks go (FILE-32). */
export const SuggestChatContext = createContext<string | null>(null);

/** A block that holds prose, not code. */
export const isTextBlock = (language: string) => ['', 'text', 'txt', 'md', 'markdown', 'mail', 'email'].includes(language.toLowerCase());
