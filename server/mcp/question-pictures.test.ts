/**
 * A question that speaks of photos or screenshots carries them, through the
 * three tools an agent asks with.
 *
 * @covers ASK-13
 */
import { describe, expect, test } from "bun:test";
import { callCommentTask } from "./board-tools";
import { callAskOpenQuestion } from "./goal-tools";
import { callAskUserQuestion } from "./human-prompt-tools";
import type { ParsedArgs } from "../../scripts/lib/topics-http";

const args = { sessionKey: "topic:t", baseUrl: "http://127.0.0.1:1" } as unknown as ParsedArgs;
const shot = import.meta.path; // any file that exists

function server() {
  const sent: string[] = [];
  const fetchImpl = (async (url: string) => {
    sent.push(String(url));
    return new Response(JSON.stringify({ answers: {}, question: { id: "q" }, id: "c" }), { headers: { "content-type": "application/json" } });
  }) as unknown as typeof fetch;
  return { sent, fetchImpl };
}

const ask = {
  chat: (question: string, images: string[] | undefined, f: typeof fetch) =>
    callAskUserQuestion(args, { questions: [{ question, images, options: [{ label: "A" }, { label: "B" }] }] }, f),
  pinned: (question: string, images: string[] | undefined, f: typeof fetch) =>
    callAskOpenQuestion(args, { question, images }, f),
  card: (question: string, media: string[] | undefined, f: typeof fetch) =>
    callCommentTask(args, { task_id: "x", content: question, options: ["A", "B"], media }, f),
};

describe.each(Object.entries(ask))("%s", (_name, send) => {
  test.each(["Quale schermata preferisci?", "Guarda le foto: va bene così?", "Do the screenshots look right?"])(
    "refuses «%s» with nothing attached, and nothing reaches the person",
    async (question) => {
      const { sent, fetchImpl } = server();
      await expect(send(question, undefined, fetchImpl)).rejects.toThrow("carries none");
      expect(sent).toEqual([]);
    },
  );

  test.each([
    ["with the picture attached", "Quale schermata preferisci?", [shot]],
    ["declared as nothing to look at", "Dove salvo le foto caricate?", []],
    ["about something else", "Unisco `shared/ask-images.ts` in un file solo?", undefined],
  ])("sends a question %s", async (_case, question, pictures) => {
    const { sent, fetchImpl } = server();
    await send(question, pictures, fetchImpl);
    expect(sent).toHaveLength(1);
  });
});

test("each question of one panel carries its own, and an option label counts", async () => {
  const { sent, fetchImpl } = server();
  const questions = [
    { question: "Quale?", options: [{ label: "A", image: shot }, { label: "B" }] },
    { question: "E il resto?", options: [{ label: "Come nello screenshot" }, { label: "No" }] },
  ];
  await expect(callAskUserQuestion(args, { questions }, fetchImpl)).rejects.toThrow("carries none");
  expect(sent).toEqual([]);
});

test("a delivery that only offers the board action is not a question", async () => {
  const { sent, fetchImpl } = server();
  await callCommentTask(args, { task_id: "x", content: "Schermate pronte.", options: ["Landa su main"] }, fetchImpl);
  expect(sent).toHaveLength(1);
});

test("a comment without options is not a question", async () => {
  const { sent, fetchImpl } = server();
  await callCommentTask(args, { task_id: "x", content: "Schermate pronte." }, fetchImpl);
  expect(sent).toHaveLength(1);
});
