import type { Request, Response } from "express"
import { beforeEach, describe, expect, it, vi } from "vitest"

const mocks = vi.hoisted(() => ({ query: vi.fn(), principal: vi.fn(), create: vi.fn() }))
vi.mock("../config/database", () => ({ default: { query: mocks.query } }))
vi.mock("../module/stock/repository/article-piece-link.repository", () => ({ repoGetPieceArticlePrincipal: mocks.principal }))
vi.mock("../module/stock/services/stock.service", () => ({ createStockArticleSVC: mocks.create }))

import { createOrLinkArticleFabrique, getPieceArticlePrincipal } from "../module/pieces-techniques/controllers/piece-article.controller"
import { HttpError } from "../utils/httpError"

const pieceId = "11111111-1111-4111-8111-111111111111"
const article = { id: "22222222-2222-4222-8222-222222222222", code: "ART-FAB-001-PLAN-NA" }

async function createFromPiece(body: Record<string, unknown> = { family_code: "FAB-GEN" }) {
  const req = { params: { id: pieceId }, body, user: { id: 42 }, headers: {}, originalUrl: `/pieces-techniques/${pieceId}/create-or-link-article-fabrique` } as unknown as Request
  const res = { status: vi.fn(), json: vi.fn() }
  res.status.mockReturnValue(res)
  const next = vi.fn()
  await createOrLinkArticleFabrique(req, res as unknown as Response, next)
  return { res, next }
}

describe("Manufactured article creation from a customer technical piece", () => {
  beforeEach(() => {
    vi.resetAllMocks()
    mocks.query.mockResolvedValue({ rowCount: 1, rows: [{ code_piece: "001-PLAN-A", designation: "Test piece", client_id: "001" }] })
    mocks.principal.mockResolvedValue(null)
    mocks.create.mockResolvedValue(article)
  })

  it.each([
    [1, "ART-FAB-001-PLAN-NA"],
    [2, "ART-FAB-001-PLAN-NA-V2"],
  ])("previews the canonical code without a write for version %s", async (version, preview) => {
    mocks.query.mockResolvedValueOnce({ rowCount: 1, rows: [{}] }).mockResolvedValueOnce({
      rowCount: 1, rows: [{ piece_exists: true, client_code: "001", plan_reference: "PLAN", indice: "NA", version_interne: 99, plan_version: version===2 ? '2' : null }],
    })
    const json = vi.fn(), next = vi.fn()
    await getPieceArticlePrincipal({ params: { id: pieceId } } as unknown as Request, { json } as unknown as Response, next)
    expect(next).not.toHaveBeenCalled()
    expect(json).toHaveBeenCalledWith({ article: null, code_preview: preview })
    expect(mocks.create).not.toHaveBeenCalled()
    expect(mocks.query.mock.calls.every(([sql]) => /^\s*SELECT/i.test(sql))).toBe(true)
  })

  it("keeps a linked code even when a more recent technical version exists", async () => {
    mocks.principal.mockResolvedValue(article)
    const json = vi.fn(), next = vi.fn()
    await getPieceArticlePrincipal({ params: { id: pieceId } } as unknown as Request, { json } as unknown as Response, next)
    expect(next).not.toHaveBeenCalled()
    expect(json).toHaveBeenCalledWith({ article })
    expect(mocks.query).toHaveBeenCalledTimes(1)
  })

  it("rejects manual article codes before loading a piece", async () => {
    const { next } = await createFromPiece({ family_code: "FAB-GEN", code: "MANUEL" })
    expect(next).toHaveBeenCalled()
    expect(mocks.query).not.toHaveBeenCalled()
    expect(mocks.create).not.toHaveBeenCalled()
  })

  it("lets the transactional stock service inherit the customer from the locked piece", async () => {
    const { res, next } = await createFromPiece()
    expect(next).not.toHaveBeenCalled()
    expect(mocks.create).toHaveBeenCalledWith(expect.objectContaining({ piece_technique_id: pieceId, article_category: "fabrique", is_sold: true, unite: "u", lot_tracking: true }), expect.objectContaining({ user_id: 42 }), `piece-article-${pieceId}`)
    expect(mocks.create.mock.calls[0][0]).not.toHaveProperty("client_ids")
    expect(res.status).toHaveBeenCalledWith(201)
    expect(res.json).toHaveBeenCalledWith({ created: true, article })
  })

  it("returns the existing link without changing its commercial scope or creating a duplicate", async () => {
    mocks.principal.mockResolvedValue(article)
    mocks.query.mockResolvedValue({ rowCount: 1, rows: [{ code_piece: "001-PLAN-A", designation: "Test piece", client_id: null }] })
    const { res, next } = await createFromPiece()
    expect(next).not.toHaveBeenCalled()
    expect(mocks.create).not.toHaveBeenCalled()
    expect(res.status).toHaveBeenCalledWith(200)
    expect(res.json).toHaveBeenCalledWith({ created: false, article })
  })

  it("uses the same stock service to create the manufactured article linked to a CRP piece", async () => {
    mocks.query.mockResolvedValue({ rowCount: 1, rows: [{ designation: "Pièce interne", client_id: null, commercial_scope: "CRP" }] })
    const { res, next } = await createFromPiece({ family_code: "FAB-GEN", designation: "Autre" })
    expect(next).not.toHaveBeenCalled()
    expect(mocks.create).toHaveBeenCalledWith(
      expect.objectContaining({ article_category: "fabrique", piece_technique_id: pieceId, family_code: "FAB-GEN" }),
      expect.objectContaining({ user_id: 42 }),
      `piece-article-${pieceId}`,
    )
    expect(mocks.create.mock.calls[0][0].designation).toBeUndefined()
    expect(res.status).toHaveBeenCalledWith(201)
  })

  it("refuses to invent a customer or CRP reference for an unlinked piece without a customer", async () => {
    mocks.query.mockResolvedValue({ rowCount: 1, rows: [{ code_piece: "PLAN-A", designation: "Test piece", client_id: null }] })
    const { next } = await createFromPiece()
    expect(mocks.create).not.toHaveBeenCalled()
    expect(next).toHaveBeenCalledWith(expect.objectContaining({ status: 422, code: "ARTICLE_CLIENT_REQUIRED" }))
    expect(next.mock.calls[0][0]).toBeInstanceOf(HttpError)
  })

  it("does not accept a browser-supplied customer override", async () => {
    const { next } = await createFromPiece({ family_code: "FAB-GEN", client_ids: ["002"] })
    expect(next).toHaveBeenCalled()
    expect(mocks.query).not.toHaveBeenCalled()
    expect(mocks.create).not.toHaveBeenCalled()
  })
})
