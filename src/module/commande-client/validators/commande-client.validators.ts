import type { RequestHandler } from "express";
import { z } from "zod";

export const createQuickTechnicalPieceBodySchema = z.object({
  client_id: z.string().trim().regex(/^[0-9]{3}$/, "Client invalide."),
  reference: z.string().trim().min(1, "La référence est obligatoire.").max(100),
  plan_version: z.string().trim().regex(/^[A-Za-z0-9]{1,32}$/).nullish(),
  sans_version: z.boolean().optional(),
  indice_client: z.string().trim().min(1, "L'indice client est obligatoire.").max(50),
  designation: z.string().trim().min(1, "La désignation est obligatoire.").max(400),
  plan_reference: z.string().trim().max(160).optional().nullable(),
  manufacturing_mode: z.enum(["SIMPLE", "ASSEMBLY"]).optional().default("SIMPLE"),
  assembly_supply_strategy: z.enum(["MAKE_TO_ORDER", "INTERNAL_CONTRACT"]).optional().default("MAKE_TO_ORDER"),
}).strict().refine(b => Boolean(b.plan_version) !== Boolean(b.sans_version), "Version du plan ou Sans version requis.");

export type CreateQuickTechnicalPieceBodyDTO = z.infer<typeof createQuickTechnicalPieceBodySchema>;
import { COMMANDE_CHECKPOINT_STATUSES, COMMANDE_WORKFLOW_STATUSES } from "../workflow/commande-client-workflow.definition";

const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Invalid date (expected YYYY-MM-DD)");

export const commandeOrderTypeSchema = z.enum(["FERME", "CADRE", "INTERNE"]);
export const commandeCreationFlowVersionSchema = z.union([z.literal(1), z.literal(2)]);
export const commandeReconciliationSourceSchema = z.enum(["ORDER", "QUOTE", "CERP"]);

export const commandeLineReconciliationSchema = z
  .object({
    status: z.enum(["PENDING", "RESOLVED"]),
    sources: z.record(z.string(), z.unknown()).default({}),
    decisions: z.record(z.string(), commandeReconciliationSourceSchema).default({}),
  })
  .strict();

export const cadreReleaseStatusSchema = z.enum(["PLANNED", "SENT", "CONFIRMED", "DELIVERED", "CANCELLED"]);

const technicalDraftValueSchema = z.object({
  value: z.unknown(),
  source: z.enum(["DEVIS", "COMMANDE", "CERP", "MANUAL"]),
  source_ref: z.string().optional().nullable(),
  needs_matching: z.boolean().optional(),
}).strict();

const technicalDraftSectionSchema = z.object({
  version: z.literal(1),
  values: z.record(z.string(), technicalDraftValueSchema),
}).strict();

const technicalDraftSchema = z.object({
  schema_version: z.union([z.literal(1), z.literal(2)]),
  source: z.literal("DEVIS"),
  source_devis_id: z.coerce.number().int().positive(),
  source_dossier_id: z.string().guid().optional().nullable(),
  completion_percent: z.coerce.number().int().min(0).max(100),
  sections: z.object({
    identity: technicalDraftSectionSchema,
    material: technicalDraftSectionSchema,
    bom: technicalDraftSectionSchema,
    routing: technicalDraftSectionSchema,
    operations: technicalDraftSectionSchema,
    treatments: technicalDraftSectionSchema,
    quality: technicalDraftSectionSchema,
    documents: technicalDraftSectionSchema,
    manufacturing: technicalDraftSectionSchema.optional(),
  }).strict(),
  unmapped: z.record(z.string(), technicalDraftValueSchema),
}).strict();

const boolFromQuery = z.preprocess((value) => {
  if (typeof value !== "string") return value;
  const v = value.trim().toLowerCase();
  if (v === "1" || v === "true" || v === "yes" || v === "on") return true;
  if (v === "0" || v === "false" || v === "no" || v === "off") return false;
  return value;
}, z.boolean());

