import { z } from "zod";

export const qualityLevels = z.enum(["Certificat MP", "Certificat TR", "Relevé de valeurs"]);
export const QUALITY_LEVELS = ["Certificat MP", "Certificat TR", "Relevé de valeurs"] as const;

const siretRegex = /^\d{14}$/;
const sirenRegex = /^\d{9}$/;
const electronicAddressSchemeRegex = /^[A-Za-z0-9]{4}$/;
const electronicAddressValueRegex = /^[^\s\u0000-\u001F\u007F]+$/;
const deviseRegex = /^[A-Za-z]{3}$/;
const langueRegex = /^[A-Za-z]{2}$/;
/** Incoterms 2020 — liste officielle ICC. */
export const INCOTERMS = ["EXW", "FCA", "CPT", "CIP", "DAP", "DPU", "DDP", "FAS", "FOB", "CFR", "CIF"] as const;
const nafRegex = /^\d{4}[A-Z]$/;
const frVatRegex = /^FR[0-9A-Z]{2}\s?\d{9}$/i;
const ibanRegex = /^[A-Z]{2}[0-9A-Z]{13,32}$/i;
const bicRegex = /^[A-Z0-9]{8}([A-Z0-9]{3})?$/i;
const CIVILITY_OPTIONS = ["Madame", "Monsieur"] as const;

const electronicAddressSchema = z.object({
  scheme: z.string().trim().regex(electronicAddressSchemeRegex, "Le schéma d'adresse électronique doit contenir 4 caractères alphanumériques").transform((value) => value.toUpperCase()),
  value: z.string().trim().min(1, "Adresse électronique requise").max(255).regex(electronicAddressValueRegex, "Adresse électronique invalide"),
}).strict();

function emptyStringToUndefined(value: unknown) {
  if (typeof value !== "string") return value;
  const trimmed = value.trim();
  return trimmed === "" ? undefined : trimmed;
}

function hasText(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function isDefined<T>(value: T | undefined): value is T {
  return typeof value !== "undefined";
}

function requiredText(message: string) {
  return z.string({ error: (issue) => issue.input === undefined ? message : message }).trim().min(1, message);
}

function optionalTrimmedText(value: unknown): string | undefined | null {
  if (typeof value !== "string") return value as undefined | null;
  const trimmed = value.trim();
  return trimmed === "" ? undefined : trimmed;
}

type ContactInput = {
  contact_id?: string | null;
  first_name?: string | null;
  last_name?: string | null;
  email?: string | null;
  phone_direct?: string | null;
  phone_personal?: string | null;
  role?: string | null;
  civility?: string | null;
};

type NormalizedContact = {
  contact_id?: string | null;
  first_name: string;
  last_name: string;
  email: string;
  phone_direct?: string | null;
  phone_personal?: string | null;
  role?: string | null;
  civility?: string | null;
};

function isBlankContactInput(value: ContactInput | undefined | null) {
  if (!value) return true;

  return ![
    value.first_name,
    value.last_name,
    value.email,
    value.phone_direct,
    value.phone_personal,
    value.role,
    value.civility,
  ].some(hasText);
}

function normalizeContact(value: ContactInput): NormalizedContact | undefined {
  if (isBlankContactInput(value)) return undefined;

  return {
    ...(value.contact_id ? { contact_id: value.contact_id } : {}),
    first_name: value.first_name?.trim() ?? "",
    last_name: value.last_name?.trim() ?? "",
    email: value.email?.trim() ?? "",
    ...(optionalTrimmedText(value.phone_direct) ? { phone_direct: optionalTrimmedText(value.phone_direct) } : {}),
    ...(optionalTrimmedText(value.phone_personal) ? { phone_personal: optionalTrimmedText(value.phone_personal) } : {}),
    ...(optionalTrimmedText(value.role) ? { role: optionalTrimmedText(value.role) } : {}),
    ...(optionalTrimmedText(value.civility) ? { civility: optionalTrimmedText(value.civility) } : {}),
  };
}

export const addressSchema = z.object({
  name: requiredText("Nom de l'adresse requis"),
  street: requiredText("Rue requise"),
  house_number: z.preprocess(emptyStringToUndefined, z.string().trim().optional().nullable()),
  address_complement: z.preprocess(emptyStringToUndefined, z.string().trim().optional().nullable()),
  postal_code: requiredText("Code postal requis"),
  city: requiredText("Ville requise"),
  country: requiredText("Pays requis"),
});

const contactInputSchema = z
  .object({
    contact_id: z.preprocess(
      emptyStringToUndefined,
      z.string().guid("Identifiant de contact invalide").optional().nullable()
    ),
    first_name: z.union([z.string(), z.literal(""), z.null()]).optional(),
    last_name: z.union([z.string(), z.literal(""), z.null()]).optional(),
    email: z.union([z.string(), z.literal(""), z.null()]).optional(),
    phone_direct: z.union([z.string(), z.literal(""), z.null()]).optional(),
    phone_personal: z.union([z.string(), z.literal(""), z.null()]).optional(),
    role: z.union([z.string(), z.literal(""), z.null()]).optional(),
    civility: z.union([z.string(), z.literal(""), z.null()]).optional(),
  })
  .superRefine((value, ctx) => {
    if (isBlankContactInput(value)) return;

    if (!hasText(value.first_name)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["first_name"], message: "Prénom requis" });
    }

    if (!hasText(value.last_name)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["last_name"], message: "Nom requis" });
    }

    if (!hasText(value.email)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["email"], message: "Email requis" });
      return;
    }

    if (!z.string().email("Email invalide").safeParse(value.email.trim()).success) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["email"], message: "Email invalide" });
    }

    const civility = typeof value.civility === "string" ? value.civility.trim() : "";
    if (civility && !CIVILITY_OPTIONS.includes(civility as (typeof CIVILITY_OPTIONS)[number])) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["civility"],
        message: "Civilité invalide (Madame ou Monsieur)",
      });
    }
  });

