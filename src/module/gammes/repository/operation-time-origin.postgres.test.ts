import { randomUUID } from "node:crypto"
import { afterAll, describe, expect, it } from "vitest"
import pool from "../../../config/database"
import { seedProductionWorkbenchFixture } from "../../../__tests__/fixtures/production-workbench.fixture"
import { copyPieceOperationsToOf, loadApplicableTechnicalSnapshot } from "../../production/domain/of-generation"
import { repoGetOrdreFabrication } from "../../production/repository/production.repository"
import { repoCreateGammeRevision } from "./gammes.repository"
import { repoCreateGammeOperation, repoListGammeOperations, repoPublishGamme, repoUpdateGammeOperation } from "./gamme-operations.repository"
import { changeWorkshopSettings, previewWorkshopSettings } from "./workshop-settings.repository"
import type { WorkshopInput } from "../validators/workshop.validators"

const database = new URL(process.env.DATABASE_URL || "http://invalid")
const isolated = process.env.CERP_E2E_ISOLATED === "1" && process.env.CERP_E2E_MANAGED_STACK === "1"
  && process.env.CERP_E2E_EMAIL_SINK === "1" && database.protocol === "postgresql:"
  && database.username === "cerp_e2e" && database.hostname === "127.0.0.1" && database.pathname === "/cerp_test"
  && database.port === process.env.CERP_E2E_DB_PORT && Number(database.port) > 1024 && !database.search && !database.hash

