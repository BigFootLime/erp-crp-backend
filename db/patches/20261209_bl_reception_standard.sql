SET LOCAL lock_timeout = '5s';

ALTER TABLE public.quality_delivery_dossier_versions
  ALTER COLUMN policy_id DROP NOT NULL,
  ALTER COLUMN policy_sha256 DROP NOT NULL,
  ADD CONSTRAINT quality_delivery_dossier_release_source_ck CHECK (
    (policy_id IS NOT NULL AND COALESCE(policy_sha256 ~ '^[a-f0-9]{64}$', false))
    OR (policy_id IS NULL AND policy_sha256 IS NULL
        AND release_snapshot @> '{"state":"READY","policy":null}'::jsonb)
  ) NOT VALID;

ALTER TABLE public.bon_livraison_pack_versions
  DROP CONSTRAINT bon_livraison_pack_quality_hash_0005_ck,
  ADD CONSTRAINT bon_livraison_pack_quality_source_ck CHECK (
    (quality_release_preview_sha256 IS NULL AND quality_policy_sha256 IS NULL AND quality_release_snapshot IS NULL)
    OR (
      COALESCE(quality_release_preview_sha256 ~ '^[a-f0-9]{64}$', false)
      AND COALESCE(jsonb_typeof(quality_release_snapshot) = 'object', false)
      AND quality_release_state IS NOT NULL
      AND (
        (quality_policy_id IS NOT NULL AND COALESCE(quality_policy_sha256 ~ '^[a-f0-9]{64}$', false))
        OR (quality_policy_id IS NULL AND quality_policy_sha256 IS NULL AND quality_release_state = 'READY'
            AND quality_release_snapshot @> '{"state":"READY","policy":null}'::jsonb)
      )
    )
  ) NOT VALID;
