// src/module/pieces-techniques/validators/pieces-techniques.validators.ts
import type { RequestHandler } from "express"
import { z } from "zod"
import { uuidRouteParam } from "../../../utils/routeParams"
import { QUALITY_LEVELS } from "../../client/validators/client.validators"

const uuid = z.string().guid()

export const pieceTechniqueStatutSchema = z.enum([
  "DRAFT",
  "ACTIVE",
  "IN_FABRICATION",
  "OBSOLETE",
])

export type PieceTechniqueStatutDTO = z.infer<typeof pieceTechniqueStatutSchema>

export const pieceTechniqueQualityLevelsSchema = z.array(z.enum(QUALITY_LEVELS)).default([])

export const idParamSchema = z.object({
  params: z.object({ id: uuidRouteParam("id") }),
})

export const bomLineIdParamSchema = z.object({
  params: z.object({ id: uuid, lineId: uuid }),
})

export const operationIdParamSchema = z.object({
  params: z.object({ id: uuid, opId: uuid }),
})

export const achatIdParamSchema = z.object({
  params: z.object({ id: uuid, achatId: uuid }),
})

export const documentIdParamSchema = z.object({
  params: z.object({ id: uuid, docId: uuid }),
})

export const affaireIdParamSchema = z.object({
  params: z.object({ id: uuid, affaireId: z.coerce.number().int().positive() }),
})

export const affaireOnlyParamSchema = z.object({
  params: z.object({ affaireId: z.coerce.number().int().positive() }),
})

export const affairePieceRoleSchema = z.enum(["MAIN", "LINKED"])

export const linkAffaireSchema = z.object({
  body: z.object({
    affaire_id: z.coerce.number().int().positive(),
    role: affairePieceRoleSchema.optional().default("LINKED"),
  }),
})

export type LinkAffaireBodyDTO = z.infer<typeof linkAffaireSchema>["body"]

/**
 * #146 — Tri-état pour un filtre de présence. `undefined` = pas de filtre, ce qui garde
 * le comportement historique de la liste : ajouter un défaut casserait les huit modules
 * consommateurs.
 */
const presenceFilter = z
  .preprocess((value) => {
    if (value === undefined || value === null || value === "") return undefined
    if (typeof value === "boolean") return value
    const raw = String(value).trim().toLowerCase()
    if (raw === "true" || raw === "1" || raw === "yes") return true
    if (raw === "false" || raw === "0" || raw === "no") return false
    return undefined
  }, z.boolean().optional())
  .optional()

/**
 * Segments du Command Center (#280). Chacun est un vrai filtre serveur : il modifie le
 * total renvoyé. Un segment qui filtrerait la page courante annoncerait un faux compte.
 */
export const PIECE_TECHNIQUE_SEGMENTS = [
  "all",
  "to_complete",
  "no_applicable_version",
  "no_gamme",
  "no_nomenclature",
  "no_article",
  "ensembles",
  "recent",
] as const

export const listPiecesTechniquesQuerySchema = z.object({
  q: z.string().optional(),
  client_id: z.string().trim().min(1).max(3).optional(),
  famille_id: uuid.optional(),
  statut: pieceTechniqueStatutSchema.optional(),
  piece_critique: presenceFilter,
  // --- Filtres serveur additifs (#146) : tous optionnels, aucun défaut. ---
  segment: z.enum(PIECE_TECHNIQUE_SEGMENTS).optional(),
  ensemble: presenceFilter,
  has_article: presenceFilter,
  has_gamme: presenceFilter,
  has_nomenclature: presenceFilter,
  has_applicable_version: presenceFilter,
  has_documents: presenceFilter,
  /** Nombre de jours d'activité récente (`updated_at`), pour le segment « récent ». */
  updated_within_days: z.coerce.number().int().min(1).max(3650).optional(),
  page: z.coerce.number().int().min(1).optional().default(1),
  pageSize: z.coerce.number().int().min(1).max(200).optional().default(20),
  sortBy: z
    .enum(["updated_at", "created_at", "code_piece", "designation", "prix_unitaire", "statut", "plan_reference", "indice", "code_client", "piece_critique"])
    .optional()
    .default("updated_at"),
  sortDir: z.enum(["asc", "desc"]).optional().default("desc"),
})

