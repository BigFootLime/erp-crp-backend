-- New auxiliary records only. No article backfill and no changes to OF snapshots.
BEGIN;
SET LOCAL lock_timeout='3s';
SET LOCAL statement_timeout='30s';
CREATE TABLE public.article_technical_drafts (
  article_id uuid PRIMARY KEY REFERENCES public.articles(id) ON DELETE CASCADE,
  initial_version integer NOT NULL CHECK (initial_version > 0)
);
CREATE TABLE public.consumable_customer_parts (
  article_id uuid PRIMARY KEY REFERENCES public.articles(id) ON DELETE CASCADE,
  client_id varchar NOT NULL REFERENCES public.clients(client_id),
  reference text NOT NULL CHECK (length(btrim(reference)) BETWEEN 1 AND 120),
  indice text CHECK (length(btrim(indice)) BETWEEN 1 AND 40),
  sans_indice boolean NOT NULL CHECK (sans_indice = (indice IS NULL))
);
CREATE UNIQUE INDEX consumable_customer_identity ON public.consumable_customer_parts
  (client_id,upper(btrim(reference)),coalesce(upper(btrim(indice)),''));
DO $roles$
BEGIN
  IF EXISTS(SELECT FROM pg_roles WHERE rolname='cerp_app') THEN
    GRANT SELECT, INSERT, DELETE ON public.article_technical_drafts TO cerp_app;
    GRANT SELECT, INSERT, UPDATE, DELETE ON public.consumable_customer_parts TO cerp_app;
  END IF;
END $roles$;

-- Resolve only the manual assembly station. Preserve an explicit compatible choice.
DO $station$
DECLARE
  cfg jsonb;
  chosen uuid;
  candidates uuid[];
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('production.workstation_defaults',0));
  SELECT value_json INTO cfg FROM public.erp_settings WHERE key='production.workstation_defaults' FOR UPDATE;
  cfg := coalesce(cfg,'{"postes":{},"programmer_user_ids":[]}'::jsonb);
  IF jsonb_typeof(cfg->'postes') IS DISTINCT FROM 'object' OR jsonb_typeof(cfg->'programmer_user_ids') IS DISTINCT FROM 'array' THEN
    RAISE EXCEPTION 'WORKSTATION_DEFAULTS_UNRECOGNIZED';
  END IF;
  SELECT id INTO chosen FROM public.postes WHERE id::text=cfg#>>'{postes,ASSEMBLAGE}'
    AND is_active AND archived_at IS NULL AND machine_id IS NULL FOR UPDATE;
  IF chosen IS NOT NULL THEN RETURN; END IF;
  LOCK TABLE public.postes IN SHARE ROW EXCLUSIVE MODE;
  SELECT array_agg(id) INTO candidates FROM public.postes
    WHERE is_active AND archived_at IS NULL AND machine_id IS NULL
      AND (upper(trim(code))='ASSEMBLAGE' OR upper(trim(label))='ASSEMBLAGE');
  IF cardinality(candidates)>1 THEN RAISE EXCEPTION 'ASSEMBLY_STATION_AMBIGUOUS'; END IF;
  chosen := candidates[1];
  IF chosen IS NULL THEN
    IF EXISTS (SELECT FROM public.postes WHERE upper(trim(code))='ASSEMBLAGE' OR upper(trim(label))='ASSEMBLAGE') THEN
      RAISE EXCEPTION 'ASSEMBLY_STATION_INCOMPATIBLE';
    END IF;
    INSERT INTO public.postes(code,label,is_active) VALUES ('ASSEMBLAGE','Assemblage',true) RETURNING id INTO chosen;
  END IF;
  INSERT INTO public.erp_settings(key,value_json)
    VALUES ('production.workstation_defaults',jsonb_set(cfg,'{postes,ASSEMBLAGE}',to_jsonb(chosen)))
    ON CONFLICT(key) DO UPDATE SET value_json=excluded.value_json,updated_at=clock_timestamp(),updated_by=NULL;
  UPDATE public.planning_central_settings SET revision=revision+1,updated_at=clock_timestamp() WHERE singleton;
END $station$;
COMMIT;
