/**
 * @covers SUBAGENT-25
 */
import { expect, test , describe } from "bun:test";
import { checkoutMentions, decideRemoteSpawn, localPlaceOf, mandateTieOf, readBrowserWords, relativeToCheckout } from "./subagent-remote-decision";

test("a git repo with no mac-only resource and no explicit CLI runtime may go remote", () => {
  const decision = decideRemoteSpawn({ isGitRepo: true });
  expect(decision.remote).toBeTrue();
  expect(decision.reason).toMatch(/git repository/i);
});

test("a git repo asked with runtime \"topics\" may still go remote", () => {
  const decision = decideRemoteSpawn({ isGitRepo: true, runtime: "topics" });
  expect(decision.remote).toBeTrue();
});

test("a folder with no .git stays local, even with no other reason", () => {
  const decision = decideRemoteSpawn({ isGitRepo: false });
  expect(decision.remote).toBeFalse();
  expect(decision.reason).toMatch(/not a git repository/i);
});

test("an explicit runtime \"claude-code\" stays local even inside a git repo", () => {
  const decision = decideRemoteSpawn({ isGitRepo: true, runtime: "claude-code" });
  expect(decision.remote).toBeFalse();
  expect(decision.reason).toMatch(/claude-code/);
});

test("runtime \"claude-code\" wins over a mac-only resource: one reason is reported, not both", () => {
  const decision = decideRemoteSpawn({ isGitRepo: true, runtime: "claude-code", macOnlyResource: "jarvis" });
  expect(decision.remote).toBeFalse();
  expect(decision.reason).toMatch(/claude-code/);
});

for (const resource of ["macos", "browser", "session", "jarvis"] as const) {
  test(`a live mac-only resource ("${resource}") keeps a git repo local, same mark as a card's stayLocal`, () => {
    const decision = decideRemoteSpawn({ isGitRepo: true, macOnlyResource: resource });
    expect(decision.remote).toBeFalse();
    expect(decision.reason).toMatch(/stayLocal/);
  });
}

test("a mac-only resource on a non-git folder still reports the resource, not the git reason", () => {
  const decision = decideRemoteSpawn({ isGitRepo: false, macOnlyResource: "browser" });
  expect(decision.remote).toBeFalse();
  expect(decision.reason).toMatch(/browser pane/);
});

test("a child needing gh's login stays local: the credential is not in the bundle a node gets", () => {
  const decision = decideRemoteSpawn({ isGitRepo: true, macOnlyResource: "gh" });
  expect(decision.remote).toBeFalse();
  expect(decision.reason).toMatch(/GitHub CLI/);
});

test("a place that exists only on this machine keeps the child here unless a node is asked for explicitly", () => {
  const place = localPlaceOf({ cwd: "/srv/app/server", prompt: "x", ownCheckout: "/srv/app", dataDirs: ["/home/u/.topics"], scratchDirs: ["/tmp"] });
  expect(place).toContain("own checkout");
  expect(decideRemoteSpawn({ isGitRepo: true, localPlace: place }).remote).toBe(false);
  expect(decideRemoteSpawn({ isGitRepo: true, localPlace: place, machine: "node" }).remote).toBe(true);
  expect(decideRemoteSpawn({ isGitRepo: true, machine: "local" }).remote).toBe(false);
  expect(localPlaceOf({ cwd: "/home/u/.topics/x", prompt: "x", ownCheckout: "/srv/app", dataDirs: ["/home/u/.topics"], scratchDirs: [] })).toContain("data folder");
  expect(localPlaceOf({ cwd: "/tmp/w", prompt: "x", ownCheckout: "/srv/app", dataDirs: [], scratchDirs: ["/tmp"] })).toContain("scratch");
  expect(localPlaceOf({ cwd: "/work/p", prompt: "curl http://127.0.0.1:3333/api", ownCheckout: "/srv/app", dataDirs: [], scratchDirs: [] })).toContain("127.0.0.1");
  expect(localPlaceOf({ cwd: "/work/p", prompt: "refactor", ownCheckout: "/srv/app", dataDirs: [], scratchDirs: ["/tmp"] })).toBeNull();
  expect(localPlaceOf({ cwd: "/srv/app2/x", prompt: "x", ownCheckout: "/srv/app", dataDirs: [], scratchDirs: [] })).toBeNull();
});

