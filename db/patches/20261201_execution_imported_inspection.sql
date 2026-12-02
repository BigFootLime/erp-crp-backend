-- Accept a verified inspection sheet frozen with the OF at execution time.
CREATE OR REPLACE FUNCTION public.fn_guard_preparation_execution_712() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE target bigint; o public.ordres_fabrication; execution boolean:=false; task uuid; operation uuid; operation_kind text; programme jsonb; frozen_operation jsonb;
BEGIN
  IF TG_TABLE_NAME='ordres_fabrication' THEN
    IF NEW.statut IS NOT DISTINCT FROM OLD.statut OR NEW.statut IN ('BROUILLON','ANNULE') THEN RETURN NEW; END IF;
    target:=NEW.id; execution:=NEW.statut='EN_COURS';
    SELECT p.operation_id INTO operation FROM public.production_pointages p WHERE p.of_id=target AND p.status='RUNNING' ORDER BY p.created_at DESC,p.id DESC LIMIT 1;
  ELSIF TG_TABLE_NAME='planning_events' THEN
    IF NEW.archived_at IS NOT NULL OR NEW.status='CANCELLED' THEN RETURN NEW; END IF;
    target:=COALESCE((SELECT of_id FROM public.of_operations WHERE id=NEW.of_operation_id),NEW.of_id);
  ELSIF TG_TABLE_NAME='of_operations' THEN
    IF NEW.status::text IN ('TODO','READY','CANCELLED') OR (TG_OP='UPDATE' AND NEW.status IS NOT DISTINCT FROM OLD.status) THEN RETURN NEW; END IF;
    target:=NEW.of_id; operation:=NEW.id; execution:=true;
  ELSIF TG_TABLE_NAME='of_time_logs' THEN
    target:=(SELECT of_id FROM public.of_operations WHERE id=NEW.of_operation_id); operation:=NEW.of_operation_id; execution:=true;
  ELSE target:=NEW.of_id; operation:=NEW.operation_id; execution:=true;
  END IF;
  SELECT * INTO o FROM public.ordres_fabrication WHERE id=target FOR UPDATE;
  IF o.preparation_rules_version IS NULL THEN RETURN NEW; END IF;
  IF o.technical_readiness<>'VALIDATED' OR o.technical_snapshot_sha256 IS NULL
     OR (execution AND NOT EXISTS(SELECT 1 FROM public.of_self_inspection_sheets s WHERE s.id=NULLIF(o.technical_preparation->>'self_inspection_sheet_id','')::uuid AND s.of_id=o.id AND s.state='READY' AND (s.snapshot->'of'->>'quantite_lancee')::numeric=o.quantite_lancee)
         -- The frozen GED evidence is the same proof checked by operation readiness.
         AND NOT EXISTS(
             SELECT 1 FROM jsonb_array_elements(COALESCE(o.technical_snapshot->'preparation_evidence'->'documents','[]')) evidence
             JOIN public.ged_document_versions iv ON iv.id::text=evidence->>'version_id' AND iv.status='APPLICABLE'
             JOIN public.ged_documents idoc ON idoc.id=iv.document_id AND idoc.id::text=evidence->>'id' AND idoc.archived_at IS NULL
             JOIN public.ged_blobs ib ON ib.id=iv.blob_id AND ib.sha256=evidence->>'sha256'
             JOIN public.ged_upload_sessions iu ON iu.id=iv.upload_session_id AND iu.scan_status='clean' AND iu.quarantine_status='released'
             WHERE evidence->>'role'='FICHE_AUTOCONTROLE' AND o.preparation_rules_version>=2
               AND EXISTS(SELECT 1 FROM public.ged_document_links il WHERE il.document_id=idoc.id
                 AND ((il.entity_type='PIECE_TECHNIQUE_VERSION' AND il.entity_id=o.piece_technique_version_id::text AND il.link_role='FICHE_AUTOCONTROLE')
                   OR (il.entity_type='PIECE_TECHNIQUE' AND il.entity_id=o.piece_technique_id::text AND il.link_role='DOSSIER_TECHNIQUE'))))) THEN
    RAISE EXCEPTION 'OF_PREPARATION_REQUIRED: terminer et valider le dossier de préparation' USING ERRCODE='23514';
  END IF;
  IF o.preparation_rules_version>=2 AND NOT EXISTS(SELECT 1 FROM public.of_dossier_validations v
    WHERE v.of_id=target AND v.invalidated_at IS NULL) THEN
    RAISE EXCEPTION 'OF_DOSSIER_REQUIRED: valider le dossier complet avant planning' USING ERRCODE='23514';
  END IF;
  programme:=COALESCE(o.technical_preparation->'execution_programming',o.technical_snapshot->'preparation_decisions'->'programming');
  task:=NULLIF(programme->>'task_id','')::uuid;
  -- The programme is an operation prerequisite. A cutting/control operation
  -- may start while the machining programme remains pending. Resolve only from
  -- the frozen route and an active dossier proof; unknown/foreign operations
  -- retain the conservative legacy gate.
  IF execution AND EXISTS(SELECT 1 FROM public.of_dossier_validations v WHERE v.of_id=target AND v.invalidated_at IS NULL) THEN
    SELECT f.value->>'type_operation',f.value INTO operation_kind,frozen_operation
    FROM public.of_operations op CROSS JOIN LATERAL jsonb_array_elements(COALESCE(o.technical_snapshot->'operations','[]')) f
    WHERE op.id=operation AND op.of_id=target AND f.value->>'phase'=op.phase::text
      AND (op.revision_id IS NULL OR EXISTS(SELECT 1 FROM public.of_revisions r WHERE r.id=op.revision_id AND r.statut='ACTIVE'))
    LIMIT 1;
    IF operation_kind IN ('DECOUPE','CONTROLE','ASSEMBLAGE','FINITION','TRAITEMENT','SOUS_TRAITANCE','AUTRE','LAVAGE','EMBALLAGE') THEN execution:=false; END IF;
  END IF;
  IF execution AND ((task IS NOT NULL AND NOT EXISTS(SELECT 1 FROM public.piece_version_programming_tasks WHERE id=task
    AND piece_technique_version_id=o.piece_technique_version_id AND (of_id IS NULL OR of_id=o.id)
    AND status='DONE' AND NULLIF(btrim(program_reference),'') IS NOT NULL))
    OR (o.preparation_rules_version>=2 AND task IS NULL AND (programme->>'mode' IS DISTINCT FROM 'NONE' OR length(btrim(COALESCE(programme->>'reason','')))<3)
      AND COALESCE(NULLIF(btrim(frozen_operation->>'numero_programme'),''),NULLIF(btrim(programme->>'reference'),'')) IS NULL)) THEN
    RAISE EXCEPTION 'OF_PROGRAMMING_REQUIRED: terminer la programmation avant démarrage' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END $$;