export const commandeLigneInputSchema = z.object({
  intercompany_catalogue_mapping_id: z.string().guid().transform(value => value.toLowerCase()).optional().nullable(),
  client_forecast_allocations: z.array(z.object({forecast_id:z.string().guid().transform(value=>value.toLowerCase()),
    expected_version:z.number().int().positive().max(2147483645),
    quantity:z.number().positive().max(1_000_000_000).refine(value=>Number(value.toFixed(3))===value,'3 décimales maximum')}).strict()).max(36).optional(),
  client_contract_line_id: z.string().guid().transform(value=>value.toLowerCase()).optional().nullable(),
  id: z.coerce.number().int().positive().optional(),
  designation: z.string().min(1),
  article_id: z.string().guid().optional().nullable(),
  piece_technique_id: z.string().guid().optional().nullable(),
  piece_technique_version_id: z.string().guid().optional().nullable(),
  source_devis_ligne_id: z.coerce.number().int().positive().optional().nullable(),
  source_article_devis_id: z.string().guid().optional().nullable(),
  source_dossier_devis_id: z.string().guid().optional().nullable(),
  code_piece: z.string().optional().nullable(),
  quantite: z.number().positive(),
  unite: z.string().optional().nullable(),
  prix_unitaire_ht: z.number().min(0),
  reference_price_decision: z.enum(["KEEP", "SET", "OVERWRITE"]).optional(),
  expected_reference_price: z.number().finite().min(0).optional(),
  reference_price_quote_line_id: z.coerce.number().int().positive().optional().nullable(),
  remise_ligne: z.number().min(0).max(100).optional().default(0),
  taux_tva: z.number().min(0).max(100).optional().default(20),
  delai_client: z.string().optional().nullable(),
  delai_interne: z.string().optional().nullable(),
  devis_numero: z.string().optional().nullable(),
  famille: z.string().optional().nullable(),
  reconciliation: commandeLineReconciliationSchema.optional().nullable(),
  article_devis_data: z
    .object({
      id: z.string().guid(),
      devis_id: z.coerce.number().int().positive(),
      code: z.string().trim().min(1),
      designation: z.string().trim().min(1),
      primary_category: z.string().trim().min(1),
      article_categories: z.array(z.string().trim().min(1)).optional().default([]),
      family_code: z.string().trim().min(1),
      plan_index: z.coerce.number().int().positive().optional().default(1),
      projet_id: z.coerce.number().int().positive().optional().nullable(),
      source_official_article_id: z.string().guid().optional().nullable(),
    })
    .optional()
    .nullable(),
  dossier_technique_piece_devis_data: z
    .object({
      id: z.string().guid(),
      article_devis_id: z.string().guid(),
      devis_id: z.coerce.number().int().positive(),
      code_piece: z.string().trim().min(1),
      designation: z.string().trim().min(1),
      source_official_piece_technique_id: z.string().guid().optional().nullable(),
      payload: z.record(z.string(), z.unknown()).optional().default({}),
    })
    .optional()
    .nullable(),
  technical_draft: technicalDraftSchema.optional().nullable(),
});

export const commandeEcheanceInputSchema = z.object({
  libelle: z.string().min(1),
  date_echeance: z.string().min(1),
  pourcentage: z.number().min(0).max(100),
  montant: z.number().min(0),
});

const intercompanyDeliveryAddressSchema = z.object({
  recipient_name: z.string().trim().min(1).max(180),
  address_line_1: z.string().trim().min(1).max(180).optional(),
  address_line_2: z.string().trim().max(180).optional(),
  postal_code: z.string().trim().min(1).max(30).optional(),
  city: z.string().trim().min(1).max(120).optional(),
  country_code: z.string().trim().regex(/^[A-Za-z]{2}$/).optional(),
  contact_name: z.string().trim().max(200).optional(),
  contact_phone: z.string().trim().max(60).optional(),
  // Legacy payloads retain their published lines. New commercial inputs must
  // use the structured fields above so a carrier never has to guess a city.
  address_lines: z.array(z.string().trim().min(1).max(180)).min(1).max(8).optional(),
}).strict().superRefine((value, context) => {
  const structured = value.address_line_1 && value.postal_code && value.city;
  if (!structured && !value.address_lines) {
    context.addIssue({ code: z.ZodIssueCode.custom, path: ["address_line_1"], message: "Adresse structurée ou lignes d'adresse requises." });
  }
});

