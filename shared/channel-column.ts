/** A project's chat channels as the column lists them, and one channel's conversation as it is read (`/api/agent-channels/column`, `/conversation`). */

export interface ChannelColumnRow {
  projectPath: string;
  chat: string;
  /** `discord`, `whatsapp`…; empty when the channel service's data cannot be read. */
  service: string;
  name: string | null;
  /** The last thing said there, received or answered (ms). */
  last: number;
  state: "working" | "failed" | null;
  /** When the latest messages of other people arrived, oldest first; an agent's and the owner's own are not in it. */
  arrivals: number[];
  /** The service, or its line to this chat, does not answer. `why` is what it says of itself. */
  down: boolean;
  why: string | null;
}

export interface ChannelColumn { rows: ChannelColumnRow[] }

export interface ChannelLine {
  id: string;
  who: string;
  by: "person" | "agent" | "service";
  text: string;
  t: number;
  thread: string | null;
}

export interface ChannelConversation {
  lines: ChannelLine[];
  /** The agents' answers are kept from here on: before it only what was received is known. Null: no answer is kept. */
  answersFrom: number | null;
  /** The agent at work on the last message. */
  answering: string | null;
  /** The channel's page in its own app, when the service knows it. */
  link: string | null;
}
