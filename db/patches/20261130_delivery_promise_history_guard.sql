BEGIN;

CREATE OR REPLACE FUNCTION public.guard_delivery_promise_history()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'Delivery promise history cannot be deleted';
  END IF;

  -- A trigger record has the columns of its own table. Keep these branches
  -- separate so that PostgreSQL only resolves the fields that table has.
  IF TG_TABLE_NAME = 'delivery_promise_roots' THEN
    IF (to_jsonb(NEW) - 'version') = (to_jsonb(OLD) - 'version')
        AND NEW.version = OLD.version + 1 THEN
      RETURN NEW;
    END IF;
  ELSIF TG_TABLE_NAME = 'delivery_promise_parts' THEN
    IF OLD.retired_at IS NULL AND NEW.retired_at IS NOT NULL
        AND (to_jsonb(NEW) - 'retired_at') = (to_jsonb(OLD) - 'retired_at') THEN
      RETURN NEW;
    END IF;
  END IF;

  RAISE EXCEPTION 'Delivery promise evidence is immutable';
END;
$$;

COMMIT;
