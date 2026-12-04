BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE public.pieces_techniques_operations
  ADD COLUMN conversion_input_qty integer,
  ADD COLUMN conversion_output_qty integer,
  ADD CONSTRAINT piece_operation_physical_conversion_ck CHECK (
    (conversion_input_qty IS NULL AND conversion_output_qty IS NULL) OR
    (conversion_input_qty IS NOT NULL AND conversion_output_qty IS NOT NULL
      AND conversion_input_qty BETWEEN 1 AND 1000000 AND conversion_output_qty BETWEEN 1 AND 1000000)
  ) NOT VALID;

ALTER TABLE public.of_operations
  ADD COLUMN conversion_input_qty integer,
  ADD COLUMN conversion_output_qty integer,
  ADD CONSTRAINT of_operation_physical_conversion_ck CHECK (
    (conversion_input_qty IS NULL AND conversion_output_qty IS NULL) OR
    (conversion_input_qty IS NOT NULL AND conversion_output_qty IS NOT NULL
      AND conversion_input_qty BETWEEN 1 AND 1000000 AND conversion_output_qty BETWEEN 1 AND 1000000)
  ) NOT VALID;

COMMIT;
