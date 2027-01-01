/**
 * The questions `parity-queues.test.ts` puts to `src/bin/parity-queues.rs`: how
 * the driver is started and the shape of what it is asked. Not a server.
 */
import { startDriver } from "./driver-capacity";

export const startQueuesDriver = () => startDriver("parity-queues");

export type TurnEndInfo = { end: string; cause?: string; detail?: string };
export type ContentBlock = { kind: string; text?: string; [key: string]: unknown };

// The broker of heavy commands.

export type BrokerStep = {
  do: "machine" | "request" | "renew" | "release" | "status";
  ms?: number; mem?: number | null; cpu?: number | null; dead?: number[];
  label?: string; pid?: number | null; id?: string;
  /** The id of the n-th answer. */
  of?: number;
};

// One job at a time per key.

export type SerialJob = { key: string; name: string; turns: number; fails: boolean; nested: Array<{ key: string; name: string }> };

// The integration queue.

type Script = { verdict?: string; why?: string; fault?: string; commit?: string | null; measured?: string[]; throws?: string };
export interface World {
  landed?: boolean; maxBatch?: number;
  solo?: string[]; soloFails?: string[];
  merged?: string[]; mergedFails?: string[]; direct?: string[]; directFails?: string[];
  /** The card stops being wanted after this many questions; `wantedFailsAt` is the question that throws. */
  wantedFor?: Record<string, number>; wantedFailsAt?: Record<string, number>;
  conflicting?: string[]; bad?: string[]; badTogether?: string[];
  /** By measure: what replaces the answer, and the cards asked for meanwhile. */
  measures?: Record<string, Script>; during?: Record<string, string[]>;
  onLand?: Record<string, string[]>;
  landFails?: string[]; bounceFails?: string[];
  givesUp?: boolean; giveUpFails?: string[]; abandons?: boolean; abandonFails?: string[];
  bisect?: { throws?: string; answer?: { guilty: string[]; why?: Record<string, string> } | null };
}

// The late answer of a closed turn.

export type LateStep = { on: "text" | "thinking" | "done" | "aborted" | "error" | "heard" | "dropped"; text?: string; message?: { result?: string; turnEnd?: TurnEndInfo } };
export interface LateQuestion {
  row: { content?: string; thinking?: string; blocks?: ContentBlock[] } | null | "throw";
  live: { content: string; thinking: string; blocks: ContentBlock[] };
  closed: boolean; direct: boolean; topicId?: string; saveEvery: number; saveFailsAt?: number; now: number;
  steps: LateStep[];
}

// A command of a session in the server's line.

export interface PlaceQuestion { raw?: string; base: string | null; grants: boolean; stop: "never" | "before" | "base" | "wait"; label: string }
