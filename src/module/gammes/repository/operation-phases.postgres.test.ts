import { randomUUID } from "node:crypto"
import { afterAll, describe, expect, it } from "vitest"
import pool from "../../../config/database"
import { seedProductionWorkbenchFixture } from "../../../__tests__/fixtures/production-workbench.fixture"
import { repoCreateGammeRevision } from "./gammes.repository"
import {
  repoCreateGammeOperation, repoListGammeOperations, repoNextPhase, repoUpdateGammeOperation,
} from "./gamme-operations.repository"

const database = new URL(process.env.DATABASE_URL || "http://invalid")
const isolated = process.env.CERP_E2E_ISOLATED === "1" && process.env.CERP_E2E_MANAGED_STACK === "1"
  && process.env.CERP_E2E_EMAIL_SINK === "1" && database.protocol === "postgresql:"
  && database.username === "cerp_e2e" && database.hostname === "127.0.0.1" && database.pathname === "/cerp_test"
  && database.port === process.env.CERP_E2E_DB_PORT && Number(database.port) > 1024 && !database.search && !database.hash

describe.skipIf(!isolated)("Numérotation des phases sur PostgreSQL isolé", () => {
  afterAll(() => pool.end())

  const material = { designation: "Gestion matière", type_operation: "DECOUPE" as const, temps_unitaire_minutes: 1 }
  const control = { designation: "Contrôle", type_operation: "CONTROLE" as const, temps_unitaire_minutes: 1 }
  async function draft() {
    const f = await seedProductionWorkbenchFixture()
    const { gamme } = await repoCreateGammeRevision(f.gamme, {}, f.audit, randomUUID())
    const read = () => repoListGammeOperations(gamme.id)
    const snapshot = async () => ({ expected_operations: (await read()).map(row => ({ id: row.id, updated_at: row.updated_at! })) })
    return { f, id: gamme.id, read, snapshot }
  }

  it("reproduit l’ajout tardif de Gestion matière, conserve la gamme publiée et décale sans changer les identifiants", async () => {
    const { f, id, read, snapshot } = await draft()
    const [mill] = await read()
    const original = await repoListGammeOperations(f.gamme)
    const inspect = await repoCreateGammeOperation(id, control, f.audit)
    const packing = await repoCreateGammeOperation(id, { designation: "Emballage", type_operation: "EMBALLAGE", temps_unitaire_minutes: 1 }, f.audit)
    expect(await repoNextPhase(id, null)).toMatchObject({ phase: 40, material_phase: 10 })
    const renumber = await snapshot()
    const cut = await repoCreateGammeOperation(id, { ...material, renumber }, f.audit)
    expect(cut.phase).toBe(10)
    expect((await read()).map(op => [op.id, op.ordre, op.phase])).toEqual([
      [cut.id, 10, 10], [mill.id, 20, 20], [inspect.id, 30, 30], [packing.id, 40, 40],
    ])
    expect(await repoNextPhase(id, cut.id)).toMatchObject({ phase: 20, material_phase: 20, mode: "INSERT" })
    expect(await repoListGammeOperations(f.gamme)).toEqual(original)
    await expect(repoCreateGammeOperation(f.gamme, material, f.audit)).rejects.toMatchObject({ code: "GAMME_NOT_EDITABLE" })
    await expect(repoCreateGammeOperation(id, { ...material, renumber }, f.audit)).rejects.toMatchObject({ code: "CONCURRENT_MODIFICATION" })
    await expect(repoUpdateGammeOperation(id, cut.id, { numero_operation: 5, expected_updated_at: cut.updated_at! }, f.audit))
      .rejects.toMatchObject({ code: "PHASE_AUTOMATIC" })
    expect((await read()).map(op => op.phase)).toEqual([10, 20, 30, 40])
  })

  it("refuse deux écritures concurrentes depuis la même liste et annule une insertion dont le programme est invalide", async () => {
    const { f, id, read, snapshot } = await draft()
    const renumber = await snapshot()
    const results = await Promise.allSettled([1, 2].map(() => repoCreateGammeOperation(id, { ...control, renumber }, f.audit)))
    expect(results.filter(result => result.status === "fulfilled")).toHaveLength(1)
    expect(results.find(result => result.status === "rejected")?.reason).toMatchObject({ code: "CONCURRENT_MODIFICATION" })
    const saved = await read()
    expect(saved.map(op => op.phase)).toEqual([10, 20])
    await expect(repoCreateGammeOperation(id, {
      type_operation: "TOURNAGE", machine_family_code: "T", numero_programme: "O21", programmes_complementaires: ["o21"],
      designation: "Invalide", temps_unitaire_minutes: 1, insert_after_operation_id: saved[0].id, renumber: await snapshot(),
    }, f.audit)).rejects.toMatchObject({ code: "PROGRAM_NUMBER_DUPLICATE" })
    expect(await read()).toEqual(saved)
    await expect(repoCreateGammeOperation(id, { ...control, insert_after_operation_id: randomUUID() }, f.audit))
      .rejects.toMatchObject({ code: "OPERATION_NOT_FOUND" })
    await expect(repoCreateGammeOperation(id, { ...control, numero_operation: 50 }, f.audit)).rejects.toMatchObject({ code: "PHASE_AUTOMATIC" })
    expect(await read()).toEqual(saved)
  })
})
