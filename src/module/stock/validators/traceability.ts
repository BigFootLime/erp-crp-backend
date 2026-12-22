import { z } from "zod";
import { HttpError } from "../../../utils/httpError";

const reference = z.string().trim().min(1).max(120);

export const traceabilitySchema = z.object({
  certificate_reference: reference.optional(),
  no_certificate: z.boolean().optional(),
  heat_number: reference.optional(),
  no_heat_number: z.boolean().optional(),
}).strict();

export type MaterialTraceability = z.infer<typeof traceabilitySchema>;

// A missing value on an old record does not constitute a declaration of absence.
export function traceabilityError(value: MaterialTraceability | undefined, material: boolean): string | null {
  if (Boolean(value?.certificate_reference) === Boolean(value?.no_certificate)) {
    return "Indiquez le numéro de certificat ou cochez « Pas de n° de certificat ».";
  }
  if (material && Boolean(value?.heat_number) === Boolean(value?.no_heat_number)) {
    return "Indiquez le numéro de coulée ou cochez « Pas de n° de coulée ».";
  }
  if (!material && (value?.heat_number !== undefined || value?.no_heat_number !== undefined)) {
    return "La coulée concerne uniquement les matières.";
  }
  return null;
}

export function requireTraceability(value: unknown, material: boolean): MaterialTraceability {
  const parsed = traceabilitySchema.safeParse(value ?? {});
  if (!parsed.success) {
    throw new HttpError(422, "INVALID_TRACEABILITY", "Les numéros doivent contenir entre 1 et 120 caractères.", parsed.error.issues);
  }
  const error = traceabilityError(parsed.data, material);
  if (error) throw new HttpError(422, "INVALID_TRACEABILITY", error);
  return parsed.data;
}

export function articleTraceability(category: string, value?: MaterialTraceability): MaterialTraceability | null {
  // Les références de lots sont enregistrées à réception. Accepter les anciens clients.
  if ((category === "matiere" || category === "traitement") && value === undefined) return null;
  if (category === "matiere" || category === "traitement") return requireTraceability(value, category === "matiere");
  if (value !== undefined) {
    throw new HttpError(422, "UNEXPECTED_TRACEABILITY", "Ces numéros sont réservés aux matières et procédés spéciaux.");
  }
  return null;
}
