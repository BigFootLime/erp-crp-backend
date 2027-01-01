import { CLIENT_CODE_SQL } from "../../client/repository/client-code.sql";
import { executionOwnerJoins } from "../../commande-client/repository/commande-client-execution.sql";

// The two delivery models can coexist. An allocated line must never also count
// as a manual delivery. In particular a draft is not proof of dispatch.
const deliveries = `
  SELECT bl.id, bl.numero, bl.statut, entry.qty
  FROM (
    SELECT part.bon_livraison_ligne_id AS id, part.quantite AS qty
    FROM public.commande_ligne_affaire_allocation alloc
    JOIN public.bon_livraison_ligne_allocations part ON part.commande_ligne_affaire_allocation_id=alloc.id
    WHERE alloc.commande_ligne_id=line.id AND alloc.commande_id=cc.id
    UNION ALL
    SELECT manual.id, manual.quantite
    FROM public.bon_livraison_ligne manual
    WHERE manual.commande_ligne_id=line.id AND NOT EXISTS (
      SELECT 1 FROM public.bon_livraison_ligne_allocations part
      WHERE part.bon_livraison_ligne_id=manual.id AND part.commande_ligne_affaire_allocation_id IS NOT NULL
    )
  ) entry
  JOIN public.bon_livraison_ligne item ON item.id=entry.id
  JOIN public.bon_livraison bl ON bl.id=item.bon_livraison_id AND bl.client_id=cc.client_id
  WHERE bl.statut IN ('DRAFT','READY','SHIPPED','DELIVERED')`;

export const trackingShipments = `
  SELECT CASE WHEN $2 THEN bl.id::text END AS id, CASE WHEN $2 THEN bl.numero END AS number,
    SUM(bl.qty)::float8 AS quantity, bl.statut AS status
  FROM public.commande_ligne line
  JOIN public.commande_client cc ON cc.id=line.commande_id
  CROSS JOIN LATERAL (${deliveries}) bl
  WHERE line.id=$1 GROUP BY bl.statut, bl.id, bl.numero ORDER BY bl.numero DESC`;

const outstandingDates = `
  FROM public.delivery_promise_roots r
  JOIN public.delivery_promise_parts part ON part.root_id=r.id AND part.retired_at IS NULL
  CROSS JOIN LATERAL (
    SELECT COALESCE(sum(s.quantity),0) AS qty FROM public.delivery_promise_shipments s WHERE s.part_id=part.id
  ) sh
  WHERE r.line_id=line.id AND r.commande_id=line.commande_id AND part.quantity>sh.qty`;

export const trackingDates = `
  SELECT remaining.due,remaining.quantity
  FROM public.commande_ligne line
  CROSS JOIN LATERAL (
    SELECT part.id,part.due_date::text AS due,(part.quantity-sh.qty)::float8 AS quantity
    ${outstandingDates}
  ) remaining
  WHERE line.id=$1 ORDER BY remaining.due,remaining.id`;

// Two paths for a single selection and for a search. Both enforce the same
// visibility, exclusions and exact order / line / factory relationships.
export const lineWorkScope = `
  o.commande_ligne_id=line.id AND (o.commande_id IS NULL OR o.commande_id=cc.id)
  AND (o.client_id IS NULL OR o.client_id=cc.client_id) AND o.statut<>'ANNULE'`;

const workMatches = `
  SELECT COALESCE(producer.id,o.id) AS id, o.parent_of_id,
    CASE WHEN o.parent_of_id IS NOT NULL THEN json_build_object(
      'reference', COALESCE(NULLIF(p.code_piece,''),v.plan_reference,o.numero),
      'number', COALESCE(producer.numero,o.numero),
      'quantity', COALESCE(producer.quantite_lancee,o.quantite_lancee)
    ) END AS child,
    (lower(o.numero) LIKE $1 OR lower(producer.numero) LIKE $1 OR lower(p.code_piece) LIKE $1
    OR lower(v.plan_reference) LIKE $1 OR lower(v.code_metier) LIKE $1
    OR lower(o.technical_snapshot#>>'{version,plan_reference}') LIKE $1
    OR lower(producer.technical_snapshot#>>'{version,plan_reference}') LIKE $1) AS hit
  FROM public.ordres_fabrication o
  ${executionOwnerJoins}
  LEFT JOIN public.pieces_techniques p ON p.id=o.piece_technique_id
  LEFT JOIN public.piece_technique_versions v ON v.id=COALESCE(producer.piece_technique_version_id,o.piece_technique_version_id)
    AND v.piece_technique_id=o.piece_technique_id
  WHERE ${lineWorkScope} AND (share.source_of_id IS NULL OR producer.id IS NOT NULL)`;

