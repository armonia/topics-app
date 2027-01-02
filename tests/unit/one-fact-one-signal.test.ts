/**
 * ONE FACT, ONE SIGNAL (LAYOUT-51): on the surfaces that say how a chat, a card
 * or a project stands, the amber and the signs of a question and of a wait come
 * from the one table (`client/src/lib/rowState.ts`). A second place that picks
 * them is how a tab had the question and not the colour.
 *
 * @covers LAYOUT-51
 */
import { describe, expect, test } from "bun:test";
import { Glob } from "bun";
import { join } from "node:path";

const SRC = join(import.meta.dir, "../../client/src");

/** Where the table lives, and the tokens it is made of. */
const TABLE = new Set(["lib/rowState.ts", "lib/statusVisual.ts"]);

/** Every surface that says a state, and reads it from the table. */
const SURFACES = [
  "components/Sidebar/TopicItem.tsx", "components/Sidebar/StateGlyph.tsx", "components/Shared/StateSign.tsx", "components/Shared/FactSign.tsx", "components/Sidebar/RowEnd.tsx",
  "components/Sidebar/RowSecondLine.tsx", "components/Sidebar/QuestionsChip.tsx", "components/Sidebar/useProjectRowState.ts", "components/Sidebar/SidebarFolders.tsx",
  "components/Sidebar/TopicTree.tsx", "components/Sidebar/ProjectRowHead.tsx", "components/Sidebar/PinnedTile.tsx", "components/Sidebar/ChannelRow.tsx", "components/Sidebar/TopicCardsNest.tsx",
  "components/Sidebar/SpaceGroups.tsx", "components/Sidebar/BoardTileCounts.tsx", "components/Sidebar/RowCounts.tsx",
  "components/Sidebar/InboxPanel.tsx", "components/Sidebar/BellAskRows.tsx", "components/Layout/PaneTabBar.tsx", "components/Layout/TabSlot.tsx",
  "components/Board/Card.tsx", "components/Board/CardChain.tsx", "components/Board/constants.ts", "components/Board/atoms.tsx",
  "components/Chat/ChatStatusPanel.tsx", "components/Chat/QuestionsDeck.tsx", "components/Chat/ToolInputForm.tsx", "components/Chat/ToolCallRow.tsx",
  "components/Chat/SubAgentRow.tsx", "components/Chat/toolIcons.ts", "components/Agents/AgentSessions.tsx", "components/Agents/NowView.tsx",
];

const AMBER = /\bamber-\d{2,3}\b|\bSTATUS_(?:INK|CHIP|DOT|ICON|FIGURE)\.wait\b|\bWARNING_(?:TEXT|FILL)\b|\bTIER_INPUT_BG\b|#ffa726/gi;
const SIGNS = /\b(?:BellRing|MessageCircleQuestion|MessageSquareQuestion|Hourglass)\b/g;

/** Uses that are not a state, each with its reason; one that is gone must leave the list. */
const NOT_A_STATE: Record<string, string> = {
  "components/Agents/NowView.tsx WARNING_TEXT": "a warning on the health of the machine: nobody is asked",
  "components/Board/constants.ts amber-400": "the dot of a high priority",
  "components/Notifications/PushEnrollPrompt.tsx BellRing": "the offer to turn the notices on",
  "components/Sidebar/TopicTree.tsx BellRing": "the menu's verb that gives a muted project its sound back",
};

/** The code with no comments and no imports: both may name a thing without drawing it. */
export function code(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "").replace(/\s\/\/ .*$/gm, "").replace(/^import [\s\S]*?;$/gm, "");
}

/** What a source picks by itself: `<token>`, once each. */
export function picks(source: string, amber: boolean): string[] {
  const text = code(source);
  return [...new Set([...(amber ? text.match(AMBER) ?? [] : []), ...(text.match(SIGNS) ?? [])])];
}

/** The bell of who asks, by any of the names it is drawn with. */
const BELL = /<(?:ASKS\.sign|STATUS_ICON\.wait|Stopped)\b|<FactSign state="needs-you"/g;
/** The amber it goes with: the table's ink, chip or edge, or the ink of a ground that is amber already. */
const ITS_AMBER = /\bASKS\.(?:ink|chip)|\['needs-you'\]\.(?:ink|chip)|\bWARNING_TEXT\b|\bSTATUS_(?:INK|CHIP)\.wait\b|\bON_FILL_/;

/** The bells of a source drawn in an ink that is not amber: in their own tag, or in the box right around them. */
export function paleBells(source: string): string[] {
  const text = code(source);
  return [...text.matchAll(BELL)].filter((m) => !ITS_AMBER.test(text.slice(Math.max(0, m.index - 260), text.indexOf("/>", m.index) + 2))).map((m) => m[0]);
}

const read = (file: string) => Bun.file(join(SRC, file)).text();

describe("one fact, one signal", () => {
  test("no surface picks the amber, nor the sign of a question or of a wait, outside the table", async () => {
    const found = new Set<string>();
    for (const file of new Glob("**/*.{ts,tsx}").scanSync(SRC)) {
      if (TABLE.has(file) || file.includes(".test.") || file.startsWith("ui")) continue;
      for (const token of picks(await read(file), SURFACES.includes(file))) found.add(`${file} ${token}`);
    }
    expect([...found].filter((f) => !NOT_A_STATE[f]).sort()).toEqual([]);
    expect(Object.keys(NOT_A_STATE).filter((f) => !found.has(f))).toEqual([]);
  });

  test("every surface reads the table", async () => {
    const deaf: string[] = [];
    for (const file of SURFACES) if (!/from '[^']*(?:lib\/rowState|\/FactSign|\/rowTotals|\/StateSign|\/RowEnd|\/QuestionsChip)'/.test(await read(file))) deaf.push(file);
    expect(deaf).toEqual([]);
  });

  test("the bell means «asks you» and is amber wherever it is drawn: a door with a number of another colour has a sign of its own", async () => {
    const pale: string[] = [];
    for (const file of new Glob("components/**/*.tsx").scanSync(SRC)) {
      if (file.includes(".test.")) continue;
      for (const bell of paleBells(await read(file))) if (!NOT_A_STATE[`${file} ${bell}`]) pale.push(`${file} ${bell}`);
    }
    expect(pale).toEqual([]);
    // The phone's «Chats waiting», as it was on 31/12: a bell with a blue number.
    expect(paleBells('const D = () => <span className="relative flex"><ASKS.sign {...BAR_GLYPH} aria-hidden="true" /><NotificationBadge count={2} /></span>;')).toEqual(["<ASKS.sign"]);
  });

  test("the guard sees a use outside the table", () => {
    expect(picks("const A = () => <BellRing className='text-amber-500' />;", true)).toEqual(["amber-500", "BellRing"]);
    expect(picks("const A = () => <Hourglass className='text-amber-500' />;", false)).toEqual(["Hourglass"]);
    expect(picks("// amber-500 is said\nimport { BellRing } from 'lucide-react';\nconst a = 1;", true)).toEqual([]);
  });
});
