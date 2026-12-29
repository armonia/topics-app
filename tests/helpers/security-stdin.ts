/** The argv a fake `security` would have been given: `-i` carries one quoted command on stdin. */
export function securityArgs(args: string[], stdin?: string): string[] {
  if (args[0] !== "-i") return args;
  return [...(stdin ?? "").trim().matchAll(/"((?:[^"\\]|\\.)*)"|(\S+)/g)].map((m) => m[2] ?? m[1]!.replace(/\\(.)/g, "$1"));
}
