/**
 * @covers MEDIA-04
 * @covers MEDIA-06
 */
import { describe, test, expect } from "bun:test";
import { isVideoPath, isImagePath, isPdfPath, isPreviewablePath, isAutoCapturedPreview, isDeliverySheetPath, localClipPath, pathOfHref } from "./media-kind";

describe("media-kind — che cosa è un allegato", () => {
  test("i tre rami del protocollo si riconoscono, con query e hash addosso", () => {
    expect(isImagePath("/m/schermata.png")).toBe(true);
    expect(isImagePath("/m/schema.svg?v=2")).toBe(true);
    expect(isVideoPath("/m/clip.webm#t=3")).toBe(true);
    expect(isVideoPath("/m/prova.MP4")).toBe(true);
  });

  test("un video non è un'immagine e viceversa: era la confusione che rompeva il drawer", () => {
    expect(isImagePath("/m/clip.webm")).toBe(false);
    expect(isVideoPath("/m/schermata.png")).toBe(false);
  });

  test("il PDF si riconosce, ma NON è un'anteprima", () => {
    expect(isPdfPath("/m/relazione.pdf")).toBe(true);
    // La distinzione che mancava al server: allegato sì, anteprima no. Messo in
    // `preview_image` finiva in un `<img src=…pdf>`, cioè un'icona rotta.
    expect(isPreviewablePath("/m/relazione.pdf")).toBe(false);
  });

  test("mostrabile = esiste un elemento che lo apre; tutto il resto no", () => {
    expect(isPreviewablePath("/m/schermata.png")).toBe(true);
    expect(isPreviewablePath("/m/schema.svg")).toBe(true);
    expect(isPreviewablePath("/m/clip.webm")).toBe(true);
    expect(isPreviewablePath("/m/consegna.zip")).toBe(false);
    expect(isPreviewablePath("/m/note")).toBe(false);
    expect(isPreviewablePath(null)).toBe(false);
    expect(isPreviewablePath(undefined)).toBe(false);
  });

  test("l'estensione si legge in fondo, non ovunque: un .pdf nel NOME non basta", () => {
    expect(isPdfPath("/m/pdf-del-piano.png")).toBe(false);
    expect(isPreviewablePath("/m/pdf-del-piano.png")).toBe(true);
  });
});

describe("a photo we took ourselves is not somebody's evidence", () => {
  // The difference is not provenance, it is what the photo PROVES. The agent's
  // evidence is a screen chosen to show the change; an auto-capture is the app
  // booted from the right branch and photographed wherever it was — usually its
  // own landing page. Measured 2026-09-01 on two cards in review: the «account
  // panel» one portrayed the «Welcome to Topics» screen, the «remove profile
  // tab» one portrayed the kanban.
  test("the server's own screenshots are recognised by their directory", () => {
    expect(isAutoCapturedPreview("/Users/x/.app-data/media/task-previews/abc.png")).toBe(true);
    expect(isAutoCapturedPreview("/Users/x/.app-data/media/task-previews/abc.jpeg")).toBe(true);
    expect(isAutoCapturedPreview("/Users/x/.app-data/media/task-previews/abc.webp?v=2")).toBe(true);
  });

  test("evidence the agent attached is NOT an auto-capture", () => {
    expect(isAutoCapturedPreview("/Users/x/.topics/media/schermata-account.png")).toBe(false);
    expect(isAutoCapturedPreview("/Users/x/Projects/topics-app/test-results/shot.png")).toBe(false);
  });

  test("a delivery sheet is neither, and the two predicates never overlap", () => {
    const sheet = "/Users/x/.app-data/media/task-sheets/abc.svg";
    expect(isDeliverySheetPath(sheet)).toBe(true);
    expect(isAutoCapturedPreview(sheet)).toBe(false);
    const shot = "/Users/x/.app-data/media/task-previews/abc.png";
    expect(isAutoCapturedPreview(shot)).toBe(true);
    expect(isDeliverySheetPath(shot)).toBe(false);
  });

  test("nothing is not an auto-capture, and a bare name is not either", () => {
    expect(isAutoCapturedPreview(null)).toBe(false);
    expect(isAutoCapturedPreview("")).toBe(false);
    // Without the directory the name decides nothing: `task-previews` is the fact.
    expect(isAutoCapturedPreview("abc.png")).toBe(false);
  });
});

describe("a clip of this disk named in markdown", () => {
  test("its path, as it is on disk, or the address the server gives it", () => {
    expect(localClipPath("/tmp/out/a%20clip%C3%A8.mp4")).toBe("/tmp/out/a clipè.mp4");
    expect(localClipPath("uploads/a.webm")).toBe("/uploads/a.webm");
    expect(localClipPath("/api/media?path=%2Fm%2Fthis%20%26%20that.MOV&raw=1")).toBe("/m/this & that.MOV");
    expect(localClipPath("/tmp/100%.mp4")).toBe("/tmp/100%.mp4");
  });

  test("not a page, not the web, not another route, not a clip", () => {
    for (const href of ["https://example.com/a.mp4", "//example.com/a.mp4", "/preview/m/a.mp4", "/api/other/a.mp4", "/m/a.png", "/m/a.mp4.txt", "a.mp4", ""]) {
      expect(localClipPath(href)).toBeNull();
    }
  });

  test("an encoded address is read back as the name of the file", () => {
    expect(pathOfHref("/tmp/perch%C3%A9.png")).toBe("/tmp/perché.png");
  });
});
