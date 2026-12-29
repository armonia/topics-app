/**
 * Who means the evidence folder of one chat, among the texts that cite the
 * folder of every chat's. Same cases in `native/server-chat-api/src/deletion/mentions/tests.rs`.
 *
 * @covers CHAT-DELETE-01
 */
import { expect, test } from "bun:test";
import { Claims } from "./chat-mentions";

const A = "f41d5711-685d-4801-824e-7a0f8f211ff6";
const B = "8a173d19-0c2b-4c55-9b1e-2d3e4f5a6b7c";
const MEDIA = "/home/ada/.topics/media";
const CONTAINERS = [`${MEDIA}/chat-evidence`, `${MEDIA}/chat-attachments`];

/** Does `text`, written elsewhere, keep this file of A? */
function keeps(text: string, file = `${MEDIA}/chat-evidence/${A}/frames/photo-from-a-command.png`): boolean {
  const claims = new Claims([file], [MEDIA], CONTAINERS);
  claims.read(text);
  return claims.shared.has(file);
}

test.each([
  ["both chats in braces", `ls ~/.topics/media/chat-evidence/{${B},${A}}/*.png`],
  ["many chats in braces", `ls ~/.topics/media/chat-evidence/{${`${B},`.repeat(8)}${A}}/*.png`],
  ["the id in a variable", `ID=${A}; open ~/.topics/media/chat-evidence/$ID/*.png`],
  ["the id in a variable in braces", `ID=${A}; open "~/.topics/media/chat-evidence/\${ID}/x.png"`],
  ["from inside the folder", `cd ~/.topics/media/chat-evidence && open ${A}/*.png`],
  ["a piece of the id", "ls ~/.topics/media/chat-evidence/*824e*/"],
  ["the start of the id", "ls ~/.topics/media/chat-evidence/f41d*/"],
  ["a short start of the id", "ls ~/.topics/media/chat-evidence/f4*/"],
])("%s keeps the files of the chat", (_, text) => {
  expect(keeps(text)).toBe(true);
  expect(keeps(JSON.stringify([{ input: { command: text } }]))).toBe(true);
});

test("a list of every chat's folder keeps nothing", () => {
  const list = `ls ~/.topics/media/chat-evidence\n${B}\n${A}\nnotes.txt\n`;
  expect(keeps(list)).toBe(false);
  // As a tool result is stored: the line break after the id is not a path.
  expect(keeps(JSON.stringify([{ input: { command: "ls ~/.topics/media/chat-evidence/" }, result: list }]))).toBe(false);
});

test.each([
  ["a pattern that spans every chat", "ls ~/.topics/media/chat-evidence/*/*.png"],
  ["another chat's folder", `ls ~/.topics/media/chat-evidence/{${B},notes}/ ~/.topics/media/chat-evidence/*9b1e*/`],
  ["a variable with no id beside", "open ~/.topics/media/chat-evidence/$ID/x.png"],
  ["a one-letter name in braces, as code writes it", "f'~/.topics/media/chat-evidence/{d}/x.png'"],
  ["one letter between wildcards", "ls ~/.topics/media/chat-evidence/*a*/"],
  ["a dash between wildcards", "ls ~/.topics/media/chat-evidence/*-*/"],
  ["two letters that sit inside the id", "ls ~/.topics/media/chat-evidence/85*/"],
])("%s keeps nothing", (_, text) => {
  expect(keeps(text)).toBe(false);
});

test("the folder's name before the archive keeps what was moved", () => {
  const moved = `${MEDIA}/chat-attachments/${A}/frames/photo-from-a-command.png`;
  expect(keeps(`the shots are in ~/.topics/media/chat-evidence/${A}/`, moved)).toBe(true);
  expect(keeps(`the shots are in ~/.topics/media/chat-evidence/${A}/frames`, moved)).toBe(true);
  expect(keeps("ls ~/.topics/media/chat-evidence/*824e*/", moved)).toBe(true);
  expect(keeps(`the shots are in ~/.topics/media/chat-evidence/${B}/`, moved)).toBe(false);
});
