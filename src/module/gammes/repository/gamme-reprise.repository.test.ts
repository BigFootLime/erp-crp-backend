import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ query: vi.fn(), reload: vi.fn() }));
vi.mock("../../../config/database", () => ({
  default: {
    connect: async () => ({ query: mocks.query, release: vi.fn() }),
    query: mocks.reload,
  },
}));
vi.mock("../../audit-logs/repository/audit-logs.repository", () => ({ repoInsertAuditLog: vi.fn() }));
vi.mock("../../methodes/repository/methodes.repository", () => ({ repoResolveCostCenterRate: async () => null }));

import {
  repoCreateGammeOperation,
  repoUpdateGammeOperation,
  type OperationWriteInput,
} from "./gamme-operations.repository";

const audit = {
  user_id: 1, ip: null, user_agent: null, device_type: null, os: null, browser: null,
  path: null, page_key: null, client_session_id: null,
};
const expected_updated_at = "2026-12-15T00:00:00Z";
const legacy = {
  id: "op", gamme_id: "g", phase: 40, designation: "Reprise face B", type_operation: "REPRISE",
  cf_id: "mo", machine_family_code: null, machine_ids: [], tp: 0.1, tf_unit: 0.025, qte: 1, coef: 1,
  updated_at: expected_updated_at,
};
const create = (options: OperationWriteInput) => repoCreateGammeOperation("g", {
  type_operation: "REPRISE", designation: "Reprise face B", temps_unitaire_minutes: 1.5, ...options,
}, audit);
const update = (options: OperationWriteInput) =>
  repoUpdateGammeOperation("g", "op", { expected_updated_at, ...options }, audit);

const rejected = { status: 422, code: "MACHINE_COST_CENTER_REQUIRED", details: { field: "cf_id" } };

describe("PT-02 — qualification de la reprise à la saisie", () => {
  beforeEach(() => {
    mocks.reload.mockReset().mockResolvedValue({ rows: [legacy] });
    mocks.query.mockReset().mockImplementation(async (sql: string, args: string[] = []) => {
      if (sql.includes("FROM public.gammes g")) return { rows: [{ gamme_id: "g", statut: "BROUILLON" }] };
      if (sql.includes("FROM public.centres_frais")) return { rows: [{
        id: args[0], code: args[0] === "mill" ? "CF-FRAISAGE" : args[0] === "mo" ? "CF-MAIN-OEUVRE" : "CF-AUTRE",
        machine_family_code: args[0] === "mill" ? "F" : null, statut: "ACTIF",
      }] };
      if (sql.includes("FROM public.production_machine_families")) return { rows: [{
        code: args[0], libelle: "Famille", actif: true, programme_requis: args[0] === "F",
      }] };
      if (sql.includes("FROM public.machines")) return { rows: [{
        id: args[0], code: "M1", status: "ACTIVE", machine_family_code: "F",
      }] };
      if (sql.includes("FROM public.pieces_techniques_operations WHERE id = $1 FOR UPDATE")) return { rows: [legacy] };
      if (sql.includes("AS next_ordre")) return { rows: [{ next_ordre: 40 }] };
      if (sql.includes("INSERT INTO public.pieces_techniques_operations")) return { rows: [{ id: "op" }] };
      return { rows: [] };
    });
  });

  it.each([
    { cf_id: "missing", machine_ids: [] },
    { cf_id: "missing" },
    { machine_family_code: "F", numero_programme: "RC-LPT02-40" },
    {},
  ])("refuse avant écriture une nouvelle reprise incomplète %j", async options => {
    await expect(create(options)).rejects.toMatchObject(rejected);
    expect(mocks.query).toHaveBeenLastCalledWith("ROLLBACK");
    expect(mocks.query.mock.calls.some(([sql]) => /^\s*(INSERT|UPDATE|DELETE)\b/.test(sql))).toBe(false);
  });

  it.each([{cf_id:"mo",machine_ids:[]}, {cf_id:"mo"}])("accepte une reprise manuelle au centre de main-d’œuvre %j", async options => {
    await create(options)
    const insert = mocks.query.mock.calls.find(([sql]) => sql.includes("INSERT INTO public.pieces_techniques_operations"))
    expect(insert?.[1].slice(7,13)).toEqual(["REPRISE", null, null, "mo", null, null])
  })

  it("utilise la famille du centre, sans imposer de machine ni lever l’obligation du programme", async () => {
    await expect(create({ cf_id: "mill", machine_ids: [] })).rejects.toMatchObject({ code: "PROGRAM_NUMBER_REQUIRED" });
    await create({ cf_id: "mill", machine_ids: [], numero_programme: "RC-LPT02-40" });
    const insert = mocks.query.mock.calls.find(([sql]) => sql.includes("INSERT INTO public.pieces_techniques_operations"));
    expect(insert?.[1].slice(7, 13)).toEqual(["REPRISE", null, null, "mill", "F", "RC-LPT02-40"]);
  });

  it.each([{ machine_family_code: "F" }, { machine_id: "M1" }])(
    "conserve les affectations qualifiées par la famille explicite ou la machine du référentiel %j", async resource => {
      await create({ cf_id: "mo", ...resource, numero_programme: "P40" });
      const insert = mocks.query.mock.calls.find(([sql]) => sql.includes("INSERT INTO public.pieces_techniques_operations"));
      expect(insert?.[1].slice(10, 13)).toEqual(["mo", "F", "P40"]);
    },
  );

  it("préserve une ancienne affectation incomplète pour une retouche de texte", async () => {
    await update({ type_operation: "REPRISE", consignes: "Vérifier la cote", machine_ids: [] });
    const write = mocks.query.mock.calls.find(([sql]) => sql.includes("UPDATE public.pieces_techniques_operations"));
    expect(write?.[1].slice(8, 10)).toEqual(["mo", null]);
    expect(mocks.query).toHaveBeenLastCalledWith("COMMIT");
  });

  it("refuse une réaffectation incomplète et permet de corriger la fiche", async () => {
    await expect(update({ cf_id: null })).rejects.toMatchObject(rejected);
    await update({ cf_id: "mill", machine_ids: [], numero_programme: "RC-LPT02-40" });
    const write = mocks.query.mock.calls.find(([sql]) => sql.includes("UPDATE public.pieces_techniques_operations"));
    expect(write?.[1].slice(8, 11)).toEqual(["mill", "F", "RC-LPT02-40"]);
  });
});
