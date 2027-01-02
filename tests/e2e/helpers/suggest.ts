/** The gestures of the correcting screen (FILE-32), shared by its two specs. */
import { expect, type Page } from "@playwright/test";
import { E2E_BASE } from "./test-server";

export const DRAFT = [
  "Ciao a tutti,",
  "vi mando la bozza del volantino.",
  "Il paese comunne ci aspetta.",
  "Questa riga va tolta.",
  "Ci vediamo sabato mattina.",
].join("\n");

export const editor = (page: Page) => page.getByTestId("suggest-editor");
export const field = (page: Page) => editor(page).locator(".cm-content");
export const struck = (page: Page) => editor(page).locator("del.cm-suggest-del");
export const added = (page: Page) => editor(page).locator("ins.cm-suggest-ins");

/** Select `words` in the text as it is now (struck words are not part of it). With `at`, put the caret there instead. */
export async function select(page: Page, words: string, at?: "start" | "end") {
  await field(page).focus();
  // The editor puts its own caret back a moment after it takes the focus: a selection made before that is lost.
  await expect(editor(page).locator(".cm-editor")).toHaveClass(/cm-focused/);
  await field(page).evaluate((root, [needle, caret]) => {
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
      acceptNode: (n) => (n.parentElement?.closest("del") ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT),
    });
    const nodes: Text[] = [];
    let all = "";
    for (let n = walker.nextNode(); n; n = walker.nextNode()) { nodes.push(n as Text); all += n.textContent; }
    const from = all.indexOf(needle!);
    if (from < 0) throw new Error(`not in the text: ${needle}`);
    const point = (offset: number, end: boolean): [Text, number] => {
      let seen = 0;
      for (const n of nodes) {
        const next = seen + n.length;
        if (offset < next || (end && offset === next)) return [n, offset - seen];
        seen = next;
      }
      return [nodes[nodes.length - 1]!, nodes[nodes.length - 1]!.length];
    };
    const range = document.createRange();
    range.setStart(...point(from, false));
    range.setEnd(...point(from + needle!.length, true));
    if (caret) range.collapse(caret === "start");
    const selection = window.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);
  }, [words, at ?? null] as const);
}

/** What a browser hands over on ⌘V from a rich source: the words, and their markup. */
export async function paste(page: Page, plain: string) {
  await field(page).evaluate((el, text) => {
    const data = new DataTransfer();
    data.setData("text/plain", text);
    data.setData("text/html", `<b style="font-size:40px">${text}</b>`);
    el.dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }));
  }, plain);
}

export async function lastUserMessage(page: Page, sessionKey: string): Promise<string> {
  const body = await (await page.request.get(`${E2E_BASE}/api/history/${encodeURIComponent(sessionKey)}`)).json() as { messages: Array<{ role: string; content: string }> };
  return body.messages.filter((m) => m.role === "user").pop()?.content ?? "";
}
