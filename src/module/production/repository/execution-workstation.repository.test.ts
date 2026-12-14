import { describe, expect, it, vi } from "vitest"
import { assertManualWorkstationUnchanged, resolveExecutionWorkstation } from "./execution-workstation.repository"

const planned = { poste_id: "controle", machine_id: null }
const bad = { code: "OPERATION_RESOURCE_CHANGED", status: 409 }
describe("Pointage sur poste manuel", () => {
  it("conserve le poste affecté même depuis la fiche ERP", async () => {
    const tx = { query: vi.fn().mockResolvedValue({ rows: [{ id: "controle" }] }) }
    await expect(resolveExecutionWorkstation(tx, planned, null)).resolves.toBe("controle")
    expect(tx.query).toHaveBeenCalledWith(expect.stringMatching(/is_active AND archived_at IS NULL AND machine_id IS NULL/), ["controle"])
  })
  it("refuse une machine, un autre poste, un poste archivé et une reprise après changement", async () => {
    const tx = { query: vi.fn().mockResolvedValue({ rows: [] }) }
    await expect(resolveExecutionWorkstation(tx, planned, "cnc", "controle")).rejects.toMatchObject(bad)
    await expect(resolveExecutionWorkstation(tx, planned, null, "decoupe")).rejects.toMatchObject(bad)
    await expect(resolveExecutionWorkstation(tx, planned, null, "controle")).rejects.toMatchObject(bad)
    tx.query.mockResolvedValue({ rows: [{ ...planned, poste_id: "autre" }] })
    await expect(assertManualWorkstationUnchanged(tx, "op", "controle", null)).rejects.toMatchObject(bad)
  })
  it("garde le parcours machine et les saisies sans opération", async () => {
    const tx = { query: vi.fn() }
    await expect(resolveExecutionWorkstation(tx, { poste_id: null, machine_id: "cnc" }, "cnc")).resolves.toBeNull()
    await expect(resolveExecutionWorkstation(tx, null, null, "atelier")).resolves.toBe("atelier")
    expect(tx.query).not.toHaveBeenCalled()
  })
})
