import type { PoolClient } from "pg";
import { WORKSTATION_TYPES } from "../../production/domain/workstation-defaults";
import type { RoutingStep } from "../domain/industrial-capacity";
type Db = Pick<PoolClient, "query">;
export type TreatmentAssumption = {
  line_id: string;
  order_code: string;
  estimated_return_date: string;
  need_date: string | null;
  confirmed_date: string | null;
  remaining_quantity: number;
};

/** Internal what-if dates. These rows never enter the stock or CBN supply arrays. */
export async function readTreatmentAssumptions(db: Db, clientId: string) {
  const { rows } = await db.query<TreatmentAssumption>(
    `SELECT line.id::text AS line_id, po.code AS order_code,
       estimate.estimated_return_date::text,
       COALESCE(line.date_besoin,po.date_besoin)::text AS need_date,
       COALESCE(line.date_promesse,po.date_promesse)::text AS confirmed_date,
       (line.quantite-line.qty_annulee-received.quantity)::float8 AS remaining_quantity
     FROM public.supplier_internal_treatment_estimates estimate
     JOIN public.commande_fournisseur_ligne line ON line.id=estimate.line_id AND line.commande_id=estimate.order_id
     JOIN public.commande_fournisseur po ON po.id=line.commande_id
     LEFT JOIN public.ordres_fabrication work ON work.id=line.of_id
     LEFT JOIN public.commande_ligne customer_line ON customer_line.id=work.commande_ligne_id
     LEFT JOIN public.commande_client customer_order
       ON customer_order.id=COALESCE(line.commande_client_id,work.commande_id,customer_line.commande_id)
     CROSS JOIN LATERAL (
       SELECT COALESCE(sum(rl.qty_received),0) AS quantity
       FROM public.reception_fournisseur_lignes rl
       JOIN public.receptions_fournisseurs receipt ON receipt.id=rl.reception_id
       WHERE rl.commande_fournisseur_ligne_id=line.id AND receipt.status<>'CANCELLED'
     ) received
     WHERE COALESCE(customer_order.client_id,work.client_id)=$1
       AND estimate.status='ESTIMATED' AND line.statut_ligne='ACTIVE'
       AND (line.type='SOUS_TRAITANCE' OR line.operation_libelle IS NOT NULL)
       AND po.statut IN ('ENVOYEE','ACCUSE_RECU','PARTIELLEMENT_RECUE')
       AND line.quantite-line.qty_annulee>received.quantity
     ORDER BY po.code,line.position,line.id`,
    [clientId],
  );
  return rows;
}

