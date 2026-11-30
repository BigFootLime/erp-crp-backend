import type { PoolClient } from "pg";
import { arPromiseSchedule, AR_REVISION_WORKFLOW_STATUSES, type ArPromiseRevisionProof } from "../domain/commande-ar-revision";
import { normalizeCommandeArContentSnapshot, sha256Canonical } from "../domain/commande-ar-fingerprint";
import { normalizeCommandeWorkflowStatus } from "../workflow/commande-client-workflow.definition";
import { authorizationRole } from "../../auth/domain/roles";
import { canActOnCommandeWorkflowCheckpoint } from "../domain/commande-client-rbac";
import { repoCreateAppNotifications } from "../../notifications/repository/notifications.repository";
import { enqueueAppNotificationCreated, enqueueEntityChanged } from "../../../shared/realtime/realtime-outbox.service";

type Db = Pick<PoolClient, "query">;

/** Used by both the PDF renderer input and the review of an outstanding revision. */
export const AR_PROMISE_SCHEDULE_SQL = `CASE WHEN EXISTS(
    SELECT 1 FROM public.delivery_promise_events ev JOIN public.delivery_promise_roots root ON root.id=ev.root_id
    WHERE root.line_id=cl.id
  ) THEN (
    SELECT jsonb_agg(jsonb_build_object('quantity',q.quantity::text,'due_date',q.due_date::text) ORDER BY q.due_date)
    FROM (SELECT due_date,sum(quantity) AS quantity FROM (
      SELECT p.due_date,p.quantity FROM public.delivery_promise_roots root JOIN public.delivery_promise_parts p ON p.root_id=root.id
       WHERE root.line_id=cl.id AND p.retired_at IS NULL
      UNION ALL SELECT sh.due_date_at_shipment,sh.quantity FROM public.delivery_promise_roots root JOIN public.delivery_promise_parts p ON p.root_id=root.id
       JOIN public.delivery_promise_shipments sh ON sh.part_id=p.id WHERE root.line_id=cl.id AND p.retired_at IS NOT NULL
    ) promised GROUP BY due_date) q
  ) END`;

export type PendingCommandeArRevision = {
  proof: ArPromiseRevisionProof;
  previous: { id: string; reference: string; snapshot: unknown };
  responsible_role: string;
  assigned_user_id: number | null;
};

/** Date commitments are read in one snapshot. No archived/missing allocation
 * can turn an incomplete historical promise into a new customer document. */
