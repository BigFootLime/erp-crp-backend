-- Each departure carries either a real trace lot or a validated predecessor.
-- The package, units, immutable history, supplier custody and RETURN gates remain in force.
BEGIN;
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='30s';
LOCK TABLE public.subcontract_work_package_ledger IN ACCESS EXCLUSIVE MODE;
DO $guard$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_proc WHERE oid='public.fn_subcontract_ledger_contract_626()'::regprocedure
      AND md5(replace(prosrc,E'\r',''))='36420d171542d3a953419a2d9cb74cfd' AND NOT prosecdef AND proconfig IS NULL)
    OR (SELECT count(*) FROM pg_trigger WHERE tgrelid='public.subcontract_work_package_ledger'::regclass
      AND NOT tgisinternal AND tgenabled IN ('O','A') AND tgname IN ('trg_subcontract_ledger_contract_626',
        'trg_subcontract_ledger_immutable_626','subcontract_flow_968'))<>3 THEN
    RAISE EXCEPTION 'SUBCONTRACT_WIP_GUARD_DRIFT' USING ERRCODE='55000';
  END IF;
END $guard$;
ALTER TABLE public.subcontract_work_package_ledger
  ADD COLUMN wip_predecessor_id uuid,
  ADD CONSTRAINT subcontract_ledger_wip_fk FOREIGN KEY(wip_predecessor_id) REFERENCES public.of_operations(id) ON DELETE RESTRICT,
  ADD CONSTRAINT subcontract_ledger_origin_ck CHECK (
    (lot_id IS NOT NULL AND wip_predecessor_id IS NULL) OR
    (event_type='ISSUE' AND lot_id IS NULL AND wip_predecessor_id IS NOT NULL)),
  ALTER COLUMN lot_id DROP NOT NULL;
CREATE INDEX subcontract_ledger_wip_predecessor_idx ON public.subcontract_work_package_ledger(wip_predecessor_id)
  WHERE wip_predecessor_id IS NOT NULL;
CREATE OR REPLACE FUNCTION public.fn_subcontract_ledger_contract_626() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE package_unit text; package_status text; issued numeric; returned numeric;
        target_op uuid; target_of bigint; verified numeric; mixed boolean;
