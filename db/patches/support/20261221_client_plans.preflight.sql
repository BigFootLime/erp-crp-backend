\set ON_ERROR_STOP 1
BEGIN READ ONLY;
SET LOCAL statement_timeout='45s';
SELECT relname,reltuples::bigint AS estimated_rows,pg_total_relation_size(oid) AS bytes
FROM pg_class WHERE oid IN ('public.piece_technique_versions'::regclass,'public.articles'::regclass,
 'public.ordres_fabrication'::regclass,'public.stock_reservations'::regclass,'public.lots'::regclass);
SELECT count(*) AS historical_counters, count(*) FILTER(WHERE code_metier ~* '-(R|V)[0-9]+$') AS ambiguous_suffixes
 FROM public.piece_technique_versions WHERE version_interne IS NOT NULL;
SELECT id,piece_technique_id,code_metier,indice FROM public.piece_technique_versions
 WHERE code_metier ~* '-(R|V)[0-9]+$' ORDER BY piece_technique_id,id;
SELECT id,lot_code FROM public.lots WHERE piece_technique_version_id IS NULL AND article_id IN (
 SELECT article_id FROM public.pieces_techniques WHERE article_id IS NOT NULL);
SELECT upper(code_metier),count(DISTINCT piece_technique_id) FROM public.piece_technique_versions
 WHERE code_metier IS NOT NULL GROUP BY upper(code_metier) HAVING count(DISTINCT piece_technique_id)>1;
SELECT tgname,tgenabled FROM pg_trigger WHERE tgname IN ('trg_assign_piece_technique_internal_version','trg_articles_master_data_guard');
ROLLBACK;
