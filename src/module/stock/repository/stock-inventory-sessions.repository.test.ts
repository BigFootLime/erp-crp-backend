import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  query: vi.fn(),
  readQuery: vi.fn(),
  release: vi.fn(),
  connect: vi.fn(),
}));

vi.mock("../../../config/database", () => ({
  default: { query: mocks.readQuery, connect: mocks.connect },
}));

vi.mock("./stock-movement-core.repository", () => ({
  beginStockCommand: vi.fn(),
  completeStockCommand: vi.fn(),
  insertAuditLog: vi.fn(),
  insertMovementEvent: vi.fn(),
  lockStockStates: vi.fn(),
  stockTargetKey: vi.fn(),
  assertStockConsumptionAllowed: vi.fn(),
  reserveMovementNo: vi.fn(),
}));

import { beginStockCommand, completeStockCommand, insertAuditLog } from "./stock-movement-core.repository";
import { repoGetInventorySession, repoListInventorySessions, repoCloseInventorySession, repoStartInventorySession, repoUpsertInventoryLine } from "./stock-inventory-sessions.repository";

describe("stock inventory session owner", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.query.mockReset();
    mocks.readQuery.mockReset();
    mocks.connect.mockResolvedValue({ query: mocks.query, release: mocks.release });
    (beginStockCommand as ReturnType<typeof vi.fn>).mockResolvedValue({
      correlation_id: "00000000-0000-0000-0000-000000000001",
      existing: null,
    });
  });

  function returnSessionDetail(id: string, status: string) {
    const session = { id, status, session_no: "INV-00000001", row_version: 5 };
    mocks.readQuery
      .mockResolvedValueOnce({ rows: [session] })
      .mockResolvedValueOnce({ rows: [{ ok: 1 }] })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [] });
    return { session, lines: [], adjustment_movement_ids: [] };
  }

  it.each([
    [null, 2, "FIRST_COUNT_REQUIRED"],
    [2, 1, "INVENTORY_FIRST_COUNT_LOCKED"],
  ] as const)("protège la séquence après le tour %s et avant le tour %s", async (last_round, count_round, code) => {
    mocks.query.mockResolvedValue({ rows: [] })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [{ status: "OPEN", row_version: 3, requires_second_count: true }] })
      .mockResolvedValueOnce({ rows: [{ id: "ligne", last_round, theoretical_qty: 12 }] });
    await expect(repoUpsertInventoryLine("session", {
      article_id: "article", magasin_id: "depot", emplacement_id: 1, lot_id: "lot", counted_qty: 11,
      expected_session_version: 3, count_round, reason_code: "COMPTAGE",
    } as never, {} as never, "idem")).rejects.toMatchObject({ status: 409, code });
    expect(mocks.query.mock.calls.at(-1)?.[0]).toBe("ROLLBACK");
    expect(mocks.query.mock.calls.some(([sql]) => /INSERT INTO|UPDATE public/.test(sql))).toBe(false);
  });

  it.each([[null, 1], [1, 2], [2, 2]] as const)("admet la saisie après le tour %s vers %s et vérifie le motif", async (last_round, count_round) => {
    mocks.query.mockResolvedValue({ rows: [] })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [{ status: "OPEN", row_version: 3, requires_second_count: true }] })
      .mockResolvedValueOnce({ rows: [{ id: "ligne", last_round, theoretical_qty: 12 }] });
    await expect(repoUpsertInventoryLine("session", {
      article_id: "article", magasin_id: "depot", emplacement_id: 1, lot_id: "lot", counted_qty: 11,
      expected_session_version: 3, count_round,
    } as never, {} as never, "idem")).rejects.toMatchObject({ code: "INVENTORY_REASON_REQUIRED" });
  });

  it("locks the session and reads the immutable snapshot using SELECT only",async()=>{
    mocks.query.mockResolvedValueOnce({rows:[]})
      .mockResolvedValueOnce({rows:[{status:"OPEN",row_version:3,requires_second_count:true}]})
      .mockResolvedValueOnce({rows:[]})
      .mockResolvedValueOnce({rows:[]})
    await expect(repoUpsertInventoryLine("session",{
      article_id:"article",magasin_id:"depot",emplacement_id:1,lot_id:"lot",counted_qty:6,
      expected_session_version:3,count_round:1
    } as never,{} as never,"idem")).rejects.toMatchObject({code:"INVENTORY_SCOPE_MISMATCH"})
    expect(mocks.query.mock.calls[1][0]).toMatch(/stock_inventory_sessions[\s\S]+FOR UPDATE/)
    expect(mocks.query.mock.calls[2][0]).toContain("stock_inventory_snapshot_lines")
    expect(mocks.query.mock.calls[2][0]).not.toMatch(/FOR (SHARE|UPDATE)/)
  })

  it("starts a snapshot and records its audit and command receipt before committing", async () => {
    const id = "00000000-0000-0000-0000-000000000002";
    const detail = returnSessionDetail(id, "OPEN");
    mocks.query
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [{ status: "DRAFT", session_no: "INV-00000001", row_version: 4 }] })
      .mockResolvedValueOnce({ rows: [{ id: "snapshot-line" }] })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [] });

    await expect(repoStartInventorySession(id, { expected_version: 4 }, { user_id: 7 } as never, "start-ok"))
      .resolves.toEqual(detail);

    expect(mocks.query.mock.calls[1]?.[0]).toContain("FOR UPDATE");
    expect(mocks.query.mock.calls[2]?.[0]).toContain("INSERT INTO public.stock_inventory_snapshot_lines");
    expect(mocks.query.mock.calls[3]?.[0]).toContain("status = 'OPEN'");
    expect(insertAuditLog).toHaveBeenCalledWith(expect.anything(), expect.anything(), expect.objectContaining({
      action: "stock.inventory_sessions.start",
      details: expect.objectContaining({ snapshot_lines_count: 1 }),
    }));
    expect(completeStockCommand).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      command_type: "INVENTORY_START", resource_id: id,
    }));
    const commitIndex = mocks.query.mock.calls.findIndex(([sql]) => sql === "COMMIT");
    expect(commitIndex).toBe(4);
    expect(vi.mocked(insertAuditLog).mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(completeStockCommand).mock.invocationCallOrder[0]!);
    expect(vi.mocked(completeStockCommand).mock.invocationCallOrder[0]).toBeLessThan(mocks.query.mock.invocationCallOrder[commitIndex]!);
    expect(mocks.query.mock.calls.map(([sql]) => sql)).not.toContain("ROLLBACK");
    expect(mocks.release).toHaveBeenCalledExactlyOnceWith();
  });

  it("replays a completed close without creating another adjustment, audit or command receipt", async () => {
    const id = "00000000-0000-0000-0000-000000000002";
    const priorId = "00000000-0000-0000-0000-000000000003";
    const detail = returnSessionDetail(priorId, "CLOSED");
    vi.mocked(beginStockCommand).mockResolvedValueOnce({
      correlation_id: "00000000-0000-0000-0000-000000000001",
      existing: { resource_id: priorId },
    } as never);
    mocks.query.mockResolvedValue({ rows: [] });

    await expect(repoCloseInventorySession(id, { expected_version: 7 }, { user_id: 7 } as never, "close-replay"))
      .resolves.toEqual(detail);

    expect(mocks.query.mock.calls.map(([sql]) => sql)).toEqual(["BEGIN", "COMMIT"]);
    expect(insertAuditLog).not.toHaveBeenCalled();
    expect(completeStockCommand).not.toHaveBeenCalled();
    expect(mocks.readQuery.mock.calls[0]?.[1]).toEqual([priorId]);
    expect(mocks.release).toHaveBeenCalledExactlyOnceWith();
  });

  it("locks the session, rejects a stale version, and rolls the transaction back before release", async () => {
    mocks.query
      .mockResolvedValueOnce({ rows: [] }) // BEGIN
      .mockResolvedValueOnce({
        rows: [{ status: "DRAFT", session_no: "INV-00000001", row_version: 4 }],
      }); // SELECT ... FOR UPDATE

    await expect(
      repoStartInventorySession(
        "00000000-0000-0000-0000-000000000002",
        { expected_version: 3 },
        { user_id: "tester" } as never,
        "inventory-start-stale"
      )
    ).rejects.toMatchObject({ code: "CONCURRENT_MODIFICATION" });

    expect(mocks.query.mock.calls.map(([sql]) => sql)).toContain("ROLLBACK");
    expect(mocks.release).toHaveBeenCalledTimes(1);
    expect(mocks.query.mock.calls[1]?.[0]).toContain("FOR UPDATE");
  });

  it("counts a stock line once in both list and details after a recount", async () => {
    const id = "00000000-0000-0000-0000-000000000002";
    mocks.readQuery.mockResolvedValueOnce({ rows: [{total: 1}] }).mockResolvedValueOnce({rows:[]});
    await repoListInventorySessions({ page: 1, pageSize: 50, sortBy: "started_at", sortDir: "desc" });
    returnSessionDetail(id, "OPEN");
    await repoGetInventorySession(id);
    const queries = mocks.readQuery.mock.calls.map(([sql]) => sql).filter(sql => sql.includes("progress.lines_count"));
    expect(queries).toHaveLength(2);
    for(const text of queries) expect(text).toContain("COUNT(DISTINCT snapshot.id)::int AS lines_count");
  });

  it("keeps close in its transaction when the locked version is stale", async () => {
    mocks.query
      .mockResolvedValueOnce({ rows: [] }) // BEGIN
      .mockResolvedValueOnce({
        rows: [{ status: "APPROVED", session_no: "INV-00000001", row_version: 8 }],
      }); // SELECT ... FOR UPDATE

    await expect(
      repoCloseInventorySession(
        "00000000-0000-0000-0000-000000000002",
        { expected_version: 7 },
        { user_id: "tester" } as never,
        "inventory-close-stale"
      )
    ).rejects.toMatchObject({ code: "CONCURRENT_MODIFICATION" });

    expect(mocks.query.mock.calls.map(([sql]) => sql)).toEqual(expect.arrayContaining(["BEGIN", "ROLLBACK"]));
    expect(mocks.query.mock.calls[1]?.[0]).toContain("FOR UPDATE");
    expect(mocks.release).toHaveBeenCalledTimes(1);
  });
});
