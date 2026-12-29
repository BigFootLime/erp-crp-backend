import type { PoolClient } from "pg";
import pool from "../../../config/database";
import { HttpError } from "../../../utils/httpError";

type CalculationReader<T> = (tx: PoolClient, observedAt: string) => Promise<T>;

/**
 * Reading a comparison can involve several independent production, stock
 * and purchasing journals. Take a single MVCC snapshot for all sources.
 * Stored evidence and audit are committed on the same connection.
 */
export async function withMarginReading<T>(
  day: string, mode: "COMPARE" | "SAVE", work: CalculationReader<T>,
): Promise<T> {
  // A concurrent audit insert may advance the shared audit cursor. Retry
  // only fully rolled-back attempts, never an ambiguous network failure.
  for (let attempt = 0; ; attempt++) {
    try {
      return await readOnce(day, mode, work);
    } catch (error) {
      const pg = error as { code?: string; constraint?: string };
      const conflict = pg?.code === "40001" || (pg?.code === "23505" && pg.constraint === "margin_recalculations_pkey");
      if (mode !== "SAVE" || !conflict) throw error;
      if (attempt >= 2) throw new HttpError(409, "MARGIN_REVIEW_BUSY", "Un enregistrement est en cours. Rechargez les relevés.");
    }
  }
}

async function readOnce<T>(day: string, mode: "COMPARE" | "SAVE", work: CalculationReader<T>): Promise<T> {
  const tx = await pool.connect();
  let discard = false;
  try {
    await tx.query(mode === "COMPARE"
      ? "BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY"
      : "BEGIN ISOLATION LEVEL REPEATABLE READ");
    const observed = (await tx.query<{ day: string; observed_at: Date }>(`
      SELECT (transaction_timestamp() AT TIME ZONE 'Europe/Paris')::date::text AS day,
             transaction_timestamp() AS observed_at
    `)).rows[0]!;
    if (observed.day !== day) {
      throw new HttpError(409, "MARGIN_DAY_CHANGED", "La date de calcul a changé. Actualisez le prix de revient.");
    }
    const result = await work(tx, observed.observed_at.toISOString());
    await tx.query("COMMIT");
    return result;
  } catch (error) {
    try { await tx.query("ROLLBACK"); } catch { discard = true; }
    throw error;
  } finally {
    tx.release(discard);
  }
}
