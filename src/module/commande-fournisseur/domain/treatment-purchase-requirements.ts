import type { CanonicalFinishSpec } from "../../surface-finish/domain/surface-finish-policy"

type Treatment = Partial<CanonicalFinishSpec>

/** Public process requirements only. The generated internal comment also contains
 * source references and may contain unrelated internal workshop information. */
export function treatmentRequirements(spec: Treatment | null, supplierRequirement?: string | null, pieceInstruction?: string | null) {
  const values = new Set<string>()
  const put = (label: string, value: string | null | undefined) => {
    if (!value?.trim()) return
    const text = label + " · " + value.trim()
    // Match the editable order-line schema, including long treatment instructions.
    const chars = Array.from(text)
    for (let i=0; i<chars.length; i+=300) values.add(chars.slice(i, i+300).join(""))
  }
  if (spec) {
    put("Spécification client", [spec.specification_client, spec.specification_client_version && "indice " + spec.specification_client_version].filter(Boolean).join(" · "))
    put("Norme", spec.norme)
    put("Classe", spec.classe)
    if (spec.perimetre === "PIECE_ENTIERE") put("Périmètre", "Pièce entière")
    put("Zones à traiter", spec.zones?.join(", "))
    put("Masquages", spec.masquages?.join(", "))
    put("Prétraitement", spec.pretraitement)
    put("Post-traitement", spec.posttraitement)
    const thickness = [ ["min.",spec.epaisseur_min_um],["nominale",spec.epaisseur_nominale_um],["max.",spec.epaisseur_max_um] ] as const
    put("Épaisseur", thickness.filter(([,v])=>v!=null).map(([label,v])=>label + " " + String(v).replace(".",",") + " µm").join(", "))
    put("Aspect", [spec.couleur, spec.teinte_ral, spec.aspect].filter(Boolean).join(", "))
    put("Rugosité", spec.rugosite)
    put("Dureté", spec.durete)
    put("Corrosion", spec.exigence_corrosion)
    put("Contrôles", spec.controles?.join(", "))
    if (spec.certificat_requis) put("Certificat requis", spec.certificat_type || "Certificat de traitement")
    put("Conditionnement retour", spec.conditionnement)
    put("Instructions", spec.instructions)
  }
  put("Consigne de la pièce", pieceInstruction)
  put("Exigence fournisseur", supplierRequirement)
  return Array.from(values)
}
