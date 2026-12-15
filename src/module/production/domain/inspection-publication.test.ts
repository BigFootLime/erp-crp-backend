import { describe, expect, it } from "vitest";
import { linkPublishedInspection } from "./inspection-publication";

const prior = {
  of: { id: 12, quantite_lancee: 4 },
  rules_version: 3, decisions: { material: "REQUIRED" }, inspection_conflict: false,
  sheet: { id: "s1", state: "READY" }, sheet_hash: "original",
  sources: {
    version: { id: "a", statut: "BROUILLON", is_current: false, document_requirements_policy: null },
    gamme: { id: "g1", statut: "BROUILLON" },
    quality_plan: { id: "q1" }, characteristics: [{ tolerance_max: 2 }],
    operations: [{ id: "op1", phase: 10 }], documents: [{ sha256: "a" }],
  },
};
const published = {
  ...prior,
  sources: {
    ...prior.sources,
    version: { id: "a", statut: "APPLICABLE", is_current: true, updated_at: "today", document_requirements_policy: "NONE" },
    gamme: { id: "g1", statut: "APPLICABLE", updated_by: 3 },
  },
};

describe("autocontrôle et publication technique", () => {
  it("lie exclusivement la fiche prête à la définition publiée à contenu égal", () => {
    expect(linkPublishedInspection(prior, published, "frozen")).toEqual({
      id: "s1", issued_hash: "original", published_hash: "frozen",
    });
    expect(linkPublishedInspection({ ...prior, inspection_conflict: true }, published, "frozen")).toBeNull();
    expect(linkPublishedInspection({ ...prior, sheet: null }, published, "frozen")).toBeNull();
    expect(linkPublishedInspection({ ...prior, sheet: {id:"s1",state:"FAILED"} }, published, "frozen")).toBeNull();
  });
  it.each([
    { of: { id: 12, quantite_lancee: 5 } }, { of: { id: 13, quantite_lancee: 4 } },
    { decisions: { material: "NOT_REQUIRED" } }, { rules_version: 4 },
  ])("exige le même périmètre %j", (change) => {
    expect(linkPublishedInspection(prior, {...published, ...change}, "frozen")).toBeNull();
  });
  it.each([
    { quality_plan: { id: "q2" } }, { characteristics: [{ tolerance_max: 3 }] },
    { operations: [{ id: "op1", phase: 15 }] }, { documents: [{ sha256: "b" }] },
    { version: { ...published.sources.version, date_effet: "2027-01-01" } },
    { version: { ...published.sources.version, document_requirements_policy: "REQUIRED" } },
    { gamme: { ...published.sources.gamme, id: "g2" } },
  ])("refuse une modification de fond %j", (change) => {
    const next = { ...published, sources: { ...published.sources, ...change } };
    expect(linkPublishedInspection(prior, next, "frozen")).toBeNull();
  });
});
