import { describe, expect, it, vi } from "vitest"
import { repoGetLivraisonPreparation } from "./livraisons-preparation.repository"

vi.mock("./delivery-contract-boundary.repository", () => ({
  readDeliveryContractBoundary: async () => ({ blocker: null }),
}))
vi.mock("./delivery-prepayment-boundary.repository", () => ({
  readDeliveryPrepaymentBoundary: async () => ({ group_key: "NONE", affairs: [], blockers: [] }),
}))
vi.mock("../../commande-client/repository/commande-fulfillment.repository", () => ({
  readFinalShipmentBlockers: async () => [],
}))

async function preparation(receivedAr: boolean, confirmed = true, internal = false) {
  const query = vi.fn(async (sql: string) => {
    if (sql.includes("WITH canonical_source_orders")) return {
      rows: [{ commande_id: "41", order_type: internal ? "INTERNE" : "FERME", ar_sent_at: receivedAr ? "2026-12-10" : null }],
    }
    if (sql.includes("allocation.id::text AS allocation_id")) {
      return { rows: [{
        allocation_id: "83", source_scope: "OLD", quantity: 3, lot_id: "lot", lot_status: "LIBERE",
        location_id: "location", stock_level_id: "level", reservation_status: "ACTIVE",
        latest_event_type: confirmed ? "PICK_CONFIRMED" : null, latest_event_id: "event",
        latest_event_created_at: "2026-12-11T00:00:00Z", confirmed_by_id: null,
      }] }
    }
    if (sql.includes("FROM public.bon_livraison")) return { rows: [{ id: "bl", numero: "BL1", statut: "READY", row_version: 2 }] }
    throw new Error("Lecture de préparation inattendue")
  })
  return repoGetLivraisonPreparation("bl", { query } as unknown as NonNullable<Parameters<typeof repoGetLivraisonPreparation>[1]>)
}

describe("Préparation manuelle et départ d’un BL", () => {
  it("affiche l'origine du prélèvement et autorise la préparation avant l'AR", async () => {
    const result = await preparation(false, false)
    expect(result?.tasks[0]).toMatchObject({ source_scope: "OLD", can_confirm: true })
    expect(result?.can_ship).toBe(false)
  })
  it("signale l’AR client manquant dès le dernier prélèvement, avant de générer le dossier", async () => {
    const result = await preparation(false)
    expect(result).toMatchObject({
      state: "BLOCKED", can_ship: false, progress: { confirmed: 1, remaining: 0 },
      blockers: [{ code: "CUSTOMER_ACKNOWLEDGEMENT_REQUIRED" }],
    })
  })
  it("autorise le départ avec l’AR ou sur une source interne", async () => {
    for (const result of [await preparation(true), await preparation(false, true, true)]) {
      expect(result).toMatchObject({ can_ship: true, blockers: [] })
    }
  })
})
