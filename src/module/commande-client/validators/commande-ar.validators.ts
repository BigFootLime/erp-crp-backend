import { z } from "zod";

const uniqueRecipientEmails = z.array(z.string().email()).superRefine((values, ctx) => {
  const normalized = values.map((value) => value.trim().toLowerCase());
  if (new Set(normalized).size !== normalized.length) ctx.addIssue({ code: z.ZodIssueCode.custom, message: "Duplicate recipient email" });
});
const uniqueRecipientContactIds = z.array(z.string().guid()).superRefine((values, ctx) => {
  if (new Set(values).size !== values.length) ctx.addIssue({ code: z.ZodIssueCode.custom, message: "Duplicate recipient contact" });
}).optional().default([]);

export const generateCommandeArSchema = z.object({
  params: z.object({
    id: z.string().regex(/^\d+$/, "id must be an integer"),
  }),
  body: z
    .object({ force_new: z.boolean().optional().default(false) })
    .strict()
    .optional()
    .default({ force_new: false }),
});

export const sendCommandeArSchema = z.object({
  params: z.object({
    id: z.string().regex(/^\d+$/, "id must be an integer"),
  }),
  body: z.object({
    ar_id: z.string().guid(),
    // The service resolves the authenticated Test recipient and requires a recipient in Production.
    recipient_emails: uniqueRecipientEmails,
    recipient_contact_ids: uniqueRecipientContactIds,
    email_body: z.string().trim().min(1).max(20000).optional().nullable(),
    message: z.string().trim().max(20000).optional().nullable(),
    idempotency_key: z.string().trim().min(8).max(200).optional().nullable(),
  }),
});

export const acknowledgementDocumentParamsSchema = z.object({
  id: z.string().regex(/^\d+$/, "id must be an integer"),
  documentId: z.string().guid(),
});

export const createAcknowledgementSchema = z.object({
  params: z.object({ id: z.string().regex(/^\d+$/, "id must be an integer") }),
  body: z.object({
    // The acknowledgement is a fresh business document; this token is carried
    // into audit provenance and lets the UI correlate a per-attempt request.
    source_revision: z.string().trim().min(1).max(160),
    reissue_reason: z.string().trim().min(3).max(500).optional().nullable(),
    expected_promise_revision: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  }).strict(),
});

export const sendAcknowledgementSchema = z.object({
  params: acknowledgementDocumentParamsSchema,
  body: z.object({
    // A Test send can use the authenticated sender's address. The service
    // enforces a recipient outside that rerouted environment.
    recipient_emails: uniqueRecipientEmails,
    recipient_contact_ids: uniqueRecipientContactIds,
    email_body: z.string().trim().min(1).max(20000).optional().nullable(),
    message: z.string().trim().max(20000).optional().nullable(),
    idempotency_key: z.string().trim().min(8).max(200).optional().nullable(),
  }),
});

export type SendCommandeArBodyDTO = z.infer<typeof sendCommandeArSchema>["body"];
