// The same operation may appear in several releases. Keep the line on its original
// phase and project it only within this technical version, as for the OF snapshot.
export const OPERATION_PURCHASES_FROM_SQL = `
  FROM public.pieces_techniques_achats purchase
  JOIN public.pieces_techniques_operations linked ON linked.id=purchase.gamme_operation_id
  JOIN public.gammes route ON purchase.piece_technique_version_id=route.piece_technique_version_id
  WHERE route.id=o.gamme_id
    AND purchase.piece_technique_id=o.piece_technique_id
    AND COALESCE(linked.gamme_source_operation_id,linked.id)=COALESCE(o.gamme_source_operation_id,o.id)`;

export const OPERATION_HAS_PURCHASE_SQL = `
  SELECT 1 FROM public.pieces_techniques_operations o
  WHERE o.id=$1 AND (EXISTS (SELECT 1 ${OPERATION_PURCHASES_FROM_SQL})
    OR EXISTS (SELECT 1 FROM public.pieces_techniques_achats direct WHERE direct.gamme_operation_id=o.id))`;
