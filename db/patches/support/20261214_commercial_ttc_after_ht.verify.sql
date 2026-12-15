BEGIN READ ONLY;
SET LOCAL statement_timeout='30s';
DO $verify$
BEGIN
 IF NOT ((SELECT count(*)=2 AND bool_and(ttc_writable AND (NOT ht_generated OR rounding_trigger)) FROM (-- A generated HT on the historical schema requires the TTC calculation
-- trigger. In the ordinary test schema both amounts are written by the API.
SELECT c.relname, ttc.attgenerated='' AS ttc_writable,
       EXISTS(SELECT 1 FROM pg_trigger t WHERE t.tgrelid=c.oid
         AND t.tgname='cerp_line_ttc_after_ht_1412' AND t.tgenabled IN ('O','A')
         AND t.tgfoid='public.cerp_line_ttc_after_ht_1412()'::regprocedure) AS rounding_trigger,
       ht.attgenerated='s' AS ht_generated
FROM pg_class c
JOIN pg_attribute ttc ON ttc.attrelid=c.oid AND ttc.attname='total_ttc' AND NOT ttc.attisdropped
JOIN pg_attribute ht ON ht.attrelid=c.oid AND ht.attname='total_ht' AND NOT ht.attisdropped
WHERE c.oid IN ('public.commande_ligne'::regclass,'public.devis_ligne'::regclass)
ORDER BY c.relname) status) IS TRUE) THEN
    RAISE EXCEPTION 'Contrat de calcul TTC après arrondi HT incomplet';
 END IF;
END $verify$;
-- A generated HT on the historical schema requires the TTC calculation
-- trigger. In the ordinary test schema both amounts are written by the API.
SELECT c.relname, ttc.attgenerated='' AS ttc_writable,
       EXISTS(SELECT 1 FROM pg_trigger t WHERE t.tgrelid=c.oid
         AND t.tgname='cerp_line_ttc_after_ht_1412' AND t.tgenabled IN ('O','A')
         AND t.tgfoid='public.cerp_line_ttc_after_ht_1412()'::regprocedure) AS rounding_trigger,
       ht.attgenerated='s' AS ht_generated
FROM pg_class c
JOIN pg_attribute ttc ON ttc.attrelid=c.oid AND ttc.attname='total_ttc' AND NOT ttc.attisdropped
JOIN pg_attribute ht ON ht.attrelid=c.oid AND ht.attname='total_ht' AND NOT ht.attisdropped
WHERE c.oid IN ('public.commande_ligne'::regclass,'public.devis_ligne'::regclass)
ORDER BY c.relname;

ROLLBACK;