export async function readPendingCommandeArRevision(tx: Db, commandeId: number): Promise<PendingCommandeArRevision | null> {
  const row = (await tx.query<{
    raw_statut: string | null;
    previous_ar_id: string;
    previous_ar_reference: string;
    previous_snapshot: unknown;
    responsible_role: string;
    assigned_user_id: number | null;
    roots: ArPromiseRevisionProof["roots"];
    lines: Array<Record<string, unknown>>;
    coverage_complete: boolean;
  }>(`
    WITH sent AS (
      SELECT id,ar_reference,content_snapshot,sent_at FROM public.commande_ar_log
      WHERE commande_id=$1 AND status='SENT' AND sent_at IS NOT NULL
    ), initial AS (
      SELECT id,sent_at FROM sent ORDER BY sent_at,id LIMIT 1
    ), revised AS (
      SELECT root.id::text,root.version::text,root.line_id,ev.id::text AS revision_event_id
      FROM public.delivery_promise_roots root CROSS JOIN initial first_ar
      JOIN LATERAL (
        SELECT id FROM public.delivery_promise_events WHERE root_id=root.id AND created_at>=first_ar.sent_at
        ORDER BY created_at DESC,id DESC LIMIT 1
      ) ev ON true
      WHERE root.commande_id=$1 AND root.ar_id=first_ar.id AND root.version>1
    ), order_lines AS (
      SELECT cl.id,cl.quantite,cl.delai_client, ${AR_PROMISE_SCHEDULE_SQL} AS promise_schedule,
        NOT EXISTS (SELECT 1 FROM revised r WHERE r.line_id=cl.id) OR (
          EXISTS (SELECT 1 FROM public.commande_ligne_affaire_allocation a WHERE a.commande_ligne_id=cl.id)
          AND NOT EXISTS (
            SELECT 1 FROM public.commande_ligne_affaire_allocation a
            CROSS JOIN initial first_ar
            LEFT JOIN public.delivery_promise_roots root ON root.allocation_id=a.id
              AND root.commande_id=$1 AND root.line_id=cl.id AND root.ar_id=first_ar.id
              AND root.initial_quantity=a.qty_ordered
            WHERE a.commande_ligne_id=cl.id AND root.id IS NULL
          )
          AND (SELECT sum(a.qty_ordered) FROM public.commande_ligne_affaire_allocation a
            WHERE a.commande_ligne_id=cl.id)=cl.quantite
        ) AS root_coverage
      FROM public.commande_ligne cl WHERE cl.commande_id=$1
    )
    SELECT history.nouveau_statut AS raw_statut, last_ar.id::text AS previous_ar_id,
      last_ar.ar_reference AS previous_ar_reference,last_ar.content_snapshot AS previous_snapshot,
      cp.responsible_role,cp.assigned_user_id::int,
      (SELECT jsonb_agg(to_jsonb(r)-'line_id' ORDER BY r.id) FROM revised r) AS roots,
      (SELECT jsonb_agg(to_jsonb(l)-'root_coverage' ORDER BY l.id) FROM order_lines l) AS lines,
      NOT EXISTS (SELECT 1 FROM order_lines l WHERE NOT l.root_coverage OR (
        EXISTS (SELECT 1 FROM revised r WHERE r.line_id=l.id)
        AND l.quantite IS DISTINCT FROM (
          SELECT sum((p->>'quantity')::numeric) FROM jsonb_array_elements(l.promise_schedule) p
        )
      )) AS coverage_complete
    FROM public.commande_client cc
    JOIN public.commande_client_workflow_checkpoint cp ON cp.commande_id=cc.id
      AND cp.checkpoint_code='ar_sent' AND cp.status='done'
    CROSS JOIN LATERAL (SELECT * FROM sent ORDER BY sent_at DESC,id DESC LIMIT 1) last_ar
    CROSS JOIN LATERAL (
      SELECT h.nouveau_statut FROM public.commande_historique h WHERE h.commande_id=cc.id
      ORDER BY h.date_action DESC,h.id DESC LIMIT 1
    ) history
    WHERE cc.id=$1 AND cc.ar_sent_at IS NOT NULL AND cc.order_type::text IS DISTINCT FROM 'INTERNE'
      AND EXISTS(SELECT 1 FROM revised)
  `, [commandeId])).rows[0];
  if (!row?.coverage_complete || !row.roots?.length || !row.lines?.length ||
    !AR_REVISION_WORKFLOW_STATUSES.has(normalizeCommandeWorkflowStatus(row.raw_statut) ?? "")) return null;
  const previous = normalizeCommandeArContentSnapshot(row.previous_snapshot);
  if (!previous || previous.lines.length !== row.lines.length) return null;
  const before = arPromiseSchedule(previous.lines);
  const after = arPromiseSchedule(row.lines);
  if (!before || !after) return null;
  const changed = after.map((schedule, index) => sha256Canonical(schedule) !== sha256Canonical(before[index]));
  if (!changed.some(Boolean) || changed.some((diff, index) => diff && !row.lines[index].promise_schedule)) return null;
  const proof: ArPromiseRevisionProof = {
    kind: "DELIVERY_PROMISE_REVISION",
    previous_ar_id: row.previous_ar_id,
    roots: row.roots,
    token: sha256Canonical({commandeId,lastSent:row.previous_ar_id,roots:row.roots,schedule:after}),
  };
  return {
    proof,
    previous: {id:row.previous_ar_id,reference:row.previous_ar_reference,snapshot:row.previous_snapshot},
    responsible_role: row.responsible_role,
    assigned_user_id: row.assigned_user_id,
  };
}

export async function enqueueCommandeArRevisionNotice(tx: Db, commandeId: number, eventId: string) {
  const revision = await readPendingCommandeArRevision(tx, commandeId);
  // Notify the order view even when the revision cancels a previously pending
  // change by restoring exactly the customer’s last announced schedule.
  await enqueueEntityChanged(tx, {
    entityType:"COMMANDE_CLIENT", entityId:String(commandeId), action:"updated", module:"commandes-clients",
    at:new Date().toISOString(), invalidateKeys:[`commandes:detail:${commandeId}`],
  }, {deduplicationKey:`commande-ar-promise:${eventId}`});
  if (!revision) return;

  const users = (await tx.query<{id: number; role: string; roles: string[]}>(`
    SELECT u.id::int,u.role,array(
      SELECT a.role_key FROM public.user_role_assignments a WHERE a.user_id=u.id ORDER BY a.role_key
    ) AS roles FROM public.users u
    WHERE COALESCE(NULLIF(lower(trim(u.status)),''),'active') NOT IN ('inactive','blocked','suspended')
      AND ($1::int IS NULL OR u.id=$1)
  `, [revision.assigned_user_id])).rows;
  const userIds = users.filter(user => canActOnCommandeWorkflowCheckpoint({
    user_id:user.id, user_role:authorizationRole(user.role,user.roles),
    responsible_role:revision.responsible_role, assigned_user_id:revision.assigned_user_id,
  })).map(user => user.id);
  const notices = await repoCreateAppNotifications({
    tx, user_ids:userIds, kind:"commande.ar_revision_pending", title:"AR révisé à préparer",
    message:`Les échéances annoncées dans l’AR ${revision.previous.reference} ont changé.`,
    severity:"info", action_url:`/commandes/${commandeId}`, action_label:"Ouvrir la commande",
    action_key:"PREPARE_REVISED_AR", entity_type:"COMMANDE_CLIENT", entity_id:commandeId,
    module_key:"commandes-clients", dedupe_key:`commande:${commandeId}:ar-revision:${eventId}`,
    payload:{commande_id:commandeId,revision_event_id:eventId},
  });
  for (const notice of notices) {
    await enqueueAppNotificationCreated(tx, notice.user_id, notice, {deduplicationKey:`notification:${notice.id}`});
  }
}
