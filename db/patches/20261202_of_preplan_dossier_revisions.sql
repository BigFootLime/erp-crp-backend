BEGIN;

-- One immutable technical edition per retired OF revision. The original operational
-- revision and its operations remain addressable by their original identifiers.
CREATE TABLE public.of_preplan_dossier_revisions (
  revision_id uuid PRIMARY KEY REFERENCES public.of_revisions(id),
  of_id bigint NOT NULL REFERENCES public.ordres_fabrication(id),
  old_version_id uuid NOT NULL REFERENCES public.piece_technique_versions(id),
  next_version_id uuid NOT NULL REFERENCES public.piece_technique_versions(id),
  snapshot jsonb NOT NULL,
  snapshot_sha256 text NOT NULL,
  snapshot_at timestamptz NOT NULL,
  companion_created_at timestamptz NOT NULL,
  companion_created_by integer,
  preparation jsonb NOT NULL,
  quantity numeric NOT NULL,
  validated_at timestamptz,
  validated_by integer,
  reason text NOT NULL CHECK(length(btrim(reason)) BETWEEN 3 AND 500),
  corrected_by integer NOT NULL REFERENCES public.users(id),
  corrected_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  correction_xid xid8 NOT NULL DEFAULT pg_current_xact_id()
);
CREATE INDEX of_preplan_dossier_history_idx ON public.of_preplan_dossier_revisions(of_id,corrected_at);
CREATE TRIGGER immutable_history BEFORE UPDATE OR DELETE ON public.of_preplan_dossier_revisions
  FOR EACH ROW EXECUTE FUNCTION public.fn_protect_stock_immutable_evidence();

