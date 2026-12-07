import { z } from "zod";

import {
  EINVOICE_BILLING_FRAME_CODES,
  EINVOICE_OPERATION_CATEGORIES,
  EINVOICE_TRANSACTION_SCOPES,
} from "../electronic-invoicing/electronic-invoice-regulatory.domain";

const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Date attendue au format YYYY-MM-DD");
/**
 * Decimal strings participate in the persisted draft preview hash.  Normalize
 * their scale at the HTTP boundary so a UI value such as `"0"` cannot become
 * a different value from the database's `numeric(…, 4)::text` (`"0.0000"`)
 * when the issued invoice rebuilds its immutable preview.
 */
const decimal = (maxDecimals: number, label: string) =>
  z
    .string()
    .trim()
    .regex(
      new RegExp(`^(?:0|[1-9]\\d*)(?:\\.\\d{1,${maxDecimals}})?$`),
      `${label} doit être un nombre décimal positif avec au plus ${maxDecimals} décimales`
    )
    .transform((value) => {
      const [whole, fraction = ""] = value.split(".");
      return `${whole}.${fraction.padEnd(maxDecimals, "0")}`;
    });

export const financeUuidParamsSchema = z
  .object({
    id: z.string().guid(),
  })
  .strict();

export const financeLegacyIdParamsSchema = z
  .object({
    id: z.coerce.number().int().positive(),
  })
  .strict();

export const financeArchiveParamsSchema = financeLegacyIdParamsSchema.extend({
  documentId: z.string().uuid(),
});

export const eligibleSourcesQuerySchema = z
  .object({
    q: z.string().trim().max(120).optional(),
    client_id: z.string().trim().min(1).max(120).optional(),
    commande_id: z.coerce.number().int().positive().optional(),
    livraison_id: z.string().guid().optional(),
    affaire_id: z.coerce.number().int().positive().optional(),
    page: z.coerce.number().int().min(1).optional().default(1),
    pageSize: z.coerce.number().int().min(1).max(100).optional().default(25),
  })
  .strict();

export type EligibleSourcesQueryDTO = z.infer<typeof eligibleSourcesQuerySchema>;

const sourceSelectionSchema = z
  .object({
    source_type: z.enum(["DELIVERY_LINE", "EXTERNAL_FULFILMENT_RECEIPT_LINE", "MILESTONE", "DEPOSIT"]),
    source_id: z.string().trim().min(1).max(200),
    source_line_id: z.string().trim().min(1).max(200),
    quantity: decimal(3, "Quantité").optional(),
    advance_amount_ex_tax: decimal(2, "Montant de l'acompte HT").optional(),
  })
  .strict().superRefine((source,ctx)=>{
    if(source.source_type==='DEPOSIT') {
      if(source.quantity!==undefined && !/^1(?:\.0{1,3})?$/.test(source.quantity))ctx.addIssue({code:z.ZodIssueCode.custom,path:['quantity'],message:"Un acompte porte sur un montant, pas sur une quantité de pièces."});
      if(!source.advance_amount_ex_tax || /^0(?:\.0+)?$/.test(source.advance_amount_ex_tax))ctx.addIssue({code:z.ZodIssueCode.custom,path:['advance_amount_ex_tax'],message:"Sélectionnez un montant d'acompte HT positif."});
      if(!z.string().guid().safeParse(source.source_id).success || !z.string().guid().safeParse(source.source_line_id).success)ctx.addIssue({code:z.ZodIssueCode.custom,path:['source_line_id'],message:"Sélectionnez une ligne de proforma existante."});
    } else {
      if(source.quantity===undefined)ctx.addIssue({code:z.ZodIssueCode.custom,path:['quantity'],message:"Sélectionnez la quantité livrée à facturer."});
      if(source.advance_amount_ex_tax!==undefined)ctx.addIssue({code:z.ZodIssueCode.custom,path:['advance_amount_ex_tax'],message:"Ce montant s'applique uniquement aux factures d'acompte."});
    }
  }).transform(source=>({...source,quantity:source.source_type==='DEPOSIT'?'1.000':source.quantity!}));

const dueDateSchema = z
  .object({
    due_date: isoDate,
    amount: decimal(2, "Montant d'échéance").optional(),
    label: z.string().trim().min(1).max(120),
  })
  .strict();

const invoiceRegulatorySelectionSchema = z
  .object({
    billing_frame_code: z.enum(EINVOICE_BILLING_FRAME_CODES),
    operation_category: z.enum(EINVOICE_OPERATION_CATEGORIES),
    transaction_scope: z.enum(EINVOICE_TRANSACTION_SCOPES),
  })
  .strict();

export const facturePreviewBodySchema = z
  .object({
    client_id: z.string().trim().min(1).max(120),
    currency: z.string().trim().toUpperCase().regex(/^[A-Z]{3}$/).default("EUR"),
    sources: z.array(sourceSelectionSchema).min(1).max(200),
    global_discount_percent: decimal(4, "Remise globale").default("0"),
    due_dates: z.array(dueDateSchema).min(1).max(24),
    internal_comment: z.string().trim().max(4000).optional().nullable(),
    customer_text: z.string().trim().max(4000).optional().nullable(),
    regulatory: invoiceRegulatorySelectionSchema,
  })
  .strict();