export type ListPiecesTechniquesQueryDTO = z.infer<typeof listPiecesTechniquesQuerySchema>

export const getPieceTechniqueQuerySchema = z.object({
  include: z
    .preprocess((value) => {
      if (value === undefined || value === null) return "nomenclature,operations,achats,history"
      if (Array.isArray(value)) return value.join(",")
      if (typeof value === "string") return value
      return "nomenclature,operations,achats,history"
    }, z.string())
    .optional()
    .default("nomenclature,operations,achats,history"),
})

export type GetPieceTechniqueQueryDTO = z.infer<typeof getPieceTechniqueQuerySchema>

const bomRank = z.coerce.number().int().min(1).max(99)

const bomLineInputSchema = z.object({
  child_piece_id: uuid,
  // GPAO B2.3 — liens de version (arborescence de fabrication versionnée). Optionnels/additifs.
  child_piece_technique_version_id: uuid.optional().nullable(),
  parent_piece_technique_version_id: uuid.optional().nullable(),
  rang: z.coerce.number().int().min(1).optional(),
  quantite: z.coerce.number().positive().optional().default(1),
  repere: z.string().optional().nullable(),
  designation: z.string().optional().nullable(),
})

const operationInputSchema = z.object({
  phase: z.coerce.number().int().min(0).optional().default(10),
  designation: z.string().trim().min(1, "Désignation requise"),
  designation_2: z.string().optional().nullable(),
  cf_id: uuid.optional().nullable(),
  prix: z.coerce.number().min(0).optional().default(0),
  coef: z.coerce.number().min(0).optional().default(1),
  tp: z.coerce.number().min(0).optional().default(0),
  tf_unit: z.coerce.number().min(0).optional().default(0),
  qte: z.coerce.number().min(0).optional().default(1),
  taux_horaire: z.coerce.number().min(0).optional().default(0),
})

const achatInputSchema = z.object({
  alternative_article_ids: z.array(uuid).max(20).optional(),
  gamme_operation_id: uuid.optional().nullable(),
  piece_technique_version_id: uuid.optional().nullable(),
  phase: z.coerce.number().int().optional().nullable(),
  // GPAO B3.5/B4 — catégorie de nomenclature d'achat (défaut DIVERS). Additif : les payloads
  // existants sans type_achat restent valides.
  type_achat: z
    .enum(["MATIERE", "CONSOMMABLE", "VISSERIE", "COMPOSANT_CATALOGUE", "TRAITEMENT", "SOUS_TRAITANCE", "CERTIFICAT", "DIVERS"])
    .optional()
    .default("DIVERS"),
  famille_piece_id: uuid.optional().nullable(),
  nom: z.string().optional().nullable(),
  article_id: uuid.optional().nullable(),
  fournisseur_id: uuid.optional().nullable(),
  fournisseur_nom: z.string().optional().nullable(),
  fournisseur_code: z.string().optional().nullable(),
  quantite: z.coerce.number().min(0).optional().default(1),
  quantite_brut_mm: z.coerce.number().optional().nullable(),
  longueur_mm: z.coerce.number().optional().nullable(),
  coefficient_chute: z.coerce.number().optional().nullable(),
  planned_blank_count: z.number().int().min(1).max(1_000_000).nullable().optional(),
  usable_blank_count: z.number().int().min(1).max(1_000_000).nullable().optional(),
  quantite_pieces: z.coerce.number().optional().nullable(),
  prix_par_quantite: z.coerce.number().optional().nullable(),
  tarif: z.coerce.number().optional().nullable(),
  prix: z.coerce.number().min(0).optional().nullable(),
  unite_prix: z.string().optional().nullable(),
  pu_achat: z.coerce.number().min(0).optional().nullable(),
  forfait_ht: z.number().finite().min(0).max(9999999.99).nullable().optional(),
  minimum_facturation_ht: z.number().finite().min(0).max(9999999.99).nullable().optional(),
  tva_achat: z.coerce.number().min(0).max(100).optional().default(20),
  designation: z.string().optional().nullable(),
  designation_2: z.string().optional().nullable(),
  designation_3: z.string().optional().nullable(),
})

