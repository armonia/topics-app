/**
 * The questions of a card whose agent works on a NODE: they come here with the run's report, and the answers go back
 * over the run's own channel, without stopping it. A node that has no such road (older, or the Claude cloud) gets the
 * answer in the brief of a new run, as a person's late comment does (`node-late-comment.ts`).
 */
import type { OpenQuestion } from "../../shared/open-questions";
import type { NodeRunReport } from "./node-client";
import type { NodeSlot, RemoteNodeHost } from "./task-dispatcher-remote-node";

/** `taken`: the node hands it to its agent. `closed`: the agent withdrew the question meanwhile. `no_road`: this node cannot take one. */
export type NodeAnswerOutcome = "taken" | "closed" | "no_road";

/** Written on the card when the agent had already withdrawn the question the person answered. */
export const ANSWER_TOO_LATE = "La domanda era già stata ritirata dall'agente quando la tua risposta è arrivata: resta scritta qui."; // allow-italian: a card note for the person

type FetchPictures = (taskId: string, node: NodeSlot, of: { id: string; media: string[] }) => Promise<{ media: string[] | undefined }>;

export function createNodeQuestions(host: RemoteNodeHost, fetchPictures: FetchPictures) {
  const { svc, log } = host;
  /** Questions already brought here: their pictures are fetched once. */
  const brought = new Set<string>();

  async function withPicturesHere(taskId: string, node: NodeSlot, q: OpenQuestion): Promise<OpenQuestion> {
    const here = async (path: string | undefined): Promise<string | undefined> =>
      path ? (await fetchPictures(taskId, node, { id: q.id, media: [path] })).media?.[0] : undefined;
    const images = (await Promise.all((q.images ?? []).map(here))).filter((p) => p !== undefined);
    const options = await Promise.all(q.options.map(async ({ image, ...o }) => {
      const local = await here(image);
      return local ? { ...o, image: local } : o;
    }));
    const { images: _there, ...rest } = q;
    return { ...rest, ...(images.length ? { images } : {}), options };
  }

  return {
    /** An older node does not send the list: absent is «does not say», not «asks nothing». */
    async mirror(taskId: string, node: NodeSlot, report: Pick<NodeRunReport, "questions">): Promise<void> {
      if (!report.questions) return;
      try {
        const listed: OpenQuestion[] = [];
        for (const q of report.questions) {
          listed.push(brought.has(q.id) ? q : await withPicturesHere(taskId, node, q));
          brought.add(q.id);
        }
        const changed = svc.mirrorQuestions(taskId, listed);
        if (changed) host.emit(changed);
      } catch (err) { log(`node: questions of ${taskId} not mirrored`, err); }
    },

    /** Hands the node the answers it is owed. `no_road` = the caller starts the run over with them in its brief. */
    async handOver(taskId: string, node: NodeSlot): Promise<NodeAnswerOutcome | null> {
      const owed = svc.owedAnswers(taskId);
      if (!owed) return null;
      // `change`: the node may hold an earlier answer to the same question, which this one replaces.
      const answers = owed.answers.map(({ id, answer }) => ({ id, answer, change: true as const }));
      const send = host.client?.answerRun;
      if (!send || node.delegation) return "no_road";
      let outcome: NodeAnswerOutcome;
      try { outcome = await send({ baseUrl: node.baseUrl, token: node.token, runId: node.runId, answers }); }
      catch (err) { log(`node: answers of ${taskId} not sent, tried again at the next round`, err); return null; }
      if (outcome === "no_road") return outcome;
      const task = svc.answersHandedOver(taskId, owed.answers);
      if (task) host.emit(task);
      if (outcome === "closed") {
        try { svc.addComment({ taskId, author: "system", kind: "service", content: ANSWER_TOO_LATE }); } catch { /* best-effort */ }
      }
      return outcome;
    },
  };
}
