/**
 * The engine follows Anthropic's releases without an edit per release.
 *
 * On 21/12/2026 Opus 5.6 and Sonnet 5.6 shipped and Topics kept 5.5: the
 * catalog was a hand list, the price table matched `claude-opus-5-6` to the
 * Opus 5.0 row by substring, and the context window did the same (200k). These
 * cases pin the three answers for a release no table knows yet.
 * @covers RT-06
 */
import { afterEach, describe, expect, test } from "bun:test";
import { modelPrice, ownModelPrice } from "../../../shared/model-pricing";
import { contextWindowFor } from "../../../shared/context-window";
import { CLAUDE_NEWEST, parseClaudeModelId } from "../../../shared/claude-model-id";
import {
  TESTED_MODELS,
  idsFromModelsBody,
  mergeCatalog,
  nativeCatalog,
  servedModelId,
  setLiveModelIdsForTests,
} from "./model-catalog";
import { splitLongWindow } from "./long-window";
import { DEFAULT_MODEL } from "./provider";
import { CLOUD_DEFAULT_MODEL, cloudModelFor } from "../claude-cloud/node";
import { engineModelOf } from "../../lib/native-subagents";
import { PLAIN_SUBAGENT_MODEL } from "../../../shared/subagent-models";
import { FALLBACK_MODEL } from "../../usage/project-calls";

afterEach(() => setLiveModelIdsForTests(null));

describe("ogni modello ammesso ha un prezzo", () => {
  test("ogni id provato ha la SUA riga di prezzo, non una somiglianza", () => {
    for (const id of TESTED_MODELS) {
      const own = ownModelPrice(splitLongWindow(id).model);
      expect(own, `${id} non ha una riga di prezzo propria`).not.toBeNull();
      expect(own!.input).toBeGreaterThan(0);
      expect(own!.output).toBeGreaterThan(0);
    }
  });

  test("ogni default di fascia è nel catalogo provato e ha la sua riga", () => {
    for (const id of Object.values(CLAUDE_NEWEST)) {
      expect(TESTED_MODELS).toContain(id);
      expect(ownModelPrice(id), id).not.toBeNull();
    }
    expect(TESTED_MODELS).toContain(DEFAULT_MODEL);
  });

  test("un rilascio nuovo ammesso dal catalogo vivo ha prezzo > 0, quello dell'ultima versione della sua fascia", () => {
    const catalog = nativeCatalog(["claude-opus-5-7", "claude-sonnet-5-7", "claude-haiku-5-6"]);
    for (const id of catalog) {
      const row = modelPrice(id);
      expect(row, `${id} senza prezzo`).not.toBeNull();
      expect(row!.input, id).toBeGreaterThan(0);
    }
    expect(modelPrice("claude-opus-5-7")).toEqual(ownModelPrice("claude-opus-5-6")!);
    expect(modelPrice("claude-sonnet-5-7")).toEqual(ownModelPrice("claude-sonnet-5-6")!);
    // The substring match sent it to Opus 5.0 ($5/$25, cache 0.1x).
    expect(modelPrice("claude-opus-5-6")!.input).toBe(4);
  });

  test("la finestra di un rilascio nuovo è quella dell'ultima della fascia, non di Opus 5.0", () => {
    expect(contextWindowFor("claude-opus-5-6").tokens).toBe(1_000_000);
    expect(contextWindowFor("claude-opus-5-7").tokens).toBe(1_000_000);
    expect(contextWindowFor("claude-opus-5").tokens).toBe(200_000);
  });
});

describe("una fascia resta la sua fascia", () => {
  test("un id opus sconosciuto gira sull'ultimo opus, mai su sonnet", () => {
    const resolved = servedModelId("claude-opus-9-9", nativeCatalog([]), []);
    expect(parseClaudeModelId(resolved)?.family).toBe("opus");
    expect(resolved).toBe(CLAUDE_NEWEST.opus);
    expect(servedModelId("claude-opus-9-9[1m]", nativeCatalog([]), [])).toBe(`${CLAUDE_NEWEST.opus}[1m]`);
  });

  test("gli alias puntano all'ultimo servito, anche a uno arrivato dal catalogo vivo", () => {
    const catalog = nativeCatalog(["claude-opus-5-7"]);
    expect(servedModelId("opus", catalog, ["claude-opus-5-7"])).toBe("claude-opus-5-7");
    expect(servedModelId("opus[1m]", catalog, ["claude-opus-5-7"])).toBe("claude-opus-5-7[1m]");
    expect(servedModelId("sonnet", catalog, [])).toBe(CLAUDE_NEWEST.sonnet);
  });

  test("un id servito resta com'è, anche vecchio; un altro fornitore passa intatto", () => {
    expect(servedModelId("claude-opus-4-7", nativeCatalog([]), ["claude-opus-4-7"])).toBe("claude-opus-4-7");
    expect(servedModelId("claude-sonnet-5-5[1m]")).toBe("claude-sonnet-5-5[1m]");
    expect(servedModelId("gpt-5")).toBe("gpt-5");
  });
});

