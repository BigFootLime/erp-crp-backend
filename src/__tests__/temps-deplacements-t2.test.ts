import { describe, expect, it } from "vitest";

import {
  checkWebPunch,
  detectTimeAnomalies,
  hashBadgeUid,
  hashDeviceToken,
  summarizeDay,
} from "../module/temps-deplacements/services/temps-deplacements.service";
import {
  isHrPrivileged,
  validateEmployeeAccess,
  validateManagerScope,
} from "../module/temps-deplacements/controllers/temps-deplacements.controller";
import {
  createTimeEventSchema,
  contractBodySchema,
  scheduleBodySchema,
  deviceEventSchema,
} from "../module/temps-deplacements/validators/temps-deplacements.validators";
import type { HrEmployeeLite, HrEventType, HrTimeEvent } from "../module/temps-deplacements/types/temps-deplacements.types";

function ev(type: HrEventType, time: string): HrTimeEvent {
  return { id: "e", employee_id: "emp", device_id: null, event_type: type, event_time: time, source: "WEB", created_at: time };
}
const T = (h: number, m = 0) => `2026-07-06T${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:00+02:00`;
const emp = (over: Partial<HrEmployeeLite> = {}): HrEmployeeLite => ({
  id: "11111111-1111-4111-8111-111111111111",
  user_id: 1,
  matricule: "TD001",
  service: null,
  manager_user_id: null,
  status: "ACTIVE",
  ...over,
});

describe("Contrats et horaires types", () => {
  const contract = { employee_id: emp().id, contract_type: "H39", weekly_hours_target: 39, start_date: "2027-01-02" };
  it("vérifie la durée contractuelle et autorise la fin le jour du début", () => {
    expect(contractBodySchema.safeParse({ ...contract, end_date: contract.start_date }).success).toBe(true);
    for (const patch of [{ weekly_hours_target: 35 }, { contract_type: "H35" }, { end_date: "2027-01-01" }, { start_date: "2027-02-31" }]) {
      expect(contractBodySchema.safeParse({ ...contract, ...patch }).success).toBe(false);
    }
    expect(contractBodySchema.safeParse({ ...contract, contract_type: "PARTIAL", weekly_hours_target: 24.5 }).success).toBe(true);
  });
  it("borne la pause à la plage du jour", () => {
    const slot = { employee_id: emp().id, day_of_week: 1, expected_start: "08:00", expected_end: "08:30" };
    expect(scheduleBodySchema.safeParse({ ...slot, expected_break_minutes: 5 }).success).toBe(true);
    for (const patch of [{ expected_break_minutes: 75 }, { expected_end: "07:59" }, { expected_end: "08:60" }]) {
      expect(scheduleBodySchema.safeParse({ ...slot, ...patch }).success).toBe(false);
    }
  });
});

