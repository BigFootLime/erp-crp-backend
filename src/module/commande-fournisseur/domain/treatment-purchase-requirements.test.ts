import { describe, expect, it } from "vitest"
import { treatmentRequirements } from "./treatment-purchase-requirements"

describe("Prestation de traitement", () => {
  it("transmet les exigences de gamme et d’offre sans identifiants internes", () => {
    const lines = treatmentRequirements({
      finish_revision_id:"interne",piece_technique_version_id:"interne",perimetre:"PIECE_ENTIERE",
      specification_client:"DEMO-AN",specification_client_version:"A",certificat_requis:true,certificat_type:"ATTESTATION AN",
      instructions:"Certificat à réception.",conditionnement:"Séparer par OF et par lot de retour.",epaisseur_nominale_um:12.5,
    }, "Attestation du lot")
    expect(lines).toEqual(["Spécification client · DEMO-AN · indice A", "Périmètre · Pièce entière","Épaisseur · nominale 12,5 µm",
      "Certificat requis · ATTESTATION AN","Conditionnement retour · Séparer par OF et par lot de retour.",
      "Instructions · Certificat à réception.","Exigence fournisseur · Attestation du lot"])
  })
  it("préserve une consigne longue et n’invente aucune exigence pour un article sans finition",()=>{
    const instructions="Contrôle détaillé de la zone. ".repeat(18).trim()
    const lines=treatmentRequirements({instructions})
    expect(lines.every(item=>item.length<=300)).toBe(true)
    expect(lines.join("")).toBe("Instructions · "+instructions)
    expect(treatmentRequirements(null)).toEqual([])
  })
})
