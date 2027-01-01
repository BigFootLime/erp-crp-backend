import type { PoolClient } from "pg";
import { HttpError } from "../../../utils/httpError";

type Db = Pick<PoolClient, "query">;

export async function machiningGroupingInstalled(tx: Db) {
  return (await tx.query<{ enabled: boolean }>(
    `SELECT to_regclass('public.production_machining_groups') IS NOT NULL
      AND to_regclass('public.production_machining_group_members') IS NOT NULL AS enabled`,
  )).rows[0]?.enabled === true;
}

export async function assertNoActiveMachiningGroups(tx: Db, ids: number[]) {
  if (!await machiningGroupingInstalled(tx)) return;
  const membership = await tx.query(
    `SELECT 1 FROM public.production_machining_group_members WHERE of_id = ANY($1::bigint[]) AND active LIMIT 1`,
    [ids],
  );
  if (membership.rowCount)
    throw new HttpError(409, "MACHINING_GROUP_ALREADY_LINKED", "Un OF appartient déjà à un regroupement d’usinage actif. Déliez-le avant de constituer un autre regroupement.");
}

export async function assertMachiningGroupAdditionalQuantityEditable(tx: Db, ofId: number) {
  if (!await machiningGroupingInstalled(tx)) return;
  const membership = await tx.query(
    `SELECT 1 FROM public.production_machining_group_members m
      JOIN public.production_machining_groups g ON g.id = m.group_id
      WHERE m.of_id = $1 AND m.active AND (g.additional_of_id = m.of_id OR g.evidence->>'mode' IN ('SERIES','SHARED_CYCLE','SEPARATE_RUNS')) AND g.unlinked_at IS NULL`,
    [ofId],
  );
  if (membership.rowCount)
    throw new HttpError(409, "MACHINING_GROUP_QUANTITY_LOCKED", "Déliez le regroupement d’usinage avant de modifier la quantité de cet OF.");
}