describe("T2 — summarizeDay (moteur journée, pur)", () => {
  it("additionne les présences sans compter les sorties intermédiaires", () => {
    const day = summarizeDay([ev("IN", T(8)), ev("OUT", T(12)), ev("IN", T(14)), ev("OUT", T(17))]);
    expect(day).toMatchObject({ firstIn: T(8), lastOut: T(17), workedMinutes: 420, breakMinutes: 0 });
  });
  it("ne reporte pas la pause de la plage ouverte sur celle qui est terminée", () => {
    const events = [ev("IN", T(8)), ev("BREAK_START", T(10)), ev("BREAK_END", T(10, 15)), ev("OUT", T(12)),
      ev("IN", T(14)), ev("BREAK_START", T(15)), ev("BREAK_END", T(15, 5))];
    const day = summarizeDay(events);
    expect(day.workedMinutes).toBe(225);
    expect(summarizeDay([...events, ev("OUT", T(17))]).workedMinutes).toBe(400);
    expect(detectTimeAnomalies(events, { ...day, totalBreak: day.breakMinutes, isPastDay: true }))
      .toContainEqual(expect.objectContaining({ anomaly_type: "MISSING_OUT" }));
  });
  it("arrondit après addition de deux pointages de vingt secondes", () => {
    const plus20 = (hour: number) => T(hour).replace(":00+", ":20+");
    expect(summarizeDay([ev("IN", T(8)), ev("OUT", plus20(8)), ev("IN", T(10)), ev("OUT", plus20(10))]).workedMinutes).toBe(1);
  });

  it("IN/OUT normal → temps travaillé", () => {
    const r = summarizeDay([ev("IN", T(9)), ev("OUT", T(17))]);
    expect(r.firstIn).toBe(T(9));
    expect(r.lastOut).toBe(T(17));
    expect(r.breakMinutes).toBe(0);
    expect(r.workedMinutes).toBe(480);
    expect(r.openBreak).toBe(false);
  });
  it("pause complète déduite du temps travaillé", () => {
    const r = summarizeDay([ev("IN", T(9)), ev("BREAK_START", T(12)), ev("BREAK_END", T(13)), ev("OUT", T(17))]);
    expect(r.breakMinutes).toBe(60);
    expect(r.workedMinutes).toBe(420);
    expect(r.openBreak).toBe(false);
  });
  it("pause incomplète → openBreak, pas de temps de pause compté", () => {
    const r = summarizeDay([ev("IN", T(9)), ev("BREAK_START", T(12)), ev("OUT", T(17))]);
    expect(r.openBreak).toBe(true);
    expect(r.breakMinutes).toBe(0);
    expect(r.workedMinutes).toBe(480);
  });
  it("entrée sans sortie → 0 minute travaillée (session ouverte)", () => {
    const r = summarizeDay([ev("IN", T(9))]);
    expect(r.lastOut).toBeNull();
    expect(r.workedMinutes).toBe(0);
  });
});

describe("T2 — detectTimeAnomalies", () => {
  it("sortie sans entrée → MISSING_IN", () => {
    const a = detectTimeAnomalies([ev("OUT", T(17))], { openBreak: false, workedMinutes: 0, totalBreak: 0, isPastDay: true });
    expect(a.map((x) => x.anomaly_type)).toContain("MISSING_IN");
  });
  it("entrée sans sortie sur jour PASSÉ → MISSING_OUT", () => {
    const a = detectTimeAnomalies([ev("IN", T(9))], { openBreak: false, workedMinutes: 0, totalBreak: 0, isPastDay: true });
    expect(a.map((x) => x.anomaly_type)).toContain("MISSING_OUT");
  });
  it("entrée sans sortie AUJOURD'HUI → aucune anomalie (session en cours)", () => {
    const a = detectTimeAnomalies([ev("IN", T(9))], { openBreak: false, workedMinutes: 0, totalBreak: 0, isPastDay: false });
    expect(a.map((x) => x.anomaly_type)).not.toContain("MISSING_OUT");
  });
  it("pause non terminée jour passé → MISSING_BREAK_END", () => {
    const a = detectTimeAnomalies([ev("IN", T(9)), ev("BREAK_START", T(12))], { openBreak: true, workedMinutes: 480, totalBreak: 0, isPastDay: true });
    expect(a.map((x) => x.anomaly_type)).toContain("MISSING_BREAK_END");
  });
  it("journée > 12h → TOO_LONG_DAY", () => {
    const a = detectTimeAnomalies([ev("IN", T(6)), ev("OUT", T(22))], { openBreak: false, workedMinutes: 13 * 60, totalBreak: 0, isPastDay: true });
    expect(a.map((x) => x.anomaly_type)).toContain("TOO_LONG_DAY");
  });
});

describe("T2 — hachage badge/token (jamais en clair)", () => {
  it("badge UID haché en sha256 hex, ≠ clair, déterministe", () => {
    const h = hashBadgeUid("04AABBCCDD");
    expect(h).toMatch(/^[0-9a-f]{64}$/);
    expect(h).not.toBe("04AABBCCDD");
    expect(hashBadgeUid("04AABBCCDD")).toBe(h);
    expect(hashBadgeUid("04-aa-bb-cc-dd")).toBe(h);
    expect(hashBadgeUid("other")).not.toBe(h);
  });
  it("device token haché aussi", () => {
    expect(hashDeviceToken("secret-token")).toMatch(/^[0-9a-f]{64}$/);
    expect(hashDeviceToken("secret-token")).not.toBe("secret-token");
  });
});

