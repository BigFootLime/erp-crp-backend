import { afterEach, describe, expect, it, vi } from "vitest";
import * as tabular from "../import-assistant/domain/tabular-file-parser";
import type { ParsedTabularSheet } from "../import-assistant/types/import-assistant.types";
import { parseDemandImportFile } from "./demand-import.adapter";

const headers = ["ARTICLE", "LIBELLE_ARTICLE", "NUM_CDE", "NUM_LIGNE_CDE", "TYPE_CDE", "DATE_CDE", "DATE_DEMANDEE", "DATE_CONF", "QTE_CDE", "PRUHA_UA_EUR", "QTE_LIV", "QTE_SOLDE", "DATE_BESOIN"];
const row = { ARTICLE: "FICTIF", NUM_CDE: "F-1", NUM_LIGNE_CDE: "10", TYPE_CDE: "Cde Fermée", QTE_CDE: 12, QTE_LIV: 3, QTE_SOLDE: 9, DATE_BESOIN: "05/02/2027" };
const sheet = (name:string, remaining = 9):ParsedTabularSheet => ({name,headers,rows:[{...row,QTE_SOLDE:remaining}]});
function read(sheets:ParsedTabularSheet[], sheet_name?:string) {
  vi.spyOn(tabular,"parseTabularFile").mockReturnValue({sheets});
  return parseDemandImportFile({source:"VISION_SYSTEMS",preferSharedWorkbook:true,sheet_name,
    file:{originalname:"carco-fictif.xlsx",buffer:Buffer.from("fake")} as Express.Multer.File,
    defaults:{external_site:"DEMO",source_version:"W1",source_as_of:"2027-01-21T09:00:00Z"}});
}
afterEach(()=>vi.restoreAllMocks());

describe("sélection de la feuille CARCO",()=>{
  it("choisit le relevé daté le plus récent, même au changement d’année, sans additionner retour et vues mensuelles",()=>{
    const result=read([sheet("au 30-12-2026",70),sheet("au 12-01-2027"),sheet("RETOUR CRP",60),sheet("au 05-01-2027",33)]);
    expect(result.summary.total).toBe(1);
    expect(result.preview_rows[0].candidate).toMatchObject({quantity:9,quantity_basis:"REMAINING",source_delivered_quantity:3});
    expect(result.preview_rows[0].candidate.external_schedule_key).toBeUndefined();
    expect(result.rows).toHaveLength(0); // Stable key and external unit still require ADV qualification.
    expect(result.workbook_selection).toEqual({sheet_name:"au 12-01-2027",excluded_sheets:["au 30-12-2026","RETOUR CRP","au 05-01-2027"]});
  });
  it.each([
    [sheet("au 12-01-2027"),sheet("AU 12.01.2027")],
    [sheet("au 12-01-2027"),sheet("au 31-02-2027")],
    [sheet("Export A"),sheet("Export B")],
    [sheet("RETOUR CRP"),sheet("Planning de MARS")],
    [sheet("au 12-01-2027"),{...sheet("au 19-01-2027"),rows:[]}],
    [sheet("au 12-01-2027"),{...sheet("au 19-01-2027"),headers:headers.filter(h=>h!=="QTE_SOLDE")}],
  ])("refuse un choix ambigu ou un dernier relevé inutilisable",(...sheets)=>{
    expect(()=>read(sheets)).toThrow();
  });
  it("conserve un export unique et le choix explicite de la feuille",()=>{
    expect(read([sheet("Carnet")]).preview_rows[0].candidate.quantity).toBe(9);
    expect(read([sheet("Export A",4),sheet("Export B")],"Export A").preview_rows[0].candidate.quantity).toBe(4);
  });
  it("demande de choisir entre historiques et besoins mensuels puis refuse le total commandé comme solde",()=>{
    const sheets=[sheet("au 12-01-2027"),sheet("Planning de NOVEMBRE ",6),{...sheet("Planning de DECEMBRE"),headers:headers.filter(h=>h!=="QTE_SOLDE")},sheet("RETOUR CRP")];
    expect(()=>read(sheets)).toThrow(expect.objectContaining({code:"CARCO_SHEET_CHOICE_REQUIRED",details:{sheets:sheets.map(s=>s.name)}}));
    expect(read(sheets,"Planning de NOVEMBRE ").preview_rows[0].candidate.quantity).toBe(6);
    expect(()=>read(sheets,"Planning de DECEMBRE")).toThrow(expect.objectContaining({code:"CARCO_SHEET_INCOMPLETE"}));
    expect(()=>read(sheets,"RETOUR CRP")).toThrow(expect.objectContaining({code:"CARCO_SHEET_RETURN"}));
  });
  it("n’infère aucune quantité restante si le solde de la ligne est vide et ignore les synthèses",()=>{
    const monthly={...sheet("Planning de NOVEMBRE"),rows:[{...row,QTE_SOLDE:"",quantity:15}]};
    expect(read([monthly]).preview_rows[0].candidate.quantity).toBeUndefined();
    for (const name of ["SYNTHESES QTES","besoin"]) {
      expect(()=>read([sheet(name)],name)).toThrow(expect.objectContaining({code:"CARCO_SHEET_RETURN"}));
    }
  });
  it("priorise Demandes et respecte TRANSMETTRE, même quand la feuille est nommée explicitement",()=>{
    const selected={...sheet("Demandes"),headers:[...headers,"ID_ECHEANCE","TRANSMETTRE"],rows:[
      {...row,ID_ECHEANCE:"E1",TRANSMETTRE:"NON"},{...row,ID_ECHEANCE:"E2",TRANSMETTRE:"OUI"}]};
    for(const choice of [undefined,"Demandes"]){
      const result=read([sheet("au 12-01-2027"),selected],choice);
      expect(result.preview_rows.map(r=>[r.row_number,r.candidate.external_schedule_key])).toEqual([[3,"E2"]]);
    }
  });
});
