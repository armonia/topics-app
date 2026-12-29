// @covers KANBAN-VERSION-COMMENTS-01
import { Database } from "bun:sqlite";
import { beforeEach, expect, test } from "bun:test";
import { PLAN_HIERARCHY_DDL } from "../db/test-schema";
import { createArea, createMilestone, deleteArea, deleteMilestone, updateMilestone } from "./plan";
import { saveBigCard } from "./plan-big-card";
import { addVersionComment, listVersionComments } from "./plan-version-comments";

let db: Database;
let web: string;
let api: string;

beforeEach(() => {
  db = new Database(":memory:");
  db.run("CREATE TABLE tasks (id TEXT PRIMARY KEY, project_id TEXT, text TEXT, status TEXT, archived INTEGER DEFAULT 0)");
  db.run(PLAN_HIERARCHY_DDL);
  db.run("PRAGMA foreign_keys = ON");
  web = (createArea(db, { projectId: "p", name: "Web" }) as { id: string }).id;
  api = (createArea(db, { projectId: "p", name: "Api" }) as { id: string }).id;
});

const milestone = (areaId: string, title = "Launch") => (createMilestone(db, { areaId, title }) as { id: string }).id;
const say = (content: string, title = "Launch") => addVersionComment(db, "user", { projectId: "p", title, content }).comment;
const read = (title = "Launch") => listVersionComments(db, "p", title).map((c) => c.content);

test("a comment is kept with its signer and attachments, under any writing of the title", () => {
  milestone(web);
  const { comment } = addVersionComment(db, "agent:abc", { projectId: "p", title: "  LAUNCH ", content: " hello ", media: ["/tmp/a.png", "relative.png", 3] });
  expect(comment).toMatchObject({ projectId: "p", author: "agent:abc", content: "hello", media: ["/tmp/a.png"] });
  expect(read()).toEqual(["hello"]);
});

test("refusals: no title, no such version, nothing said", () => {
  milestone(web);
  expect(() => listVersionComments(db, "p", null)).toThrow("projectId and title are required");
  expect(() => say("x", "Ghost")).toThrow("version not found");
  expect(() => say("   ")).toThrow("content is required");
});

test("renaming milestone by milestone moves the comments with the last one", () => {
  const [a, b] = [milestone(web), milestone(api)];
  say("kept");
  updateMilestone(db, a, { title: "Release" });
  expect(read()).toEqual(["kept"]);
  updateMilestone(db, b, { title: "Release" });
  expect(read("Release")).toEqual(["kept"]);
});

test("renaming through the big card moves them too", () => {
  milestone(web);
  say("kept");
  saveBigCard(db, "p", { title: "Launch", newTitle: "Release" });
  expect(read("Release")).toEqual(["kept"]);
});

test("they go with the last branch of a deleted version, not before", () => {
  const a = milestone(web);
  milestone(api);
  say("gone later");
  deleteMilestone(db, a);
  expect(read()).toEqual(["gone later"]);
  deleteArea(db, api);
  milestone(web);
  expect(read()).toEqual([]);
});
