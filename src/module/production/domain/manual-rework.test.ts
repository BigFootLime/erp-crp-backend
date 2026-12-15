import { describe, expect, it } from "vitest"
import { isFrozenManualRework, isManualRework, resolveManualReworkPoste } from "./manual-rework"
import { preparationOperationIssues } from "./preparation-rules"

const reprise = { type_operation:"REPRISE", designation:"Ajustage", tp:0, tf_unit:0.1, cf_id:"a", machine_family_code:null }
const mo = { code:"CF-MAIN-OEUVRE", statut:"ACTIF" }
const poste = { id:"p",label:"Établi",code:"MAIN_OEUVRE", machine_id:null, is_active:true, archived_at:null }

describe("Qualification de la reprise", () => {
  it("reconnaît la main-d’œuvre et conserve l’exigence machine sur les autres centres", () => {
    expect(isManualRework(reprise,mo)).toBe(true)
    expect(isManualRework(reprise,{statut:"ACTIF",type_cf:"MAIN_OEUVRE"})).toBe(true)
    expect(preparationOperationIssues({...reprise, manual_rework:true})).toEqual([])
    expect(preparationOperationIssues(reprise)).toContain("Famille machine manquante")
    expect(preparationOperationIssues({...reprise,cf_id:null,manual_rework:true})).toContain("Centre de frais manquant")
    expect(preparationOperationIssues({...reprise,type_operation:"FRAISAGE",manual_rework:true})).toContain("Famille machine manquante")
    expect(isFrozenManualRework({...reprise, cf_code:mo.code})).toBe(true)
  })
  it.each([{type_operation:"TOURNAGE"},{machine_family_code:"F"}, {machine_id:"m"}, {machine_ids:["m"]}])("préserve une qualification existante %j", extra => {
    expect(isManualRework({...reprise,...extra},mo)).toBe(false)
    expect(isFrozenManualRework({...reprise,...extra,cf_code:mo.code})).toBe(false)
  })
  it.each([{code:"AUTRE"}, {statut:"INACTIF"}, {archived_at:"2026-01-01"}, {machine_family_code:"F"}])("exclut un centre incompatible %j",extra => {
    expect(isManualRework(reprise,{...mo,...extra})).toBe(false)
  })
  it("ne préremplit que l’unique poste manuel admissible",()=>{
    expect(resolveManualReworkPoste([poste,{...poste,machine_id:"cnc"}])).toEqual(poste)
    expect(resolveManualReworkPoste([poste,{...poste,id:"doublon"}])).toBeNull()
    expect(resolveManualReworkPoste([{...poste,is_active:false},{...poste,code:"AUTRE"}])).toBeNull()
  })
})