BEGIN
 SELECT unit,status INTO package_unit,package_status FROM public.subcontract_work_packages WHERE id=NEW.package_id FOR UPDATE;
 IF NOT FOUND OR package_status<>'SENT' THEN RAISE EXCEPTION 'SUBCONTRACT_PACKAGE_NOT_OPEN' USING ERRCODE='23514'; END IF;
 IF upper(btrim(NEW.unit))<>upper(btrim(package_unit)) THEN RAISE EXCEPTION 'SUBCONTRACT_UNIT_MISMATCH' USING ERRCODE='23514'; END IF;
 IF NEW.wip_predecessor_id IS NOT NULL THEN
   IF NEW.event_type<>'ISSUE' OR NEW.lot_id IS NOT NULL OR NEW.qty<>trunc(NEW.qty)
      OR NEW.qty='NaN'::numeric OR NEW.qty<=0 OR NEW.created_by IS NULL
      OR upper(btrim(NEW.unit)) NOT IN ('U','UNITE','UNITÉ','UNIT','PCE','PC','PCS','PIECE','PIÈCE') THEN
     RAISE EXCEPTION 'SUBCONTRACT_WIP_INVALID' USING ERRCODE='23514';
   END IF;
   -- This is a phase hand-off, not a way to bypass missing raw material,
   -- supplier-provided material, an existing lot or a previous treatment.
   SELECT op.id,op.of_id INTO target_op,target_of
     FROM public.subcontract_work_packages p
     JOIN public.of_operations op ON op.id=p.of_operation_id
     JOIN public.ordres_fabrication o ON o.id=op.of_id
     JOIN public.commande_fournisseur_ligne l ON l.id=p.supplier_order_line_id AND l.of_id=op.of_id
     JOIN public.commande_fournisseur cf ON cf.id=l.commande_id
     JOIN public.subcontract_purchase_origins src ON src.line_id=l.id
       AND src.operation_id=op.id AND src.of_id=op.of_id
    WHERE p.id=NEW.package_id AND l.type='SOUS_TRAITANCE' AND l.statut_ligne='ACTIVE'
      AND cf.statut IN ('ENVOYEE','ACCUSE_RECU','PARTIELLEMENT_RECUE')
      AND src.material_origin_id IS NULL AND src.preparation_snapshot->>'materialProvider' IS DISTINCT FROM 'SUPPLIER'
      AND o.statut NOT IN ('ANNULE','TERMINE','CLOTURE','EN_PAUSE','BROUILLON')
      AND op.status::text NOT IN ('CANCELLED','BLOCKED','DONE')
      AND (op.revision_id IS NULL OR EXISTS (SELECT 1 FROM public.of_revisions rv WHERE rv.id=op.revision_id AND rv.statut='ACTIVE'))
      AND to_jsonb(op)->>'conversion_input_qty' IS NULL
      AND COALESCE((SELECT NULLIF(f->>'type_operation','') FROM jsonb_array_elements(COALESCE(o.technical_snapshot->'operations','[]'::jsonb)) f
          WHERE f->>'phase'=op.phase::text LIMIT 1),
          (SELECT source.type_operation::text FROM public.pieces_techniques_operations source WHERE source.id=op.source_piece_operation_id))='SOUS_TRAITANCE'
      AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(COALESCE(o.technical_snapshot->'preparation_evidence'->'purchases','[]'::jsonb)) a WHERE a->>'type_achat'='MATIERE')
      AND (o.technical_snapshot->'preparation_evidence'->'purchases' IS NOT NULL OR NOT EXISTS (
          SELECT 1 FROM public.pieces_techniques_achats a WHERE a.piece_technique_id=o.piece_technique_id
            AND a.piece_technique_version_id=o.piece_technique_version_id AND a.type_achat='MATIERE'))
      AND NOT EXISTS (SELECT 1 FROM public.of_material_needs n WHERE n.of_id=op.of_id AND n.need_kind='MATIERE')
      AND NOT EXISTS (SELECT 1 FROM public.production_material_debits b WHERE b.of_id=op.of_id)
      AND NOT EXISTS (SELECT 1 FROM public.stock_reservations s
          WHERE (s.of_id=op.of_id OR (s.source_type='OF' AND s.source_id=op.of_id::text))
            AND s.lot_id IS NOT NULL AND (s.qty_consumed>0 OR s.status='CONSUMED' OR
              (s.status='ACTIVE' AND s.qty_reserved>s.qty_consumed AND (s.expires_at IS NULL OR s.expires_at>now()))))
    FOR UPDATE OF op;
   IF NOT FOUND THEN RAISE EXCEPTION 'SUBCONTRACT_WIP_SCOPE' USING ERRCODE='23514'; END IF;
   IF to_regclass('public.data_cutover_wip_material_opening_bindings') IS NOT NULL THEN
     IF EXISTS (SELECT 1 FROM public.data_cutover_wip_material_opening_bindings WHERE of_id=target_of AND quantity_consumed>0) THEN
       RAISE EXCEPTION 'SUBCONTRACT_WIP_OPENING_ORIGIN' USING ERRCODE='23514';
     END IF;
   END IF;

   WITH RECURSIVE route AS (
     SELECT s.id,s.status::text AS status,lag(s.id) OVER (ORDER BY s.phase,s.id) AS previous,
       COALESCE((SELECT NULLIF(f->>'type_operation','') FROM jsonb_array_elements(COALESCE(o.technical_snapshot->'operations','[]'::jsonb)) f
         WHERE f->>'phase'=s.phase::text LIMIT 1),source.type_operation::text) AS kind
       FROM public.of_operations s JOIN public.ordres_fabrication o ON o.id=s.of_id
       LEFT JOIN public.pieces_techniques_operations source ON source.id=s.source_piece_operation_id
      WHERE s.of_id=target_of AND s.status::text<>'CANCELLED'
        AND (s.revision_id IS NULL OR EXISTS (SELECT 1 FROM public.of_revisions rv WHERE rv.id=s.revision_id AND rv.statut='ACTIVE'))
   ), edges AS (
     SELECT r.id AS target,substring(d.predecessor_id from 4)::uuid AS source
       FROM route r JOIN public.planning_operation_dependencies d ON d.successor_id='op:'||r.id::text
      WHERE d.predecessor_id LIKE 'op:%'
     UNION ALL SELECT r.id,r.previous FROM route r WHERE r.previous IS NOT NULL AND NOT EXISTS (
       SELECT 1 FROM public.planning_operation_dependencies d WHERE d.successor_id='op:'||r.id::text AND d.predecessor_id LIKE 'op:%')
   ), ancestors AS (
     SELECT e.source FROM edges e WHERE e.target=target_op
     UNION SELECT e.source FROM ancestors a JOIN edges e ON e.target=a.source
   )
   SELECT q.good INTO verified
     FROM route r JOIN public.production_operation_quantities q ON q.operation_id=r.id
    WHERE r.id=NEW.wip_predecessor_id AND r.status IN ('DONE','RUNNING')
      AND (SELECT count(*) FROM edges WHERE target=target_op)=1
      AND EXISTS(SELECT 1 FROM edges WHERE target=target_op AND source=r.id)
      AND NOT EXISTS (SELECT 1 FROM ancestors a LEFT JOIN route linked ON linked.id=a.source
        WHERE linked.kind IS NULL OR linked.kind='SOUS_TRAITANCE' OR a.source=target_op);
   IF NOT FOUND OR verified IS NULL OR verified<=0 OR verified='NaN'::numeric THEN
     RAISE EXCEPTION 'SUBCONTRACT_WIP_PREDECESSOR' USING ERRCODE='23514';
   END IF;
   SELECT COALESCE(sum(e.qty),0),COALESCE(bool_or(e.wip_predecessor_id IS DISTINCT FROM NEW.wip_predecessor_id),false)
     INTO issued,mixed FROM public.subcontract_work_package_ledger e
     JOIN public.subcontract_work_packages p ON p.id=e.package_id
    WHERE p.of_operation_id=target_op AND e.event_type='ISSUE';
   IF mixed OR issued+NEW.qty>verified THEN RAISE EXCEPTION 'SUBCONTRACT_WIP_EXCEEDED' USING ERRCODE='23514'; END IF;
   RETURN NEW;
 END IF;
 IF NOT EXISTS(SELECT 1 FROM public.lots WHERE id=NEW.lot_id AND lot_status=CASE WHEN NEW.event_type='ISSUE' THEN 'LIBERE' ELSE 'QUARANTAINE' END) THEN RAISE EXCEPTION 'SUBCONTRACT_LOT_QUALITY_GATE' USING ERRCODE='23514'; END IF;
 IF NEW.event_type='RETURN' THEN SELECT COALESCE(sum(qty) FILTER (WHERE event_type='ISSUE'),0),COALESCE(sum(qty) FILTER (WHERE event_type='RETURN'),0) INTO issued,returned FROM public.subcontract_work_package_ledger WHERE package_id=NEW.package_id; IF returned+NEW.qty>issued THEN RAISE EXCEPTION 'SUBCONTRACT_OVER_RETURN' USING ERRCODE='23514'; END IF; END IF; RETURN NEW;
END $$;
COMMIT;
