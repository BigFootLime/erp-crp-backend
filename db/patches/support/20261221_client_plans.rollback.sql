\set ON_ERROR_STOP 1
-- Before the first business write only. Never discard an authorization or an imported plan.
BEGIN;
SET LOCAL lock_timeout='4s';
LOCK TABLE public.piece_technique_versions,public.plan_reviews,public.plan_code_history IN ACCESS EXCLUSIVE MODE;
DO $guard$
BEGIN
 IF EXISTS(SELECT 1 FROM public.piece_technique_versions WHERE client_plan_import OR plan_version IS NOT NULL OR sans_version)
 OR EXISTS(SELECT 1 FROM public.plan_reviews) OR EXISTS(SELECT 1 FROM public.plan_code_history)
 OR EXISTS(SELECT 1 FROM public.plan_events)
 THEN RAISE EXCEPTION 'Client plan data present. Reconcile from backup or use a forward fix.'; END IF;
END $guard$;
CREATE OR REPLACE FUNCTION public.fn_articles_master_data_guard()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF OLD.code IS DISTINCT FROM NEW.code THEN
    RAISE EXCEPTION 'ARTICLE_CODE_IMMUTABLE: Article code is immutable' USING ERRCODE = '23514';
  END IF;

  IF NEW.row_version <= OLD.row_version THEN
    NEW.row_version := OLD.row_version + 1;
  END IF;

  IF NEW.is_active = true THEN
    NEW.archived_at := NULL;
    NEW.archived_by := NULL;
    NEW.archive_reason := NULL;
  ELSIF OLD.is_active = true AND NEW.archived_at IS NULL THEN
    NEW.archived_at := now();
  END IF;

  RETURN NEW;
END;
$$;


DROP TRIGGER plan_check_execution ON public.production_pointages;
DROP TRIGGER plan_check_operation ON public.of_operations;
DROP FUNCTION public.plan_of_execution_guard();
DROP VIEW public.plan_of_actions;
DROP TRIGGER plan_credit_after_receipt ON public.of_output_lots;
DROP FUNCTION public.plan_of_credit();
DROP TRIGGER plan_article_alias ON public.articles;
DROP TRIGGER plan_piece_alias ON public.pieces_techniques;
DROP FUNCTION public.plan_code_owner_guard();
DROP VIEW public.plan_usage;
DROP TABLE public.plan_reservations, public.plan_lot_limits, public.plan_events, public.plan_agreements,
 public.plan_reviews, public.plan_code_history;
ALTER TABLE public.piece_technique_versions DROP COLUMN client_plan_import,DROP COLUMN sans_version,DROP COLUMN plan_version;
CREATE TRIGGER trg_assign_piece_technique_internal_version BEFORE INSERT ON public.piece_technique_versions
 FOR EACH ROW EXECUTE FUNCTION public.fn_assign_piece_technique_internal_version();
COMMIT;
