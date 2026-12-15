-- A-088. Priorités héritées de la commande et priorité manuelle sur un OF.
-- NULL conserve la situation des OF antérieurs. Aucun créneau n'est modifié.
BEGIN;
SET LOCAL lock_timeout='3s';
SET LOCAL statement_timeout='30s';
DO $$
BEGIN
 IF NOT EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid='public.ordres_fabrication'::regclass
    AND attname='priority' AND atttypid='public.of_priority'::regtype AND NOT attisdropped) THEN
   RAISE EXCEPTION 'Prérequis de priorité des OF absent';
 END IF;
 IF EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid='public.ordres_fabrication'::regclass
    AND attname='priority_origin' AND NOT attisdropped AND (atttypid<>'text'::regtype OR attnotnull OR atthasdef)) THEN
   RAISE EXCEPTION 'La colonne priority_origin existante est incompatible';
 END IF;
END $$;
ALTER TABLE public.ordres_fabrication ADD COLUMN IF NOT EXISTS priority_origin text;
DO $$
BEGIN
 IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid='public.ordres_fabrication'::regclass AND conname='ordres_fabrication_priority_origin_ck') THEN
   ALTER TABLE public.ordres_fabrication ADD CONSTRAINT ordres_fabrication_priority_origin_ck
       CHECK (priority_origin IN ('ORDER','MANUAL')) NOT VALID;
 END IF;
END $$;
COMMENT ON COLUMN public.ordres_fabrication.priority_origin IS 'ORDER pour une priorité héritée, MANUAL pour un choix atelier, NULL pour un OF antérieur sans origine enregistrée.';

ALTER TABLE public.ordres_fabrication VALIDATE CONSTRAINT ordres_fabrication_priority_origin_ck;
COMMIT;
