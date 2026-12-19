/** `phone_test`: agents try a web page on a phone (simulator, emulator, WebKit or cloud). Logic in server/phone-sim. */
import { phoneTest, realPhoneEnv, type PhoneAction } from "../phone-sim/phone-sim";

const ACTIONS: PhoneAction[] = ["open", "screenshot", "record_start", "record_stop", "console", "close", "status"];

export const PHONE_TEST_TOOL = {
  name: "phone_test",
  description:
    "Try a web page on a phone without the person's own phone. The system picks the backend and names it in the answer: on macOS the iOS Simulator (real iOS Safari, headless, no window); on Linux and Windows Playwright WebKit with an iPhone profile (NOT Safari on iOS); device='android' uses a running Android emulator through adb; backend='cloud' is for paid real devices (not configured by default). " +
    "Actions: open (url; returns a screenshot), screenshot, record_start / record_stop (video, 120s cap, a heavy game heats the machine: on a Mac used by someone, run it only when the Mac is free), console (log of the page), close (shut the simulator), status. " +
    "A non-real backend does not measure fps, heat or memory of a real iPhone: use it for crashes, correctness and WebKit behaviour. Screenshots and videos come back as [media: path] and show in chat.",
  inputSchema: {
    type: "object",
    properties: {
      action: { type: "string", enum: ACTIONS, description: "What to do." },
      url: { type: "string", description: "For open: the page address (a localhost URL works on the simulator)." },
      device: { type: "string", enum: ["iphone", "android"], description: "Default iphone." },
      backend: { type: "string", enum: ["auto", "ios-simulator", "webkit-playwright", "android-emulator", "cloud"], description: "Default auto: the system picks." },
      seconds: { type: "number", description: "Wait after load (open) or recording length (record_start, max 120)." },
    },
    required: ["action"],
  },
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
} as const;

export async function callPhoneTest(toolArgs: Record<string, unknown>): Promise<string> {
  const action = toolArgs.action as PhoneAction;
  if (!ACTIONS.includes(action)) throw new Error(`phone_test: 'action' must be one of ${ACTIONS.join(", ")}`);
  const str = (v: unknown) => (typeof v === "string" && v ? v : undefined);
  return phoneTest(realPhoneEnv(), {
    action,
    url: str(toolArgs.url),
    device: str(toolArgs.device),
    backend: str(toolArgs.backend) === "auto" ? undefined : str(toolArgs.backend),
    seconds: typeof toolArgs.seconds === "number" ? toolArgs.seconds : undefined,
  });
}
