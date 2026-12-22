import { describe, expect, it } from "vitest";
import { createArticleSchema } from "./stock.validators";
import { articleTraceability, requireTraceability } from "./traceability";
import { confirmFinishBodySchema, stockArticleFinishConfirmBodySchema } from "../../surface-finish/validators/surface-finish.validators";

describe("Déclaration de traçabilité", () => {
  const material = { family_code: "PL", article_category: "matiere" };
  const valid = { certificate_reference: " C-001 ", heat_number: " XXXX01 " };
  it("crée la fiche MP sans déclarer une absence sur les lots à recevoir", () => {
    expect(createArticleSchema.parse({ body: material }).body.traceability).toBeUndefined();
    expect(articleTraceability("matiere")).toBeNull();
    expect(articleTraceability("traitement")).toBeNull();
    expect(() => requireTraceability(undefined, false)).toThrow();
    expect(() => requireTraceability(undefined, true)).toThrow();
  });
  it("normalise les références sans supprimer les zéros", () => {
    const parsed = createArticleSchema.parse({ body: { ...material, traceability: valid } });
    expect(parsed.body.traceability).toEqual({ certificate_reference: "C-001", heat_number: "XXXX01" });
  });
  it.each([
    { no_certificate: true, no_heat_number: true },
    { certificate_reference: "C-001", no_heat_number: true },
    { no_certificate: true, heat_number: "XXXX01" },
  ])("autorise les absences déclarées indépendamment %o", (traceability) => {
    expect(requireTraceability(traceability, true)).toEqual(traceability);
  });
  it.each([undefined, {}, { ...valid, no_certificate: true }, { ...valid, no_heat_number: true },
    { ...valid, heat_number: "  " }, { ...valid, certificate_reference: "X".repeat(121) },
    { no_certificate: true }, { no_heat_number: true }, { ...valid, extra: true },
  ])("refuse les déclarations ambiguës ou incomplètes %o", (traceability) => {
    expect(createArticleSchema.safeParse({ body: { ...material, traceability } }).success).toBe(traceability === undefined);
    expect(() => requireTraceability(traceability, true)).toThrow(expect.objectContaining({ status: 422 }));
  });
  it("n'applique aucune donnée de coulée aux procédés", () => {
    expect(articleTraceability("traitement", { no_certificate: true })).toEqual({ no_certificate: true });
    expect(() => requireTraceability(valid, false)).toThrow();
    expect(() => requireTraceability({ no_certificate: true, no_heat_number: true }, false)).toThrow();
    expect(articleTraceability("achat")).toBeNull();
    expect(() => articleTraceability("achat", valid)).toThrow();
  });
  it("accepte un certificat facultatif sur les deux créations de procédé et conserve le certificat lors de la réutilisation", () => {
    const id = "11111111-1111-4111-8111-111111111111";
    const body = {
      finish_revision_id: id, piece_technique_id: id, piece_technique_version_id: id,
      expected_gamme_updated_at: "2026-12-07", spec_fingerprint: "a".repeat(64), preview_hash: "b".repeat(64),
    };
    for (const schema of [confirmFinishBodySchema, stockArticleFinishConfirmBodySchema]) {
      expect(schema.parse({ ...body, decision: "CREATE" }).traceability).toBeUndefined();
      expect(schema.safeParse({ ...body, decision: "CREATE", traceability: valid }).success).toBe(false);
      expect(schema.safeParse({ ...body, decision: "CREATE", traceability: { no_certificate: true } }).success).toBe(true);
      expect(schema.safeParse({ ...body, decision: "FORCE_CREATE", traceability: { certificate_reference: "C1" } }).success).toBe(true);
      expect(schema.safeParse({ ...body, decision: "REUSE", article_id: id }).success).toBe(true);
    }
  });
});
