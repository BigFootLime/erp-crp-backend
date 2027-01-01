import { describe, expect, it } from "vitest";
import { breakdownChange } from "./breakdown-review";

const now = Date.parse("2026-12-31T12:00:00Z");
const base = { expected_updated_at: "2026-12-30T12:00:00Z" };
const unknown = { review_at:null, expected_restart_at:null, contact:null };
describe("Panne sans fin prévue", () => {
  it("ne transforme ni l’estimation ni le point en reprise", () => {
    const review = { ...unknown, review_at:"2027-01-01T10:00:00Z", expected_restart_at:"2027-01-03T08:00:00Z" };
    expect(breakdownChange("ACTIVE", { ...base, status:"OUT_OF_SERVICE", breakdown:unknown }, now)?.event).toBe("STOP");
    expect(breakdownChange("OUT_OF_SERVICE", { ...base, breakdown:review }, now)?.event).toBe("REVIEW");
    expect(breakdownChange("OUT_OF_SERVICE", { ...base, status:"ACTIVE" }, now)?.event).toBe("CLOSE");
    expect(breakdownChange("OUT_OF_SERVICE", { ...base, name:"VC" }, now)).toBeUndefined();
  });
  it("refuse un état périmé, une date passée et une prolongation sans date de point", () => {
    const stop = { ...base, status:"OUT_OF_SERVICE" as const, breakdown:unknown };
    expect(() => breakdownChange("IN_MAINTENANCE", stop, now)).toThrow();
    expect(() => breakdownChange("OUT_OF_SERVICE", stop, now)).toThrow();
    expect(() => breakdownChange("ACTIVE", { ...stop, breakdown: { ...unknown, review_at:base.expected_updated_at } }, now)).toThrow();
    expect(() => breakdownChange("ACTIVE", { ...stop, breakdown: { ...unknown, expected_restart_at:base.expected_updated_at } }, now)).toThrow();
    expect(() => breakdownChange("ACTIVE", { ...base, breakdown:unknown }, now)).toThrow();
  });
});