export const createCommandeBodySchema = z.preprocess((value) => {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    const v = value as Record<string, unknown>;
    if (v.echeances === undefined && Array.isArray(v.echeancier)) {
      return { ...v, echeances: v.echeancier };
    }
  }
  return value;
},
z.object({
  fulfilment_mode: z.enum(["STANDARD", "SUPPLIER_DROPSHIP"]).optional().default("STANDARD"),
  intercompany_delivery_address: intercompanyDeliveryAddressSchema.optional().nullable(),
  order_type: commandeOrderTypeSchema.optional().default("FERME"),
  client_contract_call: z.object({contract_id:z.string().guid().transform(value=>value.toLowerCase()),
    expected_version:z.number().int().positive().max(2147483646),idempotency_key:z.string().guid().transform(value=>value.toLowerCase())}).strict().optional().nullable(),
  creation_flow_version: commandeCreationFlowVersionSchema.optional().default(1),
  save_intent: z.enum(["DRAFT", "VALIDATE"]).optional().default("VALIDATE"),
  return_line_ids: z.boolean().optional(),
  expected_updated_at: z.string().min(1).max(128).optional(),
  numero: z.string().trim().min(1).optional(),
  client_id: z.string().trim().min(1).optional().nullable(),
  devis_id: z.coerce.number().int().positive().optional().nullable(),
  source_devis_updated_at: z.string().trim().min(1).optional().nullable(),
  source_devis_version_id: z.coerce.number().int().positive().optional().nullable(),
  officialize_preparatory_data: z.boolean().optional().default(false),
  date_commande: isoDate,
  contact_id: z.string().guid().optional().nullable(),
  destinataire_id: z.string().guid().optional().nullable(),
  adresse_facturation_id: z.string().guid().optional().nullable(),
  emetteur: z.string().optional().nullable(),
  code_client: z.string().optional().nullable(),
  arc_edi: z.boolean().optional().default(false),
  arc_date_envoi: z.string().optional().nullable(),
  compteur_affaire_id: z.string().guid().optional().nullable(),
  type_affaire: z.enum(["livraison"]).optional().default("livraison"),

  cadre_start_date: isoDate.optional().nullable(),
  cadre_end_date: isoDate.optional().nullable(),
 
  dest_stock_magasin_id: z
    .preprocess((value) => {
      if (value === null || value === undefined) return value;
      if (typeof value === "number" && Number.isFinite(value)) return String(value);
      if (typeof value === "string") return value.trim();
      return value;
    }, z.string().min(1))
    .optional()
    .nullable(),
  dest_stock_emplacement_id: z
    .preprocess((value) => {
      if (value === null || value === undefined) return value;
      if (typeof value === "number" && Number.isFinite(value)) return String(value);
      if (typeof value === "string") return value.trim();
      return value;
    }, z.string().min(1))
    .optional()
    .nullable(),

  mode_port_id: z.string().guid().optional().nullable(),
  mode_reglement_id: z.string().guid().optional().nullable(),
  conditions_paiement_id: z.number().int().optional().nullable(),
  delivery_prepayment_requirement: z.enum(["NOT_REQUIRED", "PROFORMA"]).optional(),
  biller_id: z.string().guid().optional().nullable(),
  compte_vente_id: z.string().guid().optional().nullable(),
  commentaire: z.string().optional().nullable(),
  // Zero-rated shipping is explicit. Never infer the VAT from an unrelated item.
  shipping_fee_ht: z.number().positive().lt(1_000_000_000).multipleOf(0.01).nullish(),
  shipping_fee_tax_rate_percent: z.number().min(0).max(100).multipleOf(0.0001).nullish(),
  remise_globale: z.number().min(0).optional().default(0),
  total_ht: z.number().min(0).optional().default(0),
  total_ttc: z.number().min(0).optional().default(0),
  lignes: z.array(commandeLigneInputSchema).min(1),
  echeances: z.array(commandeEcheanceInputSchema).optional().default([]),
}))
  .superRefine((val, ctx) => {
    const fee = val.shipping_fee_ht
    const rate = val.shipping_fee_tax_rate_percent
    if ((fee === undefined) !== (rate === undefined) || (fee == null) !== (rate == null)) {
      ctx.addIssue({code:"custom",path:[fee == null ? "shipping_fee_ht" : "shipping_fee_tax_rate_percent"],
        message:"Indiquez le forfait HT et sa TVA ou effacez les deux champs."})
    }
    if (fee != null && (val.order_type !== "FERME" || val.fulfilment_mode !== "STANDARD")) {
      ctx.addIssue({code:"custom",path:["shipping_fee_ht"],message:"Les frais de port concernent une commande ferme livrée par bon de livraison."})
    }
    if (val.fulfilment_mode === "SUPPLIER_DROPSHIP") {
      if (val.order_type !== "FERME") ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["order_type"], message: "Supplier dropship is only available for firm customer orders." });
      if (val.devis_id != null) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["devis_id"], message: "Supplier dropship orders cannot originate from a quote." });
      if (val.dest_stock_magasin_id || val.dest_stock_emplacement_id) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["dest_stock_magasin_id"], message: "Supplier dropship orders cannot target local stock." });
      val.lignes.forEach((line, index) => {
        if (!line.intercompany_catalogue_mapping_id) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["lignes", index, "intercompany_catalogue_mapping_id"], message: "Every supplier dropship line requires an explicit catalogue mapping." });
      });
    }
    if (val.order_type === "INTERNE" && val.delivery_prepayment_requirement === "PROFORMA") {
      ctx.addIssue({code:z.ZodIssueCode.custom,path:["delivery_prepayment_requirement"],message:"Une commande interne ne reçoit pas de proforma client."});
    }
    if (val.creation_flow_version === 2 && val.save_intent === "VALIDATE") {
      const requiredDecisions = ["designation", "quantite", "unite", "prix_unitaire_ht"];
      val.lignes.forEach((line, index) => {
        if (line.reconciliation?.status !== "RESOLVED") {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: "reconciliation must be resolved before saving the order",
            path: ["lignes", index, "reconciliation"],
          });
          return;
        }
        const expected = val.order_type === "INTERNE"
          ? requiredDecisions
          : [...requiredDecisions, "delai_client"];
        expected.forEach((field) => {
          if (!line.reconciliation?.decisions[field]) {
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              message: `reconciliation decision is required for ${field}`,
              path: ["lignes", index, "reconciliation", "decisions", field],
            });
          }
        });
        if (
          Object.values(line.reconciliation.decisions).some((source) => source === "QUOTE")
          && !line.source_devis_ligne_id
        ) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: "source_devis_ligne_id is required when a quote value is selected",
            path: ["lignes", index, "source_devis_ligne_id"],
          });
        }
      });
    }

    if (val.order_type !== "INTERNE") {
      const clientId = typeof val.client_id === "string" ? val.client_id.trim() : "";
      if (!clientId) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "client_id is required for customer orders",
          path: ["client_id"],
        });
      }
      const customerReference = typeof val.code_client === "string" ? val.code_client.trim() : "";
      if (!customerReference) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "code_client is required for customer orders",
          path: ["code_client"],
        });
      }
    }

    if (val.order_type === "INTERNE") {
      val.lignes.forEach((l, i) => {
        const articleId = (l.article_id ?? "").toString().trim();
        const codePiece = (l.code_piece ?? "").toString().trim();
        if (!articleId && !codePiece) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: "Sélectionnez un article sur chaque ligne de la commande interne.",
            path: ["lignes", i, "article_id"],
          });
        }
      });
    }

    val.lignes.forEach((l, i) => {
      const articleId = (l.article_id ?? "").toString().trim();
      const codePiece = (l.code_piece ?? "").toString().trim();
      const sourceArticleDevisId = (l.source_article_devis_id ?? "").toString().trim();
      if (!articleId && !codePiece) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "Sélectionnez un article sur chaque ligne de la commande.",
          path: ["lignes", i, "article_id"],
        });
      }
      if (sourceArticleDevisId && !/^[0-9a-fA-F-]{36}$/.test(sourceArticleDevisId)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "source_article_devis_id must be a UUID",
          path: ["lignes", i, "source_article_devis_id"],
        });
      }
      if (articleId && !/^[0-9a-fA-F-]{36}$/.test(articleId)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "article_id must be a UUID",
          path: ["lignes", i, "article_id"],
        });
      }
      const delaiClient = typeof l.delai_client === "string" ? l.delai_client.trim() : "";
      if (val.order_type !== "INTERNE" && !delaiClient) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "delai_client is required for customer order lines",
          path: ["lignes", i, "delai_client"],
        });
      }
    });

    if (val.order_type === "CADRE") {
      if (val.cadre_start_date && val.cadre_end_date) {
        const start = new Date(val.cadre_start_date).getTime();
        const end = new Date(val.cadre_end_date).getTime();
        if (Number.isFinite(start) && Number.isFinite(end) && start > end) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: "cadre_start_date must be <= cadre_end_date",
            path: ["cadre_end_date"],
          });
        }
      }
    }
  });