const normalizedContactSchema = contactInputSchema.transform((value) => normalizeContact(value));

const bankInputSchema = z
  .object({
    bank_name: z.preprocess(emptyStringToUndefined, z.string().trim().optional()),
    iban: z.preprocess(emptyStringToUndefined, z.string().trim().optional()),
    bic: z.preprocess(emptyStringToUndefined, z.string().trim().optional()),
  })
  .superRefine((value, ctx) => {
    const bankName = typeof value.bank_name === "string" ? value.bank_name.trim() : "";
    const ibanRaw = typeof value.iban === "string" ? value.iban.trim() : "";
    const bicRaw = typeof value.bic === "string" ? value.bic.trim() : "";

    if (!bankName && !ibanRaw && !bicRaw) return;

    if (!ibanRaw) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["iban"],
        message: "IBAN requis pour enregistrer des coordonnées bancaires",
      });
      return;
    }

    const iban = ibanRaw.replace(/\s+/g, "").toUpperCase();
    if (!ibanRegex.test(iban)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["iban"], message: "IBAN invalide" });
    }

    if (bicRaw) {
      const bic = bicRaw.replace(/\s+/g, "").toUpperCase();
      if (!bicRegex.test(bic)) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["bic"], message: "BIC invalide" });
      }
    }
  });

export const bankSchema = bankInputSchema.transform((value) => {
  const bankName = typeof value.bank_name === "string" ? value.bank_name.trim() : "";
  const ibanRaw = typeof value.iban === "string" ? value.iban.trim() : "";
  const bicRaw = typeof value.bic === "string" ? value.bic.trim() : "";

  if (!bankName && !ibanRaw && !bicRaw) return undefined;

  const iban = ibanRaw ? ibanRaw.replace(/\s+/g, "").toUpperCase() : undefined;
  const bic = bicRaw ? bicRaw.replace(/\s+/g, "").toUpperCase() : undefined;

  return {
    ...(bankName ? { bank_name: bankName } : {}),
    ...(iban ? { iban } : {}),
    ...(bic ? { bic } : {}),
  };
});

export const createClientContactBodySchema = z.object({
  first_name: requiredText("Prénom requis"),
  last_name: requiredText("Nom requis"),
  email: z.string().trim().email("Email invalide"),
  phone_direct: z.preprocess(emptyStringToUndefined, z.string().trim().optional()),
  phone_personal: z.preprocess(emptyStringToUndefined, z.string().trim().optional()),
  role: z.preprocess(emptyStringToUndefined, z.string().trim().optional()),
  civility: z.preprocess(emptyStringToUndefined, z.enum(CIVILITY_OPTIONS).optional()),
  set_primary: z.boolean().optional(),
});
export type CreateClientContactBodyDTO = z.infer<typeof createClientContactBodySchema>;

export const clientProfileDocumentRequestSchema = z.object({
  source_revision: z.string().trim().min(1).max(160, "Révision source invalide"),
  reissue_reason: z.string().trim().min(3).max(500).optional().nullable(),
}).strict();

