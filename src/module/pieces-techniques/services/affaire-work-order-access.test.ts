import { beforeEach, describe, expect, it, vi } from "vitest"
import { canReadWorkshopLinks } from "./affaire-work-order-access"

const resolveAccessProfile = vi.hoisted(() => vi.fn())
vi.mock("../../access-control/services/access-control.service", () => ({ resolveAccessProfile }))

describe("Affaires d’une pièce via ses ordres de fabrication", () => {
  beforeEach(() => resolveAccessProfile.mockReset())

  it("n’ajoute aucun OF pour un profil absent, restreint ou sans accès aux deux sources", async () => {
    expect(await canReadWorkshopLinks(undefined)).toBe(false)
    expect(await canReadWorkshopLinks(48, ["affaires"])).toBe(false)
    expect(resolveAccessProfile).not.toHaveBeenCalled()
    resolveAccessProfile.mockResolvedValue(null)
    expect(await canReadWorkshopLinks(48)).toBe(false)
    for (const key of ["affaires", "production", "pieces-techniques"]) {
      resolveAccessProfile.mockResolvedValue({ modules: [{ module_key: key, allowed: true }] })
      expect(await canReadWorkshopLinks(48)).toBe(false)
    }
  })

  it("respecte la société même en superadministration", async () => {
    resolveAccessProfile.mockResolvedValue({ is_superadmin: true, modules: [] })
    expect(await canReadWorkshopLinks(48, ["production"])).toBe(false)
    expect(await canReadWorkshopLinks(48)).toBe(true)
    resolveAccessProfile.mockResolvedValue({ modules: ["production", "affaires"].map(module_key => ({ module_key, allowed: true })) })
    expect(await canReadWorkshopLinks(48, ["production", "affaires", "pieces-techniques"])).toBe(true)
  })
})
