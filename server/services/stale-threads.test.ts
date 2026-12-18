/**
 * @covers STALE-THREADS-01
 */
import { describe, expect, test } from "bun:test";
import { findStaleThreads, queryStaleThreads, type DiscordThread } from "./stale-threads";

const EPOCH = 1420070400000;
const now = Date.now();
const idAgo = (h: number) => String(BigInt(Math.floor(now - h * 3_600_000 - EPOCH)) << 22n);
const th = (over: Partial<DiscordThread> & { h: number }): DiscordThread => ({
  id: "1", owner_id: "B", name: "t", thread_metadata: {}, last_message_id: idAgo(over.h), ...over,
});

describe("findStaleThreads", () => {
  test("keeps only open, bot-owned, idle threads without a status dot", () => {
    const threads = [
      th({ id: "1", h: 30, name: "old" }),
      th({ id: "2", h: 2, name: "fresh" }),
      th({ id: "3", h: 90, thread_metadata: { archived: true } }),
      th({ id: "4", h: 90, owner_id: "X" }),
      th({ id: "5", h: 90, name: "\u{1F552} scheduled" }),
      th({ id: "6", h: 90, name: "\u23F3 running" }),
    ];
    expect(findStaleThreads(threads, "B", now).map((s) => s.name)).toEqual(["old"]);
  });

  test("queryStaleThreads asks who the bot is, then lists the guild's active threads", async () => {
    const calls: string[] = [];
    const call = async (p: string) => {
      calls.push(p);
      return p === "/users/@me" ? { id: "B" } : { threads: [th({ id: "1", h: 30 })] };
    };
    const r = await queryStaleThreads(call, "G", now);
    expect(calls).toEqual(["/users/@me", "/guilds/G/threads/active"]);
    expect(r[0].id).toBe("1");
  });
});
