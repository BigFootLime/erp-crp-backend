SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '120s';

ALTER TABLE public.quality_delivery_dossier_versions
  VALIDATE CONSTRAINT quality_delivery_dossier_release_source_ck;

ALTER TABLE public.bon_livraison_pack_versions
  VALIDATE CONSTRAINT bon_livraison_pack_quality_source_ck;
