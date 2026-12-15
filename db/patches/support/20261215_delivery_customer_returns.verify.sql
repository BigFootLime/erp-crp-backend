-- Read only. Before deployment the existing objects must be present, capacities and scope reviewed.
SELECT to_regprocedure('public.fn_protect_stock_immutable_evidence()') IS NOT NULL AS immutable_guard,
       to_regclass('public.delivery_customer_returns') IS NOT NULL AS return_ledger,
       (SELECT count(*) FROM public.emplacements e JOIN public.magasins m ON m.id=e.magasin_id
        JOIN public.locations l ON l.id=e.location_id WHERE e.location_type='QUARANTINE' AND e.is_active
        AND m.is_active AND m.stock_scope='NEW' AND e.allow_inbound AND e.allow_outbound AND NOT e.is_scrap
        AND l.warehouse_id IS NOT NULL) AS quarantine_count_expected_one;
SELECT relname,reltuples::bigint AS estimated_rows,pg_total_relation_size(oid) AS bytes
  FROM pg_catalog.pg_class WHERE relnamespace='public'::regnamespace
  AND relname IN ('bon_livraison','bon_livraison_ligne','bon_livraison_ligne_allocations','stock_movement_lines',
    'stock_movements','stock_batches','lots','users','delivery_customer_returns') ORDER BY relname;

-- After application only. All predicates should be true.
SELECT has_table_privilege('cerp_app','public.delivery_customer_returns','SELECT')
   AND has_table_privilege('cerp_app','public.delivery_customer_returns','INSERT')
   AND NOT has_table_privilege('cerp_app','public.delivery_customer_returns','UPDATE,DELETE,TRUNCATE') AS append_only,
  (SELECT count(*)=9 AND bool_and(convalidated) FROM pg_constraint
   WHERE conrelid='public.delivery_customer_returns'::regclass AND contype='f') AS references_valid,
  (SELECT count(*)=4 FROM pg_trigger WHERE NOT tgisinternal AND tgenabled IN ('O','A')
    AND tgrelid IN ('public.delivery_customer_returns'::regclass,'public.lots'::regclass,'public.stock_batches'::regclass)
    AND tgname IN ('delivery_customer_returns_verify','delivery_customer_returns_immutable',
      'delivery_customer_return_lot_release','delivery_customer_return_batch_debit')) AS guards_enabled,
  (SELECT bool_and(indisvalid AND indisready) FROM pg_index WHERE indrelid='public.delivery_customer_returns'::regclass) AS indexes_valid;
