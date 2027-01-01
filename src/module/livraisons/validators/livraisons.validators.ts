import { z } from "zod"
import type { BonLivraisonStatut } from "../types/livraisons.types"

const uuid = z.string().guid()
const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Date attendue au format AAAA-MM-JJ")
const nullableText = (max: number) => z.string().trim().min(1).max(max).optional().nullable()

export const bonLivraisonStatutSchema = z
  .enum(["DRAFT", "READY", "SHIPPED", "DELIVERED", "CANCELLED"]) satisfies z.ZodType<BonLivraisonStatut>

export const livraisonIdParamsSchema = z.object({
  id: uuid,
}).strict()

export const livraisonLineIdParamsSchema = z.object({
  id: uuid,
  lineId: uuid,
}).strict()

export const livraisonLineAllocationIdParamsSchema = z.object({
  id: uuid,
  lineId: uuid,
  allocationId: uuid,
}).strict()

export const livraisonPreparationAllocationParamsSchema = z.object({
  id: uuid,
  allocationId: uuid,
}).strict()

export const livraisonDocParamsSchema = z.object({
  id: uuid,
  docId: uuid,
}).strict()

export const livraisonPdfQuerySchema = z
  .object({
    version: z.coerce.number().int().positive().optional(),
    download: z.union([z.string(), z.number(), z.boolean()]).optional(),
  })
  .strict()

export const fromCommandeParamsSchema = z.object({
  commandeId: z.coerce.number().int().positive(),
}).strict()

export const listLivraisonsQuerySchema = z
  .object({
    q: z.string().trim().min(1).max(120).optional(),
    client_id: z.string().trim().min(1).optional(),
    commande_id: z.coerce.number().int().positive().optional(),
    statut: bonLivraisonStatutSchema.optional(),
    from: isoDate.optional(),
    to: isoDate.optional(),
    page: z.coerce.number().int().positive().optional(),
    pageSize: z.coerce.number().int().positive().max(200).optional(),
    sortBy: z.enum(["date_creation", "updated_at", "numero", "statut"]).optional(),
    sortDir: z.enum(["asc", "desc"]).optional(),
  })
  .strict()

export type ListLivraisonsQueryDTO = z.infer<typeof listLivraisonsQuerySchema>

export const createLivraisonBodySchema = z
  .object({
    client_id: z.string().trim().min(1),
    commande_id: z.coerce.number().int().positive().optional().nullable(),
    affaire_id: z.coerce.number().int().positive().optional().nullable(),
    adresse_livraison_id: uuid.optional().nullable(),
    date_creation: isoDate.optional(),
    commentaire_interne: nullableText(5000),
    commentaire_client: nullableText(2000),
    transporteur: nullableText(200),
    tracking_number: nullableText(200),
    lignes: z
      .array(
        z
          .object({
            ordre: z.coerce.number().int().positive().optional(),
            designation: z.string().trim().min(1).max(10000),
            code_piece: nullableText(200),
            quantite: z.coerce.number().positive().max(1_000_000_000),
            unite: nullableText(30),
            commande_ligne_id: z.coerce.number().int().positive().optional().nullable(),
            delai_client: isoDate.optional().nullable(),
          })
          .strict()
      )
      .max(500)
      .optional(),
  })
  .strict()

export type CreateLivraisonBodyDTO = z.infer<typeof createLivraisonBodySchema>

export const updateLivraisonBodySchema = z
  .object({
    commande_id: z.coerce.number().int().positive().optional().nullable(),
    affaire_id: z.coerce.number().int().positive().optional().nullable(),
    adresse_livraison_id: uuid.optional().nullable(),
    date_creation: isoDate.optional(),
    date_expedition: isoDate.optional().nullable(),
    date_livraison: isoDate.optional().nullable(),
    transporteur: nullableText(200),
    tracking_number: nullableText(200),
    commentaire_interne: nullableText(5000),
    commentaire_client: nullableText(2000),
    reception_nom_signataire: nullableText(200),
    reception_date_signature: z.string().datetime({ offset: true }).optional().nullable(),
  })
  .strict()