export type CreateCommandeBodyDTO = z.infer<typeof createCommandeBodySchema>;

export const commandeCheckpointStatusSchema = z.enum(COMMANDE_CHECKPOINT_STATUSES);

export const commandeWorkflowCheckpointCodeParamSchema = z.object({
  params: z.object({
    id: z.string().regex(/^\d+$/, "id must be an integer"),
    checkpointCode: z.string().trim().min(1).max(100),
  }),
});

export const updateCommandeWorkflowCheckpointBodySchema = z
  .object({
    // Workflow progress is owned by POST /workflow/actions. PATCH is limited
    // to assignment metadata and the reversible active <-> blocked control.
    status: z.enum(["active", "blocked"]).optional(),
    assigned_user_id: z.coerce.number().int().positive().optional().nullable(),
    due_at: z.string().datetime().optional().nullable(),
    blocked_reason: z.string().max(20000).optional().nullable(),
    notes: z.string().max(20000).optional().nullable(),
    metadata: z.record(z.string(), z.unknown()).optional(),
  })
  .strict();

export type UpdateCommandeWorkflowCheckpointBodyDTO = z.infer<typeof updateCommandeWorkflowCheckpointBodySchema>;

export const runCommandeWorkflowActionBodySchema = z
  .object({
    action: z.string().trim().min(1).max(100),
    commentaire: z.string().max(20000).optional().nullable(),
    assigned_user_id: z.coerce.number().int().positive().optional().nullable(),
    due_at: z.string().datetime().optional().nullable(),
  })
  .strict();

