import { z } from "zod";
import { trimString } from "./_helpers";
import { strongPasswordReset } from "./_helpers";
import {
  canonicalizeAuthUsername,
  preserveOpaqueAuthToken,
} from "../domain/auth-identity";
import { MFA_POLICIES } from "../domain/mfa-policy";

export const loginSchema = z.object({
  username: trimString(2, "Nom d'utilisateur requis (min 2 caractères)")
    .transform(canonicalizeAuthUsername),
  password: z
    .string({ error: "Mot de passe requis" })
    .min(1, "Mot de passe requis"),
  database: z.enum(["cerp_prod", "cerp_test"]).optional(),
}).strict();

export type LoginDTO = z.infer<typeof loginSchema>;

export const tabletPinLoginSchema=z.object({username:trimString(2,"Nom d'utilisateur requis").transform(canonicalizeAuthUsername).optional(),deviceId:z.string().guid(),deviceSecret:z.string().regex(/^[a-f0-9]{64}$/),pin:z.string().regex(/^\d{4}$/)}).strict();
export const tabletPinSetSchema=z.object({pin:z.string().regex(/^\d{4}$/)}).strict();
export const tabletPinDeviceSchema=z.object({device_id:z.string().guid()}).strict();
export const tabletPinDeviceNameSchema=z.object({name:z.string().trim().min(1).max(80)}).strict();
export const tabletPinPairSchema=z.object({pairingCode:z.string().regex(/^[a-f0-9]{32}$/)}).strict();
export const tabletQrTokenSchema = z.string().regex(
  /^v1\.[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\.[0-9]{10}\.[a-f0-9]{64}\.[A-Za-z0-9_-]{43}$/,
);
export const tabletQrStatusSchema = z.object({
  approvalToken: tabletQrTokenSchema,
  deviceSecret: z.string().regex(/^[a-f0-9]{64}$/),
}).strict();
export const tabletQrApproveSchema = tabletPinDeviceNameSchema.extend({
  approvalToken: tabletQrTokenSchema,
}).strict();

export const forgotPasswordSchema = z
  .object({
    usernameOrEmail: z.string({ error: "Email ou username requis" }).trim().min(1).max(254),
  })
  .strict();

export type ForgotPasswordDTO = z.infer<typeof forgotPasswordSchema>;

export const resetPasswordSchema = z
  .object({
    token: z
      .string({ error: "Token requis" })
      .min(1, "Token requis")
      .max(256, "Token invalide")
      .transform(preserveOpaqueAuthToken),
    newPassword: strongPasswordReset,
  })
  .strict();

export type ResetPasswordDTO = z.infer<typeof resetPasswordSchema>;

export const activateAccountSchema = z
  .object({
    token: z
      .string({ error: "Invitation requise" })
      .min(1, "Invitation requise")
      .max(2048, "Invitation invalide")
      .transform(preserveOpaqueAuthToken),
    newPassword: strongPasswordReset,
  })
  .strict();

export type ActivateAccountDTO = z.infer<typeof activateAccountSchema>;

const mfaCode = z
  .string({ error: "Code MFA requis" })
  .trim()
  .min(6, "Code MFA invalide")
  .max(32, "Code MFA invalide");

export const verifyMfaChallengeSchema = z.object({
  challenge_token: z.string().trim().min(32).max(256),
  code: mfaCode,
}).strict();

export const stepUpMfaSchema = z.object({ code: mfaCode }).strict();

export const manageMfaSchema = z.object({
  current_password: z.string().min(1, "Mot de passe requis").max(512),
  code: mfaCode,
  device_label: z.string().trim().min(1).max(80).optional(),
}).strict();

export const enrollMfaSchema = z.object({
  current_password: z.string().min(1, "Mot de passe requis").max(512),
  device_label: z.string().trim().min(1).max(80).optional(),
}).strict();

export const updateMfaPolicySchema = z.object({
  policy: z.enum(MFA_POLICIES),
  current_password: z.string().min(1, "Mot de passe requis").max(512),
  code: mfaCode,
}).strict();
