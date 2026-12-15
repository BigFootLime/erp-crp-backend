import type { PoolClient } from "pg"
import { HttpError } from "../../../utils/httpError"

type Customer = { status:string | null; blocked:boolean | null; archived:boolean }

/**
 * Check at the point where a new order or its first allocation becomes real.
 * A picker or a preview can be stale. A prospect can also be promoted by the
 * insert trigger, so take a writer lock once. Holding it until the transaction
 * ends also serialises creation with an archive or a hold on the client.
 * Previously launched orders and their settlement do not call this gate.
 */
export async function assertNewOrderClientTx(tx: Pick<PoolClient,"query">, clientId:string|null|undefined) {
  if (!clientId) return // Stock-only internal orders have no commercial customer.
  const {rows:[row]} = await tx.query<Customer>(
    `SELECT status::text AS status, blocked, archived_at IS NOT NULL AS archived
       FROM public.clients WHERE client_id=$1 FOR NO KEY UPDATE`,
    [clientId])
  if(!row) throw new HttpError(404,"CLIENT_NOT_FOUND","Le client sélectionné est introuvable.")
  const state = row.archived ? "archivé" : row.blocked ? "bloqué" : row.status?.toLowerCase()==="inactif" ? "inactif" : null
  if (state) throw new HttpError(409,"ORDER_CLIENT_UNAVAILABLE",
    `Client ${state}. Aucune nouvelle commande ni aucun nouveau lancement possible. Vérifiez la fiche client.`,
    {field:"client_id", state:row.archived?"ARCHIVED":row.blocked?"BLOCKED":"INACTIVE"})
}
