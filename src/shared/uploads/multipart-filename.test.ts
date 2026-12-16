import { describe, it, expect } from "vitest";
import { multipartFilename } from "./multipart-filename";
import { assertSafeUploadName } from "./secure-upload";

const transmitted = (s: string) => Buffer.from(s).toString("latin1");
describe("noms de pièces jointes envoyées par le navigateur", () => {
  it.each(["Certificat · Référence — n° 12.pdf", "Ø 30 × 40 — 取扱.pdf", "BL-A123.pdf"])("relit %s", name => {
    expect(assertSafeUploadName(multipartFilename(transmitted(name)))).toBe(name);
  });
  it.each(["Reçu à l’atelier.pdf", "CÔTÉ ².pdf", "Réception.pdf", "Â·ÀÂ·.pdf", "Müller ß.txt"])("préserve %s", name => {
    expect(multipartFilename(name)).toBe(name);
  });
  it("contrôle le nom décodé avant de l’accepter", () => {
    for (const name of ["Étiquette\u202efdp.exe", "Côté/essai.pdf", "Traitement\\résumé.pdf"]) {
      expect(() => assertSafeUploadName(multipartFilename(transmitted(name)))).toThrow();
    }
  });
});
