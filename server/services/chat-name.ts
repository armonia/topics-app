/**
 * THE NAME OF A CHAT, asked to the model: what the work is, in the chat's own
 * language, short enough to read in a column. The first words of a message say
 * how it starts, not what it is about.
 */
import { ripulisci } from "./task-title";

interface Said { role: string; content: string }

/** What the composer wraps around the person's words: attachments and quoted files are not the subject. */
function words(content: string): string {
  return content
    .replace(/\[Context files\][\s\S]*?\[\/Context files\]/g, "")
    .replace(/^\[Attached file: .*\]$/gm, "")
    .replace(/```[\s\S]*?```/g, "")
    .trim();
}

function talk(messages: readonly Said[], second: boolean): string {
  const said = messages.map((m) => ({ who: m.role === "user" ? "User" : "Assistant", text: words(m.content) })).filter((m) => m.text);
  // The first look reads what was asked and the first answer, the second where
  // the talk got to since.
  const answered = said.findIndex((m) => m.who === "Assistant");
  const asked = said.filter((m) => m.who === "User");
  const picked = second ? [...asked.slice(0, 1), ...asked.slice(1).slice(-4)] : said.slice(0, answered + 1 || 3);
  return picked.map((m) => `${m.who}: ${m.text.slice(0, m.who === "User" ? 700 : 300)}`).join("\n\n");
}

const RULES =
  "Rules: 3 to 6 words, in the language the User writes in. Name the work, the thing and what is done to it, not how the message begins. " +
  "Skip preambles («could we», «I would like», «vorrei», «puoi»). Keep the proper names that tell it apart. The User says what the work is, the Assistant only helps to understand it; when the User asks for several things, name the main one. " +
  "Sentence case, no quotes, no emoji, no final period, no prefix such as «Title:».";

/** `current` set = the second look: the answer SAME keeps the name. */
export function chatNamePrompt(messages: readonly Said[], current?: string): string {
  const ask = current
    ? `This chat is called «${current}». If that still says what the work is about, reply only SAME. If the talk has moved to a different subject, reply only with a new name.`
    : "Give this chat a name. Reply only with the name.";
  return `${ask}\n${RULES}\n\nDo not answer the messages below, they are only what the chat is about.\n<chat>\n${talk(messages, !!current)}\n</chat>`;
}

/** The model's answer as a name, or null when it is not one (an error, a sentence, a list). */
export function readChatName(raw: string): string | null {
  const plain = (raw ?? "").replace(/\p{Extended_Pictographic}|\u200d|\ufe0f/gu, "");
  const name = ripulisci(plain)?.replace(/\s+/g, " ").replace(/[.,;:]+$/, "").trim();
  if (!name || /^same$/i.test(name)) return null;
  return name.length <= 60 && name.split(" ").length <= 9 ? name : null;
}