describe.skipIf(!isolated)("Origine des temps par phase sur PostgreSQL isolé", () => {
  afterAll(() => pool.end())

  async function published() {
    const f = await seedProductionWorkbenchFixture()
    const { gamme } = await repoCreateGammeRevision(f.gamme, {}, f.audit, randomUUID())
    const [initial] = await repoListGammeOperations(gamme.id)
    expect(initial.origine_temps).toBeUndefined()
    const op = await repoUpdateGammeOperation(gamme.id, initial.id, {
      expected_updated_at: initial.updated_at!, numero_programme: "O111", programmes_complementaires: ["O222"],
      origine_temps:"CLIPPER",
    }, f.audit)
    const control = await repoCreateGammeOperation(gamme.id, {
      numero_operation:20, designation:"Contrôle", type_operation:"CONTROLE", temps_unitaire_minutes:2, origine_temps:"DEVIS",
    }, f.audit)
    expect(control.origine_temps).toBe("DEVIS")
    const row = (await pool.query("SELECT updated_at::text AS at FROM public.gammes WHERE id=$1", [gamme.id])).rows[0]
    await repoPublishGamme(gamme.id, row.at, f.audit, false)
    const proof = await loadApplicableTechnicalSnapshot(pool, f.piece)
    expect(proof.snapshot).toMatchObject({operations:[
      {id:op.id, origine_temps:"CLIPPER", programmes_complementaires:["O222"]},
      {id:control.id, origine_temps:"DEVIS"},
    ]})
    return {f, gamme, op, proof}
  }

  it("recopie deux origines et laisse un ancien formulaire modifier le libellé, puis retire l’origine du seul temps modifié", async () => {
    const { f, gamme: source } = await published()
    const { gamme } = await repoCreateGammeRevision(source.id, {}, f.audit, randomUUID())
    const [milling, control] = await repoListGammeOperations(gamme.id)
    expect(milling).toMatchObject({origine_temps:"CLIPPER", programmes_complementaires:["O222"]})
    expect(control.origine_temps).toBe("DEVIS")
    const renamed = await repoUpdateGammeOperation(gamme.id, milling.id, {
      expected_updated_at: milling.updated_at!, designation:"Fraisage face A",
    }, f.audit)
    expect(renamed.origine_temps).toBe("CLIPPER")
    const updated = await repoUpdateGammeOperation(gamme.id, milling.id, {
      expected_updated_at: renamed.updated_at!, temps_unitaire_minutes:14.25,
    }, f.audit)
    expect(updated.origine_temps).toBeUndefined()
    expect(updated.programmes_complementaires).toEqual(["O222"])
    expect((await repoListGammeOperations(gamme.id))[1].origine_temps).toBe("DEVIS")
  })

  it("fige chaque OF, préserve les consignes, contrôle les sélections et empêche le retour d’une ancienne origine", async () => {
    const { f, gamme, op, proof } = await published()
    const [one,two] = f.ids
    const read = async (id:number) => (await repoGetOrdreFabrication({id, user_id:f.audit.user_id}))!.operations
    const ids:string[]=[]
    for (const id of [one,two]) {
      const tx = await pool.connect()
      try {
        await tx.query("BEGIN")
        const params = [id, f.version, JSON.stringify(proof.snapshot), proof.sha256]
        await tx.query(`UPDATE public.ordres_fabrication SET piece_technique_version_id=$2,
          technical_snapshot=$3, technical_snapshot_sha256=$4, technical_snapshot_at=now(),
          technical_readiness='VALIDATED', technical_validated_at=now(), technical_validated_by=$5 WHERE id=$1`,
          [...params, f.audit.user_id])
        expect(await copyPieceOperationsToOf(tx,{of_id:id, piece_technique_id:f.piece, gamme_id:gamme.id})).toBe(2)
        await tx.query(`INSERT INTO public.of_technical_snapshots(of_id,piece_technique_version_id,snapshot,snapshot_sha256,created_by)
          VALUES ($1,$2,$3,$4,$5)`, [...params, f.audit.user_id])
        await tx.query("COMMIT")
      } catch (error) {
        await tx.query("ROLLBACK")
        throw error
      } finally {
        tx.release()
      }
      const rows = await read(id)
      expect(rows).toMatchObject([{origine_temps:"CLIPPER", programmes_complementaires:["O222"]}, {origine_temps:"DEVIS"}])
      ids.push(rows[0].id)
    }
    const target = {operationId:op.id, gammeId:gamme.id, canRevise:true}
    const input: WorkshopInput = { temps_preparation_minutes:6, temps_unitaire_minutes:15, numero_programme:"O111",
      consignes:null, origine_temps:"CHRONOMETRAGE" }
    const apply = async (payload:WorkshopInput, operation_ids:string[]) => {
      const preview = await previewWorkshopSettings(target, payload)
      const command = randomUUID()
      const decision = {...payload,operation_ids,expected_version:preview.expected_version,reason:"Mesure de recette"}
      const result = await changeWorkshopSettings(target, decision, command, f.audit)
      expect(await changeWorkshopSettings(target, decision, command, f.audit)).toMatchObject({...result,replayed:true})
      return preview
    }
    const preview = await apply(input, [ids[0]])
    expect(preview.only_origin).toBe(true)
    expect((await read(one))[0]).toMatchObject({origine_temps:"CHRONOMETRAGE", programmes_complementaires:["O222"]})
    expect((await read(two))[0].origine_temps).toBe("CLIPPER")
    await apply({...input,origine_temps:null}, [ids[0]])
    expect((await read(one))[0].origine_temps).toBeUndefined()
    expect((await read(two))[0].origine_temps).toBe("CLIPPER")
    await apply({...input,origine_temps:"DEVIS",temps_unitaire_minutes:13}, [])
    expect((await read(two))[0].origine_temps).toBe("CLIPPER")
    const incompatible = await previewWorkshopSettings(target, {...input,temps_unitaire_minutes:13})
    expect(incompatible.phases.find(p => p.id===ids[1])?.blocker).toMatch(/Temps différents/)
    await expect(apply({...input,temps_unitaire_minutes:13}, [ids[1]])).rejects.toMatchObject({status:409})
    await apply({...input,origine_temps:undefined,temps_unitaire_minutes:12}, [ids[1]])
    expect((await read(two))[0].origine_temps).toBeUndefined()
    expect((await read(two))[1].origine_temps).toBe("DEVIS")
    await apply({...input, temps_preparation_minutes:5, temps_unitaire_minutes:1.125}, [ids[1]])
    const after = await repoListGammeOperations(gamme.id)
    expect(after[0]).toMatchObject({origine_temps:"CHRONOMETRAGE", temps_fabrication_minutes:1.125, temps_final_minutes:6.125})
    const afterOf = await pool.query("SELECT temps_total_planned::float8 AS planned FROM public.of_operations WHERE id=$1", [ids[1]])
    expect(afterOf.rows[0].planned).toBe(0.102083)
    expect((await read(two))[0].origine_temps).toBe("CHRONOMETRAGE")
    expect((await pool.query("SELECT technical_snapshot_sha256,technical_snapshot->'operations'->0->>'origine_temps' AS origin FROM public.ordres_fabrication WHERE id=$1",[one])).rows[0]).toEqual({technical_snapshot_sha256:proof.sha256,origin:"CLIPPER"})
  })
})