export type RunCommandeWorkflowActionBodyDTO = z.infer<typeof runCommandeWorkflowActionBodySchema>;

export const listCommandesQuerySchema = z.object({
  q: z.string().optional(),
  client_id: z.string().optional(),
  statut: z.string().optional(),
  statuts: z.string().max(512)
    .transform((value) => value.split(",").map((status) => status.trim()))
    .pipe(z.array(z.enum(COMMANDE_WORKFLOW_STATUSES)).min(1).max(COMMANDE_WORKFLOW_STATUSES.length))
    .optional(),
  order_type: commandeOrderTypeSchema.optional(),
  from: z.string().optional(),
  to: z.string().optional(),
  min_total_ttc: z.coerce.number().optional(),
  max_total_ttc: z.coerce.number().optional(),
  mine_recent: boolFromQuery.optional(),
  with_delivery_progress: boolFromQuery.optional(),
  page: z.coerce.number().int().min(1).optional().default(1),
  pageSize: z.coerce.number().int().min(1).max(200).optional().default(20),
  sortBy: z.enum(["numero", "date_commande", "updated_at", "total_ttc"]).optional().default("updated_at"),
  sortDir: z.enum(["asc", "desc"]).optional().default("desc"),
});

export type ListCommandesQueryDTO = z.infer<typeof listCommandesQuerySchema>;

