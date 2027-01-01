import { z } from "zod";

import { canonicalizeAuthUsername } from "../../auth/domain/auth-identity";
import { ASSIGNABLE_USER_ROLES, PRIMARY_USER_ROLES } from "../../auth/domain/roles";
import { isoDate, strictEmail, trimString } from "../../auth/validators/_helpers";
import { AVATAR_KEYS } from '../../auth/validators/test-registration.validator';
import { workProfileSchema } from '../../auth/validators/work-profile.validator';

const userIdParam = z
  .string({ error: (issue) => issue.input === undefined ? "ID utilisateur requis" : "ID utilisateur invalide" })
  .trim()
  .regex(/^\d+$/, "ID utilisateur invalide");

const usernameSchema = trimString(3, "Nom d'utilisateur requis (min 3 caractères)")
  .transform(canonicalizeAuthUsername)
  .refine((value) => /^[A-Z0-9._-]+$/.test(value), "Username: caractères autorisés A-Z 0-9 . _ -");

const phoneFR = z
  .string({ error: "Téléphone invalide" })
  .trim()
  .regex(/^(?:\+33|0)[1-9]\d{8}$/, "Téléphone invalide (ex: 06XXXXXXXX ou +33XXXXXXXXX)");

const nir = z
  .string({ error: "Numéro de sécurité sociale invalide" })
  .trim()
  .regex(/^\d{15}$/, "Le numéro de sécurité sociale doit contenir 15 chiffres");

const genders = ["Male", "Female"] as const;
const statuses = ["Active", "Inactive", "Blocked", "Suspended"] as const;

export const adminNewPasswordSchema = z
  .string({ error: (issue) => issue.input === undefined ? "Mot de passe requis" : "Mot de passe invalide" })
  .min(10, "Le mot de passe doit faire au moins 10 caractères.")
  .regex(/[A-Z]/, "Le mot de passe doit contenir au moins 1 majuscule.")
  .regex(/[a-z]/, "Le mot de passe doit contenir au moins 1 minuscule.")
  .regex(/[0-9]/, "Le mot de passe doit contenir au moins 1 chiffre.")
  .regex(/[^A-Za-z0-9]/, "Le mot de passe doit contenir au moins 1 symbole.");

export const provisioningIdempotencyKeySchema = z
  .string({ error: "Clé d'idempotence requise" })
  .trim()
  .guid("Clé d'idempotence invalide");

export const adminUserIdParamSchema = z.object({
  params: z.object({ id: userIdParam }),
});

export const adminAdministrativeLevelSchema = z.object({
  params: z.object({ id: userIdParam }),
  body: z.object({
    is_superadmin: z.boolean(),
    expected_version: z.number().int().nonnegative().safe(),
  }).strict(),
});

const userCoreObject = z
  .object({
    username: usernameSchema,
    name: trimString(2, "Prénom requis (min 2 caractères)"),
    surname: trimString(2, "Nom de famille requis (min 2 caractères)"),
    email: strictEmail,
    tel_no: phoneFR.optional().nullable(),
    role: z.enum(PRIMARY_USER_ROLES, { error: () => ({ message: "Rôle principal non autorisé" }) }),
    roles: z
      .array(z.enum(ASSIGNABLE_USER_ROLES))
      .min(1, "Au moins un rôle est requis")
      .max(ASSIGNABLE_USER_ROLES.length, "La sélection dépasse le catalogue des fonctions"),
    gender: z.enum(genders).optional().nullable(),
    address: trimString(3, "Adresse invalide (min 3 caractères)").optional().nullable(),
    lane: trimString(2, "Rue invalide (min 2 caractères)").optional().nullable(),
    house_no: z.string().trim().min(1, "Numéro de voie invalide").optional().nullable(),
    postcode: z.string().trim().regex(/^\d{5}$/, "Le code postal doit contenir 5 chiffres").optional().nullable(),
    country: z.string().trim().min(1).optional().default("France"),
    salary: z
      .union([
        z.coerce.number({ error: "Salaire invalide" }).min(0).max(1_000_000),
        z.null(),
      ])
      .optional(),
    date_of_birth: isoDate("Date de naissance")
      .refine((value) => new Date(value) <= new Date(), "La date de naissance ne peut pas être dans le futur")
      .optional()
      .nullable(),
    employment_date: isoDate("Date d'embauche").optional().nullable(),
    employment_end_date: isoDate("Date de fin d'emploi").optional().nullable(),
    national_id: z.string().trim().min(1).optional().nullable(),
    status: z.enum(statuses).optional(),
    social_security_number: nir.optional().nullable(),
  })
  .strict();

