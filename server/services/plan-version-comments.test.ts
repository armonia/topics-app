// @covers KANBAN-VERSION-COMMENTS-01
import { Database } from "bun:sqlite";
import { beforeEach, expect, test } from "bun:test";
import { PLAN_HIERARCHY_DDL } from "../db/test-schema";
import { createArea, createMilestone, deleteArea, deleteMilestone, linkTask, unlinkTask, updateMilestone } from "./plan";
import { leaveVersions } from "./plan-leave";
import { saveBigCard } from "./plan-big-card";
import { addVersionComment, listVersionComments } from "./plan-version-comments";

let db: Database;
let web: string;
let api: string;

beforeEach(() => {
  db = new Database(":memory:");
  db.run("CREATE TABLE tasks (id TEXT PRIMARY KEY, project_id TEXT, text TEXT, status TEXT, archived INTEGER DEFAULT 0, parent_task_id TEXT)");
  db.run(PLAN_HIERARCHY_DDL);
  db.run("PRAGMA foreign_keys = ON");
  web = (createArea(db, { projectId: "p", name: "Web" }) as { id: string }).id;
  api = (createArea(db, { projectId: "p", name: "Api" }) as { id: string }).id;
});

const milestone = (areaId: string, title = "Launch") => (createMilestone(db, { areaId, title }) as { id: string }).id;
const allowed = (path: string) => path.startsWith("/media/");
const say = (content: string, title = "Launch") => addVersionComment(db, "user", { projectId: "p", title, content }, allowed).comment;
const read = (title = "Launch") => listVersionComments(db, "p", title).map((c) => c.content);

test("a comment is kept with its signer and attachments, under any writing of the title", () => {
  milestone(web);
  const { comment } = addVersionComment(db, "agent:abc", { projectId: "p", title: "  LAUNCH ", content: " hello ", media: ["/media/a.png", "relative.png", 3] }, allowed);
  expect(comment).toMatchObject({ projectId: "p", author: "agent:abc", content: "hello", media: ["/media/a.png"] });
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

test("an attachment outside the allowed folders is dropped, as on a card", () => {
  milestone(web);
  const { comment } = addVersionComment(db, "user", { projectId: "p", title: "Launch", content: "key", media: ["/home/me/.ssh/id_rsa", "/media/ok.png"] }, allowed);
  expect(comment.media).toEqual(["/media/ok.png"]);
  expect(() => addVersionComment(db, "user", { projectId: "p", title: "Launch", media: ["/etc/passwd"] }, allowed)).toThrow("content is required");
});

/** A version with no area: the card alone holds its title. */
const loose = (taskId: string, title = "Launch") => {
  db.query("INSERT OR IGNORE INTO tasks (id, project_id, text, status) VALUES (?, 'p', 't', 'todo')").run(taskId);
  db.query("INSERT INTO plan_loose_cards (task_id, project_id, title, created_at) VALUES (?, 'p', ?, 'now')").run(taskId, title);
};
/** A new version with the old title must start empty. */
const reborn = () => { loose("fresh"); return read(); };

test("they go when the last card with no area moves into a milestone of another title", () => {
  loose("a");
  say("old talk");
  linkTask(db, "a", milestone(web, "Other"));
  expect(reborn()).toEqual([]);
});

test("they go when the last card with no area is unlinked, not before", () => {
  loose("a");
  loose("b");
  say("old talk");
  unlinkTask(db, "a");
  expect(read()).toEqual(["old talk"]);
  unlinkTask(db, "b");
  expect(reborn()).toEqual([]);
});

test("they go when a big card takes the last card of a version with no area", () => {
  loose("a");
  say("old talk");
  saveBigCard(db, "p", { title: "Other", branches: [{ area: null, cards: ["a"] }] });
  expect(reborn()).toEqual([]);
});

test("they go when the last card with no area changes board", () => {
  loose("a");
  say("old talk");
  leaveVersions(db, "a");
  expect(reborn()).toEqual([]);
});

test("a rename does not bring back what was said under the new title", () => {
  milestone(web);
  db.query("INSERT INTO plan_version_comments (id, project_id, title_key, author, content, created_at) VALUES ('o', 'p', 'release', 'user', 'left over', 'now')").run();
  say("kept");
  saveBigCard(db, "p", { title: "Launch", newTitle: "Release" });
  expect(read("Release")).toEqual(["kept"]);
});
