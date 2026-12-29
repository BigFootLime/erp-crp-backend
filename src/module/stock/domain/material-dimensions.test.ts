import { describe, expect, it } from "vitest"
import { checkMaterialDimensions, mergeMaterialFields } from "./material-dimensions"
import { buildMaterialDimensionsSegment } from "../../../shared/codes/material-article-code"
import { listArticlesQuerySchema, updateArticleSchema } from "../validators/stock.validators"
import { materialSearchTerms } from "../repository/stock-article-material-search.repository"

describe("Dimensions à l’enregistrement d’une matière", () => {
  const section = {largeur_mm: 80, hauteur_mm: 50, epaisseur_mm: 2}
  const families = {
    PLAT: {largeur_mm: 80, epaisseur_mm: 2},
    RO: {diametre_mm: 30}, TUBE: {diametre_mm: 30, epaisseur_mm: 2},
    HEXA: {largeur_plat_mm: 12},
    L: section, U: section, TUBERECT: section, PROFIL: section, FOND: section, BRUTCL: section,
  }

  it.each(Object.entries(families))("%s vérifie la section et la longueur conditionnelle", (family, dimensions) => {
    expect(() => checkMaterialDimensions(family, dimensions)).toThrow(/Longueur de brut/)
    expect(() => checkMaterialDimensions(family, {...dimensions,longueur_brut_mm: 50})).not.toThrow()
    expect(() => checkMaterialDimensions(family, {...dimensions,barre_a_decouper:true})).not.toThrow()
    for (const key of Object.keys(dimensions)) {
      for (const invalid of [null, 0, -2, 1.2345]) {
        expect(() => checkMaterialDimensions(family, {...dimensions, [key]: invalid, barre_a_decouper:true}))
          .toThrow(/Dimensions obligatoires/)
      }
    }
  })

  it("n'invente pas de longueur ou de section sur les fiches historiques", () => {
    const current = {barre_a_decouper: false, largeur_mm: 12, longueur_mm: 75, longueur_brut_mm:null as number|null}
    expect(() => checkMaterialDimensions("PL", mergeMaterialFields(current))).toThrow(/Épaisseur/)
    const valid = {...current,epaisseur_mm: 5}
    expect(() => checkMaterialDimensions("PL", mergeMaterialFields(valid))).not.toThrow()
    expect(() => checkMaterialDimensions("PL", mergeMaterialFields(valid,{longueur_brut_mm:null}))).toThrow(/Longueur/)
  })
  it("un PATCH partiel conserve le mode barre et les valeurs non modifiées", () => {
    const input = updateArticleSchema.parse({body:{expected_row_version:1,article_matiere:{largeur_mm:25}}}).body
    const saved = mergeMaterialFields({barre_a_decouper:true, largeur_mm:20, epaisseur_mm:4},input.article_matiere)
    expect(saved).toMatchObject({barre_a_decouper:true, largeur_mm:25, epaisseur_mm:4})
    expect(() => checkMaterialDimensions("PL",saved)).not.toThrow()
  })

  it.each(["12.30", "12,3", 12.3])("accepte une mesure de %s mm à chaque étape", value => {
    const patch = updateArticleSchema.parse({body:{expected_row_version:1,article_matiere:{
      epaisseur_mm:value, largeur_mm:"18,125", longueur_brut_mm:0.001,
    }}}).body.article_matiere
    expect(patch).toMatchObject({epaisseur_mm:12.3, largeur_mm:18.125, longueur_brut_mm:0.001})
    expect(() => checkMaterialDimensions("PL",patch)).not.toThrow()
    expect(buildMaterialDimensionsSegment("PL",patch)).toBe("18.125x12.3x0.001")
    expect(listArticlesQuerySchema.parse({epaisseur_mm:value})).toMatchObject({epaisseur_mm:12.3})
    expect(materialSearchTerms("Ø18,125 × 12,300 mm")).toEqual(["18.125","12.3"])
  })

  it.each([0, -0.5, 0.0001, 2147483648, "2,3,4", "1.2345", "1e2", true, "12,"])("refuse %s sans arrondir", value => {
    expect(updateArticleSchema.safeParse({body:{expected_row_version:1,article_matiere:{largeur_mm:value}}}).success).toBe(false)
    expect(listArticlesQuerySchema.safeParse({epaisseur_mm:value}).success).toBe(false)
  })

  it("normalise les recherches libres avec diamètre et procédé", () => {
    expect(materialSearchTerms("7175 T7351 filé Ø30 × 2 mm")).toEqual(["7175","T7351","FILE","30","2"])
  })
})
