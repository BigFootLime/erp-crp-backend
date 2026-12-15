import type { PoolClient } from "pg";
import { describe, expect, it, vi } from "vitest";
import { compareClientForecasts, readForecastStamp } from "./industrial-forecast-freshness.repository";

const scope = { client_id: "002", start: "2026-12-15", months: 18 };
const july = { id: "forecast", version: 1, month: "2027-07-01", due: "2027-07-09", remaining: "14.000" };
const fixture = (rows = [july]) => {
  const query = vi.fn().mockResolvedValue({ rows });
  return { query, db: { query } as unknown as Pick<PoolClient, "query"> };
};

describe("selected PDP forecast comparison", () => {
  it("only reads the selected client and horizon, without running a simulation or taking locks", async () => {
    const { db, query } = fixture();
    const stamp = await readForecastStamp(db, scope);
    expect(query).toHaveBeenCalledTimes(1);
    const [sql, params] = query.mock.calls[0];
    expect(params).toEqual(["002", "2026-12-15", 18]);
    expect(sql).toContain("c.client_id=$1");
    expect(sql).toContain("make_interval(months => $3::int)");
    expect(sql).toContain("ORDER BY f.id LIMIT 2001");
    expect(sql).not.toMatch(/INSERT|DELETE|UPDATE|FOR SHARE|stock_reservations|industrial_plan_runs/i);
    await expect(compareClientForecasts(db, scope, stamp)).resolves.toBe("UNCHANGED");
  });

  it.each([
    [{ ...july, version: 2, due: "2027-07-23", remaining: "11.000" }],
    [{ ...july, due: "2027-07-23" }],
    [{ ...july, remaining: "11.000" }],
    [{ ...july, version: 2 }],
  ])("detects changed quantities, dates and new versions", async changed => {
    const stamp = await readForecastStamp(fixture().db, scope);
    expect(await compareClientForecasts(fixture([changed]).db, scope, stamp)).toBe("CHANGED");
  });

  it("recognises cancellations, additions and empty scopes", async () => {
    const empty = await readForecastStamp(fixture([]).db, scope);
    const previous = await readForecastStamp(fixture().db, scope);
    expect(await compareClientForecasts(fixture().db, scope, empty)).toBe("CHANGED");
    expect(await compareClientForecasts(fixture([]).db, scope, previous)).toBe("CHANGED");
    expect(await compareClientForecasts(fixture([]).db, scope, empty)).toBe("UNCHANGED");
  });

  it("reports missing evidence, unavailable data and truncation explicitly", async () => {
    const { db, query } = fixture();
    expect(await compareClientForecasts(db, scope, undefined)).toBe("UNKNOWN");
    expect(query).not.toHaveBeenCalled();
    const stamp = await readForecastStamp(db, scope);
    query.mockRejectedValueOnce(new Error("unavailable"));
    expect(await compareClientForecasts(db, scope, stamp)).toBe("UNKNOWN");
    expect(await compareClientForecasts(fixture(Array(2001).fill(july)).db, scope, stamp)).toBe("UNKNOWN");
  });
});
