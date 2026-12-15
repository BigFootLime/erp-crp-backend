import type { PoolClient } from "pg";
import pool from "../../../config/database";
import { HttpError } from "../../../utils/httpError";
import { lockDemandSite } from "../repository/demand-ingest.repository";

type Scope = { revisionId: string; clientId: string };

// The same criteria are applied on selection and on binding. No price,
// payment detail or document is returned by this internal ADV endpoint.
async function candidates(tx: Pick<PoolClient, "query">, input: Scope, root?: string) {
  return (await tx.query<{
    promise_root_id: string; order_number: string; customer_reference: string | null;
    article: string; unit: string; bound: boolean; matching_reference: boolean;
    parts: Array<{ date: string; quantity: string }>;
  }>(`
    SELECT r.id::text AS promise_root_id,c.numero AS order_number,c.code_client AS customer_reference,
      l.designation AS article,l.unite AS unit,scope.promise_root_id IS NOT NULL AS bound,
      COALESCE(c.code_client=d.external_order_key,false) AS matching_reference, open.parts
    FROM public.demand_pilot_revisions d
    JOIN public.commande_ligne l ON l.article_id=d.article_id AND upper(trim(l.unite))=upper(trim(d.unit))
    JOIN public.commande_client c ON c.id=l.commande_id AND c.client_id=d.client_id
    JOIN public.delivery_promise_roots r ON r.line_id=l.id AND r.commande_id=c.id
    LEFT JOIN public.demand_pilot_firm_binding_scopes scope ON scope.client_id=d.client_id
      AND scope.external_site=d.external_site AND scope.external_order_key=d.external_order_key
      AND scope.external_line_key=d.external_line_key AND scope.external_schedule_key=d.external_schedule_key
    CROSS JOIN LATERAL (
      SELECT jsonb_agg(jsonb_build_object('date',p.due_date::text,'quantity',(p.quantity-shipped.qty)::text)
        ORDER BY p.due_date,p.id) AS parts
      FROM public.delivery_promise_parts p
      CROSS JOIN LATERAL (SELECT COALESCE(sum(s.quantity),0) AS qty
        FROM public.delivery_promise_shipments s WHERE s.part_id=p.id) shipped
      WHERE p.root_id=r.id AND p.retired_at IS NULL AND p.quantity>shipped.qty
    ) open
    WHERE d.id=$1::uuid AND d.client_id=$2 AND d.kind='FIRM'
      AND d.diff_type<>'REMOVED' AND d.status IN ('PENDING','REVIEW')
      AND c.order_type<>'INTERNE'
      AND coalesce((SELECT ch.nouveau_statut::text FROM public.commande_historique ch
        WHERE ch.commande_id=c.id ORDER BY ch.date_action DESC,ch.id DESC LIMIT 1),'')
        NOT IN ('ANNULE','ARCHIVE','ANNULEE','CANCELLED')
      AND ($3::uuid IS NULL OR r.id=$3::uuid)
      AND open.parts IS NOT NULL
      AND NOT EXISTS(SELECT 1 FROM public.demand_pilot_revisions newer WHERE newer.client_id=d.client_id
        AND newer.external_site=d.external_site AND newer.external_order_key=d.external_order_key
        AND newer.external_line_key=d.external_line_key AND newer.external_schedule_key=d.external_schedule_key
        AND newer.revision_no>d.revision_no)
      AND (scope.promise_root_id IS NULL OR (scope.promise_root_id=r.id AND scope.article_id=d.article_id
        AND scope.contract_id IS NOT DISTINCT FROM d.contract_id AND scope.contract_line_id IS NOT DISTINCT FROM d.contract_line_id))
      AND NOT EXISTS(SELECT 1 FROM public.demand_pilot_firm_binding_scopes other
        WHERE other.promise_root_id=r.id AND scope.promise_root_id IS NULL)
      AND (d.contract_line_id IS NULL OR EXISTS (SELECT 1 FROM public.client_contract_call_lines call
        WHERE call.commande_ligne_id=l.id AND call.contract_line_id=d.contract_line_id AND call.contract_id=d.contract_id))
    ORDER BY bound DESC,matching_reference DESC,c.id DESC,l.id,r.id LIMIT 100
    ${root ? "FOR UPDATE OF r FOR SHARE OF l,c" : ""}
  `, [input.revisionId,input.clientId,root ?? null])).rows;
}

export async function listFirmPromises(input: Scope) {
  return { items: await candidates(pool,input) };
}

/** The scope is append-only. Serialise authors by demand site, then lock the
 * revision and chosen live promise. Never ask for UPDATE on immutable evidence. */
