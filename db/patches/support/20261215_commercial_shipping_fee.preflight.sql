-- Read only. Inspect each company's schema before enabling shipping amounts.
SELECT current_database() AS database, current_user AS operator,
       to_regrole('cerp_app') IS NOT NULL AS application_role,
       to_regclass('public.facture_shipping_charges') IS NULL AS new_table_absent,
       to_regprocedure('public.order_shipping_started(bigint)') IS NULL AS new_function_absent,
       NOT EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid='public.commande_client'::regclass
         AND NOT attisdropped AND attname IN ('shipping_fee_ht','shipping_fee_tax_rate_percent')) AS new_columns_absent;
WITH required(rel,cols) AS (VALUES
 ('commande_client','id numero client_id order_type fulfilment_mode currency ar_sent_at total_ht total_ttc'),
 ('commande_ligne','id commande_id'),('bon_livraison','id commande_id client_id'),
 ('bon_livraison_ligne','id bon_livraison_id commande_ligne_id'),
 ('facture','id document_status statut client_id currency'),
 ('facture_ligne','id facture_id quantite prix_unitaire_ht remise_ligne taux_tva total_ht tax_amount total_ttc snapshot_json'),
 ('facture_source_allocations','facture_id source_id source_type source_line_id allocation_status'),('users','id'))
SELECT r.rel,pg_get_userbyid(c.relowner) AS owner,c.reltuples AS estimated_rows,
  array_agg(col.name ORDER BY col.name) FILTER(WHERE a.attname IS NULL) AS missing_columns,
  format_type(id.atttypid,id.atttypmod) AS id_type
FROM required r CROSS JOIN LATERAL unnest(string_to_array(r.cols,' ')) col(name)
LEFT JOIN pg_class c ON c.relnamespace='public'::regnamespace AND c.relname=r.rel
LEFT JOIN pg_attribute a ON a.attrelid=c.oid AND a.attname=col.name AND NOT a.attisdropped
LEFT JOIN pg_attribute id ON id.attrelid=c.oid AND id.attname='id' AND NOT id.attisdropped
GROUP BY r.rel,c.relowner,c.reltuples,id.atttypid,id.atttypmod ORDER BY r.rel;
SELECT tablename,indexname,indexdef FROM pg_indexes WHERE schemaname='public' AND tablename IN
  ('facture_source_allocations','bon_livraison_ligne','commande_ligne','bon_livraison') ORDER BY 1,2;