export const trackingLines = (single: boolean) => `
  SELECT line.id::int AS "lineId", CASE WHEN $2 THEN cc.id::int END AS "orderId",
    CASE WHEN $2 THEN cc.numero END AS number, CASE WHEN $2 THEN line.ordre END AS rank,
    COALESCE(${CLIENT_CODE_SQL},cc.client_id) AS "clientCode",
    COALESCE(NULLIF(pt.code_piece,''),line.code_piece,'') AS reference, rev.plan_reference AS plan,
    COALESCE(rev.indice_externe_original,rev.indice) AS index,
    COALESCE(NULLIF(pt.designation,''),line.designation,line.code_piece,'Pièce') AS designation,
    COALESCE(NULLIF(line.unite,''),'u') AS unit, line.quantite::float8 AS quantity,
    (CASE WHEN cc.order_type='INTERNE' THEN COALESCE(line.delai_interne,line.delai_client) ELSE line.delai_client END)::text AS due,
    promise.next_date AS "nextDate",
    COALESCE(cc.order_type='INTERNE',false) AS internal,
    CASE WHEN $2 THEN st.status END AS status,
    works.count AS "workOrders", works.match, works.child AS "matchedChild", sent.qty::float8 AS dispatched
  FROM public.commande_ligne line
  JOIN public.commande_client cc ON cc.id=line.commande_id
  LEFT JOIN public.clients c ON c.client_id=cc.client_id
  LEFT JOIN public.pieces_techniques pt ON pt.id=line.piece_technique_id
  LEFT JOIN public.piece_technique_versions rev ON rev.id=line.piece_technique_version_id
    AND rev.piece_technique_id=line.piece_technique_id
  LEFT JOIN LATERAL (
    SELECT h.nouveau_statut::text AS status FROM public.commande_historique h
    WHERE h.commande_id=cc.id ORDER BY h.date_action DESC,h.id DESC LIMIT 1
  ) st ON TRUE
  CROSS JOIN LATERAL (
    SELECT count(DISTINCT found.id)::int AS count,
      (array_agg(found.id ORDER BY found.parent_of_id NULLS FIRST,found.id) FILTER (WHERE found.hit))[1]::int AS match,
      (array_agg(found.child ORDER BY found.parent_of_id NULLS FIRST,found.id) FILTER (WHERE found.hit))[1] AS child
    FROM (${workMatches}) found
  ) works
  CROSS JOIN LATERAL (
    SELECT COALESCE(sum(sh.qty),0) AS qty FROM (${deliveries}) sh WHERE sh.statut IN ('SHIPPED','DELIVERED')
  ) sent
  LEFT JOIN LATERAL (
    SELECT min(part.due_date)::text AS next_date ${outstandingDates}
  ) promise ON TRUE
  WHERE COALESCE(cc.order_type,'FERME') IN ('FERME','INTERNE')
    AND lower(COALESCE(st.status,cc.statut::text,'')) NOT IN
      ('archive','archivee','archivée','annule','annulee','annulée','cloture','cloturee','clôturée','livre','livree','livrée','facture','facturee','facturée','mis_en_stock')
    AND ($2 OR works.count>0)
    AND sent.qty < line.quantite
    AND ${single ? "line.id=$3::bigint" : `(
      lower(line.code_piece) LIKE $1 OR lower(pt.code_piece) LIKE $1 OR lower(rev.plan_reference) LIKE $1
      OR lower(rev.code_metier) LIKE $1 OR lower(pt.crp_plan_reference) LIKE $1
      OR ($2 AND (lower(cc.numero) LIKE $1 OR lower(line.designation) LIKE $1))
      OR works.match IS NOT NULL
    ) ORDER BY (COALESCE(lower(rev.plan_reference)=$3,false) OR COALESCE(lower(pt.code_piece)=$3,false)
        OR COALESCE(lower(line.code_piece)=$3,false)) DESC,
      COALESCE(promise.next_date,(CASE WHEN cc.order_type='INTERNE' THEN COALESCE(line.delai_interne,line.delai_client) ELSE line.delai_client END)::text) ASC NULLS LAST, line.id DESC LIMIT $4 OFFSET $5`}`;