function validateTreatmentPricing(achat: {
  type_achat?: string; forfait_ht?: number | null; minimum_facturation_ht?: number | null
  prix?: number | null; pu_achat?: number | null
}, ctx: z.RefinementCtx, partial = false, path: Array<string | number> = []) {
  const { type_achat, forfait_ht, minimum_facturation_ht, prix, pu_achat } = achat
  if (forfait_ht == null && minimum_facturation_ht == null) return
  const field = forfait_ht != null ? "forfait_ht" : "minimum_facturation_ht"
  if (type_achat !== undefined && type_achat !== "TRAITEMENT") {
    ctx.addIssue({ code: "custom", path: [...path, field], message: "Ce mode de facturation est réservé aux procédés spéciaux." })
  } else if (forfait_ht != null && (minimum_facturation_ht != null || prix != null || pu_achat != null)) {
    ctx.addIssue({ code: "custom", path: [...path, field], message: "Le forfait est un prix fixe, sans prix unitaire ni minimum." })
  } else if (!partial && minimum_facturation_ht != null && prix == null && pu_achat == null) {
    ctx.addIssue({ code: "custom", path: [...path, field], message: "Renseignez le prix unitaire auquel s’applique ce minimum." })
  }
}

function validateMaterialAlternatives(achat: { type_achat?: string; article_id?: string | null; alternative_article_ids?: string[] }, ctx: z.RefinementCtx, path: Array<string | number> = [], partial = false) {
  const alternatives = achat.alternative_article_ids
  if (!alternatives?.length) return
  const ids = [achat.article_id, ...alternatives].filter(Boolean).map(id => id!.toLowerCase())
  if ((achat.type_achat !== "MATIERE" && (!partial || achat.type_achat !== undefined)) ||
    (!achat.article_id && (!partial || achat.article_id !== undefined)) || new Set(ids).size !== ids.length)
    ctx.addIssue({ code: "custom", path: [...path, "alternative_article_ids"], message: "Choisissez une matière principale et des matières de remplacement distinctes." })
}

function validateBlankCounts(achat: {
  planned_blank_count?: number|null; usable_blank_count?: number|null; type_achat?: string
}, ctx: z.RefinementCtx, path: Array<string|number> = []) {
  const planned = achat.planned_blank_count
  const usable = achat.usable_blank_count
  if (planned === undefined && usable === undefined || planned === null && usable === null) return
  if (planned == null || usable == null || usable > planned || (achat.type_achat && achat.type_achat !== "MATIERE")) {
    ctx.addIssue({code:"custom", path:[...path, "usable_blank_count"],
      message:"Renseignez les deux quantités de matière. Les bruts utilisables ne peuvent pas dépasser les bruts à découper."})
  }
}

function validateMaterialCutting(achat: { planned_blank_count?:number|null; usable_blank_count?:number|null; type_achat?: string; unite_prix?: string | null; quantite_pieces?: number | null; longueur_mm?: number | null }, ctx: z.RefinementCtx, path: Array<string | number> = []) {
  validateMaterialAlternatives(achat, ctx, path)
  validateBlankCounts(achat, ctx, path)
  if (achat.type_achat !== "MATIERE" || achat.quantite_pieces == null) return
  if (!Number.isFinite(achat.quantite_pieces) || achat.quantite_pieces <= 0) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: [...path, "quantite_pieces"], message: "Le rendement pièces par brut doit être strictement positif." })
  }
  const linearUnit = ["MM", "M"].includes(achat.unite_prix?.trim().toUpperCase() ?? "")
  if (linearUnit && (achat.longueur_mm == null || !Number.isFinite(achat.longueur_mm) || achat.longueur_mm <= 0)) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: [...path, "longueur_mm"], message: "La longueur de coupe est requise avec un rendement pièces par brut." })
  }
}