export type UpdateLivraisonBodyDTO = z.infer<typeof updateLivraisonBodySchema>

export const createLivraisonLineBodySchema = z
  .object({
    ordre: z.coerce.number().int().positive().optional(),
    designation: z.string().trim().min(1).max(10000),
    code_piece: nullableText(200),
    quantite: z.coerce.number().positive().max(1_000_000_000),
    unite: nullableText(30),
    commande_ligne_id: z.coerce.number().int().positive().optional().nullable(),
    delai_client: isoDate.optional().nullable(),
  })
  .strict()

export type CreateLivraisonLineBodyDTO = z.infer<typeof createLivraisonLineBodySchema>

export const updateLivraisonLineBodySchema = z
  .object({
    ordre: z.coerce.number().int().positive().optional(),
    designation: z.string().trim().min(1).max(10000).optional(),
    code_piece: nullableText(200),
    quantite: z.coerce.number().positive().max(1_000_000_000).optional(),
    unite: nullableText(30),
    commande_ligne_id: z.coerce.number().int().positive().optional().nullable(),
    delai_client: isoDate.optional().nullable(),
  })
  .strict()

export type UpdateLivraisonLineBodyDTO = z.infer<typeof updateLivraisonLineBodySchema>

export const livraisonStatusBodySchema = z
  .object({
    statut: bonLivraisonStatutSchema,
    commentaire: z.string().trim().min(1).max(5000).optional().nullable(),
  })
  .strict()

export type LivraisonStatusBodyDTO = z.infer<typeof livraisonStatusBodySchema>

export const createLivraisonAllocationBodySchema = z
  .object({
    article_id: uuid,
    magasin_id: uuid,
    emplacement_id: z.coerce.number().int().positive(),
    lot_id: uuid.optional().nullable(),
    quantite: z.coerce.number().positive().max(1_000_000_000),
    unite: nullableText(30),
  })
  .strict()

export type CreateLivraisonAllocationBodyDTO = z.infer<typeof createLivraisonAllocationBodySchema>

export const legacyShipLivraisonBodySchema = z
  .object({
    expected_version: z.coerce.number().int().positive(),
    preview_hash: z.string().regex(/^[A-Fa-f0-9]{64}$/),
    commentaire: nullableText(2000),
  })
  .strict()

export type LegacyShipLivraisonBodyDTO = z.infer<typeof legacyShipLivraisonBodySchema>

export const confirmLivraisonPreparationBodySchema = z
  .object({
    expected_version: z.coerce.number().int().positive(),
    input_method: z.enum(["MANUAL", "SCANNER"]),
    scan_code: z.string().trim().min(1).max(200).optional(),
  })
  .strict()
  .superRefine((body, ctx) => {
    if (body.input_method === "SCANNER" && !body.scan_code) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["scan_code"],
        message: "Le code scanné est obligatoire en mode SCANNER.",
      })
    }
    if (body.input_method === "MANUAL" && body.scan_code) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["scan_code"],
        message: "Le mode MANUAL n’accepte pas de code scanné.",
      })
    }
  })

export type ConfirmLivraisonPreparationBodyDTO = z.infer<typeof confirmLivraisonPreparationBodySchema>

export const resetLivraisonPreparationBodySchema = z
  .object({
    expected_version: z.coerce.number().int().positive(),
  })
  .strict()

export type ResetLivraisonPreparationBodyDTO = z.infer<typeof resetLivraisonPreparationBodySchema>

export const livraisonProofBodySchema = z
  .object({
    proof_type: z.enum(["RECIPIENT_ACK", "CARRIER_DOCUMENT", "PHOTO", "EXTERNAL_SIGNATURE"]),
    delivered_at: z.string().datetime({ offset: true }),
    received_by_name: nullableText(200),
    document_id: uuid.optional().nullable(),
    note: nullableText(2000),
  })
  .strict()

export type LivraisonProofBodyDTO = z.infer<typeof livraisonProofBodySchema>

/* -------------------------------------------------------------------------- */
/* Reservation-driven delivery preparation                                    */
/* -------------------------------------------------------------------------- */