export const idParamSchema = z.object({
  params: z.object({
    id: z.string().regex(/^\d+$/, "id must be an integer"),
  }),
});

export const releaseIdParamSchema = z.object({
  params: z.object({
    id: z.string().regex(/^\d+$/, "id must be an integer"),
    releaseId: z.string().regex(/^\d+$/, "releaseId must be an integer"),
  }),
});

export const releaseLineIdParamSchema = z.object({
  params: z.object({
    id: z.string().regex(/^\d+$/, "id must be an integer"),
    releaseId: z.string().regex(/^\d+$/, "releaseId must be an integer"),
    lineId: z.string().regex(/^\d+$/, "lineId must be an integer"),
  }),
});

export const documentIdParamSchema = z.object({
  params: z.object({
    id: z.string().regex(/^\d+$/, "id must be an integer"),
    docId: z.string().guid("docId must be a UUID"),
  }),
});

export const createCadreReleaseLineBodySchema = z.object({
  ordre: z.coerce.number().int().positive().optional(),
  commande_ligne_id: z.coerce.number().int().positive().optional().nullable(),
  article_id: z.string().guid().optional().nullable(),
  designation: z.string().trim().min(1).max(10000),
  code_piece: z.string().trim().min(1).max(200).optional().nullable(),
  quantite: z.coerce.number().positive(),
  unite: z.string().trim().min(1).max(30).optional().nullable(),
  delai_client: z.string().trim().min(1).max(100).optional().nullable(),
});

export type CreateCadreReleaseLineBodyDTO = z.infer<typeof createCadreReleaseLineBodySchema>;

export const updateCadreReleaseLineBodySchema = z.object({
  ordre: z.coerce.number().int().positive().optional(),
  commande_ligne_id: z.coerce.number().int().positive().optional().nullable(),
  article_id: z.string().guid().optional().nullable(),
  designation: z.string().trim().min(1).max(10000).optional(),
  code_piece: z.string().trim().min(1).max(200).optional().nullable(),
  quantite: z.coerce.number().positive().optional(),
  unite: z.string().trim().min(1).max(30).optional().nullable(),
  delai_client: z.string().trim().min(1).max(100).optional().nullable(),
});

export type UpdateCadreReleaseLineBodyDTO = z.infer<typeof updateCadreReleaseLineBodySchema>;

export const createCadreReleaseBodySchema = z
  .object({
    date_demande: isoDate.optional().default(() => new Date().toISOString().slice(0, 10)),
    date_livraison_prevue: isoDate.optional().nullable(),
    statut: cadreReleaseStatusSchema.optional().default("PLANNED"),
    notes: z.string().max(20000).optional().nullable(),
    lignes: z.array(createCadreReleaseLineBodySchema).optional().default([]),
  })
  .passthrough();

export type CreateCadreReleaseBodyDTO = z.infer<typeof createCadreReleaseBodySchema>;

export const updateCadreReleaseBodySchema = z
  .object({
    date_demande: isoDate.optional(),
    date_livraison_prevue: isoDate.optional().nullable(),
    statut: cadreReleaseStatusSchema.optional(),
    notes: z.string().max(20000).optional().nullable(),
  })
  .passthrough();

export type UpdateCadreReleaseBodyDTO = z.infer<typeof updateCadreReleaseBodySchema>;

/* -------------------------------------------------------------------------- */
/* Affaires generation confirmation (stock partial arbitration)                */
/* -------------------------------------------------------------------------- */

