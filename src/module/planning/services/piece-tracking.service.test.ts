import { beforeEach, describe, expect, it, vi } from "vitest"
import { getPieceTrack, searchPieceTracks, trackingAccess } from "./piece-tracking.service"
import { pieceSearchSchema, pieceSelectionSchema } from "../validators/piece-tracking.validators"

const repo = vi.hoisted(() => ({
  searchOpenLines: vi.fn(), readOpenLine: vi.fn(), readLineWork: vi.fn(), readLineDispatch: vi.fn(),
  readLineDates: vi.fn(), readLineStock: vi.fn(), readWorkOperations: vi.fn(), readWorkMaterials: vi.fn(),
}))
const db = vi.hoisted(() => ({ query: vi.fn(), release: vi.fn() }))
const resolve = vi.hoisted(() => vi.fn())
vi.mock("../repository/piece-tracking.repository", () => repo)
vi.mock("../../../config/database", () => ({ default: { connect: async () => db } }))
vi.mock("../../access-control/services/access-control.service", () => ({ resolveAccessProfile: resolve }))

const access = { orders: true, dispatch: true, stock: false }

describe("Carte de production", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    repo.readOpenLine.mockResolvedValue({ lineId: 7 })
    repo.readLineWork.mockResolvedValue([{ id: 8, parentId: 2 }, { id: 2, parentId: null }])
  })

  it("interdit un profil sans accès et sépare le planning des dossiers d’origine", async () => {
    resolve.mockResolvedValueOnce(null)
    await expect(trackingAccess(1)).rejects.toMatchObject({ status: 403 })
    resolve.mockResolvedValueOnce({ modules: [{ module_key: "planning", allowed: true }, { module_key: "stock", allowed: false }] })
    await expect(trackingAccess(1)).resolves.toEqual({ orders: false, dispatch: false, stock: false })
  })
  it("limite la page et protège les caractères spéciaux d’une référence", async () => {
    repo.searchOpenLines.mockResolvedValue(Array.from({ length: 21 }, (_, lineId) => ({ lineId })))
    const page = await searchPieceTracks({ q: "B_10%", page: 2 }, access)
    expect(repo.searchOpenLines).toHaveBeenCalledWith("%b\\_10\\%%", true, "b_10%", 21, 20)
    expect(page.lines).toHaveLength(20)
    expect(page.more).toBe(true)
  })
  it("contrôle la saisie et ne reçoit pas les permissions du navigateur", () => {
    for (const q of [" ", "a", "a".repeat(101)]) expect(pieceSearchSchema.safeParse({ q }).success).toBe(false)
    expect(pieceSearchSchema.safeParse({ q: "axe", stock: true }).success).toBe(false)
    expect(pieceSelectionSchema.safeParse({ lineId: "7", ofId: -1 }).success).toBe(false)
    expect(pieceSelectionSchema.safeParse({ lineId: ["7","8"] }).success).toBe(false)
  })
  it("refuse un OF sans lien et termine la lecture avant tout détail", async () => {
    await expect(getPieceTrack({ lineId: 7, ofId: 11 }, access)).rejects.toMatchObject({ status: 404 })
    expect(repo.readWorkOperations).not.toHaveBeenCalled()
    expect(repo.readLineStock).not.toHaveBeenCalled()
    expect(db.query).toHaveBeenLastCalledWith("ROLLBACK")
    expect(db.release).toHaveBeenCalledOnce()
  })
  it("lit une sous-pièce à la demande sans changer d’échéance", async () => {
    const data = await getPieceTrack({ lineId: 7, ofId: 8 }, access)
    expect(data.work?.id).toBe(8)
    expect(repo.readLineDates).toHaveBeenCalledWith(db,7)
    expect(repo.readLineStock).toHaveBeenCalledWith(db,7,data.work,false)
    expect(repo.readWorkMaterials).toHaveBeenCalledWith(db,8)
    expect(db.query).toHaveBeenCalledWith("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY")
    expect(db.query).toHaveBeenLastCalledWith("COMMIT")
    expect(db.release).toHaveBeenCalledOnce()
  })
  it("ouvre le parent puis une ligne sans OF sans inventer de besoin matière", async () => {
    expect((await getPieceTrack({ lineId: 7 }, access)).work?.id).toBe(2)
    repo.readLineWork.mockResolvedValueOnce([])
    expect((await getPieceTrack({ lineId: 7 }, access)).material).toBeNull()
    expect(repo.readWorkMaterials).toHaveBeenCalledOnce()
  })
})