export const preparationCartQuerySchema = z.object({
  include_balance: z.enum(["true", "false"]).transform(value => value === "true").optional(),
  include_units: z.enum(["true", "false"]).transform(value => value === "true").optional(),
  delivery_lane_only: z.enum(["true", "false"]).transform(value => value === "true").optional(),
  reservation_ids: z.preprocess(value => typeof value === "string" ? value.split(",") : value,
    z.array(z.string().guid()).min(1).max(200).optional()),
  include_contract_scope: z.enum(["true", "false"]).transform(value => value === "true").optional(),
  q: z.string().trim().min(1).max(160).optional(),
  client_id: z.string().trim().min(1).max(120).optional(),
  commande_id: z.coerce.number().int().positive().optional(),
  manual_commande_ligne_id: z.coerce.number().int().positive().safe().optional(),
  affaire_id: z.coerce.number().int().positive().optional(),
  bon_livraison_id: z.string().guid().optional(),
  source_scope: z.enum(["OLD", "NEW"]).optional(),
  page: z.coerce.number().int().positive().optional().default(1),
  pageSize: z.coerce.number().int().positive().max(200).optional().default(100),
})
export type PreparationCartQueryDTO = z.infer<typeof preparationCartQuerySchema>

export const verifyPreparationLotBodySchema = z
  .object({
    reservation_id: z.string().guid(),
    qty: z.coerce.number().positive(),
    scanned_lot_code: z.string().trim().min(1).max(160),
    also_verify: z.array(z.object({
      reservation_id: z.string().guid(), qty: z.coerce.number().positive(),
    }).strict()).max(499).optional(),
    of_number: z.string().trim().min(1).max(80).optional().nullable(),
    mp_reference: z.string().trim().min(1).max(300).optional().nullable(),
    tr_reference: z.string().trim().min(1).max(300).optional().nullable(),
  })
  .strict()
export type VerifyPreparationLotBodyDTO = z.infer<typeof verifyPreparationLotBodySchema>

export const correctPreparationStockBodySchema = z
  .object({
    reservation_id: z.string().guid(),
    actual_qty: z.coerce.number().min(0).optional(),
    reason: z.string().trim().min(3).max(2000),
    lot_code: z.string().trim().min(1).max(160).optional(),
    of_number: z.string().trim().min(1).max(80).optional(),
    mp_reference: z.string().trim().min(1).max(300).optional().nullable(),
    tr_reference: z.string().trim().min(1).max(300).optional().nullable(),
  })
  .strict()
  .superRefine((value, ctx) => {
    if (
      value.actual_qty === undefined &&
      value.lot_code === undefined &&
      value.of_number === undefined &&
      value.mp_reference === undefined &&
      value.tr_reference === undefined
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "actual_qty or a lot/OF/MP/TR correction is required",
      })
    }
  })
export type CorrectPreparationStockBodyDTO = z.infer<typeof correctPreparationStockBodySchema>

export const createLivraisonFromReservationsBodySchema = z
  .object({
    items: z
      .array(
        z
          .object({
            reservation_id: z.string().guid(),
            qty: z.coerce.number().positive(),
          })
          .strict()
      )
      .min(1)
      .max(500),
    commentaire_interne: z.string().trim().min(1).max(5000).optional().nullable(),
    commentaire_client: nullableText(2000),
    transporteur: nullableText(200),
    tracking_number: nullableText(200),
  })
  .strict()
export type CreateLivraisonFromReservationsBodyDTO = z.infer<typeof createLivraisonFromReservationsBodySchema>

export const shipLivraisonBodySchema = z
  .object({
    expected_shipping_version: z.coerce.number().int().positive(),
    preview_hash: z.string().regex(/^[A-Fa-f0-9]{64}$/),
  })
  .strict()
export type ShipLivraisonBodyDTO = z.infer<typeof shipLivraisonBodySchema>

export const anyShipLivraisonBodySchema = z.union([
  shipLivraisonBodySchema,
  legacyShipLivraisonBodySchema,
])
export type AnyShipLivraisonBodyDTO = z.infer<typeof anyShipLivraisonBodySchema>
