/** Stand-ins for services the parity test does not boot: the same code on both sides. */
import { ScheduledCardsError } from "../../server/schedule/cards-service";
import { WaitRefused } from "../../server/mail/waits/store";
import { PrWaitRefused } from "../../server/pr-waits/service";

/** `cardTurnIsLive` of the land module, which is another voice. */
export const cardTurnIsLive = (t: { assignedTopicId: string | null; dispatchState: string | null }, running: unknown[]) =>
  !!t.assignedTopicId && (t.dispatchState === "running" || running.length > 0);

export function fakeScheduledCards() {
  const cards = new Map<string, any>();
  let n = 0;
  const find = (id: string) => {
    const card = cards.get(id);
    if (!card) throw new ScheduledCardsError("scheduled card not found", 404);
    return card;
  };
  return {
    list: (projectId: string) => [...cards.values()].filter((c) => c.projectId === projectId),
    create: (input: any) => {
      if (!input.cron) throw new ScheduledCardsError("a rule is required", 400);
      const card = { id: `sched-${++n}`, ...input, awaitingOwner: input.enabled === false };
      cards.set(card.id, card);
      return card;
    },
    setEnabled: (id: string, _p: string, enabled: boolean) => Object.assign(find(id), { enabled }),
    update: (id: string, _p: string, input: any) => Object.assign(find(id), JSON.parse(JSON.stringify(input))),
    remove: (id: string) => void cards.delete(id),
  };
}

export function fakeMailWaits() {
  const waits = new Map<string, any>();
  let n = 0;
  return {
    create: (input: any) => {
      if (input.mailbox !== "work") throw new WaitRefused("mailbox not declared");
      const wait = { ...input, id: `wait-${++n}`, fromMatch: input.from, matchedMessageId: input.subjectContains ? "msg-1" : null, expiresAt: "2030-01-01T00:00:00.000Z" };
      waits.set(wait.id, wait);
      return { wait, matched: !!input.subjectContains };
    },
    get: (id: string) => waits.get(id) ?? null,
    cancel: (id: string) => waits.delete(id),
    view: (owner?: { id: string }) => [...waits.values()].filter((w) => !owner || w.ownerId === owner.id).map((w) => ({ id: w.id, ownerKind: w.ownerKind })),
  };
}

export function fakePrWaits() {
  return {
    get: (id: string) => (id === "pr-1" || id === "pr-other" ? { id, sessionKey: id === "pr-1" ? "s1" : "s2" } : null),
    cancel: (_id: string) => true,
    create: (input: any) => {
      if (!input.repo) throw new PrWaitRefused("repo is required");
      return { id: "pr-1", expiresAt: input.expiresAt || "none", number: Number.isNaN(input.prNumber) ? "nan" : input.prNumber };
    },
  };
}
