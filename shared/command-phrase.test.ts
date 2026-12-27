/**
 * @covers CHAT-USAB-02
 */
import { describe, expect, test } from "bun:test";
import { describeCommand } from "./command-phrase";

describe("describeCommand: what a command does, from what it carries", () => {
  test("the agent's description wins", () => {
    expect(describeCommand("bun test", "Run the unit tests")).toBe("Run the unit tests");
  });

  const cases: Array<[string, string]> = [
    ["cd /repo && git status", "Controlla lo stato di git"],
    ["git -C /repo log --oneline | head -5", "Legge la cronologia git"],
    ["bun run test:e2e", "Lancia lo script test:e2e"],
    ["npm install", "Installa le dipendenze"],
    ["FOO=1 timeout 600 bun test shared/tool-phrase.test.ts", "Lancia i test di tool-phrase.test.ts"],
    ["./scripts/bump-version.sh patch", "Lancia lo script bump-version.sh"],
    ["bash scripts/deploy.sh", "Lancia lo script deploy.sh"],
    ["bunx tsc --noEmit", "Controlla i tipi"],
    ["rg -n \"run_command|run_script\" server", "Cerca «run_command|run_script»"],
    ["cat <<'EOF' > notes.md\nrm -rf /\nEOF", "Scrive notes.md"],
    ["curl -s https://user:secret@example.com/x?token=1", "Chiama example.com"],
    ["sleep 5 && ls src", "Elenca i file di src"],
    ["bun install && bun run build", "Installa le dipendenze, poi altro"],
    ["for f in *.ts; do wc -l $f; done", "Ripete un comando in ciclo"],
    ["sleep 8", "Aspetta 8 s"],
    ["echo ciao", "Stampa un testo"],
  ];
  for (const [command, phrase] of cases) {
    test(command.split("\n")[0]!, () => expect(describeCommand(command)).toBe(phrase));
  }

  test("an unknown program or nothing to say gets no invented sentence", () => {
    expect(describeCommand("frobnicate --all")).toBeNull();
    expect(describeCommand("")).toBeNull();
    expect(describeCommand("cd /tmp")).toBeNull();
  });
});
