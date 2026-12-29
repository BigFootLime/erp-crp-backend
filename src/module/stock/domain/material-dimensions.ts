import { isMaterialDimensionMm, isMaterialProfileCode, normalizeMaterialProfile, type MaterialDimensions } from "../../../shared/codes/material-article-code"
import { HttpError } from "../../../utils/httpError"

const labels = {
  largeur_mm: "Largeur",
  hauteur_mm: "Hauteur",
  epaisseur_mm: "Épaisseur",
  diametre_mm: "Diamètre",
  largeur_plat_mm: "Cote sur plats",
  longueur_brut_mm: "Longueur de brut",
}
type Dimension = keyof typeof labels

// Save-time rule only. A preview, historical stock or existing BOM may be incomplete.
export function checkMaterialDimensions(family: string, values: MaterialDimensions = {}) {
  const profile = isMaterialProfileCode(family) ? normalizeMaterialProfile(family) : null
  const required: Dimension[] = profile === "RO" ? ["diametre_mm"]
    : profile === "TUBE" ? ["diametre_mm", "epaisseur_mm"]
    : profile === "PL" ? ["largeur_mm", "epaisseur_mm"]
    : profile === "HEXA" ? ["largeur_plat_mm"]
    : ["largeur_mm", "hauteur_mm", "epaisseur_mm"]
  if (!values.barre_a_decouper) required.push("longueur_brut_mm")
  const missing = required.filter(field => {
    const value = field === "longueur_brut_mm" && values[field] === undefined
      ? values.longueur_mm : values[field]
    return !isMaterialDimensionMm(value)
  })
  if (missing.length) {
    throw new HttpError(422, "MATERIAL_DIMENSIONS_REQUIRED",
      "Dimensions obligatoires en millimètres positifs, trois décimales au maximum : " + missing.map(field => labels[field]).join(", "),
      { fields: missing.map(field => "article_matiere." + field) })
  }
}

// Normalize historical aliases once. Explicitly clearing a value must not restore it on save.
type ArticleMaterial = NonNullable<import("../validators/stock.validators").CreateArticleBodyDTO["article_matiere"]>
export function mergeMaterialFields(current: ArticleMaterial | null, patch?: Partial<ArticleMaterial>): ArticleMaterial {
  const result = { ...current, ...patch, barre_a_decouper: patch?.barre_a_decouper ?? current?.barre_a_decouper ?? false }
  if (patch?.longueur_brut_mm !== undefined) result.longueur_mm = patch.longueur_brut_mm
  else result.longueur_brut_mm = patch?.longueur_mm !== undefined ? patch.longueur_mm : current?.longueur_brut_mm ?? current?.longueur_mm
  if (patch?.longueur_barre_source_mm !== undefined) result.longueur_unitaire_mm = patch.longueur_barre_source_mm
  return result
}
