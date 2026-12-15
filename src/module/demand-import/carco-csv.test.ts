import { describe, expect, it } from "vitest";
import { CLAYENS_SHARED_WORKBOOK_HEADERS, parseDemandImportFile } from "./demand-import.adapter";

function readCsv(rows: string[], columns = CLAYENS_SHARED_WORKBOOK_HEADERS.join(";")) {
  const buffer = Buffer.from("\uFEFF" + [columns, ...rows].join("\r\n"), "utf8");
  return parseDemandImportFile({
    source: "VISION_SYSTEMS", preferSharedWorkbook: true,
    file: { originalname: "Demandes.CSV", mimetype: "text/csv", buffer, size: buffer.length } as Express.Multer.File,
    defaults: { external_site: "DEMO", source_version: "TEST", source_as_of: "2026-12-14T19:00:00Z" },
  });
}

const line = (id: string, send: string) => "C1;20;" + id + ";FICTIF;Prévision;20/05/2027;09/07/2027;;14;0;u;" + send + ";C1;4";

describe("Dépôt CSV du modèle partagé", () => {
  it("transmet uniquement les OUI et conserve les numéros physiques des lignes", () => {
    const result = readCsv([line("E1", "OUI"), line("E2", "NON"), line("E3", " oui "), line("E4", "")]);
    expect(result.summary.total).toBe(2);
    expect(result.preview_rows.map(r => [r.row_number, r.candidate.external_schedule_key])).toEqual([[2, "E1"], [4, "E3"]]);
    expect(result.selected_rows_only).toBe(true);
    expect(result.format).toBe("SHARED_WORKBOOK");
  });

  it("refuse un dépôt sans ligne sélectionnée", () => {
    expect(() => readCsv([line("E1", "NON"), line("E2", "")])).toThrow("Indiquez OUI");
  });

  it("refuse une colonne de sélection manquante sur le modèle récent", () => {
    expect(() => readCsv([line("E1", "NON")], CLAYENS_SHARED_WORKBOOK_HEADERS.join(";").replace("TRANSMETTRE", "INCONNUE"))).toThrow("colonnes");
  });

  it("conserve l'import natif sans colonne de sélection", () => {
    const result = readCsv([line("E1", "OUI").split(";").slice(0, 11).join(";")], CLAYENS_SHARED_WORKBOOK_HEADERS.slice(0,11).join(";"));
    expect(result.summary.total).toBe(1);
    expect(result.selected_rows_only).toBeUndefined();
  });
});
