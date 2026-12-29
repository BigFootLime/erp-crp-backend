-- Validate only after the metadata lock is released. No row changes.
BEGIN;
SET LOCAL lock_timeout='3s';
SET LOCAL statement_timeout='30s';
ALTER TABLE public.of_operations VALIDATE CONSTRAINT of_operations_rate_range_ck;
COMMIT;
