import { packagingPolicySchema } from "../../stock/domain/finished-packaging"
// src/module/gammes/validators/gammes.validators.ts
// GPAO B2.2 — validators des gammes + opérations de gamme.
import type { RequestHandler } from "express"
import { z } from "zod"
import { timeOriginSchema } from "../domain/operation-time-origin"
import { uuidRouteParam } from "../../../utils/routeParams"
import { LABOUR_OPERATION_TYPES } from "../../production/domain/workstation-defaults"

const uuid = z.string().guid()

export const gammeStatutSchema = z.enum(["BROUILLON", "EN_VALIDATION", "APPLICABLE", "OBSOLETE"])
export type GammeStatutDTO = z.infer<typeof gammeStatutSchema>

const controlOptionsSchema = z.object({
  visual: z.boolean(),
  self_inspection_sheet: z.boolean(),
}).strict()
export type ControlOptions = z.infer<typeof controlOptionsSchema>

// `DECOUPE` rejoint les types d'opération (débit / découpe matière). Aucun type
// existant n'est retiré : les gammes déjà saisies restent lisibles.
export const operationTypeSchema = z.enum([
  "TOURNAGE",
  "FRAISAGE",
  "DECOUPE",
  "REPRISE",
  "ASSEMBLAGE",
  "MONTAGE",
  "CONTROLE",
  "LAVAGE",
  ...LABOUR_OPERATION_TYPES,
  "SOUS_TRAITANCE",
  "EMBALLAGE",
  "AUTRE",
])
export type OperationTypeDTO = z.infer<typeof operationTypeSchema>

export const versionIdParamSchema = z.object({ params: z.object({ versionId: uuidRouteParam("versionId") }) })
export const gammeIdParamSchema = z.object({ params: z.object({ gammeId: uuidRouteParam("gammeId") }) })

const gammeCore = z.object({
  // #227 — le nom devient OPTIONNEL : le serveur le calcule depuis la pièce et l'indice
  // (domain/gamme-naming.ts). Un intitulé explicitement fourni reste respecté — reprise
  // de données, import, renommage volontaire — mais l'UI de création n'en envoie plus.
  nom: z.string().trim().min(1, "Nom de gamme vide").max(200).optional().nullable(),
  code: z.string().trim().max(80).optional().nullable(),
  designation: z.string().trim().max(200).optional().nullable(),
  commentaire: z.string().max(2000).optional().nullable(),
  statut: gammeStatutSchema.optional().default("BROUILLON"),
  is_current: z.boolean().optional().default(false),
})

export const createGammeSchema = z.object({ body: gammeCore })
export type CreateGammeBodyDTO = z.infer<typeof createGammeSchema>["body"]

export const updateGammeSchema = z.object({
  // PATCH must retain the published status/current marker unless explicitly set.
  body: gammeCore.partial().extend({
    statut: gammeStatutSchema.optional(),
    is_current: z.boolean().optional(),
    expected_updated_at: z.string().min(1).optional(),
  }),
})
export type UpdateGammeBodyDTO = z.infer<typeof updateGammeSchema>["body"]

/**
 * #433 — Préparer une révision d'une gamme figée.
 *
 * Le corps ne décrit PAS le contenu de la nouvelle gamme : celui-ci est
 * intégralement dupliqué depuis la source. Il ne porte que le verrou optimiste
 * et, éventuellement, un intitulé choisi — sinon le serveur nomme la révision.
 */
export const createGammeRevisionSchema = z.object({
  body: z
    .object({
      expected_updated_at: z.string().min(1).optional(),
      nom: z.string().trim().min(1, "Nom de gamme vide").max(200).optional().nullable(),
    })
    .strict(),
})
export type CreateGammeRevisionBodyDTO = z.infer<typeof createGammeRevisionSchema>["body"]

// Opération de gamme. Le numéro transmis par les anciens clients ne sert qu’au contrôle de cohérence.
// temps_preparation→tp, temps_cycle→tf_unit.
//
// TROIS CHAMPS NE SONT PLUS ACCEPTÉS EN ENTRÉE :
//   - `taux_horaire`  : il est FIGÉ depuis le tarif du centre de frais ;
//   - `temps_total`   : il est CALCULÉ (`tp + tf × qte × coef`) ;
//   - `cout_mo`       : il est CALCULÉ, et vaut `null` sans tarif connu.
// Un client qui les envoie reçoit une erreur explicite plutôt qu'un silence.
const machineFamilyCode = z
  .string()
  .trim()
  .max(24)
  .transform((value) => value.toUpperCase())

const rejectedInputs = z
  .object({
    taux_horaire: z.undefined({
      error:
        "Le taux horaire ne se saisit plus sur l'opération : il est versionné sur le centre de frais.",
    }),
    temps_total: z.undefined({ error: "Le temps total est calculé, il ne se saisit pas." }),
    cout_mo: z.undefined({ error: "Le coût main-d'œuvre est calculé, il ne se saisit pas." }),
    temps_fabrication: z.undefined({ error: "Le temps de fabrication est calculé, il ne se saisit pas." }),
  })
  .partial()

const subcontractPurchase = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("EXISTING"), line_id: uuid, article_id: uuid }).strict(),
  z.object({
    kind: z.literal("NEW"), article_id: uuid,
    quantity: z.number().positive().max(1_000_000),
    unit_price: z.number().min(0).max(999_999_999).nullable(),
  }).strict(),
])
export type SubcontractPurchase = z.infer<typeof subcontractPurchase>

