import { beforeEach, describe, expect, it, vi } from "vitest"
import { createProductionGroupBodySchema } from "../validators/production-groups.validators"
import { repoCreateProductionGroup } from "./production-groups.repository"

const db = vi.hoisted(() => ({ query: vi.fn(), release: vi.fn(), audit: vi.fn() }))
vi.mock("../../../config/database", () => ({ default: { connect: async () => db } }))
vi.mock("../../audit-logs/repository/audit-logs.repository", () => ({ repoInsertAuditLog: db.audit }))

const id = "46bade65-6fff-466b-b8a1-6940b46b6f93"
function create(ofId: number) {
  return repoCreateProductionGroup({
    body: createProductionGroupBodySchema.parse({ code: "GRP-TEMOIN", affaire_ids: ["91"], of_ids: [ofId] }),
    audit: {
      user_id: 1, ip: null, user_agent: null, device_type: null, os: null, browser: null,
      path: null, page_key: null, client_session_id: null,
    },
  })
}

describe("Création et affectation d’un groupe de production", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    db.query.mockImplementation(async (sql: string, values: unknown[][] = []) => {
      if (sql.includes("INSERT INTO production_group")) return { rows: [{ id }] }
      if (sql.includes("SELECT id FROM affaire")) return { rows: [{ id: "91" }] }
      if (sql.includes("SELECT id FROM ordres_fabrication") && values[0]?.[0] === 61) return { rows: [{ id: "61" }] }
      return { rows: [] }
    })
  })

  it("affecte les identifiants bigint renvoyés en texte avant l’unique validation", async () => {
    await expect(create(61)).resolves.toEqual({ id })
    const statements = db.query.mock.calls.map(([sql]) => sql.trim().split(/\s+/).slice(0, 2).join(" "))
    expect(statements).toEqual([
      "BEGIN", "INSERT INTO", "SELECT id", "SELECT id", "UPDATE affaire",
      "UPDATE ordres_fabrication", "UPDATE production_group", "COMMIT",
    ])
    expect(db.audit).toHaveBeenCalledTimes(2)
    expect(db.release).toHaveBeenCalledOnce()
  })

  it("annule la création si un des membres est introuvable", async () => {
    await expect(create(999)).rejects.toMatchObject({ code: "OF_NOT_FOUND" })
    expect(db.query).toHaveBeenLastCalledWith("ROLLBACK")
    expect(db.query).not.toHaveBeenCalledWith("COMMIT")
    expect(db.release).toHaveBeenCalledOnce()
  })
})
