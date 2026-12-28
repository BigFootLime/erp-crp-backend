-- Recover missing demand for legacy customer-order assemblies from the frozen OF tree.
BEGIN;
SET LOCAL lock_timeout = '4s';
SET LOCAL statement_timeout = '25s';

CREATE TEMP TABLE legacy_assembly_parents ON COMMIT DROP AS
SELECT parent.id, parent.generation_batch_id
FROM public.ordres_fabrication parent
JOIN public.of_generation_batches generation ON generation.id = parent.generation_batch_id
  AND generation.root_of_id = parent.root_of_id AND generation.source_type = 'COMMANDE_CLIENT'
  AND generation.commande_id = parent.commande_id AND generation.commande_ligne_id = parent.commande_ligne_id
JOIN public.commande_client customer_order ON customer_order.id = parent.commande_id
  AND customer_order.order_type = 'FERME' AND customer_order.client_id = parent.client_id
JOIN public.piece_technique_versions version ON version.id = parent.piece_technique_version_id
  AND version.assembly_supply_strategy = 'MAKE_TO_ORDER'
JOIN public.of_technical_snapshots frozen ON frozen.of_id = parent.id
  AND frozen.piece_technique_version_id = version.id AND frozen.snapshot_sha256 = parent.technical_snapshot_sha256
WHERE parent.statut IN ('BROUILLON', 'PLANIFIE')
  AND frozen.snapshot #>> '{version,manufacturing_mode}' = 'ASSEMBLY'
  AND frozen.snapshot @> '{"operations":[{"type_operation":"ASSEMBLAGE"}]}'
  AND EXISTS (SELECT 1 FROM public.ordres_fabrication child WHERE child.parent_of_id = parent.id)
  AND NOT EXISTS (
    SELECT 1 FROM public.of_component_requirements requirement
    WHERE requirement.generation_batch_id = generation.id OR requirement.consuming_of_id = parent.id
  );

-- Take the same OF lock as receipt and assembly execution, then check their state
-- again in a separate statement so writes that completed while waiting are visible.
CREATE TEMP TABLE legacy_assembly_locked_orders ON COMMIT DROP AS
SELECT o.id
FROM public.ordres_fabrication o
JOIN (
  SELECT parent.id FROM legacy_assembly_parents parent
  UNION
  SELECT child.id FROM public.ordres_fabrication child JOIN legacy_assembly_parents parent ON parent.id = child.parent_of_id
) affected ON affected.id = o.id
ORDER BY o.id
FOR UPDATE OF o;

