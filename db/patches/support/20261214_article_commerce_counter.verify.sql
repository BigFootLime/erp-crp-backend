BEGIN READ ONLY;
SET LOCAL statement_timeout='30s';
DO $verify$
BEGIN
 IF NOT ((-- Read-only. Do not call nextval or the lazy sequence initializer.
WITH target AS (
  SELECT to_regclass('public.cerp_code_issue_'||md5('ART:PIECECOMMERCE')||'_seq') AS seq
)
SELECT EXISTS (SELECT 1 FROM pg_sequence s WHERE s.seqrelid=target.seq AND s.seqincrement=1 AND NOT s.seqcycle)
  AND NOT EXISTS (
    SELECT 1 FROM pg_class c
    CROSS JOIN LATERAL aclexplode(coalesce(c.relacl,acldefault('S',c.relowner))) a
    JOIN pg_roles r ON r.oid=a.grantee
    WHERE c.oid='public.cerp_business_code_issue_seq'::regclass
      AND a.privilege_type IN ('USAGE','UPDATE')
      AND has_table_privilege(a.grantee,'public.articles','INSERT')
      AND NOT has_sequence_privilege(a.grantee,target.seq,'USAGE')
  ) AS article_commerce_counter_ready
FROM target) IS TRUE) THEN
    RAISE EXCEPTION 'Compteur article de commerce non disponible';
 END IF;
END $verify$;
-- Read-only. Do not call nextval or the lazy sequence initializer.
WITH target AS (
  SELECT to_regclass('public.cerp_code_issue_'||md5('ART:PIECECOMMERCE')||'_seq') AS seq
)
SELECT EXISTS (SELECT 1 FROM pg_sequence s WHERE s.seqrelid=target.seq AND s.seqincrement=1 AND NOT s.seqcycle)
  AND NOT EXISTS (
    SELECT 1 FROM pg_class c
    CROSS JOIN LATERAL aclexplode(coalesce(c.relacl,acldefault('S',c.relowner))) a
    JOIN pg_roles r ON r.oid=a.grantee
    WHERE c.oid='public.cerp_business_code_issue_seq'::regclass
      AND a.privilege_type IN ('USAGE','UPDATE')
      AND has_table_privilege(a.grantee,'public.articles','INSERT')
      AND NOT has_sequence_privilege(a.grantee,target.seq,'USAGE')
  ) AS article_commerce_counter_ready
FROM target;

ROLLBACK;
