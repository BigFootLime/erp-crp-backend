import type { Request } from "express"
import pool from "../../../config/database"
import { requestHasElevatedAccountModuleAccess } from "../../access-control/context/account-module-access.context"
import { resolveAccessProfile } from "../../access-control/services/access-control.service"
import { roleHasCommandeFournisseurCapability } from "../../commande-fournisseur/domain/commande-fournisseur-rbac"
import { roleHasOfCapability } from "../../production/domain/of-rbac"
import { roleHasPlanningCapability } from "../domain/planning-rbac"

export async function industrialDecisionAccess(req: Request) {
  const role = req.user?.role
  const profile = req.user?.id ? await resolveAccessProfile(req.user.id) : null
  const permitted = (key: string) => Boolean(profile && (profile.is_superadmin ||
    profile.modules.some(module => module.module_key === key && module.allowed)))
  const supervise = Boolean(profile && (requestHasElevatedAccountModuleAccess(req) ||
    roleHasPlanningCapability(role, "supervise_execution")))
  const readOf = permitted("production") && roleHasOfCapability(role, "read")
  const readBuy = permitted("commandes-fournisseurs") && roleHasCommandeFournisseurCapability(role, "read")
  return {
    readOf, readBuy, supervise,
    make: supervise && readOf && roleHasOfCapability(role, "generate"),
    buy: supervise && readBuy && roleHasCommandeFournisseurCapability(role, "create"),
    suppliers: permitted("fournisseurs"),
  }
}

export type DecisionAccess = Awaited<ReturnType<typeof industrialDecisionAccess>>

// Le tableau ne renvoie jamais le contenu complet de l'ordre, les tarifs,
// l'identité de l'auteur ni une clé de rejeu. Seule la cible encore lisible
// donne lieu à un lien. Le statut reste visible pour empêcher une double décision.
export async function readIndustrialDecisions(runId: string, access: DecisionAccess, kinds: readonly string[] = []) {
  const result = await pool.query(`
    SELECT e.proposal_index, e.status,
      CASE WHEN e.status='REVIEW' AND $4::boolean AND (
        ($2::boolean AND $3::boolean)
        OR ($2::boolean AND COALESCE(e.target_type, ($5::text[])[e.proposal_index+1]) IN ('MAKE','OF'))
        OR ($3::boolean AND COALESCE(e.target_type, ($5::text[])[e.proposal_index+1]) IN ('BUY','SUBCONTRACT','COMMANDE_FOURNISSEUR'))
      ) THEN e.reason END AS reason,
      CASE WHEN fab.id IS NOT NULL OR po.id IS NOT NULL THEN e.target_type END AS target_type,
      COALESCE(fab.id::text, po.id::text) AS target_id,
      COALESCE(fab.numero, po.code) AS code,
      COALESCE(fab.statut::text, po.statut) AS target_status
    FROM (
      SELECT receipt.proposal_index, receipt.status, receipt.reason,
        CASE WHEN receipt.status='REVIEW' THEN receipt.result#>>'{covered_by,target_type}' ELSE receipt.target_type END AS target_type,
        CASE WHEN receipt.status='REVIEW' THEN receipt.result#>>'{covered_by,target_id}' ELSE receipt.target_id END AS target_id
      FROM public.industrial_proposal_executions receipt WHERE receipt.run_id=$1::uuid
    ) e
    LEFT JOIN public.ordres_fabrication fab ON $2::boolean AND e.target_type='OF'
      AND fab.id=CASE WHEN e.target_id ~ '^[1-9][0-9]{0,17}$' THEN e.target_id::bigint END
    LEFT JOIN public.commande_fournisseur po ON $3::boolean AND e.target_type='COMMANDE_FOURNISSEUR'
      AND po.id=CASE WHEN e.target_id ~* '^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$' THEN e.target_id::uuid END
    ORDER BY e.proposal_index`,
    [runId, access.readOf, access.readBuy, access.supervise, kinds])
  return result.rows
}
