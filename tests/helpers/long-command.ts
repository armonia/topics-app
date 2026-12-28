/**
 * A command of 1,900 characters whose piece that counts comes after the first
 * 1,024: cut any shorter than `COMMAND_PREVIEW_CHARS` it reads as a look at
 * some files, whole it says it publishes a branch.
 */
const LAST = "git push origin topics/column";
const LOOKS = Array.from({ length: 80 }, (_, i) => `sed -n 1,20p src/file-${i}.ts\n`).join("");
const head = LOOKS.slice(0, LOOKS.lastIndexOf("\n", 1_900 - LAST.length - 1) + 1);

export const LONG_COMMAND = `${head}${" ".repeat(1_900 - LAST.length - head.length)}${LAST}`;
export const LONG_COMMAND_SAYS = "Pubblica il ramo topics/column";
