import { describe, expect, it, vi } from "vitest"
import { deliveryCustomersQuerySchema } from "../validators/delivery-affairs.validators"
import { repoDeliveryCustomers } from "./delivery-affairs.repository"

const query = vi.hoisted(() => vi.fn())
vi.mock("../../../config/database", () => ({ default: { query } }))

describe("Recherche client dans Livraisons", () => {
  it("refuse une liste vide, un élargissement du périmètre et des paramètres inconnus", () => {
    for (const q of [{}, { q: " x " }, { q: "abc", history: "2" }, { q: "abc", all: true }]) {
      expect(deliveryCustomersQuerySchema.safeParse(q).success).toBe(false)
    }
  })

  it("exige une affaire livrable ou un bon dans l’historique avant de limiter les résultats", async () => {
    query.mockResolvedValue({ rows: [] })
    await repoDeliveryCustomers({ q: "47" })
    const [sql, args] = query.mock.calls.at(-1)!
    expect(args).toEqual(["47", false, "CLI-047"])
    expect(sql).toContain("commande_ligne_affaire_allocation")
    expect(sql).toContain("command.order_type<>'INTERNE'")
    expect(sql).toContain("allocation.qty_ordered>0")
    expect(sql).toContain("$2::boolean AND EXISTS")
    expect(sql).toContain("bl.client_id=c.client_id")
    expect(sql).toContain("LIMIT 50")
    expect(sql.split("FROM public.clients")[0]).not.toMatch(/email|tel_no|address|\*/)
    await repoDeliveryCustomers({ q: "E2E", history: "1" })
    expect(query.mock.calls.at(-1)?.[1]).toEqual(["E2E", true, null])
  })
})
