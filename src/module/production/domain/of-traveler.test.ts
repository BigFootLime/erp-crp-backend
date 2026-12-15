import { describe, expect, it } from "vitest";
import { buildOfTraveler } from "./of-traveler";

const plan = {
  role: "PLAN_CLIENT", id: "11111111-2222-4333-8444-555555555555",
  version_id: "66666666-7777-4888-8999-aaaaaaaaaaaa", sha256: "ab".repeat(32),
};
function traveler(evidence: unknown, document: unknown = plan) {
  return buildOfTraveler({ of: { numero: "OF-01", snapshot: {
    documents: [document], version: { plan_reference: "P01", indice_externe: "A" },
    preparation_evidence: { documents: evidence },
  } } });
}
function printed(sheet: ReturnType<typeof traveler>) {
  return sheet.sections.find(s => s.title.startsWith("Documents techniques"))!.table!.rows;
}

describe("Fiche suiveuse et plans figés", () => {
  it("affiche la référence à l’indice et le fichier de la version figée, avec ses preuves complètes dans l’archive", () => {
    const sheet = traveler([
      { ...plan, version_id: "autre", original_name: "P01-B.pdf" },
      { ...plan, original_name: "C:\\dossier\\P01-A-plan.pdf" },
    ]);
    expect(printed(sheet)).toEqual([{
      role: "Plan client", ref: "P01 — indice A", title: "P01-A-plan.pdf", proof: "abababababab",
    }]);
    expect(sheet).toMatchObject({ ged_references: [plan] });
    expect(JSON.stringify(sheet.sections)).not.toContain(plan.id);
    expect(JSON.stringify(sheet.sections)).not.toContain(plan.version_id);
    expect(JSON.stringify(sheet)).not.toContain("dossier\\");
  });

  it.each(["id", "version_id", "role", "sha256"])("ne reprend pas le fichier d’une autre preuve (%s)", key => {
    const sheet = traveler([{ ...plan, [key]: "autre", original_name: "autre.pdf" }]);
    expect(printed(sheet)[0]).toMatchObject({ ref: "P01 — indice A", title: null });
    expect(JSON.stringify(sheet)).not.toContain("autre.pdf");
  });

  it("conserve un document historique sans inventer de nom ou d’empreinte", () => {
    const sheet = traveler(null, { role: "PLAN_CLIENT", id: plan.id });
    expect(printed(sheet)[0]).toEqual({ role: "Plan client", ref: "P01 — indice A", title: null, proof: null });
    expect(sheet).toMatchObject({ ged_references: [{ id: plan.id, role: "PLAN_CLIENT", version_id: null, sha256: null }] });
    expect(buildOfTraveler({ of: { numero: "OF-02" } })).not.toHaveProperty("ged_references");
  });

  it("ne reporte pas la référence du plan sur une fiche de contrôle", () => {
    const sheet = traveler([], { ...plan, role: "FICHE_AUTOCONTROLE", original_name: "Controle.pdf" });
    expect(printed(sheet)[0]).toMatchObject({ role: "Fiche d’autocontrôle", title: "Controle.pdf", ref: null });
  });
});
