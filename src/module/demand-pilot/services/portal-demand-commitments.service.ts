import pool from "../../../config/database";
import type { ClientPortalIdentity } from "../../client-portal/types/client-portal.types";
import type { DemandRow } from "../types/demand-pilot.types";

type Identity = Pick<ClientPortalIdentity, "accountId" | "clientId">;
type Demand = Pick<DemandRow, "id" | "kind" | "status" | "accepted_need_date">;
type Proof = { revision_id: string; agreed_date: string | null };
type CommitmentStatus = "AR_ENGAGE" | "PROMESSE_FRACTIONNEE" | "ENGAGEMENT_NON_DISPONIBLE";
export type PortalCommitment = { commitment_status?: CommitmentStatus; accepted_need_date: string | null };

const firm = (row: Demand) => row.kind === "FIRM" && row.status === "MATERIALIZED";

// A decision date is not a delivery commitment. The site of the demand AND the
// delivery address of the order must be authorized for the current account.
// Restrict the projection to the current page; no customer-facing IDs beyond the
// already visible revision, no internal dates, prices or scheduling evidence.
const proofSql = `
  WITH open_parts AS (
    SELECT d.id AS revision_id, part.id, part.due_date
    FROM public.demand_pilot_revisions d
    JOIN public.client_portal_accounts account ON account.id=$2::uuid
      AND account.client_id=d.client_id AND account.status='ACTIVE'
    JOIN public.client_portal_demand_sites access
      ON access.portal_account_id=account.id AND access.external_site=d.external_site
    JOIN public.demand_pilot_imports deposit ON deposit.id=d.import_id
      AND deposit.client_id=d.client_id AND deposit.external_site=d.external_site
    JOIN public.demand_pilot_firm_binding_scopes b
      ON b.client_id=d.client_id AND b.external_site=d.external_site
      AND b.external_order_key=d.external_order_key AND b.external_line_key=d.external_line_key
      AND b.external_schedule_key=d.external_schedule_key AND b.article_id=d.article_id
      AND b.contract_id IS NOT DISTINCT FROM d.contract_id
      AND b.contract_line_id IS NOT DISTINCT FROM d.contract_line_id
    JOIN public.delivery_promise_roots root ON root.id=b.promise_root_id
    JOIN public.commande_client c ON c.id=root.commande_id AND c.client_id=d.client_id
      AND c.order_type<>'INTERNE'
    JOIN public.commande_ligne l ON l.id=root.line_id AND l.commande_id=c.id AND l.article_id=b.article_id
    JOIN public.delivery_promise_site_evidence site ON site.root_id=root.id
      AND site.delivery_address_id=c.destinataire_id
    JOIN public.client_portal_delivery_site_bindings allowed ON allowed.account_id=account.id
      AND allowed.delivery_address_id=site.delivery_address_id
    JOIN public.delivery_promise_parts part ON part.root_id=root.id AND part.retired_at IS NULL
    LEFT JOIN public.delivery_promise_shipments shipment ON shipment.part_id=part.id
    WHERE d.client_id=$1 AND d.id=ANY($3::uuid[])
      AND d.kind='FIRM' AND d.status='MATERIALIZED' AND d.diff_type<>'REMOVED'
      AND (d.materialization_ref IS NULL OR d.materialization_ref='promise:'||root.id::text)
      AND CASE WHEN deposit.carco_review_id IS NULL THEN
          deposit.submitted_by_portal_account_id IS NULL OR deposit.submitted_by_portal_account_id=account.id
        ELSE EXISTS (
          SELECT 1 FROM public.carco_reviews review WHERE review.id=deposit.carco_review_id
            AND review.client_id=d.client_id AND review.external_site=d.external_site
            AND review.received_portal_account_id=account.id
        ) END
      AND COALESCE((SELECT ch.nouveau_statut::text FROM public.commande_historique ch
        WHERE ch.commande_id=c.id ORDER BY ch.date_action DESC,ch.id DESC LIMIT 1),'')
          NOT IN ('ANNULE','ARCHIVE','ANNULEE','CANCELLED')
      AND NOT EXISTS (SELECT 1 FROM public.demand_pilot_revisions newer
        WHERE newer.client_id=d.client_id AND newer.external_site=d.external_site
          AND newer.external_order_key=d.external_order_key AND newer.external_line_key=d.external_line_key
          AND newer.external_schedule_key=d.external_schedule_key AND newer.revision_no>d.revision_no)
    GROUP BY d.id,part.id,part.due_date,part.quantity
    HAVING part.quantity>COALESCE(sum(shipment.quantity),0)
  )
  SELECT revision_id::text,
    CASE WHEN count(DISTINCT due_date)=1 THEN min(due_date)::text END AS agreed_date
  FROM open_parts GROUP BY revision_id`;

/** Absence of a row means no provable open promise. A returned NULL date
 * specifically means multiple remaining dates, as in the CARCO return. */
export async function readPortalCommitments(identity: Identity, demands: readonly Demand[]) {
  const ids = [...new Set(demands.filter(firm).map(row => row.id))];
  const result = new Map<string, PortalCommitment>();
  if (!ids.length) return result;
  const { rows } = await pool.query<Proof>(proofSql, [identity.clientId, identity.accountId, ids]);
  for (const proof of rows) {
    result.set(proof.revision_id, proof.agreed_date === null
      ? { commitment_status: "PROMESSE_FRACTIONNEE", accepted_need_date: null }
      : { commitment_status: "AR_ENGAGE", accepted_need_date: proof.agreed_date });
  }
  return result;
}

export function portalDemandDate(row: Demand, commitments: ReadonlyMap<string, PortalCommitment>): PortalCommitment {
  if (!firm(row)) return { accepted_need_date: row.accepted_need_date };
  return commitments.get(row.id) ?? { commitment_status: "ENGAGEMENT_NON_DISPONIBLE", accepted_need_date: null };
}
