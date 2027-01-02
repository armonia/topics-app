/**
 * THE ADAPTER CONTRACT (rule P1): one command, JSON on stdin, JSON on stdout.
 *
 *   {"op":"list","cursor":<text|null>,"sinceMs":<epoch ms>,"limit":<n>}
 *     -> {"messages":[Message...],"cursor":<text|null>,"more":<bool>,"expired":<bool>}
 *   {"op":"read","id":"..."}  -> {"body":"..."}
 *   {"op":"draft","key":"...","replyTo":"<message id>"} -> {"id":"..."}   (optional; the key never repeats a draft)
 *   {"op":"watch"}  -> a long running process: one {"changed":true} line per change (optional; a doorbell, the cursor stays the truth)
 *
 *     A bell only brings the next read forward: the cursor stays the truth, and the 60 s round stays as the net.
 *
 * `expired: true` means the cursor is no longer known to the provider: the core
 * asks again with no cursor and a window start (`sinceMs`), never "from now".
 * `list` feeds the receiving round; `read` is the one call of `read_mail` (mail/read); `draft` is called by the rules (P9) and never sends anything.
 */

export interface ContractMessage {
  id: string;
  threadId: string | null;
  messageId: string | null;
  inReplyTo: string | null;
  from: string;
  to: string[];
  subject: string;
  snippet: string;
  authResults: string | null;
  sentAt: string | null;
  receivedAt: string;
}

export interface ListRequest { cursor: string | null; sinceMs: number; limit: number }
export interface ListResponse { messages: ContractMessage[]; cursor: string | null; more: boolean; expired: boolean }

/** One list call: the thing the core needs from an adapter, real or fake. */
export type ListAdapter = (request: ListRequest) => Promise<ListResponse>;

export class AdapterError extends Error {}

