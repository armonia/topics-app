/**
 * @covers RUSTSRV-03
 */
import { expect, test } from "bun:test";
import { answerFrontPublish, closeChannel, openChannel } from "./front-channel";

const ask = (headers: Record<string, string>, body = `{"type":"x"}`) =>
  new Request("http://127.0.0.1/__front/publish", { method: "POST", headers, body });

test("only the front itself can publish a frame", async () => {
  const secret = openChannel();
  const frames: object[] = [];
  const publish = (frame: object) => void frames.push(frame);
  expect(answerFrontPublish(ask({}), publish)).toBeNull();
  expect(answerFrontPublish(ask({ "x-topics-front": "guess" }), publish)).toBeNull();
  // A request the front forwarded for somebody carries the secret and a caller.
  expect(answerFrontPublish(ask({ "x-topics-front": secret, "x-topics-front-peer": "10.0.0.2" }), publish)).toBeNull();
  expect((await answerFrontPublish(ask({ "x-topics-front": secret }), publish))?.status).toBe(204);
  expect((await answerFrontPublish(ask({ "x-topics-front": secret }, "[]"), publish))?.status).toBe(400);
  expect(frames).toEqual([{ type: "x" }]);
  closeChannel();
});
