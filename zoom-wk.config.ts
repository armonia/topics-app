import base from "./playwright.config";
// Every spec it is given, in WebKit, with the same settings as the repo's own project.
const own = base.projects!.find((p) => p.name === "webkit")!;
const { testMatch: _m, ...rest } = own;
export default { ...base, projects: [{ ...rest, testIgnore: [], grepInvert: /@nightly/ }] };
