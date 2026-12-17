import { describe, expect, it } from "bun:test";
import { dispatchTopicIsLive } from "./dispatch-topic-live";

/**
 * @covers KANBAN-10
 */
describe("dispatchTopicIsLive", () => {
  it("counts a missing topic as gone", () => {
    expect(dispatchTopicIsLive(null)).toBe(false);
    expect(dispatchTopicIsLive(undefined)).toBe(false);
  });
  it("counts an archived topic as gone, like a deleted one", () => {
    expect(dispatchTopicIsLive({ archived: true })).toBe(false);
    expect(dispatchTopicIsLive({ archived: 1 })).toBe(false);
  });
  it("keeps a live topic", () => {
    expect(dispatchTopicIsLive({ archived: false })).toBe(true);
    expect(dispatchTopicIsLive({})).toBe(true);
  });
});