const operationCore = z
  .object({
    numero_operation: z.coerce.number().int().min(1).max(999_999).optional(),
    insert_after_operation_id: uuid.optional().nullable(),
    // Optionnelle à la SAISIE si le centre de frais sait la générer. Une gamme
    // publiée, elle, n'accepte jamais une opération sans désignation figée.
    designation: z.string().trim().max(200).optional().nullable(),
    designation_2: z.string().max(200).optional().nullable(),
    physical_conversion: z.object({
      input: z.number().int().min(1).max(1_000_000),
      output: z.number().int().min(1).max(1_000_000),
    }).strict().optional().nullable(),
    type_operation: operationTypeSchema.optional().nullable(),
    subcontract_purchase: subcontractPurchase.optional(),
    machine_family_code: machineFamilyCode.optional().nullable(),
    machine_ids: z.array(uuid).max(100).refine(ids => new Set(ids).size === ids.length, "Machines en double").optional(),
    programmation_minutes: z.number().finite().min(0).max(600000).optional().nullable(),
    amelioration_continue: z.string().trim().min(1).max(2000).optional().nullable(),
    machine_id: uuid.optional().nullable(),
    poste_id: uuid.optional().nullable(),
    cf_id: uuid.optional().nullable(),
    taux_horaire_override: z.number().finite().min(0).max(100000).optional().nullable(),
    prix_vente_horaire: z.number().finite().min(0).max(100000).optional().nullable(),
    programme_ponctuel: z.string().trim().max(60).optional().nullable(),
    numero_programme: z.string().trim().max(60).optional().nullable(),
    // Unité de SAISIE de l'interface.
    temps_preparation_minutes: z.coerce.number().min(0).max(100_000).optional().nullable(),
    temps_unitaire_minutes: z.coerce.number().min(0).max(100_000).optional().nullable(),
    // Contrat historique, en HEURES décimales. Conservé pour ne pas casser les
    // appelants existants ; incompatible avec la variante en minutes.
    temps_preparation: z.coerce.number().min(0).optional().nullable(),
    temps_cycle: z.coerce.number().min(0).optional().nullable(),
    qte: z.coerce.number().min(0).max(1_000_000).optional().nullable(),
    coef: z.coerce.number().min(0).max(1_000).optional().nullable(),
    prix: z.coerce.number().min(0).optional().nullable(),
    consignes: z.string().max(4000).optional().nullable(),
    packaging_policy: packagingPolicySchema.optional().nullable(),
    control_options: controlOptionsSchema.optional(),
    origine_temps: timeOriginSchema.nullish(),
    programmes_complementaires: z.array(z.string().trim().min(1).max(60)).max(19).optional(),
  })
  .merge(rejectedInputs)

const expectedOperations = z.array(z.object({ id: uuid, updated_at: z.string().trim().min(1) }))

export const addGammeOperationSchema = z.object({
  body: operationCore.extend({
    renumber: z.object({ expected_operations: expectedOperations }).strict().optional(),
  }).superRefine((body, ctx) => {
    if (body.numero_operation !== undefined && body.numero_operation % 10 !== 0) {
      ctx.addIssue({ code: "custom", path: ["numero_operation"], message: "La phase est attribuée automatiquement de dix en dix. Rechargez la gamme." })
    }
    if (
      body.type_operation !== "SOUS_TRAITANCE"
      && body.machine_ids !== undefined
      && body.temps_unitaire_minutes == null
      && body.temps_cycle == null
    ) {
      ctx.addIssue({ code: "custom", path: ["temps_unitaire_minutes"], message: "Le temps par pièce est obligatoire." })
    }
  }),
})
export type AddGammeOperationBodyDTO = z.infer<typeof addGammeOperationSchema>["body"]

export const updateGammeOperationSchema = z.object({
  body: operationCore.extend({
    expected_updated_at: z.string().trim().min(1, "expected_updated_at est obligatoire"),
  }),
})
export type UpdateGammeOperationBodyDTO = z.infer<typeof updateGammeOperationSchema>["body"]

const confirmedRenumber = z.object({
  expected_operations: expectedOperations.min(1),
})

export const deleteGammeOperationSchema = z.object({
  body: z.object({
    expected_updated_at: z.string().trim().min(1, "expected_updated_at est obligatoire"),
    renumber: confirmedRenumber.optional(),
  }),
})

export const operationIdParamSchema = z.object({
  params: z.object({ gammeId: uuidRouteParam("gammeId"), operationId: uuidRouteParam("operationId") }),
})

export const nextPhaseQuerySchema = z.object({
  query: z.object({ after_operation_id: uuid.optional() }),
})

export const publishGammeSchema = z.object({
  body: z.object({
    expected_updated_at: z.string().trim().min(1, "expected_updated_at est obligatoire"),
    apply_to_existing_of: z.boolean().optional(),
  }),
})

export const reorderOperationsSchema = z.object({ body: z.object({
  order: z.array(uuid).min(1),
  renumber: confirmedRenumber.optional(),
}) })
export type ReorderOperationsBodyDTO = z.infer<typeof reorderOperationsSchema>["body"]

export function validate(schema: z.ZodTypeAny): RequestHandler {
  return (req, _res, next) => {
    try {
      schema.parse({ body: req.body, params: req.params, query: req.query })
      next()
    } catch (e) {
      next(e)
    }
  }
}

export const profitabilityQuerySchema=z.object({query:z.object({quantity:z.coerce.number().int().min(1).max(1000000).optional().default(1)})});