function refineEmploymentDates(
  data: {
    role?: string;
    roles?: readonly string[];
    employment_date?: string | null;
    employment_end_date?: string | null;
  },
  ctx: z.RefinementCtx,
) {
  if (data.role && data.roles && !data.roles.includes(data.role)) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["roles"],
      message: "Le rôle principal doit aussi figurer dans les rôles attribués",
    });
  }
  if (data.employment_date && data.employment_end_date) {
    const start = new Date(data.employment_date);
    const end = new Date(data.employment_end_date);
    if (end <= start) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["employment_end_date"],
        message: "La date de fin d’emploi doit être postérieure à la date d’embauche",
      });
    }
  }
}

const userCreateBody = userCoreObject
  .extend({
    // Provisioning and activation are intentionally separate security events.
    // A newly provisioned account cannot authenticate before accepting an
    // administrator-issued invitation.
    status: z.literal("Inactive").default("Inactive"),
    avatar_key: z.enum(AVATAR_KEYS).optional(),
    work_profile: workProfileSchema.optional(),
    test_superadmin: z.literal(true).optional(),
  })
  .superRefine(refineEmploymentDates);

// Zod 4 applies object defaults even after partial(); a PATCH must only carry
// fields sent by the caller, so the create-only country default is removed here.
const userPatchBody = userCoreObject
  .extend({ country: z.string().trim().min(1).optional() })
  .partial()
  .superRefine(refineEmploymentDates);

export const adminCreateUserSchema = z.object({
  headers: z.object({ idempotencyKey: provisioningIdempotencyKeySchema }),
  body: userCreateBody,
});
export type AdminCreateUserDTO = z.infer<typeof adminCreateUserSchema>;

export const adminUpdateUserSchema = z
  .object({
    params: z.object({ id: userIdParam }),
    body: userPatchBody,
  })
  .superRefine((data, ctx) => {
    if (Object.keys(data.body ?? {}).length === 0) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: "No fields to update" });
    }
  });
export type AdminUpdateUserDTO = z.infer<typeof adminUpdateUserSchema>;

export const adminCreateInvitationSchema = z.object({
  headers: z.object({ idempotencyKey: provisioningIdempotencyKeySchema }),
  params: z.object({ id: userIdParam }),
  body: z.object({}).strict().default({}),
});
export type AdminCreateInvitationDTO = z.infer<typeof adminCreateInvitationSchema>;

export const adminCreatePasswordResetSchema = z.object({
  headers: z.object({ idempotencyKey: provisioningIdempotencyKeySchema }),
  params: z.object({ id: userIdParam }),
  body: z.object({}).strict().default({}),
});

export const adminRecoverAccountSchema = z.object({
  headers: z.object({ idempotencyKey: provisioningIdempotencyKeySchema }),
  params: z.object({ id: userIdParam.refine(value => Number.isSafeInteger(Number(value)) && Number(value) > 0 && Number(value) <= 2_147_483_647, "ID utilisateur invalide") }),
  body: z.object({
    reason: z.string().trim().min(20, "Décrivez le motif en au moins 20 caractères.").max(500),
    identity_confirmed: z.literal(true),
  }).strict(),
});

export const resetPasswordByAdminSchema = z.object({
  params: z.object({ id: userIdParam }),
  body: z.object({
    token: z.string().min(10, "Token invalide."),
    newPassword: adminNewPasswordSchema,
  }),
});
export type ResetPasswordByAdminDTO = z.infer<typeof resetPasswordByAdminSchema>;

const stockLocationId = z
  .union([
    z.string().trim().max(16).regex(/^\d+$/, "Identifiant de stock invalide"),
    z.number().int().positive("Identifiant de stock invalide"),
  ])
  .refine(value => Number.isSafeInteger(Number(value)) && Number(value) > 0, "Identifiant de stock invalide")
  .transform(value => String(Number(value)));

export const adminErpSettingKeySchema = z.object({
  params: z.object({ key: z.literal("stock.default_shipping_location") }).strict(),
});

export const adminUpsertErpSettingSchema = adminErpSettingKeySchema.extend({
  body: z
    .object({
      value_json: z
        .object({
          magasin_id: z.union([z.string().trim().uuid().toLowerCase(), stockLocationId]),
          emplacement_id: stockLocationId,
        })
        .strict(),
      value_text: z.null().optional().default(null),
      expected_updated_at: z.string().min(1).max(64).nullable().optional(),
    })
    .strict(),
});
export type AdminUpsertErpSettingDTO = z.infer<typeof adminUpsertErpSettingSchema>;

export const adminBooleanErpSettingSchema=z.object({
  body:z.object({value_json:z.object({enabled:z.boolean()}).strict(),value_text:z.null().optional()}).strict(),
});
