-- The template is included on new special-process articles. Previously issued
-- articles, orders and their frozen instructions are never recomputed here.
BEGIN;
SET LOCAL lock_timeout = '4s';
SET LOCAL statement_timeout = '30s';
UPDATE public.surface_finish_families
SET commentaire_template = 'Respecter les surépaisseurs indiquées sur le plan. Joindre le certificat de contrôle et le certificat de conformité à la livraison.',
    updated_at = now()
WHERE legacy_code = 'ANODISATION'
  AND is_active
  AND NULLIF(btrim(commentaire_template), '') IS NULL;
COMMIT;
