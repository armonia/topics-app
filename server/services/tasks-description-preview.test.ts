import { test, expect, describe } from "bun:test";
import { createTaskService } from "./tasks";
import { freshDb, PID } from "./tasks-test-db";

/**
 * THE DESCRIPTION PREVIEW starts where the substance starts.
 *
 * Reported while looking at a card: the description made no sense. Half of the
 * 240 characters on `235afe11` were preamble and the second bullet was cut in
 * half; what had to be done sat below.
 *
 * It is a STRUCTURAL cut, not a judgement on content: nothing decides that a
 * sentence is useless, it observes that writers put the points under a heading
 * sentence and that the points are what gets read. The preamble is not lost:
 * the drawer shows the whole description.
 *
 * @covers KANBAN-01
 */
describe("anteprima della descrizione", () => {
  const svc2 = () => createTaskService(freshDb());

  test("IL CASO 235afe11: salta il cappello lungo e parte dall'elenco", () => {
    const s = svc2();
    const t = s.create({
      projectId: PID, text: "x",
      description: "Potremmo fare una roba molto figa per poter assicurarci che il nostro browser ide sia effettivamente perfetto e interessante.\n- Omologare la cronologia delle tab.\n- Metterlo come menu nella sidebar.",
    });
    const [card] = s.list({ scope: "all", rootsOnly: true }).filter((r) => r.id === t.id);
    expect(card!.descriptionPreview!.startsWith("- Omologare")).toBe(true);
    // THE WHOLE TEXT STAYS and is read from the DETAIL, not from the list,
    // which by construction carries no `description` (470 KB of them, why the
    // cut is in SQL). Only the start of the 240 characters is chosen here.
    expect(s.get(t.id)?.task.description).toContain("Potremmo fare una roba");
  });

  // A SHORT HEADING IS ALREADY THE POINT: skipping it would lose the only
  // sentence that frames the list.
  test("un cappello corto NON si salta", () => {
    const s = svc2();
    const t = s.create({ projectId: PID, text: "x", description: "Tre cose da fare:\n- una\n- due" });
    const [card] = s.list({ scope: "all", rootsOnly: true }).filter((r) => r.id === t.id);
    expect(card!.descriptionPreview!.startsWith("Tre cose da fare:")).toBe(true);
  });

  test("senza elenco l'anteprima resta l'inizio del testo", () => {
    const s = svc2();
    const t = s.create({ projectId: PID, text: "x", description: "Una descrizione lunga ".repeat(20) });
    const [card] = s.list({ scope: "all", rootsOnly: true }).filter((r) => r.id === t.id);
    expect(card!.descriptionPreview!.startsWith("Una descrizione lunga")).toBe(true);
  });

  test("il tetto resta 240 caratteri: la lista non trasporta le descrizioni intere", () => {
    const s = svc2();
    const t = s.create({ projectId: PID, text: "x", description: "y".repeat(5000) });
    const [card] = s.list({ scope: "all", rootsOnly: true }).filter((r) => r.id === t.id);
    expect(card!.descriptionPreview!.length).toBe(240);
  });
});
