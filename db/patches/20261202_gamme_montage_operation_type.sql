-- Allow a Montage operation without changing existing Assemblage operations or OF snapshots.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

ALTER TABLE public.pieces_techniques_operations
  DROP CONSTRAINT IF EXISTS pieces_techniques_operations_type_operation_check;
ALTER TABLE public.pieces_techniques_operations
  ADD CONSTRAINT pieces_techniques_operations_type_operation_check
  CHECK (type_operation IS NULL OR type_operation IN
    ('TOURNAGE','FRAISAGE','DECOUPE','REPRISE','ASSEMBLAGE','MONTAGE','CONTROLE',
     'LAVAGE','SOUS_TRAITANCE','EMBALLAGE','AUTRE')) NOT VALID;
ALTER TABLE public.pieces_techniques_operations
  VALIDATE CONSTRAINT pieces_techniques_operations_type_operation_check;
COMMIT;
