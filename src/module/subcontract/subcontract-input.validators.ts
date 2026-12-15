import { z } from "zod";

const uuid = z.string().guid();
const unit = z.string().trim().min(1).max(32).transform((value) => value.toUpperCase());
const numericInput = z.union([
  z.number(),
  z.string().trim().min(1).refine((value) => Number.isFinite(Number(value)), "Nombre invalide"),
]).transform((value) => Number(value)).refine(Number.isFinite, "Nombre fini requis");
const quantity = numericInput.refine((value) => value > 0, "Quantité positive requise");

export const createSubcontractWorkPackageSchema = z.object({
  supplier_order_line_id: uuid,
  of_operation_id: uuid,
  ged_evidence_document_id: uuid.optional(),
  unit,
  qty_planned: quantity,
  billing_mode: z.enum(["PER_PIECE", "FLAT_FEE"]).default("PER_PIECE"),
  expected_row_version: numericInput.refine((value) => Number.isSafeInteger(value) && value > 0).optional(),
}).refine(value => value.billing_mode === "FLAT_FEE"
  ? Number.isSafeInteger(value.qty_planned) && value.qty_planned >= 2 && value.qty_planned <= 99999999999
  : Boolean(value.ged_evidence_document_id), "Vérifiez la preuve et le nombre de pièces du dossier.");

export const subcontractLedgerSchema = z.object({
  lot_id: uuid,
  unit,
  qty: quantity,
  paper_attestations: z.array(z.object({
    operation_id: uuid,
    document_version_id: uuid,
    complete_sheet: z.literal(true),
    conforming_qty: quantity,
  }).strict()).min(1).max(20).optional(),
});

export type PaperDepartureAttestation = NonNullable<z.infer<typeof subcontractLedgerSchema>["paper_attestations"]>[number];

// Only an outbound routing step can infer its unique physical provenance.
// Inbound returns always name a real lot in quarantine.
export const subcontractIssueSchema = subcontractLedgerSchema.extend({
  lot_id: uuid.optional(),
  qty: quantity.refine(Number.isSafeInteger, "Nombre entier de pièces requis"),
});

export const finaliseSubcontractWorkPackageSchema = z.object({
  expected_row_version: numericInput.refine((value) => Number.isInteger(value) && value > 0, "Version positive entière requise"),
  reason: z.string().trim().min(1).max(2_000),
});