const subPieceLinkSchema = z.object({
  parent_piece_id: uuid,
  parent_version_id: uuid.optional(),
  rang: bomRank.optional(),
  repere: bomRank.nullish(),
  quantite: z.coerce.number().positive(),
})

const pieceCreationPayloadSchema = z.object({
  body: z.object({
    commercial_scope: z.enum(["CLIENTS", "CRP"]).optional(),
    sub_piece: z.discriminatedUnion("same_reference", [
      subPieceLinkSchema.extend({ same_reference: z.literal(false) }),
      subPieceLinkSchema.extend({ same_reference: z.literal(true) }),
    ]).optional(),
    article_id: uuid.optional().nullable(),
    root_piece_technique_id: uuid.optional().nullable(),
    parent_piece_technique_id: uuid.optional().nullable(),
    version_number: z.coerce.number().int().positive().optional(),
    client_id: z.string().trim().min(1).max(3).optional().nullable(),
    code_client: z.string().trim().min(1).max(80).optional().nullable(),
    client_name: z.string().trim().min(1).max(200).optional().nullable(),
    // #413 — Une pièce technique n'a pas de famille à saisir. Le champ reste
    // toléré à l'entrée pour les anciens clients, mais le repository l'ignore.
    famille_id: uuid.optional().nullable(),
    name_piece: z.string().trim().min(1, "Nom de pièce requis"),
    // Kept only to return a clear compatibility error to legacy callers.  It is
    // never accepted as the source of a final business code.
    code_piece: z.string().trim().min(1).optional().nullable(),
    plan_reference: z.string().trim().min(1).max(160).optional().nullable(),
    indice_externe: z.string().trim().min(1).max(20).toUpperCase().optional().nullable(),
  plan_version: z.string().trim().regex(/^[A-Za-z0-9]{1,32}$/, 'Version attendue en lettres et chiffres.').optional().nullable(),
  sans_version: z.boolean().optional(),
    sans_indice: z.boolean().optional().default(false),
    motif_modification: z.string().trim().min(1).max(2000).optional().nullable(),
    type_changement: z.enum(["EVOLUTION", "MODIFICATION"]).optional().nullable(),
    impact_interchangeabilite: z.boolean().optional(),
    date_effet: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Date attendue au format YYYY-MM-DD").optional().nullable(),
    designation: z.string().trim().min(1, "Désignation requise"),
    designation_2: z.string().optional().nullable(),
    designation_t1: z.string().trim().max(200).optional().nullable(),
    designation_t2: z.string().trim().max(200).optional().nullable(),
    prix_unitaire: z.coerce.number().min(0).optional().default(0),
    statut: pieceTechniqueStatutSchema.optional().default("DRAFT"),
    cycle: z.coerce.number().min(0).optional().nullable(),
    cycle_fabrication: z.coerce.number().min(0).optional().nullable(),
    ensemble: z.boolean().optional().default(false),
    quality_levels: pieceTechniqueQualityLevelsSchema.optional(),
    piece_critique: z.boolean().optional(),
    bom: z.array(bomLineInputSchema).optional().default([]),
    operations: z.array(operationInputSchema).optional().default([]),
    achats: z.array(achatInputSchema).optional().default([]),
  }).superRefine((body, ctx) => {
    body.achats.forEach((achat, index) => {
      validateMaterialCutting(achat, ctx, ["achats", index])
      validateTreatmentPricing(achat, ctx, false, ["achats", index])
    })
    if (body.sub_piece?.same_reference) {
      if (body.article_id) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["article_id"], message: "Créez l’article fabriqué après la sous-pièce." })
      }
      return
    }
    if (body.commercial_scope === "CRP") {
      if (body.plan_reference) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["plan_reference"], message: "La référence plan CRP est attribuée par le serveur" })
      }
      if (body.client_id || body.code_client || body.client_name) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["client_id"], message: "Une pièce CRP ne peut pas être associée à un client" })
      }
      if (body.article_id) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["article_id"], message: "Créez l’article fabriqué après la pièce CRP" })
      }
    } else if (!body.plan_reference) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["plan_reference"], message: "Référence plan requise pour générer le code pièce" })
    }
    if (body.commercial_scope !== "CRP" && !body.client_id && !body.code_client) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["client_id"], message: "Client requis pour générer le code pièce" })
    }
    if (body.commercial_scope !== "CRP" && Boolean(body.plan_version) === Boolean(body.sans_version)) {
      ctx.addIssue({code:"custom",path:["plan_version"],message:"Indiquez la version ou cochez Sans version."})
    }
    if ((body.plan_reference || body.commercial_scope === "CRP") && !body.sans_indice && !body.indice_externe) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["indice_externe"], message: "Indice externe requis ou cochez Sans indice" })
    }
  }),
})

