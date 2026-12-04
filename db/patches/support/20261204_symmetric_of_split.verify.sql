BEGIN READ ONLY;
SELECT split_id, member_role, of_id, operation_id FROM public.of_symmetric_split_members LIMIT 0;
SELECT split_id, quantity, inspection_version_id FROM public.of_symmetric_split_releases LIMIT 0;
DO $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM public.of_symmetric_splits split
    LEFT JOIN public.of_symmetric_split_members member ON member.split_id = split.id
    GROUP BY split.id HAVING count(member.of_id) <> 3
  ) OR EXISTS (
    SELECT 1 FROM public.of_symmetric_split_members member
    JOIN public.of_operations operation ON operation.id = member.operation_id
    WHERE operation.of_id <> member.of_id
  ) THEN
    RAISE EXCEPTION 'Invalid member or operation on symmetric production split';
  END IF;
END $$;
ROLLBACK;
