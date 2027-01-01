import { z } from "zod";
import pool from "../../../config/database";
import { HttpError } from "../../../utils/httpError";
import { repoInsertAuditLog } from "../../audit-logs/repository/audit-logs.repository";
import { bumpRealtimeAuthorizationEpoch } from "../../../shared/realtime/realtime-control-plane";
import { findAuthenticatedAccountState } from "../../auth/repository/auth.repository";
import { sharedDirectoryClient } from "../../../shared-directory/site-runtime";
import { SENSITIVE_CAPABILITIES, capabilityLabels, isSensitiveCapability, type SensitiveCapability } from "../domain/sensitive-capabilities";
import { retiredAccountPredicate } from "../../auth/domain/account-retirement";
import { withTransaction } from "../repository/access-control.repository";
import type { AccessAuditContext } from "../types/access-control.types";

/** Read-only comparison. Never feed roles back into effective rights. */
async function roleComparison(userId: number) {
  const { rows } = await pool.query<{ username: string; granted: string[] }>(
    `WITH roles AS (
       SELECT id AS user_id,role AS name FROM public.users
       UNION SELECT user_id,role_key FROM public.user_role_assignments
     )
     SELECT CASE WHEN u.directory_profile_id IS NOT NULL THEN coalesce(nullif(u.directory_username,''),u.username)
              ELSE u.username END AS username,
            ARRAY(SELECT s.capability FROM public.app_user_sensitive_capabilities s
                    WHERE s.user_id=u.id AND s.granted ORDER BY s.capability) AS granted
       FROM public.users u
      WHERE u.id<>$1 AND u.status='Active' AND NOT COALESCE(u.is_superadmin,false)
        AND ${retiredAccountPredicate("u")}
        AND EXISTS (SELECT 1 FROM roles a JOIN roles b USING(name)
                     WHERE a.user_id=$1 AND b.user_id=u.id AND btrim(a.name)<>'')
      ORDER BY username,u.id`,
    [userId],
  );
  return rows.map(({ username, granted }) => ({ username, granted: granted.filter(isSensitiveCapability) }));
}

export const sensitiveCapabilityMutationSchema = z.object({
  params: z.object({ userId: z.coerce.number().int().positive(), capability: z.enum(SENSITIVE_CAPABILITIES) }),
  body: z.object({ granted: z.boolean(), expected_version: z.number().int().nonnegative().safe() }).strict(),
});
type GrantRow = { capability: SensitiveCapability; granted: boolean; version: string };
const directoryTargetAssuranceSchema = z.object({
  profile: z.object({ status: z.string(), mfa_reenrollment_required: z.boolean() }),
  mfa_factor_id: z.string().guid().nullable(),
}).passthrough();
const directoryAdminAssuranceSchema = z.object({
  profile: z.object({ status: z.string(), is_superadmin: z.boolean(), mfa_reenrollment_required: z.boolean() }),
  mfa_factor_id: z.string().guid().nullable(),
}).passthrough();

async function assertSensitiveGrantActorAssured(directoryProfileId?: string | null) {
  const directory = sharedDirectoryClient();
  if (!directory) return;
  if (!directoryProfileId) throw new HttpError(403, "FORBIDDEN", "Accès interdit.");
  let source: z.infer<typeof directoryAdminAssuranceSchema>;
  try {
    source = directoryAdminAssuranceSchema.parse(await directory.call("validate-actor", { profile_id: directoryProfileId }));
  } catch (error) {
    const status = (error as { status?: number }).status;
    if (status === 401 || status === 403 || status === 404) {
      throw new HttpError(403, "FORBIDDEN", "Accès interdit.");
    }
    throw error;
  }
  if (source.profile.status !== "Active" || !source.profile.is_superadmin || source.profile.mfa_reenrollment_required || !source.mfa_factor_id) {
    throw new HttpError(403, "FORBIDDEN", "Accès interdit.");
  }
}

