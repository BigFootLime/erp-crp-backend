import { z } from "zod";

function parseBoolean(value: unknown): boolean | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value === "boolean") return value;
  if (typeof value === "number") return value === 1 ? true : value === 0 ? false : undefined;
  if (typeof value !== "string") return undefined;
  const v = value.trim().toLowerCase();
  if (v === "true" || v === "1" || v === "yes" || v === "y") return true;
  if (v === "false" || v === "0" || v === "no" || v === "n") return false;
  return undefined;
}

export const notificationIdParamSchema = z.object({
  params: z.object({
    id: z.string().guid(),
  }),
});

export const listNotificationsQuerySchema = z.object({
  unread_only: z.preprocess(parseBoolean, z.boolean().optional()).default(false),
  include_muted: z.preprocess(parseBoolean, z.boolean().optional()).default(false),
  include_expired: z.preprocess(parseBoolean, z.boolean().optional()).default(false),
  limit: z.coerce.number().int().min(1).max(100).optional().default(20),
});

export type ListNotificationsQueryDTO = z.infer<typeof listNotificationsQuerySchema>;

export const muteNotificationSchema = z.object({
  params: notificationIdParamSchema.shape.params,
  body: z.object({ muted_until: z.string().datetime({ offset: true }) }).strict(),
});

export const escalateNotificationSchema = z.object({
  params: notificationIdParamSchema.shape.params,
  body: z.object({ level: z.number().int().min(1).max(5) }).strict(),
});

// Only explicitly reviewed screen text is submitted. Discard paths, links,
// addresses, credentials and diagnostic stack lines on both trust boundaries.
export function cleanReportText(raw: string): string {
  return raw.split(/\r?\n/).filter(line => !/^\s*(?:at\s+\S+|stack\b|headers?\b|cookie\b|authorization\b|(?:select|insert|update|delete)\s+)/i.test(line))
    .map(line => line
      .replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, " ")
      .replace(/(?:https?|file|ftp|data|blob):[^\s]+|(?:^|\s)(?:[a-z]:[\\/]|\\\\|\/)[^\s]*/gi, " [lien retiré]")
      .replace(/[^\s@]+@[^\s@]+/g, "[adresse retirée]")
      .replace(/\b(?:bearer|basic|password|passphrase|mot\s+de\s+passe|secret|pin|otp|mfa|jeton|token|(?:access|refresh)[_-]?token|api[_-]?key|session[_-]?id|cookie|authorization|code\s+de\s+(?:connexion|vérification|sécurité))\b.*$/gi, "[donnée masquée]")
      .replace(/(?:[?&#][^\s=]+=[^\s]*|\b[A-Za-z0-9_=-]{24,}(?:\.[\w-]+){0,2}\b)/g, "[donnée masquée]")
      .replace(/(?:^|\s)\d{4,8}(?=\s|$)/g, " [nombre masqué]"))
    .join(" ").replace(/\s+/g, " ").trim()
}

const reportField = (max: number) => z.string().trim().min(1).max(max).transform(cleanReportText)
  .pipe(z.string().trim().min(1).max(max));
export const errorReportSchema = z.object({
  reportId: z.string().uuid(),
  // A diagnostic request has its own field. Never extract identifiers from free text.
  requestId: z.string().length(36).regex(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i).optional(),
  kind: z.enum(["ERROR", "MISSING_PLAN"]),
  module: reportField(64),
  screen: reportField(96),
  tab: reportField(80).optional(),
  message: reportField(700),
  ofId: z.number().int().positive().max(2147483647).optional(),
  ofNumber: z.string().trim().max(70).regex(/^[\p{L}\p{N}_.-]+$/u).optional(),
  phase: z.number().int().min(0).max(999999).optional(),
  build: z.string().trim().max(48).regex(/^[\w. -]+$/).optional(),
}).strict().refine(value => value.kind !== "MISSING_PLAN" || value.ofId !== undefined,
  { message: "Indiquez l’OF pour demander un plan." })
  .refine(value => !value.requestId || value.kind === "ERROR", { message: "Référence réservée aux erreurs." });
export type ErrorReport = z.infer<typeof errorReportSchema>;