export const createPieceTechniqueSchema = pieceCreationPayloadSchema.refine(
  ({ body }) => body.sub_piece === undefined,
  { path: ["body", "sub_piece"], message: "Utilisez la création de sous-pièce pour rattacher la pièce mère." },
);

export const createSubPieceTechniqueSchema = pieceCreationPayloadSchema.refine(
  ({ body }) => body.sub_piece !== undefined,
  { path: ["body", "sub_piece"], message: "Le rattachement à la pièce mère est obligatoire." },
);

export type CreatePieceTechniqueBodyDTO = z.infer<typeof pieceCreationPayloadSchema>["body"]

export const pieceTechniqueCodePreviewSchema = z.object({
  query: z.object({
    client_id: z.string().trim().min(1).max(3).optional(),
    code_client: z.string().trim().min(1).max(80).optional(),
    plan_reference: z.string().trim().min(1).max(160),
    indice_externe: z.string().trim().min(1).max(20).toUpperCase().optional(),
    plan_version: z.string().regex(/^[A-Za-z0-9]{1,32}$/).optional(),
    sans_indice: z.enum(["true", "false", "1", "0"]).optional(),
  }),
})

export const updatePieceTechniqueSchema = z.object({
  body: z.object({
    commercial_scope: z.never({ message: "La portée commerciale est fixée à la création." }).optional(),
    expected_updated_at: z.string().min(1).optional(),
    article_id: uuid.optional().nullable(),
    root_piece_technique_id: uuid.optional().nullable(),
    parent_piece_technique_id: uuid.optional().nullable(),
    version_number: z.coerce.number().int().positive().optional(),
    client_id: z.string().trim().min(1).max(3).optional().nullable(),
    code_client: z.string().trim().min(1).max(80).optional().nullable(),
    client_name: z.string().trim().min(1).max(200).optional().nullable(),
    // Compatibilité de transport uniquement : toute valeur reçue est neutralisée
    // par le repository afin qu'une PT ne porte plus de famille métier.
    famille_id: uuid.optional().nullable(),
    name_piece: z.string().trim().min(1).optional(),
    designation: z.string().trim().min(1).optional(),
    designation_2: z.string().optional().nullable(),
    designation_t1: z.string().trim().max(200).optional().nullable(),
    designation_t2: z.string().trim().max(200).optional().nullable(),
    prix_unitaire: z.coerce.number().min(0).optional(),
    cycle: z.coerce.number().min(0).optional().nullable(),
    cycle_fabrication: z.coerce.number().min(0).optional().nullable(),
    ensemble: z.boolean().optional(),
    quality_levels: pieceTechniqueQualityLevelsSchema.optional(),
    piece_critique: z.boolean().optional(),
    statut: pieceTechniqueStatutSchema.optional(),
    bom: z.array(bomLineInputSchema).optional(),
    operations: z.array(operationInputSchema).optional(),
    achats: z.array(achatInputSchema).optional(),
  }),
})

export type UpdatePieceTechniqueBodyDTO = z.infer<typeof updatePieceTechniqueSchema>["body"]

export const pieceTechniqueStatusSchema = z.object({
  body: z.object({
    expected_updated_at: z.string().min(1).optional(),
    next_statut: pieceTechniqueStatutSchema,
    commentaire: z.string().optional().nullable(),
  }),
})