export async function bindFirmDemand(input: Scope & { promiseRootId: string; actorId: number }) {
  const tx = await pool.connect();
  try {
    await tx.query("BEGIN");
    const site = (await tx.query<{external_site: string}>(
      "SELECT external_site FROM public.demand_pilot_revisions WHERE id=$1::uuid AND client_id=$2",
      [input.revisionId,input.clientId],
    )).rows[0];
    if (!site) throw new HttpError(404,"DEMAND_PILOT_NOT_FOUND","Demande introuvable.");
    await lockDemandSite(tx,input.clientId,site.external_site);
    const demand = (await tx.query<{
      external_site:string; external_order_key:string; external_line_key:string; external_schedule_key:string;
      article_id:string; contract_id:string|null; contract_line_id:string|null; kind:string; status:string;
    }>(`SELECT kind,status,article_id::text,contract_id::text,contract_line_id::text,
        external_site,external_order_key,external_line_key,external_schedule_key
        FROM public.demand_pilot_revisions WHERE id=$1::uuid AND client_id=$2 FOR UPDATE`,
      [input.revisionId, input.clientId])).rows[0];
    if (!demand || demand.kind!=="FIRM" || !["PENDING","REVIEW"].includes(demand.status) || !demand.article_id) {
      throw new HttpError(409,"DEMAND_PILOT_FIRM_BINDING_STATE","Rattachez une demande ferme en attente, avec un article identifié.");
    }
    const identity = [input.clientId,demand.external_site,demand.external_order_key,demand.external_line_key,demand.external_schedule_key];
    const inherited = (await tx.query<{
      promise_root_id:string; article_id:string; contract_id:string|null; contract_line_id:string|null
    }>(`SELECT promise_root_id::text,article_id::text,contract_id::text,contract_line_id::text
      FROM public.demand_pilot_firm_binding_scopes WHERE client_id=$1 AND external_site=$2 AND
      external_order_key=$3 AND external_line_key=$4 AND external_schedule_key=$5`,identity)).rows[0];
    if (inherited && (inherited.promise_root_id!==input.promiseRootId || inherited.article_id!==demand.article_id ||
      inherited.contract_id!==demand.contract_id || inherited.contract_line_id!==demand.contract_line_id)) {
      throw new HttpError(409,"DEMAND_PILOT_FIRM_BINDING_REVIEW","Un rattachement existe déjà. Vérifiez la promesse et le périmètre commercial.");
    }
    const target = (await candidates(tx,input,input.promiseRootId))[0];
    if (!target) throw new HttpError(422,"DEMAND_PILOT_FIRM_BINDING_SCOPE",
      "La promesse est indisponible ou ne correspond plus à la demande en cours. Actualisez les choix.");
    // A concurrent preparation may already have created a draft. Only its own
    // order can subsequently be bound to the same customer schedule.
    const conflict = await tx.query(
      `SELECT 1 FROM public.demand_pilot_firm_drafts draft
       JOIN public.demand_pilot_firm_draft_lines dl ON dl.draft_id=draft.id
       JOIN public.demand_pilot_revisions revision ON revision.id=dl.revision_id
       JOIN public.delivery_promise_roots target ON target.id=$6::uuid
       WHERE draft.client_id=$1 AND draft.external_site=$2 AND draft.external_order_key=$3
         AND revision.external_line_key=$4 AND revision.external_schedule_key=$5
         AND draft.commande_id<>target.commande_id LIMIT 1`,
      [...identity,input.promiseRootId],
    );
    if (conflict.rowCount) throw new HttpError(409, "DEMAND_EXISTING_ORDER_REVIEW",
      "Cette échéance a déjà généré une commande. Vérifiez le dossier existant avant tout autre rattachement.");
    if (!inherited) {
      await tx.query(`INSERT INTO public.demand_pilot_firm_binding_scopes(client_id,external_site,external_order_key,
        external_line_key,external_schedule_key,promise_root_id,article_id,contract_id,contract_line_id,created_by_user_id)
        VALUES($1,$2,$3,$4,$5,$6::uuid,$7::uuid,$8::uuid,$9::uuid,$10)`,
        [...identity,input.promiseRootId,demand.article_id,demand.contract_id,demand.contract_line_id,input.actorId]);
    }
    await tx.query(`INSERT INTO public.demand_pilot_firm_bindings(revision_id,promise_root_id,bound_by_user_id)
      VALUES($1::uuid,$2::uuid,$3) ON CONFLICT(revision_id) DO NOTHING`,[input.revisionId,input.promiseRootId,input.actorId]);
    const proof = await tx.query("SELECT 1 FROM public.demand_pilot_firm_bindings WHERE revision_id=$1::uuid AND promise_root_id=$2::uuid",
      [input.revisionId,input.promiseRootId]);
    if (!proof.rowCount) throw new HttpError(409,"DEMAND_PILOT_FIRM_BINDING_REVIEW","Cette demande est déjà rattachée à une autre promesse.");
    await tx.query("COMMIT");
    return {revision_id:input.revisionId,promise_root_id:input.promiseRootId};
  } catch (error) {
    await tx.query("ROLLBACK");
    if (typeof error==="object" && error!==null && "code" in error && error.code==="23505") {
      throw new HttpError(409,"DEMAND_PILOT_FIRM_BINDING_REVIEW","Cette promesse est déjà affectée. Actualisez les choix.");
    }
    throw error;
  } finally { tx.release(); }
}
