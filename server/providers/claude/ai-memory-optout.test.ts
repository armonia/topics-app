/**
 * @covers AIMEM-01
 */
import { describe, expect, test } from "bun:test";
import { applyAiMemoryOptOut, AI_MEMORY_SKIP_ENV } from "./cli-launch";

describe("ai-memory opt-out of throwaway runs", () => {
  test("a run in a temp directory is skipped", () => {
    expect(applyAiMemoryOptOut({}, "/private/tmp/scratch")[AI_MEMORY_SKIP_ENV]).toBe("1");
    expect(applyAiMemoryOptOut({}, "/var/folders/ab/cd/T/giu")[AI_MEMORY_SKIP_ENV]).toBe("1");
  });
  test("worktree agents and project chats keep writing to the memory", () => {
    expect(applyAiMemoryOptOut({}, "/home/u/.topics/worktrees/app/x")[AI_MEMORY_SKIP_ENV]).toBeUndefined();
    expect(applyAiMemoryOptOut({}, "/home/u/Projects/app")[AI_MEMORY_SKIP_ENV]).toBeUndefined();
    expect(applyAiMemoryOptOut({}, "/tmpfoo/x")[AI_MEMORY_SKIP_ENV]).toBeUndefined();
    expect(applyAiMemoryOptOut({}, null)[AI_MEMORY_SKIP_ENV]).toBeUndefined();
  });
});