const clientCreateBaseSchema = z.object({
  // client_code volontairement absent : le code visible est généré côté serveur
  // dans la transaction de création (ADR-0013) et reste immuable. Toute valeur
  // fournie est rejetée explicitement par le contrôleur (CLIENT_CODE_READONLY).
  company_name: z.preprocess(emptyStringToUndefined, z.string().trim().min(1).optional()),
  customer_type: z.enum(["PROFESSIONAL", "INDIVIDUAL"]).optional().default("PROFESSIONAL"),
  individual_first_name: z.preprocess(emptyStringToUndefined, z.string().trim().min(1).max(120).optional()),
  individual_last_name: z.preprocess(emptyStringToUndefined, z.string().trim().min(1).max(120).optional()),
  email: z.preprocess(emptyStringToUndefined, z.string().trim().email("Email invalide").optional()),
  phone: z.preprocess(emptyStringToUndefined, z.string().trim().optional()),
  website_url: z.preprocess(emptyStringToUndefined, z.string().trim().url("URL invalide").optional()),
  siret: z.preprocess(emptyStringToUndefined, z.string().trim().regex(siretRegex, "SIRET invalide").optional()),
  siren: z.preprocess(emptyStringToUndefined, z.string().trim().regex(sirenRegex, "SIREN invalide").optional()),
  vat_number: z.preprocess(emptyStringToUndefined, z.string().trim().regex(frVatRegex, "TVA invalide").optional()),
  naf_code: z.preprocess(emptyStringToUndefined, z.string().trim().regex(nafRegex, "Code NAF invalide").optional()),
  status: z.enum(["prospect", "client", "inactif"]),
  blocked: z.boolean(),
  reason: z.preprocess(emptyStringToUndefined, z.string().trim().optional()),
  creation_date: requiredText("Date de création requise"),
  biller_id: z.preprocess(
    emptyStringToUndefined,
    z.string().guid("L'entité de facturation est invalide").optional()
  ),
  payment_mode_ids: z.array(z.string().guid("Le mode de règlement est invalide")).default([]),
  bank: bankSchema.optional().transform((value) => value ?? undefined),
  planning_dependency_current_pct: z.number().min(0).max(100).nullable().optional(),
  planning_dependency_target_pct: z.number().min(0).max(100).nullable().optional(),
  observations: z.preprocess(emptyStringToUndefined, z.string().trim().optional()),
  provided_documents_id: z.preprocess(
    emptyStringToUndefined,
    z.string().guid("Le document fourni est invalide").optional()
  ),
  bill_address: addressSchema,
  delivery_address: addressSchema,
  primary_contact: normalizedContactSchema.optional().transform((value) => value ?? undefined),
  quality_level: z.preprocess(emptyStringToUndefined, qualityLevels.optional()),
  quality_levels: z.array(z.enum(QUALITY_LEVELS)).default([]),
  contacts: z
    .array(normalizedContactSchema)
    .optional()
    .default([])
    .transform((contacts) => contacts.filter(isDefined)),
  // Finance / logistique structurés (#162) — patch 20260720_clients_360_hardening requis.
  devise: z.preprocess(
    emptyStringToUndefined,
    z.string().trim().regex(deviseRegex, "Devise ISO 4217 à 3 lettres (ex. EUR)").transform((v) => v.toUpperCase()).optional()
  ),
  encours_max: z
    .number({ error: "Encours maximum invalide" })
    .nonnegative("L'encours maximum doit être positif")
    .optional(),
  incoterm: z.preprocess(emptyStringToUndefined, z.enum(INCOTERMS).optional()),
  langue: z.preprocess(
    emptyStringToUndefined,
    z.string().trim().regex(langueRegex, "Code langue à 2 lettres (ex. fr)").transform((v) => v.toLowerCase()).optional()
  ),
  // Champs comptables du référentiel client (patch 20260721_clients_compta_fields requis).
  // compte_tiers : compte tiers comptable (compte auxiliaire, rapprochement compta).
  // groupe_financier : groupe de consolidation financière. Validation permissive
  // (bornes de longueur) : ne jamais rejeter une donnée d'import.
  compte_tiers: z.preprocess(emptyStringToUndefined, z.string().trim().max(64, "Compte tiers trop long").optional()),
  groupe_financier: z.preprocess(emptyStringToUndefined, z.string().trim().max(120, "Groupe financier trop long").optional()),
  // L'état de vérification reste exclusivement géré par la route annuaire.
  electronic_address: electronicAddressSchema.nullable().optional(),
});

