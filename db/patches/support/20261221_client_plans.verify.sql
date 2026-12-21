\set ON_ERROR_STOP 1
BEGIN READ ONLY;
DO $verify$
BEGIN
 IF EXISTS(SELECT 1 FROM pg_trigger WHERE tgname='trg_assign_piece_technique_internal_version')
 OR (SELECT count(*) FROM pg_trigger WHERE tgname IN ('plan_article_alias','plan_piece_alias','plan_credit_after_receipt','plan_check_execution','plan_check_operation') AND tgenabled IN ('O','A'))<>5
 OR NOT has_table_privilege('cerp_app','public.plan_usage','SELECT')
 OR EXISTS(SELECT 1 FROM public.piece_technique_versions WHERE client_plan_import AND
   ((plan_version IS NULL)<>sans_version OR version_interne IS NOT NULL))
 THEN RAISE EXCEPTION 'Plan migration incomplete'; END IF;
 IF EXISTS(SELECT 1 FROM public.plan_agreements a JOIN public.plan_usage u ON u.agreement_id=a.id
   GROUP BY a.id HAVING sum(u.used)>a.ceiling)
 THEN RAISE EXCEPTION 'Plan agreement overdrawn'; END IF;
END $verify$;
ROLLBACK;
