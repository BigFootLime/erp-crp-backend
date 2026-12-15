-- REC-1412-C01 A-031. The 1423 seed excluded PIECE_COMMERCE because it
-- contains an underscore. The application uses the normalized PIECECOMMERCE.
-- Pre-create just this scope. No CREATE privilege is needed at runtime.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

DO $$
DECLARE
  scope constant text := 'ART:PIECECOMMERCE';
  counter_name constant text := 'cerp_code_issue_' || md5(scope) || '_seq';
  counter regclass;
  used bigint;
  current_value bigint;
  called boolean;
  consumer record;
BEGIN
  IF to_regprocedure('public.fn_business_code_scope_sequence(text)') IS NULL OR
     to_regclass('public.cerp_business_code_issue_seq') IS NULL THEN
    RAISE EXCEPTION 'Apply independent business code counters (1423) first';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('cerp-business-code:' || scope, 0));
  counter := to_regclass(format('public.%I',counter_name));
  -- articles_code_lower_idx supports this prefix even with a non-C collation.
  SELECT coalesce(max(substring(code FROM '^ART-PIECECOMMERCE-([0-9]+)$')::bigint),0)
    INTO used FROM public.articles WHERE lower(code) LIKE 'art-piececommerce-%';

  IF counter IS NULL THEN
    EXECUTE format('CREATE SEQUENCE public.%I AS bigint INCREMENT 1 MINVALUE 1 START WITH %s NO CYCLE CACHE 1',counter_name,used+1);
    EXECUTE format('COMMENT ON SEQUENCE public.%I IS %L',counter_name,'Business-code scope: ' || scope);
    counter := to_regclass(format('public.%I',counter_name));
  ELSE
    EXECUTE format('SELECT last_value,is_called FROM %s',counter) INTO current_value,called;
    IF current_value < used OR (current_value = used AND NOT called) THEN
      RAISE EXCEPTION 'Existing PIECECOMMERCE counter behind issued numbers. Review counter under maintenance.';
    END IF;
  END IF;

  -- Only existing article writers already entitled to allocate business codes.
  FOR consumer IN
    SELECT DISTINCT r.rolname FROM pg_class c
    CROSS JOIN LATERAL aclexplode(coalesce(c.relacl,acldefault('S',c.relowner))) a
    JOIN pg_roles r ON r.oid=a.grantee
    WHERE c.oid='public.cerp_business_code_issue_seq'::regclass
      AND a.privilege_type IN ('USAGE','UPDATE')
      AND has_table_privilege(a.grantee,'public.articles','INSERT')
      AND NOT has_sequence_privilege(a.grantee,counter,'USAGE')
  LOOP
    EXECUTE format('GRANT USAGE ON SEQUENCE %s TO %I',counter,consumer.rolname);
  END LOOP;
END $$;
COMMIT;
