import type { PoolClient } from "pg";
import { HttpError } from "../../../utils/httpError";
import { calculateStockAvailability, type StockAvailabilityInput } from "../domain/stock-availability";
import type { StockMovementImpactPreview } from "../types/stock.types";
import { RETURN_MOVEMENT_CEILING_SQL } from "./customer-return-availability.sql";

type Impact = StockMovementImpactPreview["impacts"][number];
type Projected = StockAvailabilityInput & { location_id: string; applied: boolean; qty_available: number };

// Read the two versions of the lot in one statement. The destination may have
// no batch yet. It has no hold, no real identifier and ranks last among peers.
// Never give a transfer the side effect of a direct OUT on the release ledger.
export const CUSTOMER_RETURN_IMPACT_SQL = `
  WITH physical AS (
    SELECT b.id, s.location_id, b.lot_id, b.qty_total, b.qty_reserved, b.qty_depreciated
    FROM public.stock_batches b
    JOIN public.stock_levels s ON s.id=b.stock_level_id
    WHERE b.lot_id=$1::uuid
  ), baseline AS (
    SELECT * FROM physical
    UNION ALL
    SELECT NULL::uuid, requested.location_id, $1::uuid, 0, 0, 0
    FROM (SELECT $2::uuid AS location_id UNION SELECT $3::uuid) requested
    WHERE requested.location_id IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM physical existing WHERE existing.location_id=requested.location_id
    )
  ), preview_positions AS (
    SELECT b.id, b.location_id, b.lot_id, step.applied, b.qty_reserved,
      b.qty_total
        - CASE WHEN b.location_id=$2::uuid AND NOT $5::boolean THEN step.qty ELSE 0 END
        + CASE WHEN b.location_id=$3::uuid THEN step.qty ELSE 0 END AS qty_total,
      b.qty_depreciated + CASE WHEN b.location_id=$2::uuid AND $5::boolean THEN step.qty ELSE 0 END AS qty_depreciated,
      CASE WHEN $6::boolean THEN step.qty ELSE 0 END AS direct_issue
    FROM baseline b CROSS JOIN (VALUES (false,0::numeric),(true,$4::numeric)) step(applied,qty)
  )
  SELECT availability.location_id::text, availability.applied, availability.lot_status,
    availability.qty_total::float8 AS qty_on_hand, availability.qty_reserved::float8 AS qty_reserved,
    availability.qty_depreciated::float8 AS qty_depreciated, COALESCE(eligible.free_qty,0)::float8 AS qty_available
  FROM (
    SELECT p.*, p.id AS stock_batch_id, lot.lot_status,
      GREATEST(0,p.qty_total-p.qty_reserved-p.qty_depreciated) AS qty_available
    FROM preview_positions p JOIN public.lots lot ON lot.id=p.lot_id
    WHERE p.location_id IN ($2::uuid,$3::uuid)
  ) availability
${RETURN_MOVEMENT_CEILING_SQL}`;

function summarize(row: Projected) {
  const physical = calculateStockAvailability(row);
  const free = Math.max(0, Math.min(physical.qty_available, row.qty_available));
  return {
    ...physical,
    qty_available: free,
    qty_quarantine: Number((physical.qty_quarantine + physical.qty_available - free).toFixed(9)),
  };
}

export async function readCustomerReturnImpacts(
  db: Pick<PoolClient, "query">,
  input: {
    lotId: string;
    locations: Partial<Record<Impact["side"], string>>;
    impacts: Impact[];
    movementType: StockMovementImpactPreview["movement_type"];
    qty: number;
    blocked: boolean;
  },
): Promise<Impact[]> {
  const { lotId, locations, impacts, movementType, qty, blocked } = input;
  const depreciate = movementType === "SCRAP" || movementType === "DEPRECIATE";
  const { rows } = await db.query<Projected>(CUSTOMER_RETURN_IMPACT_SQL, [
    lotId, locations.SOURCE ?? null, locations.DESTINATION ?? null,
    blocked ? 0 : qty, depreciate, movementType === "OUT",
  ]);
  return impacts.map(impact => {
    const pair = rows.filter(row => row.location_id === locations[impact.side]);
    const before = pair.find(row => !row.applied);
    const after = pair.find(row => row.applied);
    if (!before || !after || pair.length !== 2) {
      throw new HttpError(409, "CUSTOMER_RETURN_POSITION_UNKNOWN", "Impossible de déterminer l’impact sur cette position de retour.");
    }
    return { ...impact, before: summarize(before), after: summarize(blocked ? before : after) };
  });
}
