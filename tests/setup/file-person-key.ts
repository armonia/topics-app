/**
 * Loaded before the e2e test server and by nothing else. On macOS the server
 * trusts the person's key only in a file root owns, which no test can write: the
 * test server keeps it in its own isolated home, as on every other system. No
 * environment variable can do this, on purpose (`person-key-store.ts`).
 */
(globalThis as Record<string, unknown>).__topicsTestNoRootAnchor = true;
