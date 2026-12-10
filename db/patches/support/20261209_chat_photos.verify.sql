SELECT conname, convalidated, pg_get_constraintdef(oid)
FROM pg_constraint
WHERE conrelid = 'public.chat_message_photos'::regclass
ORDER BY conname;
