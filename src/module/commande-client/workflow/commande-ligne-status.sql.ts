// The order header has no status column (#314). For a commande_ligne aliased
// as cl, missing history must never hide an order or allow archiving.
export const COMMANDE_LIGNE_STATUS_SQL = `COALESCE((
  SELECT h.nouveau_statut::text
  FROM public.commande_historique h
  WHERE h.commande_id = cl.commande_id
  ORDER BY h.date_action DESC, h.id DESC
  LIMIT 1
), 'UNKNOWN')`;
