import type { PoolClient } from "pg";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { releaseOfCancellationCommitmentsTx } from "./of-prelaunch-cancellation.repository";
import type { AuditContext } from "./production.repository";

const release = vi.hoisted(() => vi.fn());
vi.mock("../../stock/repository/stock-reservation.repository", () => ({ repoReleaseUnconsumedStockReservationTx: release }));
const audit = { user_id: 7 } as AuditContext;
beforeEach(() => { release.mockReset().mockResolvedValue({ status: "RELEASED" }); });

const clear = { started: false, stock: false, planning: false, grouped: false, children: false };
const reservation = { id: "stock-fixture", version: 3, exclusive: true, used: false };
function fixture(state: unknown = clear, allocations = [{ id: "need-fixture", purchase_order_id: "purchase-fixture", quantity: 1326 }], reservations: typeof reservation[] = []) {
  const query = vi.fn(async (sql: string) => {
    if (sql.includes(" AS started")) return { rows: state ? [state] : [] };
    if (sql.includes(" AS exclusive")) return { rows: reservations };
    return { rows: sql.includes("FOR UPDATE OF b") ? allocations : [] };
  });
  return { tx: { query } as unknown as PoolClient, query };
}
describe("Explicit cancellation of an OF", () => {
  it("releases the purchase assignment while preserving a received purchase and all physical stock", async () => {
    const { tx, query } = fixture();
    expect((await releaseOfCancellationCommitmentsTx(tx, 92, true, audit)).allocations).toEqual([{ id: "need-fixture", purchase_order_id: "purchase-fixture", quantity: 1326 }]);
    expect(query).toHaveBeenCalledWith(expect.stringContaining("SET annule=true"), [["need-fixture"]]);
    expect(query.mock.calls.some(([sql]) => /(?:UPDATE|INSERT INTO|DELETE FROM).*public\.(?:stock_|lots|reception)/s.test(sql))).toBe(false);
    expect(query).toHaveBeenLastCalledWith(expect.stringContaining("SET annule=true"), [["need-fixture"]]);
  });
  it.each(["started", "stock", "planning", "grouped", "children"])("preserves commitments when %s is present", key => {
    const { tx, query } = fixture({ ...clear, [key]: true });
    return expect(releaseOfCancellationCommitmentsTx(tx, 92, true, audit)).rejects.toMatchObject({ code: "OF_CANCELLATION_COMMITMENTS" }).then(() => expect(query).toHaveBeenCalledOnce());
  });
  it.each([null, {}, { ...clear, stock: null }])("fails closed if the commitment check is unavailable: %j", async state => {
    const { tx, query } = fixture(state);
    await expect(releaseOfCancellationCommitmentsTx(tx, 92, true, audit)).rejects.toMatchObject({ code: "OF_CANCELLATION_CHECK_UNAVAILABLE" });
    expect(query).toHaveBeenCalledOnce();
  });
  it("does not write on replay once the assignments are cancelled", async () => {
    const { tx, query } = fixture(clear, []);
    expect(await releaseOfCancellationCommitmentsTx(tx, 92, true, audit)).toEqual({ allocations: [], reservationIds: [] });
    expect(query).toHaveBeenCalledTimes(3);
    expect(release).not.toHaveBeenCalled();
  });
  it("releases unused material on a launched OF without undoing purchases", async () => {
    const { tx, query } = fixture(clear, undefined, [reservation]);
    expect(await releaseOfCancellationCommitmentsTx(tx, 92, false, audit)).toEqual({ allocations: [], reservationIds: [reservation.id] });
    expect(query).toHaveBeenCalledOnce();
    expect(release).toHaveBeenCalledWith(tx, reservation.id, { expected_version: 3, reason: "Annulation de l’OF" }, audit, expect.any(String));
  });
  it.each([{ used: true }, { exclusive: false }])("rejects the entire batch when a reservation is unsafe %j", async condition => {
    const { tx } = fixture(clear, undefined, [reservation, { ...reservation, id: "other", ...condition }]);
    await expect(releaseOfCancellationCommitmentsTx(tx, 92, true, audit)).rejects.toMatchObject({ code: "OF_CANCELLATION_COMMITMENTS" });
    expect(release).not.toHaveBeenCalled();
  });
  it("aborts when a selected reservation disappears", async () => {
    release.mockResolvedValueOnce(null);
    const { tx } = fixture(clear, undefined, [reservation]);
    await expect(releaseOfCancellationCommitmentsTx(tx, 92, true, audit)).rejects.toMatchObject({ code: "OF_RESERVATION_CHANGED" });
  });
});