describe("Pointage web à partir du dernier événement affiché", () => {
  const date = "2026-12-31";
  const entry = ev("IN", date + "T08:00:00+01:00");
  const pause = { ...ev("BREAK_START", date + "T12:00:00+01:00"), id: "p" };
  const blank = {date, last_event_id: null};
  const arrived = {date, last_event_id: entry.id};
  it("retrouve le même événement quand la réponse est perdue", () => {
    expect(checkWebPunch(blank, date, "IN", [entry])).toBe(entry);
    expect(checkWebPunch(arrived, date, "BREAK_START", [entry, pause])).toBe(pause);
  });
  it("refuse un écran en retard ou le changement de jour", () => {
    expect(() => checkWebPunch(arrived, date, "OUT", [entry, pause])).toThrow(/autre pointage/);
    expect(() => checkWebPunch(blank, "2027-01-01", "IN", [])).toThrow(/journée/);
    expect(() => checkWebPunch(blank, date, "OUT", [])).toThrow(/dernier passage/);
    expect(() => checkWebPunch(blank, date, "IN", [entry, pause, {...entry,id:"next"}])).toThrow(/autre pointage/);
  });
  it("propose arrivée, pause, reprise puis départ", () => {
    expect(checkWebPunch(blank, date, "IN", [])).toBeNull();
    expect(checkWebPunch(arrived, date, "BREAK_START", [entry])).toBeNull();
    expect(checkWebPunch({date, last_event_id:"p"}, date, "BREAK_END", [entry,pause])).toBeNull();
    expect(checkWebPunch(arrived, date, "OUT", [entry])).toBeNull();
    expect(() => createTimeEventSchema.parse({event_type:"IN",observed:blank,event_time:entry.event_time})).toThrow();
  });
});

describe("T2 — validateurs (anti-IDOR structurel + idempotency)", () => {
  it("createTimeEventSchema accepte {event_type} et REFUSE tout employee_id", () => {
    expect(createTimeEventSchema.parse({ event_type: "IN" }).event_type).toBe("IN");
    expect(() => createTimeEventSchema.parse({ event_type: "IN", employee_id: "x" })).toThrow();
    expect(() => createTimeEventSchema.parse({ event_type: "NOPE" })).toThrow();
  });
  it("deviceEventSchema EXIGE idempotency_key (min 8)", () => {
    expect(() => deviceEventSchema.parse({ badge_uid: "abc", event_type: "AUTO" })).toThrow();
    expect(() => deviceEventSchema.parse({ badge_uid: "abc", event_type: "AUTO", idempotency_key: "short" })).toThrow();
    expect(deviceEventSchema.parse({ badge_uid: "abc", event_type: "AUTO", idempotency_key: "abcd1234" }).idempotency_key).toBe("abcd1234");
    expect(deviceEventSchema.parse({ badge_uid: "abc", event_type: "IN", idempotency_key: "legacy1234" }).event_type).toBe("IN");
  });
});

describe("T2 — RBAC / anti-IDOR", () => {
  it("un salarié accède à SES données", () => {
    expect(() => validateEmployeeAccess({ id: 1, role: "Employee" }, emp({ user_id: 1 }))).not.toThrow();
  });
  it("un salarié NE PEUT PAS lire un autre salarié (403)", () => {
    expect(() => validateEmployeeAccess({ id: 2, role: "Employee" }, emp({ user_id: 1, manager_user_id: null }))).toThrow();
  });
  it("un manager n'accède pas aux données d'un subordonné sans habilitation sensible", () => {
    expect(() => validateEmployeeAccess({ id: 5, role: "Employee" }, emp({ user_id: 1, manager_user_id: 5 }))).toThrow();
    expect(validateManagerScope({ id: 5, role: "Employee" }, emp({ manager_user_id: 5 }))).toBe(true);
  });
  it("une capacité RH nominative, jamais le titre, ouvre les données tierces", () => {
    expect(isHrPrivileged({ id: 9, role: "Responsable RH" })).toBe(false);
    expect(isHrPrivileged({ id: 9, role: "Employee", hrSensitiveRead: true })).toBe(true);
    expect(() => validateEmployeeAccess({ id: 9, role: "Responsable RH", hrSensitiveRead: true, hrSensitiveWrite: true }, emp({ user_id: 1 }))).not.toThrow();
  });
});