export type PieceTechniqueStatusBodyDTO = z.infer<typeof pieceTechniqueStatusSchema>["body"]

export const addBomLineSchema = z.object({
  body: bomLineInputSchema.extend({ rang: bomRank }),
})

export type AddBomLineBodyDTO = z.infer<typeof addBomLineSchema>["body"]

export const updateBomLineSchema = z.object({
  body: bomLineInputSchema.partial().extend({
    rang: z.coerce.number().int().min(1).optional(),
    quantite: z.coerce.number().positive().optional(),
  }),
})

export type UpdateBomLineBodyDTO = z.infer<typeof updateBomLineSchema>["body"]

export const reorderSchema = z.object({
  body: z.object({
    order: z.array(uuid).min(1),
  }),
})

export const fabricationTreeQuerySchema=z.object({query:z.object({version_id:uuid.optional()})})

export type ReorderBodyDTO = z.infer<typeof reorderSchema>["body"]

export const addOperationSchema = z.object({
  body: operationInputSchema,
})

export type AddOperationBodyDTO = z.infer<typeof addOperationSchema>["body"]

export const updateOperationSchema = z.object({
  body: operationInputSchema.partial().extend({
    phase: z.coerce.number().int().min(0).optional(),
    prix: z.coerce.number().min(0).optional(),
    coef: z.coerce.number().min(0).optional(),
    tp: z.coerce.number().min(0).optional(),
    tf_unit: z.coerce.number().min(0).optional(),
    qte: z.coerce.number().min(0).optional(),
    taux_horaire: z.coerce.number().min(0).optional(),
  }),
})

export type UpdateOperationBodyDTO = z.infer<typeof updateOperationSchema>["body"]

const purchasePreparationOf = z.object({
  id: z.number().int().positive(),
  expected_updated_at: z.string().min(1).max(80),
}).strict()

export type PurchasePreparationOf = z.infer<typeof purchasePreparationOf>

export const addAchatSchema = z.object({
  body: achatInputSchema.extend({ preparation_of: purchasePreparationOf.optional(), precut_operation_id: uuid.optional() }).superRefine((achat, ctx) => {
    validateMaterialCutting(achat, ctx)
    validateTreatmentPricing(achat, ctx)
    if (achat.precut_operation_id && (!achat.preparation_of || achat.type_achat !== "MATIERE"
      || !achat.article_id || !achat.piece_technique_version_id || achat.gamme_operation_id
      || achat.phase != null || achat.quantite_brut_mm != null || achat.longueur_mm != null)) {
      ctx.addIssue({code:"custom",path:["precut_operation_id"],message:"Choisissez un brut unitaire sans longueur de coupe pour la première phase d’usinage de cet OF."})
    }
    if (achat.preparation_of && !achat.gamme_operation_id && !achat.precut_operation_id)
      ctx.addIssue({ code: "custom", path: ["gamme_operation_id"], message: "Choisissez l’opération à rattacher à cet OF." })
  }),
})

export type AddAchatBodyDTO = z.infer<typeof addAchatSchema>["body"]

export const updateAchatSchema = z.object({
  body: achatInputSchema.partial().extend({
    type_achat: z.enum(["MATIERE", "CONSOMMABLE", "VISSERIE", "COMPOSANT_CATALOGUE", "TRAITEMENT", "SOUS_TRAITANCE", "CERTIFICAT", "DIVERS"]).optional(),
    quantite: z.coerce.number().min(0).optional(),
    tva_achat: z.coerce.number().min(0).max(100).optional(),
    preparation_of: purchasePreparationOf.optional(),
  }).superRefine((achat, ctx) => {
    validateMaterialAlternatives(achat, ctx, [], true)
    validateBlankCounts(achat, ctx)
    validateTreatmentPricing(achat, ctx, true)
    if (achat.preparation_of && !achat.gamme_operation_id)
      ctx.addIssue({ code: "custom", path: ["gamme_operation_id"], message: "Choisissez l’opération à rattacher à cet OF." })
  }),
})

export type UpdateAchatBodyDTO = z.infer<typeof updateAchatSchema>["body"]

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
