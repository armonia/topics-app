/** The shapes of a GitHub run and of a merge queue verdict that the CI tools and the board share. */

export type GithubStep = {
  name: string;
  status: string;
  conclusion: string | null;
};
export type GithubJob = {
  id: number;
  name: string;
  status: string;
  conclusion: string | null;
  html_url?: string;
  steps?: GithubStep[];
};
/** A call's answer: a value, or the error it came back with. Never an exception. */
export type Got<T> = { ok: true; value: T } | { ok: false; error: string };

export type QueueRedVerdict =
  | { kind: "none" }
  /** The learner has not read this group yet: too early to blame the card. */
  | { kind: "unread" }
  | { kind: "hold"; tests: string[] }
  | { kind: "cured"; tests: string[] }
  /** The card waited past the cap for a repair that is not on main: judged as any other. */
  | { kind: "expired"; tests: string[] };
