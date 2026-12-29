import type { MarginCalculationInput } from "../domain/margin-engine";

/**
 * One reconciled order line, one root OF, one frozen quote line. A technical
 * child can carry its parent's order_line_id. It did not sell the parent.
 * Never match on free text, recompute the quote or prorate a setup cost.
 */
export const OF_QUOTE_EVIDENCE_SQL = `
  WITH checked AS (
    SELECT o.statut::text AS of_state,
      CASE
        WHEN o.parent_of_id IS NOT NULL OR (o.root_of_id IS NOT NULL AND o.root_of_id <> o.id) THEN 'SUBASSEMBLY'
        WHEN dl.id IS NULL OR d.id IS NULL OR o.statut::text='ANNULE' THEN 'NO_LINK'
        -- The direct conversion path predates the V2 reconciliation screen.
        -- It must retain the exact accepted line, price, discounts and net
        -- amount captured on issue. A reference typed in free text never qualifies.
        WHEN cl.reconciliation_status IS DISTINCT FROM 'RESOLVED' AND NOT COALESCE(
          cl.reconciliation_status='LEGACY' AND cc.creation_flow_version=1 AND cc.currency='EUR'
          AND cc.source_devis_version_id=d.id AND cc.devis_id=d.id
          AND cl.sale_price_reference_source='QUOTE' AND cl.sale_price_decision='KEEP'
          AND cl.sale_price_reference_at_entry=dl.prix_unitaire_ht
          AND cl.prix_unitaire_ht=dl.prix_unitaire_ht AND cl.total_ht=dl.total_ht
          AND COALESCE(cl.remise_ligne,0)=COALESCE(dl.remise_ligne,0)
          AND COALESCE(cc.remise_globale,0)=COALESCE(d.remise_globale,0)
          AND (CASE WHEN s.input_snapshot #>> '{revenue,amount_ht}' ~ '^[0-9]{1,20}([.][0-9]{1,12})?$'
            THEN (s.input_snapshot #>> '{revenue,amount_ht}')::numeric END)
            =round(dl.total_ht*(1-COALESCE(d.remise_globale,0)/100.0),6),
          false) THEN 'NO_LINK'
        WHEN EXISTS (SELECT 1 FROM public.ordres_fabrication other WHERE other.commande_ligne_id=cl.id
          AND other.parent_of_id IS NULL AND other.id<>o.id AND other.statut::text<>'ANNULE')
          OR EXISTS (SELECT 1 FROM public.commande_ligne other WHERE other.source_devis_ligne_id=dl.id
            AND other.id<>cl.id) THEN 'AMBIGUOUS'
        WHEN (dl.piece_technique_id IS NULL AND dl.article_id IS NULL)
          OR (dl.piece_technique_id IS NOT NULL AND (dl.piece_technique_id IS DISTINCT FROM cl.piece_technique_id
            OR dl.piece_technique_id IS DISTINCT FROM o.piece_technique_id))
          OR (dl.article_id IS NOT NULL AND (dl.article_id IS DISTINCT FROM cl.article_id
            OR dl.article_id IS DISTINCT FROM o.article_id))
          OR NOT COALESCE(cl.quantite > 0 AND cl.quantite=dl.quantite AND cl.quantite=o.quantite_lancee
            AND NULLIF(lower(trim(cl.unite)),'')=lower(trim(dl.unite)),false) THEN 'DIFFERENT_SCOPE'
        WHEN s.line_id IS NULL OR s.quote_version IS DISTINCT FROM COALESCE(d.version_number,1)
          OR s.capture_kind IS DISTINCT FROM 'ISSUED'
          OR s.input_snapshot->>'scope_type' IS DISTINCT FROM 'DEVIS_LINE'
          OR s.input_snapshot->>'scope_ref' IS DISTINCT FROM dl.id::text
          OR s.input_snapshot->>'basis' IS DISTINCT FROM 'QUOTED'
          OR jsonb_typeof(s.input_snapshot->'costs') IS DISTINCT FROM 'array'
          OR NOT COALESCE((s.captured_at AT TIME ZONE 'Europe/Paris')::date <= $2::date,false)
          OR (CASE WHEN s.input_snapshot #>> '{measurements,quote_line_quantity}' ~ '^[0-9]{1,20}([.][0-9]{1,12})?$'
              THEN (s.input_snapshot #>> '{measurements,quote_line_quantity}')::numeric END) IS DISTINCT FROM dl.quantite
          THEN 'NO_CAPTURE'
        ELSE 'ISSUED'
      END AS source,
      d.id::text AS quote_id,d.numero AS quote_number,s.quote_version,dl.id::text AS quote_line_id,
      s.captured_at::text AS captured_at,s.input_snapshot
    FROM public.ordres_fabrication o
    LEFT JOIN public.commande_ligne cl ON cl.id=o.commande_ligne_id AND cl.commande_id=o.commande_id
    LEFT JOIN public.commande_client cc ON cc.id=cl.commande_id AND cc.client_id=o.client_id
    LEFT JOIN public.devis_ligne dl ON dl.id=cl.source_devis_ligne_id
    LEFT JOIN public.devis d ON d.id=dl.devis_id AND d.statut='ACCEPTE' AND d.client_id=cc.client_id
      AND d.id=COALESCE(cc.source_devis_version_id,cc.devis_id) AND (cc.devis_id IS NULL OR cc.devis_id=d.id)
    LEFT JOIN public.quote_margin_source_snapshots s ON s.devis_id=d.id AND s.line_id=dl.id
      AND s.scope_type='DEVIS_LINE' AND s.scope_ref=dl.id::text
    WHERE o.id=$1::bigint
  )
  SELECT of_state,source,
    CASE WHEN source='ISSUED' THEN quote_id END AS quote_id,
    CASE WHEN source='ISSUED' THEN quote_number END AS quote_number,
    CASE WHEN source='ISSUED' THEN quote_version END AS quote_version,
    CASE WHEN source='ISSUED' THEN quote_line_id END AS quote_line_id,
    CASE WHEN source='ISSUED' THEN captured_at END AS captured_at,
    CASE WHEN source='ISSUED' THEN input_snapshot END AS input_snapshot
  FROM checked
`;

export type OfQuoteEvidence = {
  source:"ISSUED"|"SUBASSEMBLY"|"NO_LINK"|"AMBIGUOUS"|"DIFFERENT_SCOPE"|"NO_CAPTURE";
  of_state:string;
  quote_id:string|null;
  quote_number:string|null;
  quote_version:number|null;
  quote_line_id:string|null;
  captured_at:string|null;
  input_snapshot:MarginCalculationInput|null;
};

export function applyOfQuoteEvidence(input:MarginCalculationInput, row?:OfQuoteEvidence):MarginCalculationInput {
  if (input.scope_type!=="OF" || input.basis!=="QUOTED") return input;
  const source = input.costs.length || input.revenue !== null ? "MANUAL" : row?.source ?? "NO_LINK";
  const measurements = {...input.measurements, of_state:row?.of_state ?? null, of_quote_source:source};
  if (source!=="ISSUED" || !row?.input_snapshot) return {...input, measurements};

  const frozen=row.input_snapshot;
  return {
    ...input, revenue:frozen.revenue, costs:frozen.costs,
    measurements:{
      ...frozen.measurements,...measurements,quote_capture_kind:source,quote_id:row.quote_id,quote_number:row.quote_number,
      quote_line_id:row.quote_line_id,quote_version:row.quote_version,quote_captured_at:row.captured_at,
    },
  };
}
