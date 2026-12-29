/**
 * WHICH BRAKE STOPPED A COMMAND, in the words its agent reads when it goes on.
 * Three brakes stop commands, and only one of them is about swap: naming that
 * one for all three sent agents looking for a memory problem that was not there.
 */
export type FreezeCause = "swap" | "cpu" | "heat";

const WHY: Record<FreezeCause, string> = {
  swap: "con il Mac in swap", // allow-italian: text the model reads, same language as the rest of the tool output
  cpu: "perche' i suoi lavori usavano troppo processore", // allow-italian: same text
  heat: "perche' il computer era troppo carico", // allow-italian: same text
};

export const freezeWhy = (cause: FreezeCause): string => WHY[cause];