describe("il catalogo segue /v1/models", () => {
  test("aggiunge solo i rilasci più nuovi, col [1m] dove la fascia ce l'ha", () => {
    const merged = mergeCatalog(TESTED_MODELS, ["claude-opus-5-7", "claude-haiku-5-6", "claude-opus-4-7", "gpt-x"]);
    expect(merged.slice(0, 2)).toEqual(["claude-opus-5-7[1m]", "claude-opus-5-7"]);
    expect(merged).toContain("claude-haiku-5-6");
    expect(merged).not.toContain("claude-haiku-5-6[1m]");
    // Older ids the API still serves do not crowd the picker.
    expect(merged).not.toContain("claude-opus-4-7");
    expect(merged).not.toContain("gpt-x");
    expect(new Set(merged).size).toBe(merged.length);
  });

  test("senza risposta il catalogo è l'elenco provato", () => {
    expect(nativeCatalog([])).toEqual([...TESTED_MODELS]);
  });

  test("legge la forma vera della risposta e scarta i deprecati", () => {
    const body = {
      data: [
        { id: "claude-sonnet-5-6", line: "sonnet", lifecycle: "active", deprecated_at: null },
        { id: "claude-opus-4-5-20251101", line: "opus", lifecycle: "deprecated", deprecated_at: "2026-11-23T18:30:00Z" },
      ],
      has_more: false,
    };
    expect(idsFromModelsBody(body)).toEqual(["claude-sonnet-5-6"]);
    expect(idsFromModelsBody({ error: "x" })).toBeNull();
  });
});

describe("nessun predefinito Opus o Sonnet sotto il milione", () => {
  // 22/12/2026, Attilio: «li vedo selezionati a 200k». Main had no 5.6 row in
  // shared/context-window.ts, so `claude-opus-5-6` matched `claude-opus-5`
  // (200k) by substring: the picker's window column and the chat ring said
  // 200k for a model the API serves at a million without any beta (measured
  // that night: 917,739 input tokens accepted by bare claude-opus-5-6 and
  // claude-sonnet-5-6, no context-1m header).
  const defaults: Record<string, string | null> = {
    "CLAUDE_NEWEST.opus": CLAUDE_NEWEST.opus,
    "CLAUDE_NEWEST.sonnet": CLAUDE_NEWEST.sonnet,
    DEFAULT_MODEL,
    CLOUD_DEFAULT_MODEL,
    "cloudModelFor(sonnet)": cloudModelFor("sonnet"),
    PLAIN_SUBAGENT_MODEL,
    FALLBACK_MODEL,
    "engineModelOf(opus)": engineModelOf("opus"),
    "engineModelOf(sonnet[1m])": engineModelOf("sonnet[1m]"),
    "servedModelId(opus)": servedModelId("opus"),
    "servedModelId(sonnet)": servedModelId("sonnet"),
  };
  for (const [name, id] of Object.entries(defaults)) {
    test(`${name} = ${id} gira a 1M`, () => {
      expect(id).not.toBeNull();
      expect(["opus", "sonnet"]).toContain(parseClaudeModelId(id!)?.family ?? "");
      expect(contextWindowFor(id).tokens).toBeGreaterThanOrEqual(1_000_000);
    });
  }

  test("le scelte salvate sulla 5.5, lunghe o nude, restano a 1M", () => {
    for (const id of ["claude-opus-5-5[1m]", "claude-sonnet-5-5[1m]", "claude-opus-5-5", "claude-sonnet-5-5"]) {
      expect(contextWindowFor(id).tokens, id).toBeGreaterThanOrEqual(1_000_000);
      expect(servedModelId(id), id).toBe(id);
    }
  });

  test("ogni Opus o Sonnet del catalogo provato dalla 5.5 in su è a 1M", () => {
    for (const id of TESTED_MODELS) {
      const parsed = parseClaudeModelId(id);
      if (!parsed || (parsed.family !== "opus" && parsed.family !== "sonnet") || parsed.rank < 505) continue;
      expect(contextWindowFor(id).tokens, id).toBeGreaterThanOrEqual(1_000_000);
    }
  });
});