export const affairesGenerationStrategySchema = z.enum([
  "AUTO",
  "DELIVER_NOW",
  "RESERVE_AND_PRODUCE",
]);

export type AffairesGenerationStrategyDTO = z.infer<typeof affairesGenerationStrategySchema>;

export const generateAffairesSchema = z
  .object({
    params: z.object({
      id: z.string().regex(/^\d+$/, "id must be an integer"),
    }),
    body: z
      .object({
        strategy: affairesGenerationStrategySchema,
        production_quantities: z
          .array(
            z
              .object({
                commande_ligne_id: z.coerce.number().int().positive(),
                qty_to_produce: z.coerce.number().min(0),
              })
              .strict()
          )
          .optional()
          .default([]),
      })
      .strict(),
  });

export type GenerateAffairesBodyDTO = z.infer<typeof generateAffairesSchema>["body"];

export const generateAffairesChoiceSchema = z.enum([
  "DELIVER_AVAILABLE",
  "RESERVE_AND_PRODUCE_REST",
]);

export type GenerateAffairesChoiceDTO = z.infer<typeof generateAffairesChoiceSchema>;

export const confirmGenerateAffairesSchema = z
  .object({
    params: z.object({
      id: z.string().regex(/^\d+$/, "id must be an integer"),
    }),
    body: z
      .object({
        choice: generateAffairesChoiceSchema,
        production_quantities: z
          .array(
            z
              .object({
                commande_ligne_id: z.coerce.number().int().positive(),
                qty_to_produce: z.coerce.number().min(0),
              })
              .strict()
          )
          .optional()
          .default([]),
      })
      .strict(),
  });

export type ConfirmGenerateAffairesBodyDTO = z.infer<typeof confirmGenerateAffairesSchema>["body"];

/* -------------------------------------------------------------------------- */
/* Phase 3: stock analysis + deterministic affaires generation                 */
/* -------------------------------------------------------------------------- */

export const commandesStockDecisionSchema = z.enum(["SHIP_AVAILABLE_NOW", "SHIP_ALL_TOGETHER"]);
export type CommandesStockDecisionDTO = z.infer<typeof commandesStockDecisionSchema>;

export const generateAffairesV3Schema = z
  .object({
    params: z.object({
      id: z.string().regex(/^\d+$/, "id must be an integer"),
    }),
    body: z
      .object({
        decision: commandesStockDecisionSchema.nullable().optional().default(null),
        delivery_grouping: z.enum(["BY_DATE", "TOGETHER"]).optional(),
        // #168 : jeton d'aperçu optionnel. Si fourni, doit égaler commande_client.updated_at,
        // sinon 409 COMMANDE_PREVIEW_STALE (l'aperçu « Vérifier et lancer » est périmé).
        expected_updated_at: z.string().min(1).optional(),
        plan_quantities: z.record(z.string().regex(/^[1-9]\d*$/),z.number().nonnegative()).optional(),
        expected_supply_plan_hash: z.string().regex(/^[a-f0-9]{64}$/).optional(),
        livraison_count: z.coerce.number().int().min(1).max(10).optional().default(1),
        lines: z
          .array(
            z
              .object({
                commande_ligne_id: z.coerce.number().int().positive(),
                qty_ship_now: z.coerce.number().min(0),
                qty_to_produce: z.coerce.number().min(0).optional(),
              })
              .strict()
          )
          .optional()
          .default([]),
      })
      .strict(),
  });

export type GenerateAffairesV3BodyDTO = z.infer<typeof generateAffairesV3Schema>["body"];

export function validate(schema: z.ZodTypeAny): RequestHandler {
  return (req, res, next) => {
    const parsed = schema.safeParse({ body: req.body, params: req.params, query: req.query });
    if (!parsed.success) {
      const msg = parsed.error.issues?.[0]?.message ?? "Invalid request";
      res.status(400).json({ error: msg });
      return;
    }
    next();
  };
}
