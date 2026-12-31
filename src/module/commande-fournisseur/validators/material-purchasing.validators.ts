import { z } from "zod";

const id = z.string().uuid().toLowerCase();
const positiveQuantity = z.number().positive().max(999_999_999).refine(
  value => Math.abs(value * 1000 - Math.round(value * 1000)) < 0.0001,
  "Utilisez au maximum trois décimales pour les quantités.",
);
const ids = z.array(id).min(1).max(100).refine(values => new Set(values).size === values.length);
const supplierIds = z.array(id).min(1).max(20).refine(values => new Set(values).size === values.length);
const due = z.iso.date().nullable();
export const needParams = z.object({ id });
export const rfqParams = z.object({ id });
export const invitationParams = rfqParams.extend({ supplierId: id });
export const attachmentParams = invitationParams.extend({ attachmentId: id });
export const needOrderSchema = z.object({ needIds: ids, supplierId: id }).strict();
export const rfqCreateSchema = z.object({
  title: z.string().trim().min(1).max(160),
  currency: z.string().trim().regex(/^[A-Z]{3}$/).default("EUR"),
  supplierIds,
  lines: z.array(z.object({
    needId: id,
    quantities: z.array(positiveQuantity).min(1).max(8).refine(values => new Set(values).size === values.length),
    due,
  }).strict()).min(1).max(60).refine(lines => new Set(lines.map(line => line.needId)).size === lines.length),
}).strict();
export const rfqSuppliersSchema = z.object({ supplierIds }).strict();
export const rfqResponseSchema = z.object({
  offers: z.array(z.object({
    tierId: id,
    price: z.number().nonnegative().max(999_999_999).refine(value =>
      Math.abs(value * 1_000_000 - Math.round(value * 1_000_000)) < 0.0001),
    delay: z.number().int().min(0).max(3650).optional(),
    deliveryDate: z.iso.date().optional(),
    supplierReference: z.string().trim().min(1).max(120).optional(),
  }).strict().refine(offer => (offer.delay === undefined) !== (offer.deliveryDate === undefined), {
    message: "Indiquez une date de livraison ou un délai en jours, un seul des deux.",
    path: ["deliveryDate"],
  })).min(1).max(480).refine(offers => new Set(offers.map(offer => offer.tierId)).size === offers.length),
}).strict();
export const awardSchema = z.object({
  supplierId: id,
  tierIds: ids,
  expectedOffers: z.array(z.object({
    tierId: id, price: z.number().nonnegative().max(999_999_999), deliveryDate: z.iso.date(),
  }).strict()).min(1).max(100).optional(),
}).strict();
export const purchasingListSchema = z.object({
  page: z.coerce.number().int().min(1).max(100_000).default(1),
  limit: z.coerce.number().int().min(1).max(200).default(100),
});

export type MaterialsRfqDraft = z.infer<typeof rfqCreateSchema>;
export type MaterialRfqOffer = z.infer<typeof rfqResponseSchema>["offers"][number];
export type MaterialRfqAward = z.infer<typeof awardSchema>;
export type MaterialPurchasingPage = z.infer<typeof purchasingListSchema>;
