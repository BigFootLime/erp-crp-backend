import { describe, expect, it } from "vitest"
import { addGammeOperationSchema, updateGammeOperationSchema } from "../../gammes/validators/gammes.validators"
import { collectGammePublicationBlockers } from "../../methodes/domain/methodes-policy"
import { createVersionSchema, finalizeVersionSchema } from "../validators/versions.validators"
import { selectFinalRouting } from "./finalize-version.repository"

describe("Finalisation d'une pièce technique", () => {
  const first = {id:"first",statut:"BROUILLON",is_current:false,updated_at:"now"}
  const second = {...first,id:"second"}
  it("exige un instantané de la version cible et de la version à remplacer", () => {
    const start = {expected_updated_at:"now",expected_applicable_version_id:null}
    expect(finalizeVersionSchema.safeParse({body:start}).success).toBe(true)
    expect(finalizeVersionSchema.safeParse({body:{expected_updated_at:"now"}}).success).toBe(false)
    expect(finalizeVersionSchema.safeParse({body:{...start,skip_review:true}}).success).toBe(false)
    expect(createVersionSchema.parse({body:{indice:"  a2 "}}).body.indice).toBe("A2")
  })
  it("ne publie pas une autre gamme par défaut", () => {
    expect(selectFinalRouting([])).toBeUndefined()
    expect(selectFinalRouting([first])).toBe(first)
    expect(selectFinalRouting([first,second],"second")).toBe(second)
    expect(selectFinalRouting([first,{...second,is_current:true}])?.id).toBe("second")
    expect(() => selectFinalRouting([first,second])).toThrow(/Choisissez/)
    expect(() => selectFinalRouting([first],"second")).toThrow(/gamme choisie/)
  })
  it("garde les numéros indépendants, y compris au moment d'effacer le ponctuel", () => {
    const values={numero_programme:"0012",programme_ponctuel:" 0998 "}
    expect(addGammeOperationSchema.parse({body:values}).body).toMatchObject({...values,programme_ponctuel:"0998"})
    const edited=updateGammeOperationSchema.parse({body:{expected_updated_at:"now",programme_ponctuel:null}}).body
    expect(edited.programme_ponctuel).toBeNull()
    expect(edited.numero_programme).toBeUndefined()
    const op={id:"op",phase:10,designation:"Test",type_operation:"CONTROLE",machine_family_code:"CN",
      numero_programme:null,programme_ponctuel:"0998"}
    expect(collectGammePublicationBlockers([op],new Map([["CN",{code:"CN",libelle:"CN",programme_requis:true,actif:true}]])))
      .toEqual([expect.objectContaining({code:"PROGRAM_NUMBER_REQUIRED"})])
  })
})
