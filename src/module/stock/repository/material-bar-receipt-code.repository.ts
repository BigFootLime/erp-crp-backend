import type { PoolClient } from "pg";
import { HttpError } from "../../../utils/httpError";
import type { MaterialBarBatch } from "./material-bar-inventory.repository";

/** Allocate the complete range under the canonical lot lock, across every position.
 * The database owns both the MP prefix and the suffix, including for historical lots. */
export async function allocateReceivedBarCodesTx(
  tx: Pick<PoolClient, "query">,
  batch: Pick<MaterialBarBatch, "lotId" | "lotCode">,
  count: number,
): Promise<readonly string[]> {
  if (count === 0) return [];
  const { rows: [counter] } = await tx.query<{ prefix: string; last_number: string }>(
    "SELECT prefix,last_number::text FROM public.reserve_material_bar_range($1::uuid,$2::integer)", [batch.lotId, count]);
  if (!counter || !/^MP-[0-9]{4,}$/.test(counter.prefix) ||
      (/^MP-[0-9]{4,}$/.test(batch.lotCode) && counter.prefix !== batch.lotCode) ||
      BigInt(counter.last_number) < BigInt(count))
    throw new HttpError(409, "BAR_SERIES_CHANGED", "La série MP du lot a changé. Relisez le lot avant de continuer.");
  const first = BigInt(counter.last_number) - BigInt(count) + 1n;
  return Array.from({ length: count }, (_, index) => `${counter.prefix}-${first + BigInt(index)}`);
}
