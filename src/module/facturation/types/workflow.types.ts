import type {
  AvoirWorkflowStatus,
  FactureWorkflowStatus,
  PaymentStatus,
} from "../domain/finance-policy";
import type { InvoiceRegulatorySnapshot } from "../electronic-invoicing/electronic-invoice-regulatory.domain";
import type { FinalInvoiceContribution } from "../domain/proforma-final-invoice";

export type FinanceBlocker = {
  code: string;
  message: string;
  source_line_id?: string;
};

export type EligibleDeliverySource = {
  source_type: "DELIVERY_LINE" | "EXTERNAL_FULFILMENT_RECEIPT_LINE";
  source_id: string;
  source_line_id: string;
  delivery_number: string;
  delivery_status: "SHIPPED" | "DELIVERED";
  client_id: string;
  client_name: string;
  commande_id: number | null;
  affaire_id: number | null;
  commande_line_id: number | null;
  designation: string;
  code_piece: string | null;
  unit: string | null;
  quantity_source: string;
  quantity_already_invoiced: string;
  quantity_already_credited: string;
  quantity_remaining: string;
  unit_price_ex_tax: string | null;
  discount_percent: string | null;
  tax_rate_percent: string | null;
  pricing_version: string | null;
  rule_code: string;
  blockers: FinanceBlocker[];
  physical_client_id?: string;
  proforma_reference?: string | null;
  global_discount_percent?: string;
};

export type InvoiceDeliveryReference = {
  delivery_number: string;
  order_number: string | null;
  customer_reference: string | null;
};

export type FacturePreviewLine = {
  /** Copied from the selected delivery line, never from a browser field. */
  delivery_reference?: InvoiceDeliveryReference;
  /** Server-side delivery anchor for a once-per-order commercial shipping charge. */
  shipping_delivery_line_id?: string;
  source_type: "DELIVERY_LINE" | "EXTERNAL_FULFILMENT_RECEIPT_LINE" | "MILESTONE" | "DEPOSIT" | "ORDER_CHARGE";
  source_id: string;
  source_line_id: string;
  designation: string;
  code_piece: string | null;
  quantity: string;
  unit: string | null;
  unit_price_ex_tax: string;
  discount_percent: string;
  tax_rate_percent: string;
  total_ex_tax: string;
  tax_amount: string;
  total_incl_tax: string;
  pricing_version: string | null;
  rule_code: string;
  /** Server-selected company/affair evidence; never accepted from a caller. */
  proforma_contributions?: FinalInvoiceContribution[];
  proforma_reference?: string;
};

export type FinanceDueDate = {
  id?: string;
  due_date: string;
  label: string;
  amount: string;
  /** Server remembers whether the sole installment was calculated automatically. */
  amount_autofilled?: boolean;
  allocated_amount?: string;
  balance?: string;
  status?: "OPEN" | "PARTIALLY_PAID" | "PAID" | "OVERDUE";
};

export type FacturePreview = {
  preview_version: 1;
  client_id: string;
  currency: string;
  lines: FacturePreviewLine[];
  prepayments?: import("../domain/final-invoice-prepayments").FinalPrepaymentPlan;
  tax_breakdown?: import("../domain/document-tax-breakdown").DocumentTaxBreakdown;
  totals: {
    subtotal_ex_tax: string;
    global_discount_percent: string;
    global_discount_amount: string;
    total_ex_tax: string;
    total_tax: string;
    total_incl_tax: string;
  };
  due_dates: FinanceDueDate[];
  regulatory_snapshot: InvoiceRegulatorySnapshot | null;
  blockers: FinanceBlocker[];
  warnings: FinanceBlocker[];
  preview_hash: string;
};

export type FinanceCommandResult = {
  id: number;
  uuid: string;
  draft_reference: string;
  legal_number: string | null;
  status: FactureWorkflowStatus | AvoirWorkflowStatus;
  row_version: number;
  correlation_id: string;
  idempotent_replay: boolean;
};

export type AvoirPreviewLine = {
  shipping_fee?: true;
  facture_line_id: number;
  designation: string;
  code_piece: string | null;
  quantity_invoiced: string;
  quantity_already_credited: string;
  quantity_remaining: string;
  quantity_selected: string;
  unit: string | null;
  unit_price_ex_tax: string;
  discount_percent: string;
  original_line_discount_percent?:string;
  credit_basis?:"AMOUNT_EX_TAX";
  source_quantity_selected?:string;
  advance_amount_ex_tax?:string;
  tax_rate_percent: string;
  total_ex_tax: string;
  tax_amount: string;
  total_incl_tax: string;
};

export type AvoirPreview = {
  preview_version: 1;
  facture_id: number;
  facture_number: string;
  client_id: string;
  currency: string;
  reason_code: string;
  reason: string;
  lines: AvoirPreviewLine[];
  tax_breakdown?: import("../domain/document-tax-breakdown").DocumentTaxBreakdown;
  original_global_discount_percent?:string;
  totals: {
    subtotal_ex_tax: string;
    global_discount_percent: string;
    global_discount_amount: string;
    total_ex_tax: string;
    total_tax: string;
    total_incl_tax: string;
  };
  blockers: FinanceBlocker[];
  warnings: FinanceBlocker[];
  preview_hash: string;
};

export type PaymentCommandResult = {
  id: number;
  uuid: string;
  code: string;
  status: PaymentStatus;
  row_version: number;
  amount: string;
  allocated_amount: string;
  available_amount: string;
  correlation_id: string;
  idempotent_replay: boolean;
};
