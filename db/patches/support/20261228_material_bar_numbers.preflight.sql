SELECT count(*) AS total, count(*) FILTER(WHERE receipt_bar_code IS NULL) AS a_numeroter,
  count(DISTINCT stock_batch_id) AS positions, pg_total_relation_size('public.stock_material_bars') AS octets
FROM public.stock_material_bars;
SELECT count(*) AS anciens_lots_sans_prefixe FROM public.lots l WHERE l.lot_code !~ '^MP-[0-9]{4,}$'
 AND EXISTS(SELECT FROM public.stock_batches p JOIN public.stock_material_bars b ON b.stock_batch_id=p.id
  WHERE p.lot_id=l.id AND b.receipt_bar_code IS NULL);
SELECT tgname,tgenabled FROM pg_trigger WHERE tgrelid='public.stock_material_bars'::regclass AND NOT tgisinternal;
SELECT relname,pg_get_userbyid(relowner) AS proprietaire,pg_total_relation_size(oid) AS octets FROM pg_class
 WHERE oid IN ('public.stock_received_bar_counters'::regclass,'public.stock_lot_code_counters'::regclass,'public.stock_material_bars'::regclass);
SELECT count(*) AS etiquettes_anciennes FROM public.identification_labels
WHERE entity_type='STOCK_MATERIAL_BAR' AND human_code LIKE 'BAR-%';
