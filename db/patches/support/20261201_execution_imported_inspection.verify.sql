SELECT md5(replace(p.prosrc, E'\r', '')) = 'cc0eb839ba961399cc8b796e7e2b53d0' AS expected_guard,
       ARRAY(SELECT t.tgrelid::regclass::text FROM pg_trigger t
             WHERE t.tgfoid = p.oid AND NOT t.tgisinternal AND t.tgenabled IN ('O','A')
             ORDER BY t.tgrelid::regclass::text) AS active_tables
FROM pg_proc p
WHERE p.oid = 'public.fn_guard_preparation_execution_712()'::regprocedure;
