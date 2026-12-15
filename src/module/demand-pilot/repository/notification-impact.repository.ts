import pool from "../../../config/database";
import type { DemandPlanningImpact } from "../../notifications/types/notifications.types";

// Only current, personally addressed deposits may be resolved. Do not copy the
// uploaded sheet or return any financial, contact or free-text fields to Planning.
export async function listDepositImpacts(userId: number, ids: string[]) {
  if (!ids.length) return new Map<string, DemandPlanningImpact>();
  const result = await pool.query<DemandPlanningImpact & { id: string }>(`
WITH deposits AS MATERIALIZED (
  SELECT n.id, c.id AS review_id, i.id AS import_id, c.preview,
         coalesce(c.client_id,i.client_id) AS client_id, coalesce(c.external_site,i.external_site) AS site,
         coalesce(c.source_version,i.source_version) AS source_version, coalesce(c.source_as_of,i.source_as_of) AS as_of
    FROM public.app_notifications n
    LEFT JOIN public.carco_reviews c ON c.id::text=n.entity_id AND c.client_id=n.payload->>'client_id'
    LEFT JOIN public.demand_pilot_imports i ON i.client_id=n.payload->>'client_id'
      AND ((c.id IS NOT NULL AND i.carco_review_id=c.id AND i.external_site=c.external_site)
           OR (c.id IS NULL AND i.id::text=n.entity_id))
   WHERE n.user_id=$1 AND n.id=ANY($2::uuid[]) AND n.kind='commercial.client-demand.received'
     AND n.entity_type='CLIENT_DEMAND_DEPOSIT' AND n.payload->>'topic'='CLIENT_DEMAND_RECEIVED'
     AND n.entity_id=n.payload->>'deposit_id' AND (n.expires_at IS NULL OR n.expires_at>now())
     AND (c.id IS NOT NULL OR i.id IS NOT NULL)
), changed AS (
  -- After qualification, only persisted revisions count. Identical re-uploads produce no changes.
  SELECT n.id,n.site,n.client_id,d.external_order_key,d.external_line_key,d.external_schedule_key,
    d.kind::text,d.unit,d.article_code,d.article_id,d.need_date,d.quantity,d.diff_type='REMOVED' AS removed,
    (d.before_snapshot->>'need_date')::date AS previous_date,
    (d.before_snapshot->>'quantity')::numeric AS previous_quantity,d.before_snapshot->>'unit' AS previous_unit
  FROM deposits n JOIN public.demand_pilot_revisions d ON d.import_id=n.import_id
    AND d.client_id=n.client_id AND d.external_site=n.site
  UNION ALL
  -- A deposit triggers its notification before ADV submits it. Compare the normalized
  -- preview to the preceding revision in exactly the same external schedule.
  SELECT n.id,n.site,n.client_id,x.external_order_key,x.external_line_key,x.external_schedule_key,
    x.kind,x.unit,x.article_code,CASE WHEN prior.article_code=x.article_code THEN prior.article_id END,
    x.need_date,x.quantity,false,prior.need_date,prior.quantity,prior.unit
  FROM deposits n CROSS JOIN LATERAL jsonb_to_recordset(
    CASE WHEN n.import_id IS NULL AND jsonb_typeof(n.preview->'rows')='array'
      THEN n.preview->'rows' ELSE '[]'::jsonb END
  ) AS x(external_order_key text,external_line_key text,external_schedule_key text,
    kind text,article_code text,unit text,need_date date,quantity numeric,external_site text)
  LEFT JOIN LATERAL (
    SELECT d.* FROM public.demand_pilot_revisions d
    WHERE d.client_id=n.client_id AND d.external_site=n.site AND d.external_order_key=x.external_order_key
      AND d.external_line_key=x.external_line_key AND d.external_schedule_key=x.external_schedule_key
      AND d.source_as_of<n.as_of ORDER BY d.source_as_of DESC,d.revision_no DESC LIMIT 1
  ) prior ON true
  WHERE n.import_id IS NULL AND x.external_site=n.site AND x.kind IN ('FIRM','FORECAST')
    AND x.quantity IS NOT NULL AND x.need_date IS NOT NULL
    AND (prior.id IS NULL OR prior.diff_type='REMOVED' OR
      (x.need_date,x.quantity,x.unit,x.kind,x.article_code) IS DISTINCT FROM
      (prior.need_date,prior.quantity,prior.unit,prior.kind::text,prior.article_code))
), impacts AS (
  SELECT d.*, CASE WHEN NOT d.removed THEN d.previous_date-d.need_date END AS advance_days,
    firm.order_number,firm.bound,firm.commitment_date,
    firm.commitment_date-d.need_date AS commitment_advance_days,firm.work_orders
  FROM changed d
  LEFT JOIN LATERAL (
    SELECT match.order_number,match.bound,match.commitment_date,
      ARRAY(SELECT f.numero FROM public.ordres_fabrication f
         WHERE f.commande_ligne_id=match.line_id AND f.statut::text NOT IN ('ANNULE','ANNULEE','CANCELLED')
         ORDER BY f.numero LIMIT 40) AS work_orders
    FROM (
      SELECT c.numero AS order_number,l.id AS line_id,b.promise_root_id IS NOT NULL AS bound,
        open.due_date AS commitment_date,count(*) OVER () AS matches
      FROM public.commande_ligne l JOIN public.commande_client c ON c.id=l.commande_id
      JOIN public.delivery_promise_roots r ON r.line_id=l.id AND r.commande_id=c.id
      LEFT JOIN public.demand_pilot_firm_binding_scopes b ON b.client_id=d.client_id AND b.external_site=d.site
        AND b.external_order_key=d.external_order_key AND b.external_line_key=d.external_line_key
        AND b.external_schedule_key=d.external_schedule_key
      CROSS JOIN LATERAL (
        SELECT min(p.due_date) AS due_date FROM public.delivery_promise_parts p
        WHERE p.root_id=r.id AND p.retired_at IS NULL AND p.quantity>
          (SELECT coalesce(sum(s.quantity),0) FROM public.delivery_promise_shipments s WHERE s.part_id=p.id)
      ) open
      WHERE d.kind='FIRM' AND NOT d.removed AND d.article_id IS NOT NULL
        AND l.article_id=d.article_id AND upper(trim(l.unite))=upper(trim(d.unit))
        AND c.client_id=d.client_id AND c.order_type<>'INTERNE'
        AND c.statut::text NOT IN ('ANNULE','ARCHIVE','ANNULEE','CANCELLED')
        AND (b.promise_root_id=r.id OR (b.promise_root_id IS NULL AND c.code_client=d.external_order_key))
        AND open.due_date IS NOT NULL
    ) match WHERE match.matches=1
  ) firm ON true
), ranked AS (
  SELECT *,row_number() OVER (PARTITION BY id ORDER BY
    greatest(advance_days,commitment_advance_days) DESC NULLS LAST,need_date,external_order_key,external_line_key,external_schedule_key) AS rn
  FROM impacts
)
SELECT n.id,n.source_version,n.site,n.import_id IS NOT NULL AS submitted,
  count(d.id)::int AS change_count,
  count(*) FILTER(WHERE greatest(d.advance_days,d.commitment_advance_days)>0)::int AS advances,
  coalesce(jsonb_agg(jsonb_build_object(
    'reference',concat_ws(' / ',d.external_order_key,d.external_line_key,d.external_schedule_key),
    'article',coalesce(d.article_code,'Article à qualifier'),'kind',d.kind,'removed',d.removed,
    'previous_date',d.previous_date,'previous_quantity',d.previous_quantity,'previous_unit',d.previous_unit,
    'requested_date',d.need_date,'quantity',d.quantity,'unit',d.unit,'advance_days',d.advance_days,
    'commitment_date',d.commitment_date,'commitment_advance_days',d.commitment_advance_days,
    'order_number',d.order_number,'bound',coalesce(d.bound,false),'work_orders',coalesce(d.work_orders,'{}')
   ) ORDER BY d.rn) FILTER (WHERE d.rn<=40),'[]'::jsonb) AS lines
FROM deposits n LEFT JOIN ranked d ON d.id=n.id
GROUP BY n.id,n.source_version,n.site,n.import_id
  `, [userId, ids]);
  return new Map<string, DemandPlanningImpact>(result.rows.map(({id,...impact}) => [id,impact]));
}
