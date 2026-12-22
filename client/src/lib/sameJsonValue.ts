/** Are two JSON values equal? Compares without allocating serialized copies:
 * a repeated answer often has fresh arrays/objects but unchanged fields.
 * Object key order is immaterial; array order and missing fields are not. */
export function sameJsonValue(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  const aKeys = Object.keys(a);
  const bKeys = Object.keys(b);
  if (aKeys.length !== bKeys.length) return false;
  const left = a as Record<string, unknown>;
  const right = b as Record<string, unknown>;
  return aKeys.every((key) => Object.hasOwn(right, key) && sameJsonValue(left[key], right[key]));
}
