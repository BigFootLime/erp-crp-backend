SELECT current_database() AS database, current_user AS operator,
  to_regclass('public.workshop_operation_settings') AS previous_settings,
  to_regclass('public.workshop_operation_commands') AS previous_commands;
SELECT c.relname, c.reltuples, a.attname, format_type(a.atttypid,a.atttypmod) AS id_type
FROM pg_class c JOIN pg_attribute a ON a.attrelid=c.oid
WHERE c.relnamespace='public'::regnamespace
  AND c.relname IN ('of_operations','pieces_techniques_operations','users') AND a.attname='id';

-- Stop before any DDL if a source schema lacks a field read by the new paths.
-- These checks have no write effects. The application role is verified below
-- when present. Production and test are checked independently.
DO $preflight$
DECLARE missing text;
BEGIN
  WITH dependencies(rel, cols) AS (VALUES
    ('pieces_techniques_operations','id tp tf_unit consignes numero_programme updated_at'),
    ('pieces_techniques','client_id code_client commercial_scope'),
    ('of_operations','id of_id source_piece_operation_id notes numero_programme started_at ended_at revision_id'),
    ('users','id'),
    ('ordres_fabrication','quantite_lancee technical_snapshot parent_of_id quantity_per_parent'),
    ('of_dossier_validations','invalidated_at invalidation_reason'),
    ('of_material_needs','need_kind superseded_at'),
    ('production_loss_complements','complement_of_id loss_snapshot'),
    ('production_pointages','operation_id'),
    ('production_quantity_declarations','operation_id'),
    ('production_material_debits','operation_id'),
    ('of_operation_visas','of_operation_id revoked_at'),
    ('production_machining_group_members','of_id active'),
    ('production_consolidations','producer_of_id state'),
    ('production_consolidation_allocations','source_of_id state'),
    ('of_receipts','result_payload lot_id stock_movement_id'),
    ('reception_processing_events','receipt_line_id event_type details'),
    ('stock_lot_genealogy_edges','parent_lot_id child_lot_id operation_type'),
    ('subcontract_purchase_origins','line_id preparation_snapshot'),
    ('commande_fournisseur_ligne','exigences_qualite documents_attendus'),
    ('non_conformity','qty unite')
  )
  SELECT string_agg(d.rel || '.' || col, ', ' ORDER BY d.rel,col)
    INTO missing
    FROM dependencies d CROSS JOIN LATERAL unnest(string_to_array(d.cols,' ')) x(col)
    WHERE NOT EXISTS (SELECT 1 FROM pg_attribute a
      WHERE a.attrelid=to_regclass('public.'||d.rel) AND a.attname=col AND NOT a.attisdropped);
  IF missing IS NOT NULL THEN RAISE EXCEPTION 'Atelier, colonnes manquantes %', missing; END IF;
  IF (SELECT count(*) FROM pg_attribute a
      WHERE a.attrelid IN ('public.of_operations'::regclass,'public.pieces_techniques_operations'::regclass)
        AND a.attname='id' AND a.atttypid='uuid'::regtype AND NOT a.attisdropped)<>2
    THEN RAISE EXCEPTION 'Atelier, identifiants de phase incompatibles'; END IF;
END
$preflight$;
