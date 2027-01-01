import { describe, expect, it } from "vitest";
import { effectiveRuleSetFromRows, expectedWorkMinutes, targetForPeriod } from "./temps-deplacements-rules";

const rule = (hours: number) => effectiveRuleSetFromRows({
  id: "contract", rule_set_id: null, contract_type: "H" + hours,
  daily_hours_target: hours / 5, weekly_hours_target: hours,
}, null);
const week = ["2026-12-28", "2026-12-29", "2026-12-30", "2026-12-31", "2027-01-01", "2027-01-02", "2027-01-03"];
const days = (hours: number, schedule: Record<number, number> | null = null) =>
  week.map(date => expectedWorkMinutes(rule(hours), date, schedule));
const period = (durations: number[]) =>
  targetForPeriod(rule(35), durations.map(expected_minutes => ({ expected_minutes })));

describe("Relevé de la semaine du 28 décembre", () => {
  it.each([35, 39])("répartit %i heures avec deux jours de repos", hours => {
    expect(days(hours)).toEqual([hours * 12, hours * 12, hours * 12, hours * 12, hours * 12, 0, 0]);
  });
  it("prend les jours réellement prévus, y compris le samedi et deux plages le jeudi", () => {
    expect(days(35, { 2: 420, 3: 420, 4: 210 + 270, 5: 420, 6: 360 })).toEqual([0,420,420,480,420,360,0]);
  });
  it("répartit les minutes indivisibles une seule fois", () => {
    expect(days(35.1).reduce((a,b) => a+b, 0)).toBe(2106);
    expect(days(35, {1:420})).toEqual([420,420,420,420,420,0,0]);
  });
  it("compte les seuls jours du contrat à partir du mercredi", () => {
    expect(period([0,0,...days(35).slice(2)])?.weekly_target_minutes).toBe(21 * 60);
  });
  it("additionne la semaine à cheval sur le changement de contrat", () => {
    const targets = [...days(35).slice(0,4), ...days(39).slice(4)];
    expect(period(targets)).toMatchObject({ weekly_target_minutes: 2148, overtime_threshold_1_minutes: 2148 });
    expect(targetForPeriod({ ...rule(39), id: "custom", overtime_threshold_1_minutes: 2100 },
      targets.map(expected_minutes=>({ expected_minutes })))?.overtime_threshold_1_minutes).toBe(2100);
  });
});
