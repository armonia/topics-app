/**
 * Which view of the app a card's preview should photograph, from the files its
 * diff touches.
 *
 * WHY. Every preview used to be the seed's example chat, whatever the card
 * changed: 55 of 253 shots on 04/12 were byte-identical, so a card touching the
 * sidebar, the tab bar or the board was reviewed on a picture of none of them.
 * The capture now opens the view the diff touches, and when it cannot tell which
 * one, it says there is no relevant photo instead of writing a generic one.
 *
 * Pure on purpose: the choice is a contract with a test, and it runs inside the
 * preview script, which has no server to ask.
 */

export type PreviewView = "sidebar" | "tabs" | "board" | "chat" | "automations";

/** Ordered: the first rule that matches a file decides that file's view. */
const RULES: ReadonlyArray<readonly [RegExp, PreviewView]> = [
  [/^client\/src\/components\/Sidebar\//, "sidebar"],
  [/^client\/src\/app\/(AppSidebar|SidebarHeader)\./, "sidebar"],
  [/^client\/src\/hooks\/useSidebar/, "sidebar"],
  [/^client\/src\/components\/Layout\/BoardTab/, "board"],
  [/^client\/src\/components\/Layout\/(PaneTabBar|TabSlot|SquareTabMark|tabDensity|titleTab)/, "tabs"],
  [/^client\/src\/ui\/shell\/TabBar/, "tabs"],
  [/^client\/src\/components\/Board\//, "board"],
  [/^client\/src\/lib\/openTaskLink/, "board"],
  [/^client\/src\/components\/Chat\//, "chat"],
  [/^client\/src\/components\/Automations\//, "automations"],
  [/^client\/src\/lib\/(automation|scheduledJobs)/, "automations"],
];

/** Test files never decide the view: they show nothing. */
const IGNORED = /\.(test|spec)\.[cm]?[jt]sx?$|^tests\/|\.md$/;

/**
 * The view touched most often by `files`, or `null` when no file points at a
 * view the seed can open (server-only, docs, a pane the seed cannot reach).
 * A tie goes to the view whose rule comes first.
 * Consumed by the preview script only, which the production graph skips.
 *
 * @knipignore
 */
export function pickPreviewView(files: readonly string[]): PreviewView | null {
  const counts = new Map<PreviewView, number>();
  for (const file of files) {
    if (IGNORED.test(file)) continue;
    const hit = RULES.find(([re]) => re.test(file));
    if (hit) counts.set(hit[1], (counts.get(hit[1]) ?? 0) + 1);
  }
  let best: PreviewView | null = null;
  let bestCount = 0;
  for (const [, view] of RULES) {
    const n = counts.get(view) ?? 0;
    if (n > bestCount) { best = view; bestCount = n; }
  }
  return best;
}

/** What the preview script writes in the deep-link file when no view applies. */
export const NO_RELEVANT_PAGE = "!none";