CREATE TABLE public.of_first_operation_plans (
  of_id bigint PRIMARY KEY REFERENCES public.ordres_fabrication(id),
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
REVOKE ALL ON public.of_first_operation_plans FROM PUBLIC,cerp_app;
GRANT SELECT ON public.of_first_operation_plans TO cerp_app;
CREATE FUNCTION public.remember_of_operation_plan() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE op uuid; target bigint; previous uuid;
BEGIN
  IF TG_TABLE_NAME='planning_events' THEN
    op:=NEW.of_operation_id; target:=NEW.of_id;
  ELSE
    op:=NEW.operation_id;
  END IF;
  IF op IS NOT NULL THEN SELECT p.of_id,p.revision_id INTO target,previous FROM public.of_operations p WHERE p.id=op; END IF;
  IF target IS NULL THEN RETURN NULL; END IF;
  PERFORM id FROM public.ordres_fabrication WHERE id=target FOR UPDATE;
  IF EXISTS(SELECT 1 FROM public.of_preplan_dossier_revisions h WHERE h.revision_id=previous) THEN
    RAISE EXCEPTION 'Cette phase appartient à une préparation remplacée. Rechargez le planning.' USING ERRCODE='23514';
  END IF;
  INSERT INTO public.of_first_operation_plans(of_id) VALUES(target) ON CONFLICT DO NOTHING;
  RETURN NULL;
END $$;
CREATE TRIGGER remember_of_task_plan AFTER INSERT OR UPDATE OF committed_start,committed_end ON public.planning_tasks
  FOR EACH ROW WHEN(NEW.operation_id IS NOT NULL AND NEW.committed_start IS NOT NULL)
  EXECUTE FUNCTION public.remember_of_operation_plan();
CREATE TRIGGER remember_of_event_plan AFTER INSERT OR UPDATE OF of_id,of_operation_id,start_ts,end_ts ON public.planning_events
  FOR EACH ROW WHEN((NEW.of_id IS NOT NULL OR NEW.of_operation_id IS NOT NULL) AND NEW.archived_at IS NULL AND NEW.status<>'CANCELLED')
  EXECUTE FUNCTION public.remember_of_operation_plan();

-- Historic external commitments may have been withdrawn without an OF_OPERATION event.
CREATE FUNCTION public.of_preplan_correction_blocker(p_of bigint) RETURNS text
LANGUAGE sql STABLE SET search_path=pg_catalog AS $$
  WITH ops AS (SELECT id FROM public.of_operations WHERE of_id=p_of)
  SELECT CASE
    WHEN o.statut::text<>'BROUILLON' OR o.technical_readiness<>'VALIDATED' OR o.technical_snapshot_sha256 IS NULL THEN 'Le dossier doit être validé et son OF en brouillon.'
    WHEN EXISTS(SELECT 1 FROM public.of_first_operation_plans f WHERE f.of_id=p_of)
      OR EXISTS(SELECT 1 FROM public.planning_events e WHERE e.of_id=p_of OR e.of_operation_id IN(SELECT id FROM ops))
      OR EXISTS(SELECT 1 FROM public.planning_tasks t WHERE t.operation_id IN(SELECT id FROM ops) AND t.committed_start IS NOT NULL)
      OR EXISTS(SELECT 1 FROM public.of_planning_versions v WHERE v.of_id=p_of AND (v.activated_at IS NOT NULL OR v.statut IN ('ACTIF','SUPERSEDE')))
      OR EXISTS(SELECT 1 FROM public.planning_simulations s, LATERAL jsonb_array_elements(s.result->'changes') c
        JOIN ops ON c->>'taskId'='op:'||ops.id WHERE s.applied_revision IS NOT NULL)
      OR EXISTS(SELECT 1 FROM public.planning_command_idempotency k JOIN ops ON (k.response->'removed') ? ('op:'||ops.id)
        WHERE k.command='unplan')
      THEN 'Cet OF a déjà été planifié, même si son créneau a été retiré.'
    WHEN EXISTS(SELECT 1 FROM public.of_documents d WHERE d.of_id=p_of AND d.statut IN ('OFFICIEL','OBSOLETE'))
      OR EXISTS(SELECT 1 FROM public.commande_client c JOIN public.commande_ligne l ON c.id=l.commande_id
        WHERE l.id=o.commande_ligne_id AND c.ar_sent_at IS NOT NULL)
      OR EXISTS(SELECT 1 FROM public.commande_client c WHERE c.id=o.commande_id AND c.ar_sent_at IS NOT NULL)
      THEN 'Une édition officielle ou un AR a déjà engagé ce dossier.'
    WHEN o.date_lancement_reelle IS NOT NULL OR o.date_fin_reelle IS NOT NULL OR o.quantite_bonne>0 OR o.quantite_rebut>0
      OR EXISTS(SELECT 1 FROM public.of_operations op WHERE op.of_id=p_of AND (op.started_at IS NOT NULL OR op.ended_at IS NOT NULL OR op.status::text NOT IN ('TODO','READY','BLOCKED')))
      OR EXISTS(SELECT 1 FROM public.of_operation_visas v WHERE v.of_operation_id IN(SELECT id FROM ops))
      OR EXISTS(SELECT 1 FROM public.production_pointages p WHERE p.of_id=p_of)
      OR EXISTS(SELECT 1 FROM public.of_time_logs t WHERE t.of_operation_id IN(SELECT id FROM ops))
      OR EXISTS(SELECT 1 FROM public.production_quantity_declarations d WHERE d.operation_id IN(SELECT id FROM ops))
      OR EXISTS(SELECT 1 FROM public.of_receipts r WHERE r.of_id=p_of)
      THEN 'Une preuve de fabrication est déjà rattachée à cet OF.'
    WHEN EXISTS(SELECT 1 FROM public.of_material_needs n WHERE n.of_id=p_of AND n.superseded_at IS NULL)
      OR EXISTS(SELECT 1 FROM public.stock_reservations r WHERE r.of_id=p_of OR (r.source_type='OF' AND r.source_id=p_of::text))
      OR EXISTS(SELECT 1 FROM public.commande_fournisseur_ligne_besoin b WHERE (b.besoin_of_id=p_of OR b.of_id=p_of) AND NOT b.annule)
      OR EXISTS(SELECT 1 FROM public.production_purchase_preparations p WHERE p.of_id=p_of AND p.status<>'PERIMEE')
      OR EXISTS(SELECT 1 FROM public.subcontract_work_packages p WHERE p.of_operation_id IN(SELECT id FROM ops))
      THEN 'Des engagements matière, achat ou sous-traitance doivent être rapprochés.'
    WHEN EXISTS(SELECT 1 FROM public.production_consolidation_allocations a WHERE a.source_of_id=p_of AND a.state='ACTIVE')
      OR EXISTS(SELECT 1 FROM public.production_consolidations c WHERE c.producer_of_id=p_of)
      OR EXISTS(SELECT 1 FROM public.of_component_requirements r WHERE (r.consuming_of_id=p_of OR r.component_of_id=p_of) AND r.status<>'CANCELLED')
      OR EXISTS(SELECT 1 FROM public.ordres_fabrication child WHERE child.parent_of_id=p_of AND child.statut<>'ANNULE')
      OR o.technical_preparation->>'supplied_by_internal_contract'='true'
      THEN 'Des liens d’assemblage ou de regroupement engagent cette définition.'
    WHEN NOT EXISTS(SELECT 1 FROM public.of_revisions r WHERE r.of_id=p_of AND r.statut='ACTIVE')
      THEN 'La révision active de cet OF est introuvable.'
    WHEN EXISTS(SELECT 1 FROM public.of_operations p WHERE p.of_id=p_of AND p.revision_id IS NULL)
      THEN 'Une phase historique de cet OF ne porte pas de révision vérifiable.'
  END FROM public.ordres_fabrication o WHERE o.id=p_of
$$;

-- Keep the existing first-attachment guard unchanged for every other transition.
DROP TRIGGER trg_prevent_of_technical_snapshot_mutation ON public.ordres_fabrication;
CREATE TRIGGER trg_prevent_of_technical_snapshot_mutation
  BEFORE UPDATE OF piece_technique_version_id, technical_snapshot, technical_snapshot_sha256, technical_snapshot_at
  ON public.ordres_fabrication FOR EACH ROW
  WHEN (NEW.technical_snapshot IS NOT NULL OR OLD.technical_snapshot IS NULL)
  EXECUTE FUNCTION public.fn_prevent_of_technical_snapshot_mutation();

CREATE FUNCTION public.guard_preplan_snapshot_detachment() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog AS $$
BEGIN
  IF TG_TABLE_NAME='ordres_fabrication' THEN
    IF NEW.statut::text='BROUILLON' AND NEW.technical_readiness='INCOMPLETE' AND NEW.piece_technique_version_id IS NULL
      AND NEW.technical_snapshot_sha256 IS NULL AND NEW.technical_snapshot_at IS NULL AND EXISTS(
        SELECT 1 FROM public.of_preplan_dossier_revisions h WHERE h.of_id=OLD.id AND h.correction_xid=pg_current_xact_id()
          AND h.snapshot=OLD.technical_snapshot AND h.snapshot_sha256=OLD.technical_snapshot_sha256
          AND h.snapshot_at=OLD.technical_snapshot_at AND h.old_version_id=OLD.piece_technique_version_id) THEN RETURN NEW; END IF;
  ELSIF TG_OP='DELETE' THEN
    IF EXISTS(SELECT 1 FROM public.of_preplan_dossier_revisions h WHERE h.of_id=OLD.of_id
      AND h.correction_xid=pg_current_xact_id() AND h.snapshot=OLD.snapshot AND h.snapshot_sha256=OLD.snapshot_sha256
      AND h.old_version_id=OLD.piece_technique_version_id AND h.companion_created_at=OLD.created_at
      AND h.companion_created_by IS NOT DISTINCT FROM OLD.created_by) THEN RETURN OLD; END IF;
  END IF;
  RAISE EXCEPTION 'OF technical snapshot is immutable outside a recorded preplanning correction' USING ERRCODE='55000';
END $$;
CREATE TRIGGER guard_preplan_detachment BEFORE UPDATE ON public.ordres_fabrication FOR EACH ROW
  WHEN(OLD.technical_snapshot IS NOT NULL AND NEW.technical_snapshot IS NULL)
  EXECUTE FUNCTION public.guard_preplan_snapshot_detachment();
DROP TRIGGER trg_prevent_of_snapshot_record_mutation ON public.of_technical_snapshots;
CREATE TRIGGER trg_prevent_of_snapshot_record_mutation BEFORE UPDATE OR DELETE ON public.of_technical_snapshots
  FOR EACH ROW EXECUTE FUNCTION public.guard_preplan_snapshot_detachment();

-- Narrow command: actor, source hash, timestamp, target revision and reason are all
-- required. No UPDATE/DELETE access to the history table is granted to the API.
CREATE FUNCTION public.reopen_of_preplan_dossier(p_of bigint,p_expected timestamptz,p_hash text,p_version uuid,p_reason text,p_actor integer)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE o public.ordres_fabrication; r public.of_revisions; why text; successor uuid;
BEGIN
  PERFORM revision FROM public.planning_central_settings WHERE singleton FOR UPDATE;
  SELECT * INTO STRICT o FROM public.ordres_fabrication WHERE id=p_of FOR UPDATE;
  IF o.updated_at IS DISTINCT FROM p_expected OR o.technical_snapshot_sha256 IS DISTINCT FROM p_hash THEN
    RAISE EXCEPTION 'OF_DOSSIER_CHANGED' USING ERRCODE='P0001';
  END IF;
  PERFORM id FROM public.of_operations WHERE of_id=p_of ORDER BY id FOR UPDATE;
  why:=public.of_preplan_correction_blocker(p_of);
  IF why IS NOT NULL THEN RAISE EXCEPTION 'OF_CORRECTION_BLOCKED: %',why; END IF;
  PERFORM id FROM public.piece_technique_versions WHERE id=p_version AND piece_technique_id=o.piece_technique_id AND statut<>'OBSOLETE' FOR SHARE;
  IF NOT FOUND THEN RAISE EXCEPTION 'OF_CORRECTION_VERSION_INVALID'; END IF;
  SELECT * INTO STRICT r FROM public.of_revisions WHERE of_id=p_of AND statut='ACTIVE' FOR UPDATE;
  INSERT INTO public.of_preplan_dossier_revisions(revision_id,of_id,old_version_id,next_version_id,snapshot,snapshot_sha256,snapshot_at,
    companion_created_at,companion_created_by,preparation,quantity,validated_at,validated_by,reason,corrected_by)
    SELECT r.id,o.id,o.piece_technique_version_id,p_version,s.snapshot,s.snapshot_sha256,o.technical_snapshot_at,
      s.created_at,s.created_by,o.technical_preparation,o.quantite_lancee,o.technical_validated_at,o.technical_validated_by,p_reason,p_actor
    FROM public.of_technical_snapshots s WHERE s.of_id=o.id AND s.snapshot=o.technical_snapshot
      AND s.snapshot_sha256=o.technical_snapshot_sha256 AND s.piece_technique_version_id=o.piece_technique_version_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'OF_CORRECTION_HISTORY_INCONSISTENT'; END IF;
  UPDATE public.of_revisions SET statut='OBSOLETE',superseded_at=now() WHERE id=r.id;
  INSERT INTO public.of_revisions(of_id,revision_rank,revision_code,statut,snapshot,snapshot_sha256,motif,author_user_id,activated_at)
    VALUES(p_of,r.revision_rank+1,'R'||CASE WHEN r.revision_rank+1<10 THEN '0' ELSE '' END||(r.revision_rank+1)::text,
      'ACTIVE',jsonb_build_object('origin','PREPLAN_CORRECTION','previous_revision_id',r.id,'selected_version_id',p_version),
      encode(sha256(convert_to(jsonb_build_object('origin','PREPLAN_CORRECTION','previous_revision_id',r.id,'selected_version_id',p_version)::text,'UTF8')),'hex'),
      p_reason,p_actor,now()) RETURNING id INTO successor;
  UPDATE public.of_revisions SET superseded_by=successor WHERE id=r.id;
  UPDATE public.of_dossier_validations SET invalidated_at=now(),invalidation_reason=p_reason WHERE of_id=p_of AND invalidated_at IS NULL;
  DELETE FROM public.of_technical_snapshots WHERE of_id=p_of;
  UPDATE public.ordres_fabrication SET piece_technique_version_id=NULL,technical_snapshot=NULL,technical_snapshot_sha256=NULL,
    technical_snapshot_at=NULL,technical_readiness='INCOMPLETE',technical_validated_at=NULL,technical_validated_by=NULL,
    technical_submitted_at=NULL,technical_submitted_by=NULL,updated_at=clock_timestamp(),updated_by=p_actor,
    technical_preparation=jsonb_strip_nulls(jsonb_build_object('source',o.technical_preparation->'source',
      'assembly_feature_enabled',o.technical_preparation->'assembly_feature_enabled','selected_version_id',p_version,
      'version_selection_mode','MANUAL')) WHERE id=p_of;
END $$;
REVOKE ALL ON FUNCTION public.reopen_of_preplan_dossier(bigint,timestamptz,text,uuid,text,integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.reopen_of_preplan_dossier(bigint,timestamptz,text,uuid,text,integer) TO cerp_app;
REVOKE ALL ON public.of_preplan_dossier_revisions FROM PUBLIC,cerp_app;
GRANT SELECT ON public.of_preplan_dossier_revisions TO cerp_app;
COMMIT;
