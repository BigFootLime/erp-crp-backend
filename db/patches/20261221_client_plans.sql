BEGIN;
SET LOCAL lock_timeout='4s';
ALTER TABLE public.piece_technique_versions
 ADD COLUMN IF NOT EXISTS plan_version text CHECK (plan_version ~ '^[A-Za-z0-9]{1,32}$'),
 ADD COLUMN IF NOT EXISTS sans_version boolean NOT NULL DEFAULT false,
 ADD COLUMN IF NOT EXISTS client_plan_import boolean NOT NULL DEFAULT false;
CREATE TABLE IF NOT EXISTS public.plan_code_history(
 kind text NOT NULL CHECK(kind IN ('piece','article')), code text NOT NULL, owner_id uuid NOT NULL,
 recorded_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY(kind,code)
);
CREATE TABLE IF NOT EXISTS public.plan_reviews(
 target_id uuid PRIMARY KEY REFERENCES public.piece_technique_versions(id),
 source_id uuid NOT NULL REFERENCES public.piece_technique_versions(id),
 decisions jsonb NOT NULL, reviewed_by int NOT NULL, reviewed_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS public.plan_agreements(
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(), target_id uuid NOT NULL REFERENCES public.plan_reviews(target_id),
 client_id text NOT NULL, authorized_on date NOT NULL, note text NOT NULL CHECK(length(trim(note))>0),
 proof_id uuid REFERENCES public.ged_documents(id), ceiling numeric CHECK(ceiling>0),
 orders jsonb NOT NULL DEFAULT '{}', included_of bigint[] NOT NULL DEFAULT '{}',
 revoked_at timestamptz, revision integer NOT NULL DEFAULT 1, updated_by int NOT NULL,
 updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS plan_agreements_target ON public.plan_agreements(target_id);
CREATE TABLE IF NOT EXISTS public.plan_lot_limits(
 agreement_id uuid NOT NULL REFERENCES public.plan_agreements(id),lot_id uuid NOT NULL REFERENCES public.lots(id),
 qty numeric NOT NULL CHECK(qty>=0),PRIMARY KEY(agreement_id,lot_id)
);
CREATE TABLE IF NOT EXISTS public.plan_events(
 id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,target_id uuid NOT NULL,
 actor int NOT NULL, action text NOT NULL, details jsonb NOT NULL, created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS plan_events_target ON public.plan_events(target_id);
CREATE TABLE IF NOT EXISTS public.plan_reservations(
 reservation_id uuid PRIMARY KEY REFERENCES public.stock_reservations(id), agreement_id uuid NOT NULL REFERENCES public.plan_agreements(id),
 order_id bigint NOT NULL, lot_id uuid NOT NULL, recorded_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS plan_usage_by_agreement ON public.plan_reservations(agreement_id,order_id,lot_id);
CREATE OR REPLACE VIEW public.plan_usage AS
 SELECT p.*, CASE WHEN r.status='ACTIVE' THEN r.qty_reserved ELSE r.qty_consumed END AS used,
 r.qty_consumed AS shipped FROM public.plan_reservations p JOIN public.stock_reservations r ON r.id=p.reservation_id;
-- Only a newly validated definition can rename its own manufactured article.
CREATE OR REPLACE FUNCTION public.fn_articles_master_data_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF OLD.code IS DISTINCT FROM NEW.code AND NOT EXISTS (
   SELECT 1 FROM public.pieces_techniques p JOIN public.piece_technique_versions v ON v.piece_technique_id=p.id
   WHERE p.article_id=OLD.id AND v.statut='APPLICABLE' AND v.client_plan_import
     AND p.code_piece=v.code_metier AND NEW.code='ART-FAB-'||v.code_metier
     AND EXISTS(SELECT 1 FROM public.plan_code_history h WHERE h.kind='article' AND h.owner_id=OLD.id AND h.code=OLD.code)
 ) THEN RAISE EXCEPTION 'ARTICLE_CODE_IMMUTABLE: Article code is immutable' USING ERRCODE='23514'; END IF;
 IF NEW.row_version<=OLD.row_version THEN NEW.row_version:=OLD.row_version+1; END IF;
 IF NEW.is_active THEN NEW.archived_at:=NULL; NEW.archived_by:=NULL; NEW.archive_reason:=NULL;
 ELSIF OLD.is_active AND NEW.archived_at IS NULL THEN NEW.archived_at:=now(); END IF;
 RETURN NEW;
END $$;
CREATE OR REPLACE FUNCTION public.plan_of_credit() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE delta numeric;
BEGIN
 delta:=NEW.qty_ok-CASE WHEN TG_OP='UPDATE' THEN OLD.qty_ok ELSE 0 END;
 IF delta>0 THEN
 INSERT INTO public.plan_lot_limits(agreement_id,lot_id,qty)
 SELECT a.id,NEW.lot_id,delta FROM public.plan_agreements a JOIN public.plan_reviews r ON a.target_id=r.target_id
 JOIN public.lots l ON l.id=NEW.lot_id
 JOIN public.v_technical_stock_compatibility_832 c ON c.stock_version_id=l.piece_technique_version_id AND c.target_version_id=r.source_id
 WHERE NEW.of_id=ANY(a.included_of) AND a.revoked_at IS NULL
 ON CONFLICT(agreement_id,lot_id) DO UPDATE SET qty=plan_lot_limits.qty+excluded.qty;
 END IF;
 RETURN NEW;
END $$;
CREATE OR REPLACE TRIGGER plan_credit_after_receipt AFTER INSERT OR UPDATE OF qty_ok ON public.of_output_lots
 FOR EACH ROW EXECUTE FUNCTION public.plan_of_credit();
GRANT SELECT,INSERT ON public.plan_events,public.plan_code_history,public.plan_reservations TO cerp_app;
GRANT SELECT,INSERT,UPDATE ON public.plan_reviews,public.plan_agreements,public.plan_lot_limits TO cerp_app;
GRANT SELECT ON public.plan_usage TO cerp_app;
DROP TRIGGER IF EXISTS trg_assign_piece_technique_internal_version ON public.piece_technique_versions;
CREATE INDEX IF NOT EXISTS plan_lot_limits_lot ON public.plan_lot_limits(lot_id);
CREATE OR REPLACE FUNCTION public.plan_code_owner_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE identifier text;
BEGIN
 identifier:=to_jsonb(NEW)->>TG_ARGV[1];
 IF EXISTS(SELECT 1 FROM public.plan_code_history WHERE kind=TG_ARGV[0] AND code=identifier AND owner_id<>NEW.id)
 THEN RAISE EXCEPTION 'PLAN_CODE_RESERVED: Code historique réservé' USING ERRCODE='23505'; END IF;
 RETURN NEW;
END $$;
CREATE OR REPLACE TRIGGER plan_article_alias BEFORE INSERT OR UPDATE OF code ON public.articles
 FOR EACH ROW EXECUTE FUNCTION public.plan_code_owner_guard('article','code');
CREATE OR REPLACE TRIGGER plan_piece_alias BEFORE INSERT OR UPDATE OF code_piece ON public.pieces_techniques
 FOR EACH ROW EXECUTE FUNCTION public.plan_code_owner_guard('piece','code_piece');
CREATE OR REPLACE VIEW public.plan_of_actions AS
 SELECT DISTINCT ON (j.key) j.key::bigint AS of_id, j.value AS decision, r.target_id, t.code_metier,
 CASE j.value WHEN 'pause' THEN 'OF suspendu' WHEN 'restart' THEN 'Préparation à reprendre sur le nouveau plan'
 WHEN 'stop' THEN 'Arrêt demandé · solder les opérations en cours'
 ELSE 'Poursuite sur le plan précédent' END || ' · nouveau plan ' || t.code_metier AS message
 FROM public.plan_reviews r
 JOIN public.piece_technique_versions t ON t.id=r.target_id AND t.statut IN ('APPLICABLE','OBSOLETE')
 CROSS JOIN LATERAL jsonb_each_text(r.decisions->'jobs') j
 ORDER BY j.key,t.created_at DESC,r.reviewed_at DESC;
GRANT SELECT ON public.plan_of_actions TO cerp_app;

-- Keep execution evidence intact. Supervisors still close open time segments through the workshop.
CREATE OR REPLACE FUNCTION public.plan_of_execution_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE warning text;
BEGIN
 IF NEW.status='RUNNING' AND (TG_OP='INSERT' OR OLD.status IS DISTINCT FROM NEW.status) THEN
   SELECT a.message INTO warning FROM public.plan_of_actions a JOIN public.ordres_fabrication o ON o.id=a.of_id
    WHERE a.of_id=NEW.of_id AND a.decision<>'continue'
    AND NOT (a.decision='restart' AND o.piece_technique_version_id IS NOT DISTINCT FROM a.target_id);
   IF FOUND THEN RAISE EXCEPTION 'PLAN_OF_BLOCKED: %',warning USING ERRCODE='23514'; END IF;
 END IF;
 RETURN NEW;
END $$;
CREATE OR REPLACE TRIGGER plan_check_execution BEFORE INSERT OR UPDATE OF status ON public.production_pointages
 FOR EACH ROW EXECUTE FUNCTION public.plan_of_execution_guard();
CREATE OR REPLACE TRIGGER plan_check_operation BEFORE INSERT OR UPDATE OF status ON public.of_operations
 FOR EACH ROW EXECUTE FUNCTION public.plan_of_execution_guard();
COMMIT;
