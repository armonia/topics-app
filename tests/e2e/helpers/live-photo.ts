/** The photo of what was on screen instead, when something that should have been there is not. */
import type { Page, TestInfo } from "@playwright/test";

export function livePhotos(page: Page, info: TestInfo, width: number) {
  const shot = (step: string) => page.screenshot({ path: info.outputPath(`${step}-${width}.png`), animations: "disabled" });
  return {
    shot,
    /** Waits for `seen`, then takes the photo of `step`, also when it never came. */
    async at(step: string, seen: Promise<unknown>): Promise<void> {
      try { await seen; } finally { await shot(step); }
    },
  };
}
