import { describe, it, expect } from "vitest"
import {
  addGammeOperationSchema,
  createGammeSchema,
  createGammeRevisionSchema,
  gammeStatutSchema,
  operationTypeSchema,
  reorderOperationsSchema,
  updateGammeSchema,
} from "../module/gammes/validators/gammes.validators"

// GPAO B2.2 — validators gammes + opérations. (Le flux DB réel — création gamme, opérations,
// reorder sans écraser phase, lisibilité des opérations legacy — est prouvé par le script
// verify SQL sur cerp_test.)

describe("Gammes — validators", () => {
  // #227 — le nom n'est plus exigé du client : le serveur le calcule depuis la pièce et
  // l'indice (module/gammes/domain/gamme-naming.ts, éprouvé par gamme-naming-227.test.ts).
  // Un intitulé explicite reste accepté ; un nom VIDE reste refusé, car il signalerait une
  // saisie perdue plutôt qu'une délégation au serveur.
  it("accepte une création sans nom et laisse le serveur nommer", () => {
    expect(createGammeSchema.safeParse({ body: { nom: "Gamme principale" } }).success).toBe(true)
    expect(createGammeSchema.safeParse({ body: {} }).success).toBe(true)
    expect(createGammeSchema.safeParse({ body: { nom: "" } }).success).toBe(false)
  })

  it("statut par défaut BROUILLON + enum aligné sur la version", () => {
    const parsed = createGammeSchema.safeParse({ body: { nom: "G" } })
    expect(parsed.success && parsed.data.body.statut).toBe("BROUILLON")
    expect(gammeStatutSchema.options).toEqual(["BROUILLON", "EN_VALIDATION", "APPLICABLE", "OBSOLETE"])
    expect(createGammeSchema.safeParse({ body: { nom: "G", statut: "WRONG" } }).success).toBe(false)
  })

  it("update partiel + expected_updated_at", () => {
    expect(updateGammeSchema.safeParse({ body: { is_current: true, expected_updated_at: "2026-07-08" } }).success).toBe(true)
    expect(updateGammeSchema.safeParse({ body: {} }).success).toBe(true)
  })

  it("garde le statut et le marqueur courant absents lors d'un PATCH partiel", () => {
    expect(updateGammeSchema.parse({ body: { nom: "Gamme renommée" } }).body).toEqual({ nom: "Gamme renommée" })
    expect(updateGammeSchema.parse({ body: { statut: "APPLICABLE", is_current: true } }).body).toMatchObject({
      statut: "APPLICABLE",
      is_current: true,
    })
  })
  it("borne le corps d'une révision au verrou optimiste et au nom", () => {
    expect(
      createGammeRevisionSchema.safeParse({
        body: { expected_updated_at: "2026-07-31T10:00:00.000Z", nom: "Révision B" },
      }).success,
    ).toBe(true)
    expect(createGammeRevisionSchema.safeParse({ body: { statut: "BROUILLON" } }).success).toBe(false)
  })
})

describe("Gammes — opérations", () => {
  // Refonte éditeur de gamme : `numero_operation`, `qte` et `coef` n'ont plus de
  // valeur par défaut CÔTÉ VALIDATOR. Le serveur les résout (phase = max+10,
  // quantité et coefficient hérités ou 1), pour que « non fourni » et « fourni à
  // la valeur par défaut » restent distinguables lors d'une modification partielle.
  it("accepte une opération minimale ; type_operation optionnel", () => {
    const ok = addGammeOperationSchema.safeParse({ body: { designation: "Tournage ébauche", type_operation: "TOURNAGE" } })
    expect(ok.success).toBe(true)
    if (ok.success) {
      expect(ok.data.body.qte).toBeUndefined()
      expect(ok.data.body.coef).toBeUndefined()
      expect(ok.data.body.numero_operation).toBeUndefined()
    }
    // La désignation est désormais optionnelle à la SAISIE : le centre de frais
    // peut la générer. La publication, elle, exige une désignation figée.
    expect(addGammeOperationSchema.safeParse({ body: {} }).success).toBe(true)
  })

  it("découpage usinage — types d'opération attendus, DECOUPE incluse", () => {
    expect(operationTypeSchema.options).toEqual([
      "TOURNAGE",
      "FRAISAGE",
      "DECOUPE",
      "REPRISE",
      "ASSEMBLAGE",
      "MONTAGE",
      "CONTROLE",
      "LAVAGE",
      "MICROBILLAGE",
      "POLISSAGE",
      "GRAVURE_LASER",
      "SOUS_TRAITANCE",
      "EMBALLAGE",
      "AUTRE",
    ])
    expect(addGammeOperationSchema.safeParse({ body: { designation: "Montage", type_operation: "ASSEMBLAGE" } }).success).toBe(true)
    expect(addGammeOperationSchema.safeParse({ body: { designation: "x", type_operation: "USINAGE" } }).success).toBe(false)
  })

  it("reorder exige une liste d'uuid", () => {
    expect(reorderOperationsSchema.safeParse({ body: { order: ["11111111-1111-1111-1111-111111111111"] } }).success).toBe(true)
    expect(reorderOperationsSchema.safeParse({ body: { order: [] } }).success).toBe(false)
    expect(reorderOperationsSchema.safeParse({ body: { order: ["not-a-uuid"] } }).success).toBe(false)
  })
})
