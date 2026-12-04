import { describe, expect, it, vi } from "vitest";
import { projectPlanningMachineSignals, readPlanningMachineSignals } from "./planning-machine-signals";

const machine = "22d18d60-dcc1-40aa-ba04-202020202020";
const unlisted = "22d18d60-dcc1-40aa-ba04-303030303030";
const company = "22d18d60-dcc1-40aa-ba04-404040404040";
const at = "2026-12-04T10:00:00Z";
const reading = {
  machine_id: machine, state: "current", read_at: at,
  availability: { value: "available", at }, execution: { value: "active", at },
  program: { active: { value: "Unrelated CNC program", at } },
};

describe("planning machine signals", () => {
  it("uses only the machines authorized by C-Pulse and emits only the status and read time", () => {
    const park = projectPlanningMachineSignals({
      authorized_machine_ids: [machine],
      reports: [reading, { ...reading, machine_id: unlisted },
        { ...reading, read_at: "invalid" }, { ...reading, read_at: "2026-12-04T09:00:00Z" }],
    });
    expect(park).toEqual({ status: "ready", signals: [
      { resourceId: "machine:" + machine, state: "cycle", warning: false, readAt: at },
    ] });
  });

  it("distinguishes a stopped machine, a controller fault and a missing signal", () => {
    function classify(extra: object) {
      return projectPlanningMachineSignals({
        authorized_machine_ids: [machine], reports: [{ ...reading, ...extra }],
      }).signals[0]?.state;
    }
    expect(classify({ state: "unavailable", execution: null })).toBe("unknown");
    expect(classify({ execution: { value: "feed_hold", at } })).toBe("stopped");
    expect(classify({ state: "unavailable", power: { value: "off", at } })).toBe("off");
    expect(classify({ conditions: [{ level: "fault", message: "Internal diagnostic" }] })).toBe("fault");
  });

  it("uses a fixed TLS destination and forwards only the authenticated scope", async () => {
    const request = vi.fn<typeof fetch>().mockResolvedValue(Response.json({
      authorized_machine_ids: [machine], reports: [reading],
    }));
    expect((await readPlanningMachineSignals({
      authorization: "Bearer mock", company, database: "cerp_test",
    }, new AbortController().signal, request)).status).toBe("ready");
    expect(request).toHaveBeenCalledWith(
      "https://c-pulse.croix-rousse-precision.fr/api/cpulse-relay/telemetry/park",
      expect.objectContaining({ method: "GET", redirect: "error", headers: {
        Authorization: "Bearer mock", "X-CERP-Company": company, "X-CERP-Database": "cerp_test", Accept: "application/json",
      } }),
    );
  });

  it.each([[401, "denied"], [403, "denied"], [503, "unavailable"], [200, "unavailable"]])(
    "suppresses signals when the relay answers %s without an authorized scope", async (status, expected) => {
      const request = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ reports: [reading] }, { status }));
      expect(await readPlanningMachineSignals({
        authorization: "Bearer mock", company, database: "cerp_prod",
      }, new AbortController().signal, request)).toEqual({ status: expected, signals: [] });
    },
  );
});