export const createClientSchema = clientCreateBaseSchema.superRefine((value, context) => {
  if (value.customer_type === "PROFESSIONAL") {
    if (!value.company_name) context.addIssue({ code: z.ZodIssueCode.custom, path: ["company_name"], message: "Raison sociale requise" });
    return;
  }
  if (!value.individual_first_name) context.addIssue({ code: z.ZodIssueCode.custom, path: ["individual_first_name"], message: "Prénom requis" });
  if (!value.individual_last_name) context.addIssue({ code: z.ZodIssueCode.custom, path: ["individual_last_name"], message: "Nom requis" });
  for (const field of ["siret", "siren", "vat_number", "naf_code"] as const) {
    if (value[field]) context.addIssue({ code: z.ZodIssueCode.custom, path: [field], message: "Les identifiants professionnels ne concernent pas un particulier" });
  }
}).transform((value) => value.customer_type === "INDIVIDUAL"
  ? { ...value, company_name: `${value.individual_first_name ?? ""} ${value.individual_last_name ?? ""}`.trim() }
  : { ...value, company_name: value.company_name! });

export type CreateClientDTO = z.infer<typeof createClientSchema>;

// PATCH partiel : tous les champs optionnels, mais les validateurs par champ (email, téléphone,
// SIRET, TVA, NAF, adresses via addressSchema, etc.) restent appliqués quand le champ est fourni.
// L'identité `client_id` n'est pas dans le body (route param) -> non patchable.
// A PATCH is tri-state. Zod 4 applies defaults declared by the create schema
// after `.partial()`, which would turn omitted collection fields into empty
// arrays and erase existing client data.
export const clientPatchSchema = clientCreateBaseSchema.partial().extend({
  // `.partial()` preserves the create schema's default. A PATCH/import
  // enrichment that does not mention the type must not turn an existing
  // individual into a professional.
  customer_type: z.enum(["PROFESSIONAL", "INDIVIDUAL"]).optional(),
  encours_max: clientCreateBaseSchema.shape.encours_max.nullable(),
  payment_mode_ids: z.array(z.string().guid("Le mode de règlement est invalide")).optional(),
  quality_levels: z.array(z.enum(QUALITY_LEVELS)).optional(),
  contacts: z.array(normalizedContactSchema).transform((contacts) => contacts.filter(isDefined)).optional(),
}).superRefine((value, context) => {
  if (value.customer_type !== "INDIVIDUAL") return;
  if (!value.individual_first_name) context.addIssue({ code: z.ZodIssueCode.custom, path: ["individual_first_name"], message: "Prénom requis lors du passage en particulier" });
  if (!value.individual_last_name) context.addIssue({ code: z.ZodIssueCode.custom, path: ["individual_last_name"], message: "Nom requis lors du passage en particulier" });
  for (const field of ["siret", "siren", "vat_number", "naf_code"] as const) {
    if (!Object.prototype.hasOwnProperty.call(value, field) || value[field]) {
      context.addIssue({ code: z.ZodIssueCode.custom, path: [field], message: "Effacez les identifiants professionnels avant le passage en particulier" });
    }
  }
}).transform((value) => value.customer_type === "INDIVIDUAL"
  ? { ...value, company_name: `${value.individual_first_name ?? ""} ${value.individual_last_name ?? ""}`.trim() }
  : value);
export type ClientPatchDTO = z.infer<typeof clientPatchSchema>;

/** PATCH /clients/:id/contact — le contact doit appartenir au client (vérifié en transaction). */
export const setPrimaryContactSchema = z.object({
  contact_id: z.string({ error: "Identifiant de contact requis" }).guid("Identifiant de contact invalide"),
});
export type SetPrimaryContactDTO = z.infer<typeof setPrimaryContactSchema>;

/**
 * POST /clients/duplicate-check — corps (jamais de query string : SIRET/TVA/raison
 * sociale sont des données à ne pas persister dans les logs d'URL).
 */
export const duplicateCheckSchema = z
  .object({
    siret: z.preprocess(emptyStringToUndefined, z.string().trim().regex(siretRegex, "SIRET invalide").optional()),
    vat_number: z.preprocess(emptyStringToUndefined, z.string().trim().regex(frVatRegex, "TVA invalide").optional()),
    company_name: z.preprocess(emptyStringToUndefined, z.string().trim().min(2, "Raison sociale trop courte").optional()),
    exclude_client_id: z.preprocess(emptyStringToUndefined, z.string().trim().optional()),
  })
  .refine(
    (value) => Boolean(value.siret || value.vat_number || value.company_name),
    { message: "Au moins un critère (SIRET, TVA ou raison sociale) est requis." }
  );
export type DuplicateCheckDTO = z.infer<typeof duplicateCheckSchema>;
