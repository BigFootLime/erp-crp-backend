import pool from "../../../config/database";
import { HttpError } from "../../../utils/httpError";
import { repoInsertPortalAudit } from "./client-portal.repository";
import type { ClientPortalRequestMeta } from "../types/client-portal.types";

export async function changeDemandSite(input: {
  accountId: string;
  site: string;
  expectedClientId?: string;
  revoke: boolean;
  actorId: number;
  meta: ClientPortalRequestMeta;
}) {
  const tx = await pool.connect();
  try {
    await tx.query("BEGIN");
    const account = (
      await tx.query<{ client_id: string; status: string }>(
        "SELECT client_id, status FROM public.client_portal_accounts WHERE id=$1 FOR UPDATE",
        [input.accountId],
      )
    ).rows[0];
    if (!account)
      throw new HttpError(
        404,
        "CLIENT_PORTAL_ACCOUNT_NOT_FOUND",
        "Compte portail introuvable.",
      );
    if (input.expectedClientId !== undefined && account.client_id !== input.expectedClientId)
      throw new HttpError(409, "CLIENT_PORTAL_SITE_ACCOUNT_CHANGED",
        "Le contact ne correspond plus à cette société. Actualisez la liste des contacts.");
    if (!input.revoke && !["ACTIVE", "INVITED"].includes(account.status))
      throw new HttpError(409, "CLIENT_PORTAL_SITE_ACCOUNT_INACTIVE",
        "Ce compte ne peut plus recevoir d’accès. Choisissez un contact actif.");
    const changed = input.revoke
      ? await tx.query(
          "DELETE FROM public.client_portal_demand_sites WHERE portal_account_id=$1 AND external_site=$2",
          [input.accountId, input.site],
        )
      : await tx.query(
          "INSERT INTO public.client_portal_demand_sites(portal_account_id,external_site,created_by_user_id) VALUES($1,$2,$3) ON CONFLICT DO NOTHING",
          [input.accountId, input.site, input.actorId],
        );
    if (changed.rowCount)
      await repoInsertPortalAudit(tx, {
        actor: { kind: "ERP_USER", id: input.actorId },
        action: input.revoke
          ? "CLIENT_PORTAL_DEMAND_SITE_REVOKED"
          : "CLIENT_PORTAL_DEMAND_SITE_GRANTED",
        entityType: "client_portal_accounts",
        entityId: input.accountId,
        clientId: account.client_id,
        meta: input.meta,
        details: { external_site: input.site },
      });
    await tx.query("COMMIT");
    return {
      account_id: input.accountId,
      external_site: input.site,
      allowed: !input.revoke,
      changed: !!changed.rowCount,
    };
  } catch (e) {
    await tx.query("ROLLBACK").catch(() => undefined);
    throw e;
  } finally {
    tx.release();
  }
}