export type FacturePreviewBodyDTO = z.infer<typeof facturePreviewBodySchema>;

export const createFactureDraftBodySchema = facturePreviewBodySchema
  .extend({
    preview_hash: z.string().regex(/^[a-f0-9]{64}$/i),
  })
  .strict();

export type CreateFactureDraftBodyDTO = z.infer<typeof createFactureDraftBodySchema>;

export const workflowConfirmationBodySchema = z
  .object({
    expected_version: z.coerce.number().int().positive(),
    preview_hash: z.string().regex(/^[a-f0-9]{64}$/i),
    confirm: z.literal(true),
  })
  .strict();

export type WorkflowConfirmationBodyDTO = z.infer<typeof workflowConfirmationBodySchema>;

export const validationDecisionBodySchema = z
  .object({
    expected_version: z.coerce.number().int().positive(),
    decision: z.enum(["APPROVE", "RETURN"]),
    reason: z.string().trim().min(3).max(2000).optional().nullable(),
  })
  .strict()
  .superRefine((value, context) => {
    if (value.decision === "RETURN" && !value.reason) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["reason"],
        message: "Un motif est requis pour retourner le brouillon.",
      });
    }
  });

export type ValidationDecisionBodyDTO = z.infer<typeof validationDecisionBodySchema>;

const avoirLineSelectionSchema = z
  .object({
    facture_line_id: z.coerce.number().int().positive(),
    quantity: decimal(3, "Quantité créditée").optional(),
    advance_amount_ex_tax: decimal(2, "Montant d'acompte HT crédité").optional(),
  })
  .strict()
  .superRefine((value,context)=>{
    if((value.quantity===undefined)===(value.advance_amount_ex_tax===undefined))context.addIssue({
      code:z.ZodIssueCode.custom,path:["advance_amount_ex_tax"],message:"Choisissez une quantité ou un montant d'acompte HT, jamais les deux.",
    });
    if(value.advance_amount_ex_tax!==undefined&&/^0(?:\.0+)?$/.test(value.advance_amount_ex_tax))context.addIssue({
      code:z.ZodIssueCode.custom,path:["advance_amount_ex_tax"],message:"Le montant d'acompte HT doit être strictement positif.",
    });
  });

export const avoirPreviewBodySchema = z
  .object({
    facture_id: z.coerce.number().int().positive(),
    reason_code: z.enum([
      "RETURN",
      "QUALITY",
      "PRICE_CORRECTION",
      "QUANTITY_CORRECTION",
      "COMMERCIAL_GESTURE",
      "OTHER",
    ]),
    reason: z.string().trim().min(3).max(2000),
    lines: z.array(avoirLineSelectionSchema).min(1).max(200),
  })
  .strict();

export type AvoirPreviewBodyDTO = z.infer<typeof avoirPreviewBodySchema>;

export const createAvoirDraftBodySchema = avoirPreviewBodySchema
  .extend({
    preview_hash: z.string().regex(/^[a-f0-9]{64}$/i),
  })
  .strict();

export type CreateAvoirDraftBodyDTO = z.infer<typeof createAvoirDraftBodySchema>;

const paymentAllocationSchema = z
  .object({
    target_type: z.enum(["FACTURE", "ECHEANCE"]),
    target_id: z.string().trim().min(1).max(120),
    amount: decimal(2, "Montant alloué"),
    variance_reason: z.string().trim().min(3).max(500).optional().nullable(),
  })
  .strict()
  .superRefine((value, context) => {
    if (/^0(?:\.0+)?$/.test(value.amount)) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["amount"],
        message: "Le montant alloué doit être strictement positif.",
      });
    }
  });

export const registerPaymentBodySchema = z
  .object({
    client_id: z.string().trim().min(1).max(120),
    value_date: isoDate,
    booking_date: isoDate,
    amount: decimal(2, "Montant du paiement"),
    currency: z.string().trim().toUpperCase().regex(/^[A-Z]{3}$/).default("EUR"),
    mode: z.string().trim().min(1).max(80),
    reference: z.string().trim().min(1).max(200),
    proof_document_id: z.string().guid().optional().nullable(),
    comment: z.string().trim().max(2000).optional().nullable(),
    allocations: z.array(paymentAllocationSchema).max(200).optional().default([]),
  })
  .strict()
  .superRefine((value, context) => {
    if (/^0(?:\.0+)?$/.test(value.amount)) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["amount"],
        message: "Le montant du paiement doit être strictement positif.",
      });
    }
    if (value.booking_date < value.value_date) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["booking_date"],
        message: "La date comptable ne peut pas précéder la date de valeur.",
      });
    }
  });

export type RegisterPaymentBodyDTO = z.infer<typeof registerPaymentBodySchema>;

export const allocatePaymentBodySchema = z
  .object({
    expected_version: z.coerce.number().int().positive(),
    allocations: z.array(paymentAllocationSchema).min(1).max(200),
  })
  .strict();

export type AllocatePaymentBodyDTO = z.infer<typeof allocatePaymentBodySchema>;