export async function readIndustrialRouting(db: Db, articles: string[]) {
  return (
    await db.query<RoutingStep>(
      `SELECT a.id::text AS article_id,op.id::text AS operation_id,op.phase,op.designation AS label,op.type_operation::text AS kind,
  op.tp::float8*60 AS setup_minutes,(op.tf_unit*COALESCE(op.qte,1)*COALESCE(op.coef,1))::float8*60 AS unit_minutes,
  ARRAY(SELECT 'machine:' || id::text FROM unnest(qualified.ids) id) ||
  ARRAY(SELECT 'poste:' || p.id::text FROM public.postes p
    WHERE p.id=COALESCE(op.poste_id,CASE WHEN selection.manual_rework THEN (
      SELECT (array_agg(standalone.id))[1] FROM public.postes standalone
       WHERE standalone.is_active AND standalone.archived_at IS NULL AND standalone.machine_id IS NULL
         AND upper(btrim(standalone.code))='MAIN_OEUVRE' HAVING count(*)=1) END)
      AND p.is_active AND p.archived_at IS NULL
    AND (p.machine_id=ANY(qualified.ids) OR (p.machine_id IS NULL AND op.machine_id IS NULL
      AND (op.type_operation::text=ANY($2::text[]) OR selection.manual_rework)))) AS resource_ids
  FROM public.articles a JOIN LATERAL(SELECT v.id FROM public.piece_technique_versions v WHERE v.piece_technique_id=a.piece_technique_id AND v.statut='APPLICABLE'
   AND(v.date_application IS NULL OR v.date_application<=CURRENT_DATE) ORDER BY v.date_application DESC NULLS LAST,v.version_interne DESC,v.created_at DESC,v.id LIMIT 1) v ON true
  JOIN public.gammes g ON g.piece_technique_version_id=v.id AND g.is_current JOIN public.pieces_techniques_operations op ON op.gamme_id=g.id
  CROSS JOIN LATERAL (SELECT COALESCE(op.machine_ids,array_remove(ARRAY[op.machine_id],NULL)) AS ids,
    NULLIF(upper(btrim(op.machine_family_code)),'') AS family,
    (op.type_operation='REPRISE' AND op.machine_family_code IS NULL AND op.machine_id IS NULL
      AND COALESCE(cardinality(op.machine_ids),0)=0
      AND EXISTS(SELECT 1 FROM public.centres_frais cf WHERE cf.id=op.cf_id AND cf.statut='ACTIF'
          AND cf.archived_at IS NULL AND cf.machine_family_code IS NULL
          AND (upper(btrim(cf.type_cf::text))='MAIN_OEUVRE' OR upper(btrim(cf.code))='CF-MAIN-OEUVRE'))) AS manual_rework) selection
  CROSS JOIN LATERAL (SELECT ARRAY(SELECT m.id FROM public.machines m
    WHERE m.archived_at IS NULL AND m.status='ACTIVE' AND m.is_available IS NOT FALSE
      AND COALESCE((to_jsonb(m)->>'scheduling_enabled')::boolean,true)
      AND (selection.family IS NOT NULL OR cardinality(selection.ids)>0)
      AND (selection.family IS NULL OR upper(btrim(m.machine_family_code))=selection.family)
      AND (cardinality(selection.ids)=0 OR m.id=ANY(selection.ids))
      AND NOT EXISTS(SELECT 1 FROM public.production_maintenance_holds h WHERE h.machine_id=m.id AND h.resolved_at IS NULL)
    ORDER BY m.id) AS ids) qualified
  WHERE a.id=ANY($1::uuid[]) ORDER BY a.id,op.phase,op.id`,
      [articles, WORKSTATION_TYPES],
    )
  ).rows;
}
export async function readIndustrialAbc(
  db: Db,
  articleIds: string[],
  today: string,
) {
  // Exclude transfers and reversals of reversed movements. Missing EUR costs never rank as zero.
  return (
    await db.query(
      `WITH usage AS (
 SELECT a.id::text AS article_id,a.code,a.unite AS unit,
 COALESCE(sum(abs(l.qty)) FILTER(WHERE m.id IS NOT NULL),0) AS quantity,
 CASE WHEN count(*) FILTER(WHERE m.id IS NOT NULL AND(l.unit_cost IS NULL OR COALESCE(l.currency,m.currency,'')<>'EUR' OR upper(l.unite) IS DISTINCT FROM upper(a.unite)))>0 THEN NULL
 ELSE COALESCE(sum(abs(l.qty)*l.unit_cost) FILTER(WHERE m.id IS NOT NULL),0) END AS value
 FROM public.articles a LEFT JOIN public.stock_movement_lines l ON l.article_id=a.id
 LEFT JOIN public.stock_movements m ON m.id=l.movement_id AND m.status='POSTED' AND m.movement_type='OUT'
 AND m.effective_at>=$2::date-interval '12 months' AND m.effective_at<$2::date+interval '1 day'
 AND m.reversal_of_id IS NULL AND NOT EXISTS(SELECT 1 FROM public.stock_movements reversal WHERE reversal.reversal_of_id=m.id AND reversal.status='POSTED')
 WHERE a.id=ANY($1::uuid[]) GROUP BY a.id,a.code,a.unite
 ),ranked AS(SELECT *,COALESCE(sum(value) OVER(ORDER BY value DESC NULLS LAST,article_id ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING),0) AS prior,
 sum(value) OVER() AS total FROM usage)
 SELECT article_id,code,unit,quantity::float8,value::float8 AS consumption_eur,
 CASE WHEN value IS NULL OR total=0 THEN NULL WHEN value=0 THEN 'C' WHEN prior/total<0.80 THEN 'A' WHEN prior/total<0.95 THEN 'B' ELSE 'C' END AS class
 FROM ranked ORDER BY value DESC NULLS LAST,article_id`,
      [articleIds, today],
    )
  ).rows;
}
