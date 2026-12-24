/**
 * THE NAME OF A CHAT, asked to the model: what the work is, in the chat's own
 * language, short enough to read in a column. The first words of a message say
 * how it starts, not what it is about.
 */
import { ownWords, SECOND_LOOK_AT } from "../../shared/chat-name";
import { readableAnswers } from "../../shared/open-questions";
import { ripulisci } from "./task-title";

interface Said { role: string; content: string }

const words = (content: string): string => readableAnswers(ownWords(content)).replace(/```[\s\S]*?```/g, "").trim();

function talk(messages: readonly Said[], long: boolean): string {
  const said = messages.map((m) => ({ who: m.role === "user" ? "User" : "Assistant", text: words(m.content) })).filter((m) => m.text);
  // A short chat is what was asked and the first answer, a long one is also
  // where the talk got to since.
  const answered = said.findIndex((m) => m.who === "Assistant");
  const asked = said.filter((m) => m.who === "User");
  const picked = long ? [...asked.slice(0, 1), ...asked.slice(1).slice(-4)] : said.slice(0, answered + 1 || 3);
  return picked.map((m) => `${m.who}: ${m.text.slice(0, m.who === "User" ? 700 : 300)}`).join("\n\n");
}

const RULES =
  "Rules: 4 or 5 words, 3 to 6 at the outside: count every word, articles and prepositions included, and drop the least useful until they fit. " +
  "Write in the language the User writes in. Name the work, the thing and what is done to it, in one plain phrase without commas, not how the message begins. " +
  "Skip preambles («could we», «I would like», «vorrei», «puoi»). Keep the proper names that tell it apart. The User says what the work is, the Assistant only helps to understand it; when the User asks for several things, name the main one. " +
  "Good: «Rimborsi clienti di dicembre», «Fix login on iPad». Too long: «Verifica dei rimborsi dei clienti per il mese di dicembre». " +
  "Sentence case, no quotes, no emoji, no final period, no prefix such as «Title:».";

/** Whether the talk has gone on enough to be read from both ends. */
export const isLongTalk = (messages: readonly Said[]): boolean => messages.filter((m) => m.role === "user").length >= SECOND_LOOK_AT;

/** The two signs the name is asked between. An error comes back as text too, and
 *  «service error HTTP 500» is as short and clean as a name. */
const [OPEN, CLOSE] = ["<chat-name>", "</chat-name>"];

/** `current` set = the second look: the answer SAME keeps the name. */
export function chatNamePrompt(messages: readonly Said[], current?: string): string {
  const ask = current
    ? `This chat is called «${current}». If that still says what the work is about, reply only ${OPEN}SAME${CLOSE}. If the talk has moved to a different subject, reply only with a new name, written as ${OPEN}...${CLOSE}.`
    : `Give this chat a name. Reply only with the name, written as ${OPEN}...${CLOSE}.`;
  return `${ask}\n${RULES}\n\nDo not answer the messages below, they are only what the chat is about.\n<chat>\n${talk(messages, isLongTalk(messages))}\n</chat>`;
}

/** The name between the two signs, or null when there is none (an error, a sentence, a list). */
export function readChatName(raw: string): string | null {
  // The last pair: whoever thinks aloud gets to the name at the end.
  const said = (raw ?? "").split(OPEN).at(-1)!;
  const end = said.indexOf(CLOSE);
  if (end < 0 || !raw.includes(OPEN)) return null;
  const plain = said.slice(0, end).replace(/\p{Extended_Pictographic}|\u200d|\ufe0f/gu, "");
  const name = ripulisci(plain)?.replace(/\s+/g, " ").replace(/[.,;:]+$/, "").trim();
  if (!name || /^same$/i.test(name)) return null;
  return name.length <= 60 && name.split(" ").length <= 9 ? name : null;
}