async function assertSensitiveGrantTargetAssured(userId: number, directoryProfileId?: string | null) {
  const directory = sharedDirectoryClient();
  if (directory) {
    if (!directoryProfileId) {
      throw new HttpError(409, "SENSITIVE_ACCESS_CANONICAL_PROFILE_REQUIRED", "Le compte doit d'abord être associé à l'annuaire avant cette habilitation.");
    }
    let source: z.infer<typeof directoryTargetAssuranceSchema>;
    try {
      source = directoryTargetAssuranceSchema.parse(await directory.call("validate-actor", { profile_id: directoryProfileId }));
    } catch (error) {
      const status = (error as { status?: number }).status;
      if (status === 401 || status === 403 || status === 404) {
        throw new HttpError(409, "SENSITIVE_ACCESS_MFA_REQUIRED", "Le compte doit être actif et avoir activé sa double authentification avant cette habilitation.");
      }
      throw error;
    }
    if (source.profile.status !== "Active" || source.profile.mfa_reenrollment_required || !source.mfa_factor_id) {
      throw new HttpError(409, "SENSITIVE_ACCESS_MFA_REQUIRED", "Le compte doit être actif et avoir activé sa double authentification avant cette habilitation.");
    }
    return;
  }
  const targetState = await findAuthenticatedAccountState(userId);
  if (!targetState || targetState.status !== "Active" || !targetState.mfa_factor_id) {
    throw new HttpError(409, "SENSITIVE_ACCESS_MFA_REQUIRED", "Le compte doit être actif et avoir activé sa double authentification avant cette habilitation.");
  }
}
export async function getSensitiveCapabilityOverview(userId: number) {
  const account = (await pool.query<{ status: string; is_superadmin: boolean }>(
    "SELECT status, COALESCE(is_superadmin, false) AS is_superadmin FROM public.users WHERE id=$1", [userId],
  )).rows[0];
  if (!account) throw new HttpError(404, "USER_NOT_FOUND", "Compte introuvable.");
  const grants = (await pool.query<GrantRow>(
    "SELECT capability, granted, version::text AS version FROM public.app_user_sensitive_capabilities WHERE user_id=$1", [userId],
  )).rows;
  return { user_id: userId, active: account.status === "Active", is_superadmin: account.is_superadmin,
    role_peers: account.is_superadmin ? [] : await roleComparison(userId),
    capabilities: SENSITIVE_CAPABILITIES.map(capability => {
      const row = grants.find(entry => entry.capability === capability);
      return { capability, label: capabilityLabels[capability] ?? capability, granted: account.is_superadmin || row?.granted === true, version: row ? Number(row.version) : 0 };
    }) };
}
export async function setSensitiveCapability(input: z.infer<typeof sensitiveCapabilityMutationSchema>, audit: AccessAuditContext) {
  const { userId, capability } = input.params;
  // Local MFA is authoritative only when the shared directory is disabled. With
  // a directory, the locked recheck below uses the canonical profile id.
  if (input.body.granted && !sharedDirectoryClient()) await assertSensitiveGrantTargetAssured(userId);
  await withTransaction(async tx => {
    const actor = (await tx.query<{ is_superadmin: boolean; status: string; directory_profile_id: string | null }>(
      "SELECT status, COALESCE(is_superadmin, false) AS is_superadmin, directory_profile_id FROM public.users WHERE id=$1 FOR SHARE", [audit.user_id],
    )).rows[0];
    if (!actor?.is_superadmin || actor.status !== "Active") throw new HttpError(403, "FORBIDDEN", "Accès interdit.");
    const target = (await tx.query<{ is_superadmin: boolean; status: string; directory_profile_id: string | null }>(
      "SELECT status, COALESCE(is_superadmin, false) AS is_superadmin, directory_profile_id FROM public.users WHERE id=$1 FOR UPDATE", [userId],
    )).rows[0];
    if (!target) throw new HttpError(404, "USER_NOT_FOUND", "Compte introuvable.");
    if (target.is_superadmin) throw new HttpError(409, "SUPERADMIN_CAPABILITIES_PROTECTED", "Les droits du compte de récupération ne se modifient pas dans cette matrice.");
    if (input.body.granted && target.status !== "Active") throw new HttpError(409, "ACCOUNT_INACTIVE", "Le compte doit être actif.");
    // Direct authority read only: projecting here could deadlock on the locked local account rows.
    await assertSensitiveGrantActorAssured(actor.directory_profile_id);
    // Recheck after the target row lock: a factor may have been revoked after the preflight.
    if (input.body.granted) await assertSensitiveGrantTargetAssured(userId, target.directory_profile_id);
    const current = (await tx.query<GrantRow>(
      "SELECT capability, granted, version::text AS version FROM public.app_user_sensitive_capabilities WHERE user_id=$1 AND capability=$2 FOR UPDATE", [userId, capability],
    )).rows[0];
    if (current?.granted === input.body.granted) return;
    if (Number(current?.version ?? 0) !== input.body.expected_version) throw new HttpError(409, "SENSITIVE_ACCESS_VERSION_CONFLICT", "Les droits ont changé. Actualisez avant de réessayer.");
    await tx.query(
      `INSERT INTO public.app_user_sensitive_capabilities(user_id,capability,granted,updated_by)
       VALUES($1,$2,$3,$4) ON CONFLICT(user_id,capability) DO UPDATE SET
       granted=EXCLUDED.granted,version=app_user_sensitive_capabilities.version+1,updated_at=now(),updated_by=EXCLUDED.updated_by`,
      [userId, capability, input.body.granted, audit.user_id],
    );
    await bumpRealtimeAuthorizationEpoch(tx);
    await repoInsertAuditLog({ user_id: audit.user_id, tx, ip: audit.ip, user_agent: audit.user_agent,
      device_type: audit.device_type, os: audit.os, browser: audit.browser,
      body: { event_type: "ACTION", action: "SENSITIVE_CAPABILITY_CHANGED", page_key: "administration-acces",
        entity_type: "account_capability", entity_id: String(userId), path: audit.path,
        details: { capability, granted: input.body.granted }, client_session_id: audit.client_session_id } });
  });
  return getSensitiveCapabilityOverview(userId);
}
