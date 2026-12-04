BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE public.pieces_techniques_operations VALIDATE CONSTRAINT piece_operation_physical_conversion_ck;
ALTER TABLE public.of_operations VALIDATE CONSTRAINT of_operation_physical_conversion_ck;

COMMIT;
