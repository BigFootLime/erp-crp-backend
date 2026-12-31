import type { DbQueryer } from "./temps-deplacements.repository"

// A closure can cover one person or everyone. Journeys may run together, but
// closure preflight and INSERT must see the same set of pending journeys.
export async function lockKilometerPeriod(tx: DbQueryer, action: "closure" | "journey") {
  await tx.query(action === "closure"
    ? "SELECT pg_advisory_xact_lock(hashtextextended('hr:kilometer:closure',0))"
    : "SELECT pg_advisory_xact_lock_shared(hashtextextended('hr:kilometer:closure',0))")
}
