/** The name a chat takes from its first message, until a better one is found:
 *  its first five words, without links and markup. `''` when none survive. */
export function firstMessageName(message: string): string {
  const words = message.trim().replace(/https?:\/\/\S+/g, '').replace(/[#*_`~[\]()]/g, '').split(/\s+/).filter(Boolean);
  let name = words.slice(0, 5).join(' ');
  if (name.length > 40) name = name.slice(0, 40).trim() + '…';
  return name.charAt(0).toUpperCase() + name.slice(1);
}
