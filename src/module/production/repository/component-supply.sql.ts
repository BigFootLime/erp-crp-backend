/**
 * A replacement has its own generation batch. Its output belongs to the
 * source component, including when a second loss occurs on the replacement.
 * The recorded operation and the frozen definition must still match.
 * UNION deduplicates ids even if a historical import introduced a cycle.
 */
const verifiedLoss = `
  JOIN public.ordres_fabrication replacement ON replacement.id=loss.complement_of_id
  JOIN public.ordres_fabrication original ON original.id=loss.source_of_id
    AND original.article_id=replacement.article_id
    AND original.piece_technique_id=replacement.piece_technique_id
    AND original.piece_technique_version_id IS NOT DISTINCT FROM replacement.piece_technique_version_id
    AND original.commande_ligne_id IS NOT DISTINCT FROM replacement.commande_ligne_id
    AND original.commande_id IS NOT DISTINCT FROM replacement.commande_id
    AND original.affaire_id IS NOT DISTINCT FROM replacement.affaire_id
  JOIN public.of_operations recorded ON recorded.id=loss.source_operation_id AND recorded.of_id=original.id
  WHERE replacement.statut<>'ANNULE' AND original.statut<>'ANNULE' AND loss.quantity>0`;

export const componentSourceIds = `
  WITH RECURSIVE sources(id) AS (
    SELECT $1::bigint
    UNION
    SELECT loss.source_of_id::bigint FROM sources current_of
    JOIN public.production_loss_complements loss ON loss.complement_of_id=current_of.id
    ${verifiedLoss}
  ) SELECT id FROM sources`;

// For planning, traverse the very same relation from the original component.
export const componentSupplyIds = `
  WITH RECURSIVE suppliers(id) AS (
    SELECT need.component_of_id::bigint
    UNION
    SELECT loss.complement_of_id::bigint FROM suppliers current_of
    JOIN public.production_loss_complements loss ON loss.source_of_id=current_of.id
    ${verifiedLoss}
  ) SELECT id FROM suppliers`;

/** A kit already withdrawn is covered. A reversed withdrawal is not. */
export const issuedComponents = `
    SELECT sum(consumption.qty) AS quantity
    FROM public.of_material_consumptions consumption
    JOIN public.stock_reservations reservation ON reservation.id=consumption.reservation_id
    JOIN public.stock_movements movement ON movement.id=consumption.stock_movement_id
    JOIN public.stock_movement_lines line ON line.id=consumption.stock_movement_line_id
      AND line.movement_id=movement.id AND line.article_id=reservation.article_id
      AND line.lot_id IS NOT DISTINCT FROM reservation.lot_id AND abs(line.qty)=consumption.qty
    WHERE reservation.of_component_requirement_id=n.id AND reservation.of_id=n.consuming_of_id
      AND reservation.article_id=n.component_article_id AND consumption.of_id=n.consuming_of_id
      AND movement.source_document_type='OF' AND movement.source_document_id=n.consuming_of_id::text
      AND movement.reason_code='PRELEVEMENT_COMPOSANT' AND movement.status::text='POSTED'
      AND movement.movement_type::text='OUT' AND consumption.status='POSTED'
      AND consumption.compensates_id IS NULL AND consumption.compensated_by_id IS NULL
      AND NOT EXISTS(SELECT 1 FROM public.stock_movements reversal
        WHERE reversal.reversal_of_id=movement.id AND reversal.status::text='POSTED')
`;

export const componentCoverage = `
  SELECT COALESCE((
    SELECT sum(greatest(0, reservation.qty_reserved - reservation.qty_consumed))
    FROM public.stock_reservations reservation
    WHERE reservation.of_component_requirement_id=n.id AND reservation.of_id=n.consuming_of_id
      AND reservation.article_id=n.component_article_id AND reservation.status='ACTIVE'
      AND (reservation.expires_at IS NULL OR reservation.expires_at > statement_timestamp())
  ),0) + COALESCE((${issuedComponents}),0) AS reserved
  FROM public.of_component_requirements n WHERE n.id=requirement.id`;
