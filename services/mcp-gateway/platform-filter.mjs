// A child may declare `platforms: ["darwin"]` (Node `process.platform` names) and a `reason`.
// On any other platform it is not mounted: it stays in the file (so the config is one source for every
// machine) and is listed as excluded, with its reason, instead of failing at spawn.
export function splitByPlatform(children, platform = process.platform) {
  const active = [], excluded = [];
  for (const c of children) {
    if (Array.isArray(c.platforms) && !c.platforms.includes(platform)) excluded.push(c);
    else active.push(c);
  }
  return { active, excluded };
}
