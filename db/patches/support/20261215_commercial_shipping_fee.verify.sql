-- Read only. On the initial upgrade, before any application writes, both counts must be 0.
SELECT current_database() AS database,
  (SELECT count(*) FROM public.commande_client WHERE shipping_fee_ht IS NOT NULL OR shipping_fee_tax_rate_percent IS NOT NULL) AS configured,
  (SELECT count(*) FROM public.facture_shipping_charges) AS billed,
  has_table_privilege('cerp_app','public.facture_shipping_charges','SELECT')
   AND has_table_privilege('cerp_app','public.facture_shipping_charges','INSERT')
   AND NOT has_table_privilege('cerp_app','public.facture_shipping_charges','UPDATE,DELETE,TRUNCATE')
   AND has_function_privilege('cerp_app','public.order_shipping_started(bigint)','EXECUTE') AS grant_scope_ok,
  (SELECT count(*)=3 FROM pg_trigger WHERE NOT tgisinternal AND tgenabled IN ('O','A')
    AND tgrelid IN ('public.commande_client'::regclass,'public.facture_ligne'::regclass,'public.facture_shipping_charges'::regclass)
    AND tgname IN ('order_shipping_fee_frozen','facture_shipping_line_frozen','facture_shipping_charge_guard')) AS guards_enabled;
SELECT count(*) AS mismatches
FROM public.facture_shipping_charges b
JOIN public.commande_client c ON c.id=b.commande_id
JOIN public.facture_ligne l ON l.id=b.facture_ligne_id
WHERE l.facture_id IS DISTINCT FROM b.facture_id OR l.total_ht IS DISTINCT FROM c.shipping_fee_ht
   OR l.tax_amount IS DISTINCT FROM round(c.shipping_fee_ht*c.shipping_fee_tax_rate_percent/100,2)
   OR l.total_ttc IS DISTINCT FROM l.total_ht+l.tax_amount
   OR l.snapshot_json->>'shipping_delivery_line_id' IS DISTINCT FROM b.delivery_line_id::text;