WITH frozen_parents AS MATERIALIZED (
  SELECT p.id, p.root_of_id, p.generation_batch_id, p.commande_id, p.commande_ligne_id,
         p.client_id, p.piece_technique_id, p.piece_technique_version_id, p.quantite_lancee,
         frozen.snapshot->'nomenclature' AS bom
  FROM legacy_assembly_parents candidate
  JOIN public.ordres_fabrication p ON p.id = candidate.id AND p.generation_batch_id = candidate.generation_batch_id
  JOIN public.of_structure_snapshot tree ON tree.of_id = p.id AND tree.root_of_id = p.root_of_id
    AND tree.generation_batch_id = p.generation_batch_id AND tree.structure_path = p.structure_path
    AND tree.piece_technique_id = p.piece_technique_id AND tree.quantite_lancee = p.quantite_lancee
  JOIN public.of_technical_snapshots frozen ON frozen.of_id = p.id
    AND frozen.piece_technique_version_id = p.piece_technique_version_id
    AND frozen.snapshot_sha256 = p.technical_snapshot_sha256
  WHERE p.statut IN ('BROUILLON', 'PLANIFIE')
    AND jsonb_typeof(frozen.snapshot->'nomenclature') = 'array'
    AND NOT EXISTS (
      SELECT 1 FROM public.of_component_requirements r
      WHERE r.generation_batch_id = p.generation_batch_id OR r.consuming_of_id = p.id
    )
    AND NOT EXISTS (
      SELECT 1 FROM public.stock_reservations r WHERE r.of_id = p.id AND r.source_type = 'OF_COMPONENT'
    )
    AND NOT EXISTS (SELECT 1 FROM public.of_receipts r WHERE r.of_id = p.id)
    AND NOT EXISTS (
      SELECT 1 FROM public.stock_command_receipts r
      WHERE r.resource_type = 'ordres_fabrication' AND r.resource_id = p.id::text
        AND r.command_type = 'RESERVATION_CONSUME' AND r.request_payload->>'kind' = 'ASSEMBLY_COMPONENTS'
    )
), matched AS MATERIALIZED (
  SELECT p.id AS parent_id, p.generation_batch_id, p.piece_technique_id AS parent_piece_id,
         p.piece_technique_version_id AS parent_version_id, child.id AS child_id, child.article_id,
         child.piece_technique_id AS child_piece_id, child.piece_technique_version_id AS child_version_id,
         tree.structure_path, tree.source_bom_line_id, tree.quantite_par_parent, tree.quantite_lancee
  FROM frozen_parents p
  CROSS JOIN LATERAL jsonb_array_elements(p.bom) line
  JOIN public.of_structure_snapshot tree ON tree.parent_of_id = p.id
    AND tree.source_bom_line_id::text = line->>'id' AND tree.parent_piece_technique_id = p.piece_technique_id
    AND tree.piece_technique_id::text = line->>'child_piece_technique_id'
    AND line->>'child_article_id' IS NULL
    AND to_jsonb(tree.quantite_par_parent) = line->'quantite'
    AND tree.quantite_lancee = round(p.quantite_lancee * tree.quantite_par_parent, 3)
    AND tree.generation_batch_id = p.generation_batch_id AND tree.root_of_id = p.root_of_id
  JOIN public.ordres_fabrication child ON child.id = tree.of_id AND child.parent_of_id = p.id
    AND child.generation_batch_id = p.generation_batch_id AND child.root_of_id = p.root_of_id
    AND child.structure_path = tree.structure_path AND child.source_bom_line_id = tree.source_bom_line_id
    AND child.client_id = p.client_id AND child.commande_id = p.commande_id
    AND child.commande_ligne_id = p.commande_ligne_id AND child.quantite_lancee = tree.quantite_lancee
    AND child.piece_technique_id = tree.piece_technique_id AND child.article_id IS NOT NULL
    AND (line->>'child_piece_technique_version_id' IS NULL
      OR line->>'child_piece_technique_version_id' = child.piece_technique_version_id::text)
  JOIN legacy_assembly_locked_orders locked ON locked.id = child.id
  JOIN public.of_technical_snapshots frozen ON frozen.of_id = child.id
    AND frozen.piece_technique_version_id = child.piece_technique_version_id
    AND frozen.snapshot_sha256 = child.technical_snapshot_sha256
  WHERE child.statut NOT IN ('ANNULE', 'CLOTURE')
    AND NOT EXISTS (SELECT 1 FROM public.of_receipts r WHERE r.of_id = child.id)
    AND NOT EXISTS (SELECT 1 FROM public.of_component_requirements r WHERE r.component_of_id = child.id)
    AND NOT EXISTS (SELECT 1 FROM public.production_consolidations g WHERE g.producer_of_id IN (p.id, child.id))
    AND NOT EXISTS (SELECT 1 FROM public.production_consolidation_allocations a WHERE a.source_of_id IN (p.id, child.id))
    AND NOT EXISTS (SELECT 1 FROM public.delivery_urgency_recoveries r WHERE r.recovery_of_id IN (p.id, child.id))
), complete_parents AS (
  -- Require one distinct frozen manufacturing line per direct child, with no gaps.
  SELECT matched.parent_id
  FROM matched
  JOIN frozen_parents p ON p.id = matched.parent_id
  GROUP BY matched.parent_id, p.bom
  HAVING count(*) = jsonb_array_length(p.bom)
     AND count(*) = count(DISTINCT matched.child_id)
     AND count(*) = count(DISTINCT matched.source_bom_line_id)
     AND count(*) = count(DISTINCT matched.structure_path)
     AND count(*) = (SELECT count(*) FROM public.ordres_fabrication child WHERE child.parent_of_id = matched.parent_id)
), unique_paths AS (
  SELECT generation_batch_id, structure_path
  FROM matched
  GROUP BY generation_batch_id, structure_path
  HAVING count(*) = 1
)
INSERT INTO public.of_component_requirements (
  generation_batch_id, consuming_of_id, component_of_id,
  parent_piece_technique_id, parent_piece_technique_version_id,
  component_kind, component_article_id, component_piece_technique_id, component_piece_technique_version_id,
  structure_path, quantity_per_parent, required_qty, shortage_qty, action, status
)
SELECT m.generation_batch_id, m.parent_id, m.child_id,
       m.parent_piece_id, m.parent_version_id, 'FABRICATED', m.article_id, m.child_piece_id, m.child_version_id,
       m.structure_path, m.quantite_par_parent, m.quantite_lancee, m.quantite_lancee, 'CREATE_CHILD_OF', 'OPEN'
FROM matched m
JOIN complete_parents complete ON complete.parent_id = m.parent_id
WHERE NOT EXISTS (
  SELECT 1 FROM matched sibling
  WHERE sibling.parent_id = m.parent_id AND NOT EXISTS (
    SELECT 1 FROM unique_paths u
    WHERE u.generation_batch_id = sibling.generation_batch_id AND u.structure_path = sibling.structure_path
  )
);

COMMIT;
