/**
 * From a phone, the page a chat points at shows up, on the same context, and a
 * direct video that cannot connect gives way to the rebuilt page. Chromium and,
 * through the `webkit` project, the engine of the phone.
 *
 * @covers CHAT-BROWSER-02, NATIVE-HOST-01, BROWSER-VIDEO-FALLBACK-01
 */
import { test } from "./fixtures/test-fixtures";
import { hermetic } from "./fixtures/hermetic";
import { phonePageCases } from "./helpers/phone-page-cases";

hermetic(test);
phonePageCases();
