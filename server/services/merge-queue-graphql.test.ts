/**
 * Parsing of the GitHub GraphQL answers the merge queue land depends on: queue state, enqueue and requeue.
 * @covers LAND-23
 */
import { describe, expect, test } from "bun:test";
import { parseEnqueued, parseQueueState, parseRequeueState } from "./merge-queue-graphql";

const queueAnswer = (events: string[]) => JSON.stringify({
  data: { repository: { defaultBranchRef: { name: "main" }, pullRequests: { nodes: [{
    number: 7, state: "OPEN", baseRefName: "main", headRefOid: "abc", mergeCommit: null, autoMergeRequest: null, mergeQueueEntry: null,
    timelineItems: { nodes: events.map((__typename) => ({ __typename })) },
  }] } } },
});

const requeueAnswer = (contexts: object[], mergeable = "MERGEABLE") => JSON.stringify({
  data: { repository: { pullRequest: { id: "PR_x", headRefOid: "abc", mergeable, commits: { nodes: [{ commit: { statusCheckRollup: { contexts: { nodes: contexts } } } }] } } } },
});

describe("parseQueueState", () => {
  test("counts the removals since the head's last push", () => {
    const got = parseQueueState(queueAnswer(["RemovedFromMergeQueueEvent", "PullRequestCommit", "AddedToMergeQueueEvent", "RemovedFromMergeQueueEvent", "AddedToMergeQueueEvent", "RemovedFromMergeQueueEvent"]));
    expect(got).toMatchObject({ number: 7, state: "OPEN", dequeued: true, dequeues: 2, intoDefault: true });
  });
  test("a push after the removal starts over and is not a dequeue", () => {
    expect(parseQueueState(queueAnswer(["RemovedFromMergeQueueEvent", "HeadRefForcePushedEvent"]))).toMatchObject({ dequeued: false, dequeues: 0 });
  });
  test("a base that is not the default branch is false and named", () => {
    const got = parseQueueState(queueAnswer([]).replace('"baseRefName":"main"', '"baseRefName":"topics/rust-port"'));
    expect(got).toMatchObject({ intoDefault: false, base: "topics/rust-port" });
  });
  test("an answer without the base or the default branch leaves intoDefault unknown, not false", () => {
    for (const partial of [queueAnswer([]).replace('"baseRefName":"main",', ""), queueAnswer([]).replace('"defaultBranchRef":{"name":"main"},', "")]) {
      expect(parseQueueState(partial)!.intoDefault).toBeUndefined();
    }
  });
  test("no pull request is null, a malformed answer throws", () => {
    expect(parseQueueState(JSON.stringify({ data: { repository: { pullRequests: { nodes: [] } } } }))).toBeNull();
    expect(() => parseQueueState("{}")).toThrow();
  });
});

describe("parseRequeueState", () => {
  test("only required checks concluded red count", () => {
    const got = parseRequeueState(requeueAnswer([
      { __typename: "CheckRun", name: "e2e (6)", status: "COMPLETED", conclusion: "FAILURE", isRequired: true },
      { __typename: "CheckRun", name: "optional", status: "COMPLETED", conclusion: "FAILURE", isRequired: false },
      { __typename: "CheckRun", name: "unit", status: "COMPLETED", conclusion: "SUCCESS", isRequired: true },
      { __typename: "CheckRun", name: "running", status: "IN_PROGRESS", conclusion: null, isRequired: true },
      { __typename: "StatusContext", context: "legacy", state: "ERROR", isRequired: true },
    ]));
    expect(got).toEqual({ id: "PR_x", headRefOid: "abc", mergeable: "MERGEABLE", requiredRed: ["e2e (6)", "legacy"] });
  });
  test("a green head has no required red", () => {
    expect(parseRequeueState(requeueAnswer([{ __typename: "CheckRun", name: "unit", status: "COMPLETED", conclusion: "SKIPPED", isRequired: true }], "UNKNOWN")).requiredRed).toEqual([]);
  });
});

describe("parseEnqueued", () => {
  test("a queue entry is enqueued, GraphQL errors are a refusal", () => {
    expect(parseEnqueued(JSON.stringify({ data: { enqueuePullRequest: { mergeQueueEntry: { state: "QUEUED" } } } }))).toBe("enqueued");
    expect(() => parseEnqueued(JSON.stringify({ errors: [{ message: "not mergeable" }] }))).toThrow("not mergeable");
    expect(() => parseEnqueued(JSON.stringify({ data: { enqueuePullRequest: null } }))).toThrow();
  });
});
