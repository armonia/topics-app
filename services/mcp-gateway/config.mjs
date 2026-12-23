// Pure config helpers, kept apart from index.mjs (which boots a daemon on import) so tests can reach them.
import { homedir } from "os";

// Expand ${VAR} references against `env` (default process.env) so secrets (OAuth client info,
// bearer tokens) and home-relative paths live outside the tracked config file.
// ${HOME} falls back to the OS home directory when the variable is missing (some service managers
// start a process without it); any other unset var expands to "" and is reported through `warn`.
export function expandEnv(v, { env = process.env, warn = () => {} } = {}) {
  if (typeof v === "string") {
    return v.replace(/\$\{([A-Z0-9_]+)\}/g, (_, name) => {
      if (env[name] !== undefined) return env[name];
      if (name === "HOME") return homedir();
      warn(`config: env var ${name} is not set`);
      return "";
    });
  }
  if (Array.isArray(v)) return v.map((x) => expandEnv(x, { env, warn }));
  if (v && typeof v === "object") {
    return Object.fromEntries(Object.entries(v).map(([k, val]) => [k, expandEnv(val, { env, warn })]));
  }
  return v;
}

// What gets written back to the config file. Children are copied WHOLE: any field the gateway does not
// know about (platforms, reason, fields added by a newer version) must survive a mount/unmount round
// trip, otherwise a rewrite silently drops it. `rest` carries the file's other top-level keys.
// undefined values (e.g. autoMount on eager children) are dropped by JSON.stringify.
export function serializeConfig({ configured, excluded = [], rest = {} }) {
  const children = [...configured.values()].map((c) => ({ ...c }));
  return JSON.stringify({ ...rest, children: [...children, ...excluded] }, null, 2) + "\n";
}