describe("SUBAGENT-42 — what a mandate names of this machine", () => {
  const dirs = ["/Users/me/.topics", "/tmp", "/Users/me"];
  test("a port or a folder of this machine keeps the child here", () => {
    for (const mandate of ["read http://127.0.0.1:3333/x", "the server listens on port 4173", "the API answers on :8080", "look at /tmp/run.log", "open /Users/me/notes.md"]) {
      expect(mandateTieOf(mandate, dirs)).not.toBeNull();
    }
    for (const mandate of ["refactor server/lib/a.ts", "line 12:5 of a.ts", "the tmp folder of the project"]) {
      expect(mandateTieOf(mandate, dirs)).toBeNull();
    }
  });
  test("the parent's own checkout reads as relative paths, a sibling of it does not", () => {
    const cwd = "/Users/me/.topics/worktrees/app/card";
    expect(relativeToCheckout(`work in ${cwd}: fix ${cwd}/server/a.ts and ~/.topics/worktrees/app/card/b.ts`, cwd, "/Users/me"))
      .toBe("work in .: fix server/a.ts and b.ts");
    expect(relativeToCheckout(`${cwd}-old/a.ts`, cwd, "/Users/me")).toBe(`${cwd}-old/a.ts`);
  });
  test("the paths of the checkout a mandate cites, with what may be punctuation around them", () => {
    const cwd = "/Users/me/app";
    const cited = (mandate: string) => checkoutMentions(mandate, cwd, "/Users/me").map((m) => m.candidates.at(-1));
    expect(cited(`Fix ${cwd}/a.ts:12:5, (~/app/b.ts) and **$HOME/app/c.ts**; work in ${cwd}.`)).toEqual(["a.ts", "b.ts", "c.ts", ""]);
    expect(cited(`${cwd}/app/[id]`)).toEqual(["app/[id"]);
    expect(checkoutMentions(`${cwd}/app/[id]`, cwd, "/Users/me")[0]!.candidates[0]).toBe("app/[id]");
    expect(cited(`${cwd}-old/a.ts ${cwd}.bak /Volumes/x${cwd}/a.ts`)).toEqual([]);
    expect(relativeToCheckout(`/Volumes/x${cwd}/a.ts`, cwd, "/Users/me")).toBe(`/Volumes/x${cwd}/a.ts`);
  });
});

describe("SUBAGENT-42 — the browser words of a mandate on a full machine", () => {
  const free = { holds: null, playwright: null };
  test("a forbidden word counts for nothing", () => {
    for (const mandate of ["Nessun browser.", "Niente build né browser", "Mai vitest o playwright sul Mac.", "Senza aprire il browser", "Non usare il browser pane", "Don't launch Chrome", "no headless browser", "never take a screenshot"]) {
      expect({ mandate, ...readBrowserWords(mandate) }).toEqual({ mandate, ...free });
    }
  });
  test("in doubt the word holds", () => {
    for (const mandate of ["il bottone non apre il browser", "Nessun test, apri il browser", "senza vitest, usa il browser", "Nessun browser tranne per il check finale", "Mai playwright sul Mac: guarda il browser pane", "headless Chrome", "screenshot con Playwright"]) {
      expect({ mandate, held: readBrowserWords(mandate).holds !== null }).toEqual({ mandate, held: true });
    }
  });
  test("headless Playwright work is told apart, and a signed-in session holds it", () => {
    for (const mandate of ["run playwright", "a headless browser", "usa i browser di Playwright", "Playwright headless, nessun login"]) {
      const read = readBrowserWords(mandate);
      expect({ mandate, holds: read.holds, headless: read.playwright !== null }).toEqual({ mandate, holds: null, headless: true });
    }
    expect(readBrowserWords("Playwright sulla sessione loggata").holds).toBe("loggata");
  });
});
