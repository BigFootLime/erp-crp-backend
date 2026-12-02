SELECT md5(replace(p.prosrc, E'\r', '')) = 'fa2d26b1307ee731a84092e5df911ffa' AS expected_guard,
       ARRAY(SELECT t.tgrelid::regclass::text FROM pg_trigger t
             WHERE t.tgfoid = p.oid AND NOT t.tgisinternal AND t.tgenabled IN ('O','A')
             ORDER BY t.tgrelid::regclass::text) AS active_tables
FROM pg_proc p
WHERE p.oid = 'public.fn_guard_preparation_execution_712()'::regprocedure;
